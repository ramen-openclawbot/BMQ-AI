-- ============================================================================
-- Migration: Nhóm lương Bán hàng + điểm chấm công 91 Bùi Viện / 276 Bùi Hữu Nghĩa
-- Owner 2026-12-08
--
-- Adds the sixth payroll group without moving any existing employee:
--   * widens payroll_bn_period_employees_group_check to the six groups;
--   * gives open periods Bán hàng the Bếp bánh standard days (default 26);
--   * appends Bán hàng to the shift-settings eligible list;
--   * re-creates payroll_bn_auto_attendance_gate with no Bán hàng branch, so a
--     Bán hàng employee never gets an attendance gate automatically (Bếp bánh,
--     Kho BN and Bếp Tân Tạo keep the exact behaviour from 20261207090000);
--   * adds the 91 Bùi Viện and 276 Bùi Hữu Nghĩa kiosk geofences (70 m);
--   * re-creates set_payroll_bn_attendance_gate with its existing any-active
--     geofence validation, so either new site can be assigned to an employee
--     and unknown/inactive ids are rejected;
--   * exposes every active geofence location in
--     list_payroll_bn_attendance().sites while keeping .site unchanged.
--
-- This migration is not applied to production by this file.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) Employee catalogue: allow the new group.
-- ---------------------------------------------------------------------------
alter table public.payroll_bn_period_employees
  drop constraint if exists payroll_bn_period_employees_group_check;
alter table public.payroll_bn_period_employees
  add constraint payroll_bn_period_employees_group_check
  check (group_name in ('Văn phòng', 'Bếp bánh', 'Bếp Tân Tạo', 'Bán hàng', 'Kho BN', 'Giao hàng'));

-- ---------------------------------------------------------------------------
-- 2) Open periods: Bán hàng gets the same standard days as Bếp bánh in that
--    period (default 26 when Bếp bánh has no value). Every other key in
--    standard_days_by_group stays untouched.
-- ---------------------------------------------------------------------------
update public.payroll_bn_periods
set standard_days_by_group =
  coalesce(standard_days_by_group, '{}'::jsonb)
  || jsonb_build_object('Bán hàng', coalesce(standard_days_by_group -> 'Bếp bánh', '26'::jsonb))
where status not in ('locked', 'closed')
  and not (coalesce(standard_days_by_group, '{}'::jsonb) ? 'Bán hàng');

-- ---------------------------------------------------------------------------
-- 3) Shift settings: append the group at the end if missing. Existing groups
--    and their order are preserved; the guard makes the update idempotent.
-- ---------------------------------------------------------------------------
update public.payroll_bn_shift_settings
set eligible_groups = coalesce(eligible_groups, '{}'::text[]) || array['Bán hàng']::text[]
where id
  and not ('Bán hàng' = any (coalesce(eligible_groups, '{}'::text[])));

-- ---------------------------------------------------------------------------
-- 4) Auto attendance gate: identical to 20261207090000. Bán hàng is absent on
--    purpose, so inserting a Bán hàng employee creates no gate; a manager has
--    to choose one of the sites from list_payroll_bn_attendance().sites.
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_auto_attendance_gate()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_location uuid;
begin
  if new.group_name not in ('Bếp bánh', 'Kho BN', 'Bếp Tân Tạo') then
    return new;
  end if;
  if exists (select 1 from public.payroll_bn_attendance_gates g where g.employee_code = new.employee_code) then
    return new;
  end if;

  if new.group_name = 'Bếp Tân Tạo' then
    select l.id into v_location
    from public.attendance_geofence_locations l
    where l.name ilike '%Tân Tạo%'
    order by l.created_at
    limit 1;
  else
    select l.id into v_location
    from public.attendance_geofence_locations l
    where l.name = 'Bếp Q7'
    order by l.created_at
    limit 1;
  end if;

  if v_location is null then
    return new;
  end if;

  insert into public.payroll_bn_attendance_gates(employee_code, enabled, geofence_location_id, updated_by)
  values (new.employee_code, true, v_location, auth.uid())
  on conflict (employee_code) do nothing;

  return new;
end;
$$;

revoke all on function public.payroll_bn_auto_attendance_gate() from public, anon, authenticated;

drop trigger if exists payroll_bn_auto_attendance_gate on public.payroll_bn_period_employees;
create trigger payroll_bn_auto_attendance_gate
after insert or update of group_name on public.payroll_bn_period_employees
for each row execute function public.payroll_bn_auto_attendance_gate();

-- ---------------------------------------------------------------------------
-- 5) Attendance sites for the two Bán hàng kiosks. Idempotent on code:
--    an existing row with the canonical code is left untouched, so a re-run
--    never overwrites later CRM edits. If CRM already created a geofence for
--    the same kiosk under another code, that row is adopted once instead of
--    hitting attendance_geofence_locations_kiosk_location_unique. Rows are
--    created only when the kiosk itself exists, so preview/local databases
--    without the production kiosk ids do not fail the foreign key.
-- ---------------------------------------------------------------------------
do $$
declare
  v_kiosk uuid;
  v_row uuid;
begin
  select k.id into v_kiosk
  from public.kiosk_report_locations k
  where upper(btrim(k.location_code)) = 'HCM001-BV'
  limit 1;

  if v_kiosk is null then
    select k.id into v_kiosk
    from public.kiosk_report_locations k
    where k.id = 'a12801e6-e576-4638-8304-e94e697ff3c2'::uuid;
  end if;

  if v_kiosk is null then
    raise notice 'kiosk_hcm001_bv skipped: HCM001-BV kiosk not found';
  end if;

  if v_kiosk is not null then
    select l.id into v_row
    from public.attendance_geofence_locations l
    where l.code = 'kiosk_hcm001_bv';

    if v_row is null then
      select l.id into v_row
      from public.attendance_geofence_locations l
      where l.kiosk_location_id = v_kiosk;

      if v_row is null then
        insert into public.attendance_geofence_locations(
          code,
          name,
          location_type,
          kiosk_location_id,
          latitude,
          longitude,
          accepted_radius_m,
          active
        ) values (
          'kiosk_hcm001_bv',
          'Điểm bán 91 Bùi Viện',
          'kiosk',
          v_kiosk,
          10.766874,
          106.692794,
          70,
          true
        );
      else
        update public.attendance_geofence_locations
        set code = 'kiosk_hcm001_bv',
            name = 'Điểm bán 91 Bùi Viện',
            location_type = 'kiosk',
            latitude = 10.766874,
            longitude = 106.692794,
            accepted_radius_m = 70,
            active = true
        where id = v_row;
      end if;
    end if;

    if v_row is not null and not exists (
      select 1
      from public.attendance_geofence_locations l
      where l.id = v_row
        and l.active is true
        and l.latitude is not null
        and l.longitude is not null
    ) then
      raise notice 'kiosk_hcm001_bv left unchanged because the existing row is inactive or missing coordinates';
    end if;
  end if;
end $$;

do $$
declare
  v_kiosk uuid;
  v_row uuid;
begin
  select k.id into v_kiosk
  from public.kiosk_report_locations k
  where upper(btrim(k.location_code)) = 'HCM004-BHN'
  limit 1;

  if v_kiosk is null then
    select k.id into v_kiosk
    from public.kiosk_report_locations k
    where k.id = '8b353493-c3cb-436e-80f7-a9a1d1a57cd3'::uuid;
  end if;

  if v_kiosk is null then
    raise notice 'kiosk_hcm004_bhn skipped: HCM004-BHN kiosk not found';
  end if;

  if v_kiosk is not null then
    select l.id into v_row
    from public.attendance_geofence_locations l
    where l.code = 'kiosk_hcm004_bhn';

    if v_row is null then
      select l.id into v_row
      from public.attendance_geofence_locations l
      where l.kiosk_location_id = v_kiosk;

      if v_row is null then
        insert into public.attendance_geofence_locations(
          code,
          name,
          location_type,
          kiosk_location_id,
          latitude,
          longitude,
          accepted_radius_m,
          active
        ) values (
          'kiosk_hcm004_bhn',
          'Điểm bán 276 Bùi Hữu Nghĩa',
          'kiosk',
          v_kiosk,
          10.7992315,
          106.699656,
          70,
          true
        );
      else
        update public.attendance_geofence_locations
        set code = 'kiosk_hcm004_bhn',
            name = 'Điểm bán 276 Bùi Hữu Nghĩa',
            location_type = 'kiosk',
            latitude = 10.7992315,
            longitude = 106.699656,
            accepted_radius_m = 70,
            active = true
        where id = v_row;
      end if;
    end if;

    if v_row is not null and not exists (
      select 1
      from public.attendance_geofence_locations l
      where l.id = v_row
        and l.active is true
        and l.latitude is not null
        and l.longitude is not null
    ) then
      raise notice 'kiosk_hcm004_bhn left unchanged because the existing row is inactive or missing coordinates';
    end if;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 6) Gate assignment: same definition as 20261109100000. Any active geofence
--    id is accepted; unknown and inactive ids raise
--    payroll_bn_attendance_site_not_found (22023). Re-created here so the two
--    Bán hàng sites work regardless of what is live.
-- ---------------------------------------------------------------------------
create or replace function public.set_payroll_bn_attendance_gate(
  p_employee_code text,
  p_enabled boolean,
  p_geofence_location_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_employee_code text := btrim(coalesce(p_employee_code, ''));
  v_gate public.payroll_bn_attendance_gates%rowtype;
begin
  if not public.payroll_bn_attendance_admin_allowed(v_uid) then
    raise exception 'payroll_bn_attendance_forbidden' using errcode = '42501';
  end if;

  if v_employee_code = '' then
    raise exception 'payroll_bn_attendance_employee_required' using errcode = '22023';
  end if;

  if p_geofence_location_id is not null and not exists (
    select 1
    from public.attendance_geofence_locations
    where id = p_geofence_location_id
      and active is true
  ) then
    raise exception 'payroll_bn_attendance_site_not_found' using errcode = '22023';
  end if;

  insert into public.payroll_bn_attendance_gates(
    employee_code,
    enabled,
    geofence_location_id,
    updated_by,
    updated_at
  ) values (
    v_employee_code,
    coalesce(p_enabled, false),
    p_geofence_location_id,
    v_uid,
    now()
  )
  on conflict (employee_code) do update
  set enabled = excluded.enabled,
      geofence_location_id = excluded.geofence_location_id,
      updated_by = excluded.updated_by,
      updated_at = now()
  returning * into v_gate;

  return jsonb_build_object('gate', to_jsonb(v_gate));
end;
$$;

revoke all on function public.set_payroll_bn_attendance_gate(text, boolean, uuid) from public, anon, authenticated;
grant execute on function public.set_payroll_bn_attendance_gate(text, boolean, uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 7) Manager list: newest definition (20261109120000) plus .sites. The legacy
--    .site object is byte-for-byte the same kitchen_q7 payload as before.
-- ---------------------------------------------------------------------------
create or replace function public.list_payroll_bn_attendance(
  p_from date default null,
  p_to date default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_to date := coalesce(p_to, (now() at time zone 'Asia/Ho_Chi_Minh')::date);
  v_from date := coalesce(p_from, coalesce(p_to, (now() at time zone 'Asia/Ho_Chi_Minh')::date) - 34);
  v_payload jsonb;
begin
  if not public.payroll_bn_attendance_admin_allowed(v_uid) then
    raise exception 'payroll_bn_attendance_forbidden' using errcode = '42501';
  end if;

  if v_to < v_from then
    raise exception 'payroll_bn_attendance_invalid_date_range' using errcode = '22007';
  end if;

  if v_to - v_from > 366 then
    raise exception 'payroll_bn_attendance_date_range_too_broad' using errcode = '22023';
  end if;

  with day_events as (
      select
        e.employee_code,
        e.work_date,
        bool_or(e.decision = 'accepted' and e.event_kind = 'in') as has_accepted_in,
        bool_or(e.decision = 'accepted' and e.event_kind = 'out') as has_accepted_out,
        bool_or(e.suspected_proxy) as suspected_proxy
      from public.payroll_bn_attendance_events e
      where e.work_date between v_from and v_to
      group by e.employee_code, e.work_date
    ), override_days as (
      select o.employee_code, o.work_date
      from public.payroll_bn_attendance_day_overrides o
      where o.work_date between v_from and v_to
    ), days as (
      select
        d.employee_code,
        d.work_date,
        case
          when d.has_accepted_in and d.has_accepted_out then 'complete'
          when o.employee_code is not null then 'approved_override'
          when d.has_accepted_in then 'missing_out'
          else 'missing_in'
        end as status,
        d.has_accepted_in,
        d.has_accepted_out,
        o.employee_code is not null as approved_override,
        d.suspected_proxy
      from day_events d
      left join override_days o using (employee_code, work_date)
    )
    select jsonb_build_object(
      'from', v_from,
      'to', v_to,
      'events', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', e.id,
            'employee_code', e.employee_code,
            'event_kind', e.event_kind,
            'work_date', e.work_date,
            'server_received_at', e.server_received_at,
            'device_captured_at', e.device_captured_at,
            'latitude', e.latitude,
            'longitude', e.longitude,
            'accuracy_m', e.accuracy_m,
            'geofence_location_id', e.geofence_location_id,
            'distance_m', e.distance_m,
            'decision', e.decision,
            'reject_reason', e.reject_reason,
            'suspected_proxy', e.suspected_proxy,
            'device_hash', e.device_hash,
            'session_id', e.session_id,
            'selfie_path', e.selfie_path,
            'created_at', e.created_at
          )
          order by e.server_received_at desc, e.id
        )
        from public.payroll_bn_attendance_events e
        where e.work_date between v_from and v_to
      ), '[]'::jsonb),
      'days', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'employee_code', days.employee_code,
            'work_date', days.work_date,
            'status', days.status,
            'has_accepted_in', days.has_accepted_in,
            'has_accepted_out', days.has_accepted_out,
            'approved_override', days.approved_override,
            'suspected_proxy', days.suspected_proxy
          )
          order by days.work_date desc, days.employee_code
        )
        from days
      ), '[]'::jsonb),
      'gates', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'employee_code', g.employee_code,
            'enabled', g.enabled,
            'geofence_location_id', g.geofence_location_id,
            'updated_at', g.updated_at
          )
          order by g.employee_code
        )
        from public.payroll_bn_attendance_gates g
      ), '[]'::jsonb),
      'consents', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'employee_code', c.employee_code,
            'consent_version', c.consent_version,
            'accepted_at', c.accepted_at,
            'withdrawn_at', c.withdrawn_at
          )
          order by c.employee_code
        )
        from (
          select distinct on (employee_code)
            employee_code,
            consent_version,
            accepted_at,
            withdrawn_at
          from public.payroll_bn_attendance_consents
          order by employee_code, accepted_at desc, id desc
        ) c
      ), '[]'::jsonb),
      'site', (
        select jsonb_build_object(
          'id', s.id,
          'code', s.code,
          'name', s.name,
          'latitude', s.latitude,
          'longitude', s.longitude,
          'radius_m', s.accepted_radius_m,
          'active', s.active,
          'configured', (s.latitude is not null and s.longitude is not null)
        )
        from public.attendance_geofence_locations s
        where s.code = 'kitchen_q7'
      ),
      'sites', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', s.id,
            'code', s.code,
            'name', s.name,
            'location_type', s.location_type,
            'latitude', s.latitude,
            'longitude', s.longitude,
            'accepted_radius_m', s.accepted_radius_m,
            'configured', (s.latitude is not null and s.longitude is not null)
          )
          order by s.code
        )
        from public.attendance_geofence_locations s
        where s.active is true
      ), '[]'::jsonb)
    )
  into v_payload;

  return v_payload;
end;
$$;

revoke all on function public.list_payroll_bn_attendance(date, date) from public, anon, authenticated;
grant execute on function public.list_payroll_bn_attendance(date, date) to authenticated, service_role;

comment on function public.list_payroll_bn_attendance(date, date) is
  'Manager list of payroll_bn GPS attendance events plus per-day status, the latest consent row per employee, the legacy kitchen_q7 site and every active geofence location in sites. Owner or payroll.edit only.';
