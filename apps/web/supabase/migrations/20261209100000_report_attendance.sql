-- ============================================================================
-- Migration: Chấm công vào/ra cho nhân viên điểm bán trên baocao.banhmique.vn
-- Owner 2026-12-09
--
-- Adds a report-portal-only attendance path. The live luong.banhmique.vn
-- attendance function is deliberately NOT re-created, replaced or wrapped by
-- this migration, so its currently deployed body stays byte-for-byte unchanged.
--
-- Adds:
--   (a) kiosk_report_staff.payroll_employee_code + partial unique index and a
--       conservative unique-phone backfill;
--   (b) kiosk_report_sessions.device_hash, bound on the first report check-in;
--   (c) payroll_bn_attendance_events.report_session_id (plain uuid, no FK);
--   (d) record_kiosk_report_attendance_event — standalone service-role RPC that
--       copies the payslip decision rules but proves the report session and
--       never touches the payslip device-approval tables;
--   (e) list/set report-staff payroll mapping RPCs for owner/payroll.edit.
--
-- Existing payslip attendance is preserved. This migration has NOT been applied.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- (a) Report staff -> payroll employee mapping
-- ---------------------------------------------------------------------------
alter table public.kiosk_report_staff
  add column if not exists payroll_employee_code text;

alter table public.kiosk_report_staff
  drop constraint if exists kiosk_report_staff_payroll_employee_code_not_blank;
alter table public.kiosk_report_staff
  add constraint kiosk_report_staff_payroll_employee_code_not_blank
    check (payroll_employee_code is null or length(btrim(payroll_employee_code)) > 0);

-- A payroll employee is linked to at most one ACTIVE report staff account.
-- Inactive accounts keep their history but never block a replacement account.
drop index if exists kiosk_report_staff_payroll_employee_code_unique;
create unique index if not exists kiosk_report_staff_payroll_employee_code_unique
  on public.kiosk_report_staff(payroll_employee_code)
  where payroll_employee_code is not null
    and active is true;

comment on column public.kiosk_report_staff.payroll_employee_code is
  'Payroll_bn employee code linked to this report staff account. Null means attendance is unavailable until a manager maps it.';

-- Backfill only unambiguous pairs:
--   * the contact must be active;
--   * one staff phone must resolve to exactly one distinct employee code;
--   * one employee code must resolve to exactly one active staff row.
-- Existing mappings are never overwritten, and an inactive account never ties
-- up a code that a future active account needs.
with phone_matches as (
  select
    s.id as staff_id,
    s.updated_at,
    c.employee_code
  from public.kiosk_report_staff s
  join public.payroll_bn_employee_contacts c
    on c.phone_normalized = s.phone_normalized
  where s.payroll_employee_code is null
    and s.active is true
    and c.active is true
), per_staff as (
  select staff_id, count(distinct employee_code) as employee_count
  from phone_matches
  group by staff_id
), per_employee as (
  select employee_code, count(distinct staff_id) as staff_count
  from phone_matches
  group by employee_code
), candidates as (
  select m.staff_id, m.employee_code
  from phone_matches m
  join per_staff ps using (staff_id)
  join per_employee pe using (employee_code)
  where ps.employee_count = 1
    and pe.staff_count = 1
)
update public.kiosk_report_staff s
set payroll_employee_code = candidates.employee_code,
    updated_at = now()
from candidates
where s.id = candidates.staff_id
  and s.payroll_employee_code is null
  -- Re-running the migration must not steal a code that is already linked.
  and not exists (
    select 1
    from public.kiosk_report_staff existing
    where existing.payroll_employee_code = candidates.employee_code
      and existing.active is true
  );

-- ---------------------------------------------------------------------------
-- (b) Device binding for report attendance sessions
--
-- The OTP verifier creates the report session without a device hash. The
-- attendance Edge Function binds the first CHECK-IN device with a conditional
-- update; accepting the consent agreement never binds a device. A later punch
-- must present the same hash, and a mismatch forces a new login/session.
-- ---------------------------------------------------------------------------
alter table public.kiosk_report_sessions
  add column if not exists device_hash text;

alter table public.kiosk_report_sessions
  drop constraint if exists kiosk_report_sessions_device_hash_check;
alter table public.kiosk_report_sessions
  add constraint kiosk_report_sessions_device_hash_check
    check (device_hash is null or device_hash ~ '^[0-9a-f]{64}$');

comment on column public.kiosk_report_sessions.device_hash is
  'Attendance device hash bound on the first baocao check-in. Null until then; consent never binds a device.';

-- ---------------------------------------------------------------------------
-- (c) Report session provenance on the shared attendance ledger
--
-- A plain uuid column with no foreign key: the event ledger stays immutable
-- with its existing trigger, and deleting an old report session does not
-- rewrite ledger history. session_id stays null for report rows.
-- ---------------------------------------------------------------------------
alter table public.payroll_bn_attendance_events
  add column if not exists report_session_id uuid;

create index if not exists payroll_bn_attendance_events_report_session_idx
  on public.payroll_bn_attendance_events(report_session_id, created_at desc);

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'payroll_bn_attendance_events_one_session_check'
      and conrelid = 'public.payroll_bn_attendance_events'::regclass
  ) then
    alter table public.payroll_bn_attendance_events
      add constraint payroll_bn_attendance_events_one_session_check
      check (session_id is null or report_session_id is null);
  end if;
end $$;

comment on column public.payroll_bn_attendance_events.report_session_id is
  'kiosk_report_sessions row that authorized a baocao.banhmique.vn punch. Null for luong.banhmique.vn punches.';

-- ---------------------------------------------------------------------------
-- (d) Standalone report attendance RPC
--
-- Copies the live payslip decision rules (consent, gate, site, accuracy,
-- haversine radius, in/out ordering, duplicate accepted in/out, suspected
-- proxy) but proves only a report session and never reads or writes the
-- payslip device-approval tables.
--
-- Owner scope for this portal: the report path intentionally does not consult
-- the luong device-approval ledger. A luong manager revocation does not carry
-- over; disabling the report staff mapping or attendance gate is the
-- report-side control. The same-device anti-proxy rule stays per person;
-- shared store tablets need a separate owner-approved kiosk mode.
-- ---------------------------------------------------------------------------
create or replace function public.record_kiosk_report_attendance_event(
  p_employee_code text,
  p_event_kind text,
  p_device_hash text,
  p_report_session_id uuid,
  p_latitude numeric,
  p_longitude numeric,
  p_accuracy_m numeric,
  p_device_captured_at timestamptz,
  p_selfie_path text,
  p_user_agent_family text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_employee_code text := btrim(coalesce(p_employee_code, ''));
  v_event_kind text := lower(btrim(coalesce(p_event_kind, '')));
  v_device_hash text := lower(btrim(coalesce(p_device_hash, '')));
  v_user_agent_family text := nullif(left(btrim(coalesce(p_user_agent_family, '')), 40), '');
  v_now timestamptz := statement_timestamp();
  v_work_date date;
  v_gate public.payroll_bn_attendance_gates%rowtype;
  v_site public.attendance_geofence_locations%rowtype;
  v_session_ok boolean := false;
  v_session_device_hash text;
  v_bound_rows integer := 0;
  v_current_device_hash text;
  v_device_used_by_other boolean := false;
  v_has_in boolean := false;
  v_has_out boolean := false;
  v_coordinates_valid boolean := p_latitude is not null
    and p_longitude is not null
    and p_latitude between -90 and 90
    and p_longitude between -180 and 180;
  v_accuracy_valid boolean := p_accuracy_m is not null
    and p_accuracy_m >= 0
    and p_accuracy_m < 100000;
  v_distance_raw numeric;
  v_distance numeric;
  v_decision text := 'accepted';
  v_reason text := 'accepted';
  v_suspected_proxy boolean := false;
  v_event_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'payroll_bn_attendance_service_role_required' using errcode = '42501';
  end if;

  if v_employee_code = '' then
    raise exception 'payroll_bn_attendance_employee_required' using errcode = '22023';
  end if;

  if v_event_kind not in ('in', 'out') then
    raise exception 'payroll_bn_attendance_invalid_event_kind' using errcode = '22023';
  end if;

  if v_device_hash = '' or v_device_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'payroll_bn_attendance_invalid_device_hash' using errcode = '22023';
  end if;

  v_work_date := (v_now at time zone 'Asia/Ho_Chi_Minh')::date;

  -- The report session must be live, owned by an active report staff member,
  -- still at the same kiosk location, and mapped to this payroll employee.
  -- The session may still be unbound here: the device is bound only after every
  -- decision rule passes, so an attempt rejected for consent/gate/site does not
  -- lock the session to that device.
  select s.device_hash into v_session_device_hash
  from public.kiosk_report_sessions s
  join public.kiosk_report_staff rs on rs.id = s.staff_id
  where s.id = p_report_session_id
    and s.actor_type = 'report_staff'
    and s.revoked_at is null
    and s.expires_at > v_now
    and s.staff_id is not null
    and s.location_id = rs.location_id
    and rs.active is true
    and rs.payroll_employee_code = v_employee_code;

  if not found then
    v_decision := 'rejected';
    v_reason := 'session_invalid';
  else
    v_session_ok := true;
    if v_session_device_hash is not null
       and v_session_device_hash is distinct from v_device_hash then
      v_decision := 'rejected';
      v_reason := 'device_mismatch';
    end if;
  end if;

  -- Explicit, versioned and withdrawable consent is required BEFORE any
  -- location/camera attendance decision.
  if v_decision = 'accepted' then
    if not exists (
      select 1
      from public.payroll_bn_attendance_consents c
      where c.employee_code = v_employee_code
        and c.withdrawn_at is null
        and c.consent_version = (
          select cfg.current_version
          from public.payroll_bn_attendance_consent_config cfg
          where cfg.id is true
        )
    ) then
      v_decision := 'rejected';
      v_reason := 'consent_required';
    end if;
  end if;

  -- Rollout gate + site configuration.
  if v_decision = 'accepted' then
    select * into v_gate
    from public.payroll_bn_attendance_gates
    where employee_code = v_employee_code;

    if v_gate.employee_code is null or v_gate.enabled is not true then
      v_decision := 'rejected';
      v_reason := 'gate_disabled';
    else
      select * into v_site
      from public.attendance_geofence_locations
      where id = v_gate.geofence_location_id;

      if v_site.id is null
         or v_site.active is not true
         or v_site.latitude is null
         or v_site.longitude is null then
        v_decision := 'rejected';
        v_reason := 'site_not_configured';
      end if;
    end if;
  end if;

  -- Device fix quality; the server recomputes distance, never trusts a client.
  if v_decision = 'accepted' then
    if p_latitude is null
       or p_longitude is null
       or p_latitude not between -90 and 90
       or p_longitude not between -180 and 180 then
      v_decision := 'rejected';
      v_reason := 'no_location';
    elsif p_accuracy_m is null or p_accuracy_m < 0 or p_accuracy_m > 100 then
      v_decision := 'rejected';
      v_reason := 'low_accuracy';
    else
      v_distance_raw := public.payroll_bn_haversine_meters(
        p_latitude,
        p_longitude,
        v_site.latitude,
        v_site.longitude
      )::numeric;
      v_distance := round(v_distance_raw, 2);
    end if;
  end if;

  -- Same anti-proxy rule as the live payslip path: one device hash may not
  -- produce an accepted punch for two employees on the same work date.
  if v_decision = 'accepted' then
    select exists (
      select 1
      from public.payroll_bn_attendance_events e
      where e.device_hash = v_device_hash
        and e.work_date = v_work_date
        and e.employee_code <> v_employee_code
        and e.decision = 'accepted'
    ) into v_device_used_by_other;

    if v_device_used_by_other then
      v_decision := 'rejected';
      v_reason := 'device_used_by_other';
      v_suspected_proxy := true;
    end if;
  end if;

  -- In/out ordering, duplicate rules and the server-side radius.
  if v_decision = 'accepted' then
    select exists (
      select 1 from public.payroll_bn_attendance_events e
      where e.employee_code = v_employee_code
        and e.work_date = v_work_date
        and e.event_kind = 'in'
        and e.decision = 'accepted'
    ) into v_has_in;

    select exists (
      select 1 from public.payroll_bn_attendance_events e
      where e.employee_code = v_employee_code
        and e.work_date = v_work_date
        and e.event_kind = 'out'
        and e.decision = 'accepted'
    ) into v_has_out;

    if v_event_kind = 'out' and not v_has_in then
      v_decision := 'rejected';
      v_reason := 'checkout_before_checkin';
    elsif (v_event_kind = 'in' and v_has_in) or (v_event_kind = 'out' and v_has_out) then
      v_decision := 'rejected';
      v_reason := 'already_recorded';
    elsif v_distance_raw is null or v_distance_raw > v_site.accepted_radius_m then
      v_decision := 'rejected';
      v_reason := 'outside_geofence';
    end if;
  end if;

  -- Bind the device only for an accepted punch. A concurrent first punch that
  -- bound a different hash wins; this request then becomes device_mismatch.
  if v_decision = 'accepted' and v_session_ok and v_session_device_hash is null then
    update public.kiosk_report_sessions
    set device_hash = v_device_hash
    where id = p_report_session_id
      and device_hash is null;

    get diagnostics v_bound_rows = row_count;

    if v_bound_rows = 1 then
      v_session_device_hash := v_device_hash;
    else
      select s.device_hash into v_current_device_hash
      from public.kiosk_report_sessions s
      where s.id = p_report_session_id;

      if v_current_device_hash is distinct from v_device_hash then
        v_decision := 'rejected';
        v_reason := 'device_mismatch';
      else
        v_session_device_hash := v_current_device_hash;
      end if;
    end if;
  end if;

  insert into public.payroll_bn_attendance_events(
    employee_code,
    event_kind,
    work_date,
    server_received_at,
    device_captured_at,
    latitude,
    longitude,
    accuracy_m,
    geofence_location_id,
    distance_m,
    decision,
    reject_reason,
    suspected_proxy,
    device_hash,
    session_id,
    report_session_id,
    selfie_path,
    created_at
  ) values (
    v_employee_code,
    v_event_kind,
    v_work_date,
    v_now,
    p_device_captured_at,
    case when v_coordinates_valid then p_latitude else null end,
    case when v_coordinates_valid then p_longitude else null end,
    case when v_accuracy_valid then p_accuracy_m else null end,
    v_gate.geofence_location_id,
    v_distance,
    v_decision,
    case when v_decision = 'accepted' then null else v_reason end,
    v_suspected_proxy,
    nullif(v_device_hash, ''),
    null,
    case when v_session_ok then p_report_session_id else null end,
    nullif(btrim(coalesce(p_selfie_path, '')), ''),
    v_now
  )
  returning id into v_event_id;

  return jsonb_build_object(
    'event_id', v_event_id,
    'employee_code', v_employee_code,
    'event_kind', v_event_kind,
    'work_date', v_work_date,
    'decision', v_decision,
    'reason_code', case when v_decision = 'accepted' then null else v_reason end,
    'suspected_proxy', v_suspected_proxy,
    'distance_m', v_distance,
    'server_received_at', v_now
  );
exception when unique_violation then
  return jsonb_build_object(
    'event_id', null,
    'employee_code', v_employee_code,
    'event_kind', v_event_kind,
    'work_date', v_work_date,
    'decision', 'rejected',
    'reason_code', 'already_recorded',
    'suspected_proxy', v_suspected_proxy,
    'distance_m', v_distance,
    'server_received_at', v_now
  );
end;
$$;

revoke all on function public.record_kiosk_report_attendance_event(
  text, text, text, uuid, numeric, numeric, numeric, timestamptz, text, text
) from public, anon, authenticated;

grant execute on function public.record_kiosk_report_attendance_event(
  text, text, text, uuid, numeric, numeric, numeric, timestamptz, text, text
) to service_role;

comment on function public.record_kiosk_report_attendance_event(
  text, text, text, uuid, numeric, numeric, numeric, timestamptz, text, text
) is
  'Service-role-only GPS attendance for baocao.banhmique.vn report staff. Standalone copy of the payslip decision rules (consent, gate, site, accuracy, radius, ordering, duplicates, suspected proxy) using a report session and its first-check-in device hash.';

-- ---------------------------------------------------------------------------
-- (e) Manager mapping RPCs: owner or payroll.edit only
-- ---------------------------------------------------------------------------
create or replace function public.list_kiosk_report_staff_payroll_links()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if not public.payroll_bn_attendance_admin_allowed(v_uid) then
    raise exception 'kiosk_report_payroll_link_forbidden' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'staff', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', s.id,
          'full_name', s.full_name,
          'phone_normalized', s.phone_normalized,
          'active', s.active,
          'location_id', s.location_id,
          'location_code', l.location_code,
          'location_name', l.location_name,
          'payroll_employee_code', s.payroll_employee_code,
          'payroll_employee_name', (
            select e.employee_name
            from public.payroll_bn_period_employees e
            join public.payroll_bn_periods p on p.id = e.period_id
            where e.employee_code = s.payroll_employee_code
            order by p.date_from desc, p.created_at desc
            limit 1
          )
        )
        order by s.active desc, s.full_name, s.id
      )
      from public.kiosk_report_staff s
      left join public.kiosk_report_locations l on l.id = s.location_id
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.list_kiosk_report_staff_payroll_links()
  from public, anon, authenticated;
grant execute on function public.list_kiosk_report_staff_payroll_links()
  to authenticated, service_role;

comment on function public.list_kiosk_report_staff_payroll_links() is
  'Owner/payroll.edit list of report staff with their payroll_bn employee mapping and kiosk location.';

create or replace function public.set_kiosk_report_staff_payroll_employee(
  p_staff_id uuid,
  p_employee_code text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_employee_code text := nullif(btrim(coalesce(p_employee_code, '')), '');
  v_staff public.kiosk_report_staff%rowtype;
begin
  if not public.payroll_bn_attendance_admin_allowed(v_uid) then
    raise exception 'kiosk_report_payroll_link_forbidden' using errcode = '42501';
  end if;

  if p_staff_id is null then
    raise exception 'kiosk_report_staff_required' using errcode = '22023';
  end if;

  select * into v_staff
  from public.kiosk_report_staff
  where id = p_staff_id
  for update;

  if v_staff.id is null then
    raise exception 'kiosk_report_staff_not_found' using errcode = 'P0002';
  end if;

  if v_employee_code is not null then
    if not exists (
      select 1
      from public.payroll_bn_employee_contacts c
      where c.employee_code = v_employee_code
        and c.active is true
      union all
      select 1
      from public.payroll_bn_period_employees e
      where e.employee_code = v_employee_code
    ) then
      raise exception 'payroll_employee_code_unknown: Mã nhân viên lương không tồn tại'
        using errcode = '22023';
    end if;

    -- A deactivated account keeps its historical code, but it must not block
    -- the replacement account that now owns this employee code.
    update public.kiosk_report_staff
    set payroll_employee_code = null,
        updated_at = now()
    where payroll_employee_code = v_employee_code
      and active is false
      and id <> p_staff_id;

    if exists (
      select 1
      from public.kiosk_report_staff s
      where s.payroll_employee_code = v_employee_code
        and s.active is true
        and s.id <> p_staff_id
    ) then
      raise exception 'payroll_employee_code_already_linked: Mã nhân viên lương đã được gắn cho tài khoản báo cáo khác'
        using errcode = '23505';
    end if;
  end if;

  update public.kiosk_report_staff
  set payroll_employee_code = v_employee_code,
      updated_at = now()
  where id = p_staff_id
  returning * into v_staff;

  return jsonb_build_object(
    'staff', jsonb_build_object(
      'id', v_staff.id,
      'full_name', v_staff.full_name,
      'phone_normalized', v_staff.phone_normalized,
      'active', v_staff.active,
      'location_id', v_staff.location_id,
      'payroll_employee_code', v_staff.payroll_employee_code
    )
  );
end;
$$;

revoke all on function public.set_kiosk_report_staff_payroll_employee(uuid, text)
  from public, anon, authenticated;
grant execute on function public.set_kiosk_report_staff_payroll_employee(uuid, text)
  to authenticated, service_role;

comment on function public.set_kiosk_report_staff_payroll_employee(uuid, text) is
  'Owner/payroll.edit set or clear (null) the payroll_bn employee mapping of one report staff. Rejects unknown codes and duplicate links.';
