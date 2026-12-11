-- ============================================================================
-- Migration: Bếp BN — GPS thắng máy chấm công (phần máy chủ)
--
-- The payroll engine (R1–R9), every RPC signature/grant and the 05:10 ICT cron
-- stay untouched. This migration only changes how payroll_bn_attendance_rows is
-- fed and cleaned up:
--
--   * payroll_bn_import_attendance (machine file): GPS is authoritative. A GPS
--     row is deleted only when it is blank (both punches null) or when it has
--     fewer than two punches while the incoming machine row has both. The
--     machine row is stored only when no row survives for that employee/day.
--     A newer machine row with at least one punch replaces an older machine row
--     for the same day when the punches differ; identical punches keep the old
--     row and its reviews. In other words, a complete GPS day beats the machine
--     file, a one-punch GPS row never erases a complete machine row, a blank GPS
--     row never erases a machine row with any punch, and the machine file still
--     fills days without a usable GPS row. Replaced days lose their issue
--     reviews and the affected imports are recounted. A machine upload that
--     stores nothing leaves no empty import and does not reset approval.
--   * payroll_bn_gps_attendance_rows(...): already_in_period is true only when
--     the existing employee/day cannot be replaced: it is a GPS row, a complete
--     machine row while the GPS candidate has fewer than two punches, or a
--     machine row with any punch while the GPS candidate is blank. Otherwise it
--     is false. GPS times are the first accepted in / last accepted out
--     truncated to seconds; an overnight pair (check_out <= check_in, both GPS)
--     is kept as-is.
--   * payroll_bn_import_gps_rows_internal(...): private SECURITY DEFINER body
--     of the GPS import (no auth check), reused by the public RPC, the nightly
--     auto-sync and the per-period on-open sync. It deletes only machine rows
--     matched by the builder rule (never GPS), clears their issue reviews,
--     recomputes the affected machine import row_counts, then inserts. A
--     canonical hash that already exists for the period is salted with
--     clock_timestamp() so a re-pull after a machine upload still creates an
--     import instead of returning already_imported. If nothing is inserted, no
--     empty import is left and approval is not reset.
--
-- Approved or locked periods remain protected by the same guards/resets as
-- before (locked rejected, approval reset on a genuinely new import, automatic
-- paths skip approved/locked periods).
-- This migration has NOT been applied to production.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) Machine-file import: a surviving GPS row always wins over the machine row
--    for the same employee/day. Same signature, guards, return shape and grants
--    as the live definition (20261210200000_payroll_bn_machine_over_gps_auto_sync.sql).
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_import_attendance(
  _period_id uuid,
  _file_name text,
  _sha256 text,
  _rows jsonb
)
returns table(import_id uuid, inserted_rows integer, already_imported boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_period public.payroll_bn_periods%rowtype;
  v_import_id uuid;
  v_inserted integer := 0;
  v_replaced_count integer := 0;
  v_replaced_machine_imports uuid[] := '{}';
begin
  if not (
    public.has_role(v_uid, 'owner')
    or public.has_module_permission(v_uid, 'payroll', 'edit')
  ) then
    raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501';
  end if;

  -- Serialize with both GPS sync paths: they lock the same period row before
  -- inserting, so this upload's delete cannot miss their uncommitted rows.
  select * into v_period from public.payroll_bn_periods where id = _period_id for update;
  if v_period.id is null then
    raise exception 'payroll_bn_period_not_found' using errcode = 'P0002';
  end if;
  if v_period.status = 'locked' then
    raise exception 'payroll_bn_period_locked' using errcode = '55006';
  end if;
  if _sha256 is null or _sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'payroll_bn_invalid_sha256' using errcode = '22023';
  end if;
  if _rows is null or jsonb_typeof(_rows) <> 'array' then
    raise exception 'payroll_bn_invalid_rows' using errcode = '22023';
  end if;

  -- Required keys and server-side period range check.
  if exists (
    select 1
    from jsonb_array_elements(_rows) as r(value)
    where nullif(value->>'employee_code', '') is null
       or nullif(value->>'work_date', '') is null
       or (value->>'work_date')::date < v_period.date_from
       or (value->>'work_date')::date > v_period.date_to
  ) then
    raise exception 'payroll_bn_date_out_of_period_or_missing_key' using errcode = '22023';
  end if;

  -- At most one row per employee per day inside the payload.
  if exists (
    select 1
    from (
      select value->>'employee_code' as employee_code,
             (value->>'work_date')::date as work_date
      from jsonb_array_elements(_rows) as r(value)
      group by 1, 2
      having count(*) > 1
    ) duplicates
  ) then
    raise exception 'payroll_bn_duplicate_employee_day' using errcode = '23505';
  end if;

  -- imported_at = clock_timestamp(): taken after the period row lock, so a
  -- later commit always carries a later timestamp (approval stale guard).
  insert into public.payroll_bn_attendance_imports(period_id, file_name, sha256, row_count, imported_by, imported_at)
  values (_period_id, _file_name, _sha256, jsonb_array_length(_rows), v_uid, clock_timestamp())
  on conflict (period_id, sha256) do nothing
  returning id into v_import_id;

  if v_import_id is null then
    select id into v_import_id
    from public.payroll_bn_attendance_imports
    where period_id = _period_id and sha256 = _sha256;
    return query select v_import_id, 0, true;
    return;
  end if;

  -- GPS wins over the machine file. Only a GPS row that cannot beat this
  -- machine row is removed: a blank GPS row, or a row with fewer than two
  -- punches when the incoming machine row has both. A complete GPS row survives
  -- even if the machine file also has that day, and a one-punch GPS row keeps
  -- blocking a partial or blank machine row. Reviews made against a replaced GPS
  -- row are cleared so they cannot filter the machine row out, and the GPS
  -- import's row_count is recomputed.
  with replaced as (
    delete from public.payroll_bn_attendance_rows r
    using public.payroll_bn_attendance_imports i,
          jsonb_array_elements(_rows) as incoming(value)
    where r.import_id = i.id
      and i.source = 'gps'
      and r.period_id = _period_id
      and r.employee_code = incoming.value->>'employee_code'
      and r.work_date = (incoming.value->>'work_date')::date
      and (
        -- Blank GPS: no attendance data at all. The machine row may fill it
        -- only when the incoming machine row itself carries a punch; a blank
        -- machine row must not swap a blank GPS row and reset approval.
        (
          (r.check_in is null and r.check_out is null)
          and (
            nullif(incoming.value->>'check_in', '') is not null
            or nullif(incoming.value->>'check_out', '') is not null
          )
        )
        -- One-punch GPS loses only to a complete machine row.
        or (
          (r.check_in is null or r.check_out is null)
          and nullif(incoming.value->>'check_in', '') is not null
          and nullif(incoming.value->>'check_out', '') is not null
        )
      )
    returning r.import_id, r.employee_code, r.work_date
  ), cleared_reviews as (
    delete from public.payroll_bn_issue_reviews ir
    using replaced
    where ir.period_id = _period_id
      and ir.employee_code = replaced.employee_code
      and ir.work_date = replaced.work_date
  )
  select count(*) into v_replaced_count from replaced;

  update public.payroll_bn_attendance_imports i
     set row_count = (
       select count(*)
       from public.payroll_bn_attendance_rows r
       where r.import_id = i.id
     )
   where i.period_id = _period_id
     and i.source = 'gps'
     and i.row_count <> (
       select count(*)
       from public.payroll_bn_attendance_rows r
       where r.import_id = i.id
     );

  -- A newer machine file wins over an older machine row for the same
  -- employee/day when the incoming row has at least one punch and the punches
  -- actually differ. Identical punches keep the old row and its reviews. Only
  -- machine rows are touched here; GPS rows are handled by the delete above.
  with replaced_machine as (
    delete from public.payroll_bn_attendance_rows r
    using public.payroll_bn_attendance_imports i,
          jsonb_array_elements(_rows) as incoming(value)
    where r.import_id = i.id
      and coalesce(i.source, 'machine') <> 'gps'
      and r.period_id = _period_id
      and r.employee_code = incoming.value->>'employee_code'
      and r.work_date = (incoming.value->>'work_date')::date
      -- A newer machine row replaces an older one only when it is at least as
      -- complete: a complete incoming row always may; a one-punch incoming row
      -- only over an older row that is itself missing a punch.
      and (
        (
          nullif(incoming.value->>'check_in', '') is not null
          and nullif(incoming.value->>'check_out', '') is not null
        )
        or (
          (
            nullif(incoming.value->>'check_in', '') is not null
            or nullif(incoming.value->>'check_out', '') is not null
          )
          and (r.check_in is null or r.check_out is null)
        )
      )
      and (
        r.check_in is distinct from nullif(incoming.value->>'check_in', '')::time
        or r.check_out is distinct from nullif(incoming.value->>'check_out', '')::time
      )
    returning r.import_id, r.employee_code, r.work_date
  ), cleared_machine_reviews as (
    delete from public.payroll_bn_issue_reviews ir
    using replaced_machine
    where ir.period_id = _period_id
      and ir.employee_code = replaced_machine.employee_code
      and ir.work_date = replaced_machine.work_date
  )
  select coalesce(array_agg(distinct replaced_machine.import_id), array[]::uuid[])
  into v_replaced_machine_imports
  from replaced_machine;

  update public.payroll_bn_attendance_imports i
     set row_count = (
       select count(*)
       from public.payroll_bn_attendance_rows r
       where r.import_id = i.id
     )
   where i.id = any(v_replaced_machine_imports);

  insert into public.payroll_bn_attendance_rows(
    import_id, period_id, employee_code, employee_name, work_date,
    check_in, check_out, department, shift, late_minutes, early_minutes
  )
  select
    v_import_id,
    _period_id,
    value->>'employee_code',
    nullif(value->>'employee_name', ''),
    (value->>'work_date')::date,
    nullif(value->>'check_in', '')::time,
    nullif(value->>'check_out', '')::time,
    nullif(value->>'department', ''),
    case when value->>'shift' in ('HC', 'V') then value->>'shift' else null end,
    case
      when nullif(value->>'late_minutes', '') is null then null
      else greatest(0, (value->>'late_minutes')::numeric)::integer
    end,
    case
      when nullif(value->>'early_minutes', '') is null then null
      else greatest(0, (value->>'early_minutes')::numeric)::integer
    end
  from jsonb_array_elements(_rows) as r(value)
  where not exists (
    -- GPS wins, and a blank incoming machine row does not replace an older
    -- machine row: any surviving row for the employee/day skips this insert.
    select 1
    from public.payroll_bn_attendance_rows kept
    where kept.period_id = _period_id
      and kept.employee_code = value->>'employee_code'
      and kept.work_date = (value->>'work_date')::date
  );

  get diagnostics v_inserted = row_count;

  if v_inserted = 0 then
    -- Nothing was stored (GPS-covered days, blank rows, or identical machine
    -- punches): keep no empty import and leave any approval intact.
    delete from public.payroll_bn_attendance_imports
    where id = v_import_id;

    return query select null::uuid, 0, false;
    return;
  end if;

  -- Import history must report the rows this file actually saved (machine rows
  -- skipped because GPS survived are not stored).
  update public.payroll_bn_attendance_imports
     set row_count = v_inserted
   where id = v_import_id;

  -- A new import invalidates any earlier attendance approval.
  update public.payroll_bn_periods
     set attendance_approved_at = null,
         attendance_approved_by = null
   where id = _period_id;

  return query select v_import_id, v_inserted, false;
end;
$$;

comment on function public.payroll_bn_import_attendance(uuid, text, text, jsonb)
  is 'Idempotent Bếp BN attendance import (unique per period + sha256). Server-side period/lock/date checks; a new import clears any attendance approval. Stores Ca/Trễ/Sớm (nullable) without changing R1–R9. GPS wins: a surviving GPS row keeps its punches and a newer machine row with at least one punch replaces an older machine row when the punches differ. A 0-row upload leaves no import and keeps approval.';

revoke all on function public.payroll_bn_import_attendance(uuid, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_import_attendance(uuid, text, text, jsonb)
  to authenticated;

-- ---------------------------------------------------------------------------
-- 2) GPS row builder: whole seconds only (HH:MM:SS) and the GPS-wins
--    already_in_period rule — same signature, return type, SECURITY DEFINER and
--    search_path as the live definition.
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_gps_attendance_rows(
  _period_id uuid,
  _from date,
  _to date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_period public.payroll_bn_periods%rowtype;
  v_from date;
  v_to date;
  v_grace integer := 0;
  v_rows jsonb := '[]'::jsonb;
  v_skipped jsonb := '[]'::jsonb;
begin
  select * into v_period
  from public.payroll_bn_periods
  where id = _period_id;

  if v_period.id is null then
    raise exception 'payroll_bn_period_not_found' using errcode = 'P0002';
  end if;

  if _from is null or _to is null or _from > _to then
    raise exception 'payroll_bn_gps_range_invalid' using errcode = '22023';
  end if;

  if _to < v_period.date_from or _from > v_period.date_to then
    raise exception 'payroll_bn_gps_range_invalid' using errcode = '22023';
  end if;

  v_from := greatest(_from, v_period.date_from);
  -- Today is never pulled: the day is still running, and because existing
  -- employee-days are never overwritten, an early pull would freeze a day
  -- without its check-out for good. Only finished days (up to yesterday,
  -- Vietnam time) are returned.
  v_to := least(_to, v_period.date_to, (now() at time zone 'Asia/Ho_Chi_Minh')::date - 1);
  if v_from > v_to then
    return jsonb_build_object(
      'period_id', _period_id,
      'from', v_from,
      'to', v_to,
      'rows', '[]'::jsonb,
      'skipped_codes', '[]'::jsonb
    );
  end if;

  select coalesce(late_grace_minutes, 0)
  into v_grace
  from public.payroll_bn_shift_settings
  where id;
  v_grace := coalesce(v_grace, 0);

  with event_days as (
    select e.employee_code, e.work_date
    from public.payroll_bn_attendance_events e
    where e.decision = 'accepted'
      and e.work_date between v_from and v_to
    group by e.employee_code, e.work_date
  ), period_emp as (
    select pe.employee_code, pe.employee_name, pe.group_name
    from public.payroll_bn_period_employees pe
    where pe.period_id = _period_id
  ), matched as (
    select ed.employee_code, ed.work_date, pe.employee_name, pe.group_name
    from event_days ed
    join period_emp pe on pe.employee_code = ed.employee_code
  ), base as (
    select
      m.employee_code,
      m.employee_name,
      m.group_name,
      m.work_date,
      (
        select min(e.server_received_at)
        from public.payroll_bn_attendance_events e
        where e.employee_code = m.employee_code
          and e.work_date = m.work_date
          and e.decision = 'accepted'
          and e.event_kind = 'in'
      ) as check_in_at,
      (
        select max(e.server_received_at)
        from public.payroll_bn_attendance_events e
        where e.employee_code = m.employee_code
          and e.work_date = m.work_date
          and e.decision = 'accepted'
          and e.event_kind = 'out'
      ) as check_out_at
    from matched m
  ), times as (
    select
      b.employee_code,
      b.employee_name,
      b.group_name,
      b.work_date,
      case
        when b.check_in_at is null then null
        -- Store/return HH:MM:SS: a GPS timestamp with fractional seconds must
        -- not leak into the attendance row (the engine compares exact times).
        else (date_trunc('second', b.check_in_at at time zone 'Asia/Ho_Chi_Minh'))::time
      end as check_in_time,
      case
        -- Bếp BN has no overnight shifts: an 'out' stamped at or before the
        -- 'in' on the same work date is a mistake, not a 24h shift, so it is
        -- dropped (as in the live builder). No check-in means no check-out.
        when b.check_in_at is not null
         and b.check_out_at is not null
         and b.check_out_at > b.check_in_at
          then (date_trunc('second', b.check_out_at at time zone 'Asia/Ho_Chi_Minh'))::time
        else null
      end as check_out_time
    from base b
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'employee_code', t.employee_code,
        'employee_name', t.employee_name,
        'department', t.group_name,
        'work_date', t.work_date,
        'check_in', t.check_in_time,
        'check_out', t.check_out_time,
        'shift',
          -- Without a published schedule only the machine row knows the shift.
          case
            when sched.start_time is null then machine_row.machine_shift
            else null
          end,
        'late_minutes',
          case
            -- GPS cannot compute late without a schedule: keep the machine
            -- figure instead of silently dropping the deduction.
            when sched.start_time is null then machine_row.machine_late
            when t.check_in_time is null then null
            else
              case
                when greatest(
                  0,
                  floor(extract(epoch from (t.check_in_time - sched.start_time)) / 60)::integer
                ) > v_grace
                  then greatest(
                    0,
                    floor(extract(epoch from (t.check_in_time - sched.start_time)) / 60)::integer
                  )
                else 0
              end
          end,
        'early_minutes',
          case
            when sched.start_time is null then machine_row.machine_early
            else null
          end,
        'scheduled_shift_code', sched.shift_code,
        'scheduled_start',
          case when sched.start_time is null then null else to_char(sched.start_time, 'HH24:MI') end,
        'has_override', exists (
          select 1
          from public.payroll_bn_attendance_day_overrides o
          where o.employee_code = t.employee_code
            and o.work_date = t.work_date
        ),
        'already_in_period', exists (
          select 1
          from public.payroll_bn_attendance_rows r
          join public.payroll_bn_attendance_imports ri
            on ri.id = r.import_id
          where r.period_id = _period_id
            and r.employee_code = t.employee_code
            and r.work_date = t.work_date
            and (
              -- Existing GPS rows are authoritative.
              ri.source = 'gps'
              -- A machine row with any punch is kept against a blank GPS
              -- candidate, and a complete machine row is kept against a
              -- one-punch candidate.
              or (
                (r.check_in is not null or r.check_out is not null)
                and (
                  (t.check_in_time is null and t.check_out_time is null)
                  or (
                    r.check_in is not null
                    and r.check_out is not null
                    and (t.check_in_time is null or t.check_out_time is null)
                  )
                )
              )
            )
        )
      )
      order by t.employee_code, t.work_date
    ),
    '[]'::jsonb
  )
  into v_rows
  from times t
  left join lateral (
    select en.shift_code, st.start_time
    from public.payroll_bn_shift_entries en
    join public.payroll_bn_shift_weeks w on w.week_start = en.week_start
    join public.payroll_bn_shift_types st on st.code = en.shift_code
    where en.employee_code = t.employee_code
      and en.work_date = t.work_date
      and en.state = 'registered'
      and en.shift_code is not null
      and w.status = 'published'
    limit 1
  ) sched on true
  left join lateral (
    -- Machine metadata is carried only when GPS has no published schedule to
    -- compute shift/late/early from. GPS punches themselves are never merged.
    select
      r.shift as machine_shift,
      r.late_minutes as machine_late,
      r.early_minutes as machine_early
    from public.payroll_bn_attendance_rows r
    join public.payroll_bn_attendance_imports ri
      on ri.id = r.import_id
    where r.period_id = _period_id
      and r.employee_code = t.employee_code
      and r.work_date = t.work_date
      and coalesce(ri.source, 'machine') <> 'gps'
    limit 1
  ) machine_row on true;

  select coalesce(jsonb_agg(code order by code), '[]'::jsonb)
  into v_skipped
  from (
    select distinct e.employee_code as code
    from public.payroll_bn_attendance_events e
    where e.decision = 'accepted'
      and e.work_date between v_from and v_to
      and not exists (
        select 1
        from public.payroll_bn_period_employees pe
        where pe.period_id = _period_id
          and pe.employee_code = e.employee_code
      )
  ) skipped;

  return jsonb_build_object(
    'period_id', _period_id,
    'from', v_from,
    'to', v_to,
    'rows', v_rows,
    'skipped_codes', v_skipped
  );
end;
$$;

comment on function public.payroll_bn_gps_attendance_rows(uuid, date, date) is
  'Read-only GPS rows for a period/date range: first accepted in, last accepted out, published-shift late minutes. Times are whole seconds (HH:MM:SS); an overnight pair (check_out <= check_in) is kept. Non-period codes are returned in skipped_codes. already_in_period marks employee-days a GPS row cannot replace (existing GPS, a complete machine row while GPS has fewer than two punches, or any machine punch while GPS is blank).';

revoke all on function public.payroll_bn_gps_attendance_rows(uuid, date, date)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_gps_attendance_rows(uuid, date, date)
  to service_role;

-- ---------------------------------------------------------------------------
-- 3) Internal GPS import (private): the live import body minus the permission
--    check, with the acting user passed in so cron can pass NULL. GPS replaces
--    only replaceable machine rows, never another GPS row.
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_import_gps_rows_internal(
  _period_id uuid,
  _from date,
  _to date,
  _actor uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_period public.payroll_bn_periods%rowtype;
  v_payload jsonb;
  v_rows jsonb;
  v_skipped_codes jsonb;
  v_to_insert jsonb;
  v_from date;
  v_to date;
  v_skipped_existing integer := 0;
  v_canonical text;
  v_sha256 text;
  v_import_id uuid;
  v_existing_id uuid;
  v_inserted integer := 0;
  v_replaced_imports uuid[] := '{}';
begin
  -- Serialize with the machine import and with the automatic sync paths.
  select * into v_period
  from public.payroll_bn_periods
  where id = _period_id
  for update;

  if v_period.id is null then
    raise exception 'payroll_bn_period_not_found' using errcode = 'P0002';
  end if;

  if v_period.status = 'locked' then
    raise exception 'payroll_bn_period_locked' using errcode = '55006';
  end if;

  v_payload := public.payroll_bn_gps_attendance_rows(_period_id, _from, _to);
  v_rows := coalesce(v_payload->'rows', '[]'::jsonb);
  v_skipped_codes := coalesce(v_payload->'skipped_codes', '[]'::jsonb);
  v_from := (v_payload->>'from')::date;
  v_to := (v_payload->>'to')::date;

  select coalesce(
    jsonb_agg(value order by value->>'employee_code', value->>'work_date'),
    '[]'::jsonb
  )
  into v_to_insert
  from jsonb_array_elements(v_rows)
  where not coalesce((value->>'already_in_period')::boolean, false);

  select count(*)
  into v_skipped_existing
  from jsonb_array_elements(v_rows)
  where coalesce((value->>'already_in_period')::boolean, false);

  if jsonb_array_length(v_to_insert) = 0 then
    return jsonb_build_object(
      'import_id', null,
      'inserted_rows', 0,
      'skipped_existing', v_skipped_existing,
      'already_imported', false,
      'skipped_codes', v_skipped_codes
    );
  end if;

  select string_agg(
    coalesce(value->>'employee_code', '') || '|'
      || coalesce(value->>'work_date', '') || '|'
      || coalesce(value->>'check_in', '') || '|'
      || coalesce(value->>'check_out', ''),
    E'\n'
    order by value->>'employee_code', value->>'work_date'
  )
  into v_canonical
  from jsonb_array_elements(v_to_insert);

  v_sha256 := encode(sha256(convert_to(coalesce(v_canonical, ''), 'UTF8')), 'hex');

  -- A re-pull after a machine upload can produce the exact same canonical
  -- payload. Salt the hash with the lock-protected clock so it creates a fresh
  -- import (and can replace machine rows) instead of returning already_imported.
  if exists (
    select 1
    from public.payroll_bn_attendance_imports
    where period_id = _period_id
      and sha256 = v_sha256
  ) then
    v_sha256 := encode(
      sha256(convert_to(coalesce(v_canonical, '') || '|' || clock_timestamp()::text, 'UTF8')),
      'hex'
    );
  end if;

  insert into public.payroll_bn_attendance_imports(
    period_id,
    file_name,
    sha256,
    row_count,
    imported_by,
    source,
    imported_at
  ) values (
    _period_id,
    'GPS ' || to_char(v_from, 'DD/MM') || ' – ' || to_char(v_to, 'DD/MM'),
    v_sha256,
    jsonb_array_length(v_to_insert),
    _actor,
    'gps',
    clock_timestamp()
  )
  on conflict (period_id, sha256) do nothing
  returning id into v_import_id;

  if v_import_id is null then
    select id into v_existing_id
    from public.payroll_bn_attendance_imports
    where period_id = _period_id
      and sha256 = v_sha256;

    return jsonb_build_object(
      'import_id', v_existing_id,
      'inserted_rows', 0,
      'skipped_existing', jsonb_array_length(v_rows),
      'already_imported', true,
      'skipped_codes', v_skipped_codes
    );
  end if;

  -- GPS wins. Delete only replaceable machine rows for the employee-days in
  -- this import: blank rows, one-punch rows facing a GPS row with at least one
  -- punch, and complete rows when GPS has both punches. A machine row with any
  -- punch survives a blank GPS candidate, and a complete machine row survives a
  -- one-punch GPS row (also kept by the builder's already_in_period rule). Rows
  -- whose punches are identical are kept so their issue reviews survive. GPS
  -- rows are never deleted here. Reviews made against a replaced machine row
  -- are cleared so they cannot filter the GPS row out, and the affected machine
  -- imports are recounted. This runs only after a new import row was created,
  -- so a deduped pull never deletes anything.
  with replaced as (
    delete from public.payroll_bn_attendance_rows r
    using jsonb_array_elements(v_to_insert) as g(value),
          public.payroll_bn_attendance_imports ri
    where ri.id = r.import_id
      -- Never delete a GPS row.
      and coalesce(ri.source, 'machine') <> 'gps'
      and r.period_id = _period_id
      and r.employee_code = g.value->>'employee_code'
      and r.work_date = (g.value->>'work_date')::date
      and not (
        -- A machine row with any punch survives a blank GPS candidate, and a
        -- complete machine row survives a one-punch GPS candidate.
        (r.check_in is not null or r.check_out is not null)
        and (
          (
            nullif(g.value->>'check_in', '') is null
            and nullif(g.value->>'check_out', '') is null
          )
          or (
            r.check_in is not null
            and r.check_out is not null
            and (
              nullif(g.value->>'check_in', '') is null
              or nullif(g.value->>'check_out', '') is null
            )
          )
        )
      )
      -- Identical punches change nothing; keep the row and its reviews.
      and (
        r.check_in is distinct from nullif(g.value->>'check_in', '')::time
        or r.check_out is distinct from nullif(g.value->>'check_out', '')::time
      )
    returning r.import_id, r.employee_code, r.work_date
  ), cleared_reviews as (
    delete from public.payroll_bn_issue_reviews ir
    using replaced
    where ir.period_id = _period_id
      and ir.employee_code = replaced.employee_code
      and ir.work_date = replaced.work_date
  )
  select coalesce(array_agg(distinct import_id), array[]::uuid[])
  into v_replaced_imports
  from replaced;

  update public.payroll_bn_attendance_imports i
     set row_count = (
       select count(*)
       from public.payroll_bn_attendance_rows r
       where r.import_id = i.id
     )
   where i.id = any(v_replaced_imports);

  insert into public.payroll_bn_attendance_rows(
    import_id,
    period_id,
    employee_code,
    employee_name,
    work_date,
    check_in,
    check_out,
    department,
    shift,
    late_minutes,
    early_minutes
  )
  select
    v_import_id,
    _period_id,
    value->>'employee_code',
    nullif(value->>'employee_name', ''),
    (value->>'work_date')::date,
    nullif(value->>'check_in', '')::time,
    nullif(value->>'check_out', '')::time,
    nullif(value->>'department', ''),
    case when value->>'shift' in ('HC', 'V') then value->>'shift' else null end,
    case
      when nullif(value->>'late_minutes', '') is null then null
      else greatest(0, (value->>'late_minutes')::numeric)::integer
    end,
    case
      when nullif(value->>'early_minutes', '') is null then null
      else greatest(0, (value->>'early_minutes')::numeric)::integer
    end
  from jsonb_array_elements(v_to_insert)
  on conflict (period_id, employee_code, work_date) do nothing;

  get diagnostics v_inserted = row_count;

  v_skipped_existing := v_skipped_existing + (jsonb_array_length(v_to_insert) - v_inserted);

  if v_inserted = 0 then
    -- Nothing was stored (for example the conflict safety net fired): keep no
    -- empty import and leave any attendance approval intact.
    delete from public.payroll_bn_attendance_imports
    where id = v_import_id;

    return jsonb_build_object(
      'import_id', null,
      'inserted_rows', 0,
      'skipped_existing', v_skipped_existing,
      'already_imported', false,
      'skipped_codes', v_skipped_codes
    );
  end if;

  update public.payroll_bn_attendance_imports
  set row_count = v_inserted
  where id = v_import_id;

  -- Same rule as the machine-file import: a genuinely new import clears the
  -- attendance approval of the period.
  update public.payroll_bn_periods
  set attendance_approved_at = null,
      attendance_approved_by = null
  where id = _period_id;

  return jsonb_build_object(
    'import_id', v_import_id,
    'inserted_rows', v_inserted,
    'skipped_existing', v_skipped_existing,
    'already_imported', false,
    'skipped_codes', v_skipped_codes
  );
end;
$$;

comment on function public.payroll_bn_import_gps_rows_internal(uuid, date, date, uuid) is
  'Private GPS import body: permission checks live in import_payroll_bn_gps_attendance. Actor is recorded on the import row (NULL for the daily cron). GPS wins: replaces only machine rows matched by the builder rule, never GPS rows. A repeated canonical hash is salted so a re-pull still creates an import. A 0-row insert leaves no empty import and does not reset approval.';

revoke all on function public.payroll_bn_import_gps_rows_internal(uuid, date, date, uuid)
  from public, anon, authenticated;
