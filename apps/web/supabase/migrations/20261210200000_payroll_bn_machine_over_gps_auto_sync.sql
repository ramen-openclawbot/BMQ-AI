-- ============================================================================
-- Migration: Bếp BN — máy chấm công thắng GPS + tự lấy GPS ngày đã hết
--
-- The payroll engine (R1–R9) and every existing RPC signature/grant stay
-- untouched. This migration only changes how payroll_bn_attendance_rows is
-- fed and cleaned up:
--
--   * payroll_bn_import_attendance (machine file): before inserting, delete
--     the GPS-sourced rows for the same period/employee/day this file covers,
--     but only when the machine row has both punches. Blank/partial machine
--     rows never erase a complete GPS day. Machine-vs-machine behaviour is
--     unchanged, and the period row is locked to serialize with GPS syncs.
--   * payroll_bn_gps_attendance_rows(...): check_in/check_out are truncated to
--     whole seconds (HH:MM:SS); existing GPS-sourced rows are converted too.
--     Blank machine rows are not treated as already present, so GPS may
--     replace them.
--   * payroll_bn_import_gps_rows_internal(...): private SECURITY DEFINER body
--     of the GPS import (no auth check), reused by the public RPC, the nightly
--     auto-sync and the per-period on-open sync. Locks the period row and
--     replaces blank machine rows.
--   * import_payroll_bn_gps_attendance(...): public manager RPC, same
--     signature and grants, now just checks permission and delegates.
--   * payroll_bn_auto_sync_gps_attendance(): daily cron entry point for
--     unapproved, unlocked periods (only inserts employee-days not present),
--     isolating a failing period from the rest.
--   * payroll_bn_sync_gps_attendance_for_period(...): authenticated RPC used
--     when an editor opens an unapproved, unlocked period.
--   * payroll_bn_set_attendance_approved(uuid, boolean, timestamptz): additive
--     guarded overload; rejects approval when an import newer than the
--     client-loaded marker exists. The original two-argument RPC is unchanged.
--   * pg_cron 'payroll-bn-gps-auto-sync' at 22:10 UTC = 05:10 Asia/Ho_Chi_Minh.
--
-- Approved or locked periods are never touched by the automatic paths.
-- This migration has NOT been applied to production.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) Machine-file import: a machine row wins over a GPS row for the same
--    employee/day. Same signature, guards, return shape and grants as the
--    live definition (20261011100000_payroll_bn_attendance_shift_late.sql).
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

  -- Machine attendance always wins over GPS for the same employee-day, but
  -- only when the machine row is complete (both punches). A blank or partial
  -- machine export row must not erase a complete GPS day. Reviews made against
  -- the replaced GPS row are cleared so they cannot filter the machine row
  -- out, and the GPS import's row_count is recomputed.
  with replaced as (
    delete from public.payroll_bn_attendance_rows r
    using public.payroll_bn_attendance_imports i,
          jsonb_array_elements(_rows) as incoming(value)
    where r.import_id = i.id
      and i.source = 'gps'
      and r.period_id = _period_id
      and r.employee_code = incoming.value->>'employee_code'
      and r.work_date = (incoming.value->>'work_date')::date
      -- The machine row must carry a punch. A complete machine row always
      -- wins; a partial one wins only over a GPS row that is not complete
      -- (never erase a full GPS day with half a machine day).
      and (
        nullif(incoming.value->>'check_in', '') is not null
        or nullif(incoming.value->>'check_out', '') is not null
      )
      and (
        (
          nullif(incoming.value->>'check_in', '') is not null
          and nullif(incoming.value->>'check_out', '') is not null
        )
        or r.check_in is null
        or r.check_out is null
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
  where not (
    -- Blank/partial machine rows never replace a GPS row that survived.
    (
      nullif(value->>'check_in', '') is null
      or nullif(value->>'check_out', '') is null
    )
    and exists (
      select 1
      from public.payroll_bn_attendance_rows kept
      join public.payroll_bn_attendance_imports kept_import
        on kept_import.id = kept.import_id
      where kept.period_id = _period_id
        and kept.employee_code = value->>'employee_code'
        and kept.work_date = (value->>'work_date')::date
        and kept_import.source = 'gps'
    )
  );

  get diagnostics v_inserted = row_count;

  -- Import history must report the rows this file actually saved (blank rows
  -- that were skipped because GPS survived are not stored).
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
  is 'Idempotent Bếp BN attendance import (unique per period + sha256). Server-side period/lock/date checks; a new import clears any attendance approval. Stores Ca/Trễ/Sớm (nullable) without changing R1–R9. A machine row replaces a GPS row for the same employee/day.';

revoke all on function public.payroll_bn_import_attendance(uuid, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_import_attendance(uuid, text, text, jsonb)
  to authenticated;

-- ---------------------------------------------------------------------------
-- 2) GPS row builder: whole seconds only (HH:MM:SS) — same signature, return
--    type, SECURITY DEFINER and search_path as the live definition.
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
        'shift', null,
        'late_minutes',
          case
            when sched.start_time is null or t.check_in_time is null then null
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
        'early_minutes', null,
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
          where r.period_id = _period_id
            and r.employee_code = t.employee_code
            and r.work_date = t.work_date
            and (
              r.check_in is not null
              or r.check_out is not null
              -- A blank GPS row is still a GPS result; keep it and let the
              -- import's hash dedupe handle a repeated pull.
              or exists (
                select 1
                from public.payroll_bn_attendance_imports ri
                where ri.id = r.import_id
                  and ri.source = 'gps'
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
  ) sched on true;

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
  'Read-only GPS rows for a period/date range: first accepted in, last accepted out, published-shift late minutes. Times are whole seconds (HH:MM:SS). Non-period codes are returned in skipped_codes.';

revoke all on function public.payroll_bn_gps_attendance_rows(uuid, date, date)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_gps_attendance_rows(uuid, date, date)
  to service_role;

-- ---------------------------------------------------------------------------
-- 3) One-off data fix: strip fractional seconds from already stored GPS rows.
--    The time value keeps its hour/minute/second; only the fraction is dropped.
--    Approved and locked periods are skipped: automatic paths never modify
--    them (and the locked-row trigger would reject the update anyway).
-- ---------------------------------------------------------------------------
update public.payroll_bn_attendance_rows r
   set check_in = case
         when r.check_in is null then null
         else (date_trunc('second', date '2000-01-01' + r.check_in))::time
       end,
       check_out = case
         when r.check_out is null then null
         else (date_trunc('second', date '2000-01-01' + r.check_out))::time
       end
  from public.payroll_bn_attendance_imports i,
       public.payroll_bn_periods p
 where i.id = r.import_id
   and p.id = r.period_id
   and i.source = 'gps'
   and p.status <> 'locked'
   and p.attendance_approved_at is null
   and (
     (r.check_in is not null
       and r.check_in <> (date_trunc('second', date '2000-01-01' + r.check_in))::time)
     or (r.check_out is not null
       and r.check_out <> (date_trunc('second', date '2000-01-01' + r.check_out))::time)
   );

-- ---------------------------------------------------------------------------
-- 4) Internal GPS import (private): the live import body minus the permission
--    check, with the acting user passed in so cron can pass NULL.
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
  v_replaced_blank_imports uuid[] := '{}';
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

  -- A blank machine row carries no attendance data (for example a machine
  -- export day off imported before GPS). GPS may replace it, so drop it here
  -- and clear any review that was made against it. Blank GPS rows are left to
  -- the existing import hash and are never rewritten by this path. Remember
  -- the machine import for the recount. This runs only after a new import row
  -- was created, so a deduped pull never deletes anything.
  with replaced_blank as (
    delete from public.payroll_bn_attendance_rows r
    using jsonb_array_elements(v_to_insert) as g(value),
          public.payroll_bn_attendance_imports ri
    where ri.id = r.import_id
      and coalesce(ri.source, 'machine') <> 'gps'
      and r.period_id = _period_id
      and r.employee_code = g.value->>'employee_code'
      and r.work_date = (g.value->>'work_date')::date
      and r.check_in is null
      and r.check_out is null
    returning r.import_id, r.employee_code, r.work_date
  ), cleared_reviews as (
    delete from public.payroll_bn_issue_reviews ir
    using replaced_blank
    where ir.period_id = _period_id
      and ir.employee_code = replaced_blank.employee_code
      and ir.work_date = replaced_blank.work_date
  )
  select coalesce(array_agg(distinct import_id), array[]::uuid[])
  into v_replaced_blank_imports
  from replaced_blank;

  update public.payroll_bn_attendance_imports i
     set row_count = (
       select count(*)
       from public.payroll_bn_attendance_rows r
       where r.import_id = i.id
     )
   where i.id = any(v_replaced_blank_imports);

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
    null,
    case
      when nullif(value->>'late_minutes', '') is null then null
      else (value->>'late_minutes')::integer
    end,
    null
  from jsonb_array_elements(v_to_insert)
  on conflict (period_id, employee_code, work_date) do nothing;

  get diagnostics v_inserted = row_count;

  v_skipped_existing := v_skipped_existing + (jsonb_array_length(v_to_insert) - v_inserted);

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
  'Private GPS import body: permission checks live in import_payroll_bn_gps_attendance. Actor is recorded on the import row (NULL for the daily cron). Only inserts employee-days that are not already present.';

revoke all on function public.payroll_bn_import_gps_rows_internal(uuid, date, date, uuid)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5) Public manager RPC: same signature, result and grants; permission check
--    stays here, the body is delegated to the private function.
-- ---------------------------------------------------------------------------
create or replace function public.import_payroll_bn_gps_attendance(
  _period_id uuid,
  _from date,
  _to date
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if not public.payroll_bn_gps_admin_allowed(v_uid) then
    raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501';
  end if;

  return public.payroll_bn_import_gps_rows_internal(_period_id, _from, _to, v_uid);
end;
$$;

comment on function public.import_payroll_bn_gps_attendance(uuid, date, date) is
  'Manager import of GPS attendance into payroll_bn_attendance_imports/rows. Checks payroll edit permission, then delegates to payroll_bn_import_gps_rows_internal. Skips existing employee-days, one gps import per canonical hash, clears attendance approval like a machine import.';

revoke all on function public.import_payroll_bn_gps_attendance(uuid, date, date)
  from public, anon, authenticated;
grant execute on function public.import_payroll_bn_gps_attendance(uuid, date, date)
  to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 6) Daily auto-sync (cron): only unapproved, unlocked periods that have at
--    least one finished day. Existing employee-days are never overwritten, so
--    this only fills missing days. Returns one entry per period considered.
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_auto_sync_gps_attendance()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_yesterday date := (now() at time zone 'Asia/Ho_Chi_Minh')::date - 1;
  v_period public.payroll_bn_periods%rowtype;
  v_result jsonb;
  v_output jsonb := '[]'::jsonb;
begin
  for v_period in
    select *
    from public.payroll_bn_periods
    where status <> 'locked'
      and attendance_approved_at is null
      and date_from <= v_yesterday
    order by date_from, period_code
    for update
  loop
    begin
      -- Re-check under the row lock: an approval/lock that committed after the
      -- cursor opened must stop this period's sync.
      if v_period.status = 'locked' or v_period.attendance_approved_at is not null then
        continue;
      end if;

      v_result := public.payroll_bn_import_gps_rows_internal(
        v_period.id,
        v_period.date_from,
        least(v_period.date_to, v_yesterday),
        null
      );

      v_output := v_output || jsonb_build_array(jsonb_build_object(
        'period_code', v_period.period_code,
        'inserted_rows', coalesce((v_result->>'inserted_rows')::integer, 0)
      ));
    exception when others then
      -- One bad period must not stop the nightly fill for every other period.
      raise warning 'payroll_bn_auto_sync_gps_attendance: period % failed: %',
        v_period.period_code, sqlerrm;
      v_output := v_output || jsonb_build_array(jsonb_build_object(
        'period_code', v_period.period_code,
        'inserted_rows', 0,
        'error', sqlerrm
      ));
    end;
  end loop;

  return v_output;
end;
$$;

comment on function public.payroll_bn_auto_sync_gps_attendance() is
  'Daily cron: fills missing GPS attendance days for every unapproved, unlocked period up to yesterday ICT. Never touches approved or locked periods.';

revoke all on function public.payroll_bn_auto_sync_gps_attendance()
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 7) On-open sync (authenticated): an editor opening an unapproved, unlocked
--    period gets the same fill up to yesterday ICT. Approved/locked periods
--    return a skipped marker and are never modified.
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_sync_gps_attendance_for_period(_period_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_period public.payroll_bn_periods%rowtype;
  v_yesterday date := (now() at time zone 'Asia/Ho_Chi_Minh')::date - 1;
begin
  -- Permission first: an unauthorized caller must not learn whether a period
  -- exists or is approved/locked.
  if not public.payroll_bn_gps_admin_allowed(v_uid) then
    raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501';
  end if;

  -- Lock the period row so an approval/lock cannot commit between this check
  -- and the import below.
  select * into v_period
  from public.payroll_bn_periods
  where id = _period_id
  for update;

  if v_period.id is null then
    raise exception 'payroll_bn_period_not_found' using errcode = 'P0002';
  end if;

  if v_period.attendance_approved_at is not null then
    return jsonb_build_object('skipped', 'approved');
  end if;

  if v_period.status = 'locked' then
    return jsonb_build_object('skipped', 'locked');
  end if;

  -- On the 1st of a month the period has no finished day yet; do not ask the
  -- row builder for an inverted range.
  if v_period.date_from > v_yesterday then
    return jsonb_build_object(
      'import_id', null,
      'inserted_rows', 0,
      'skipped_existing', 0,
      'already_imported', false,
      'skipped_codes', '[]'::jsonb,
      'skipped', 'no_finished_days'
    );
  end if;

  return public.payroll_bn_import_gps_rows_internal(
    _period_id,
    v_period.date_from,
    least(v_period.date_to, v_yesterday),
    v_uid
  );
end;
$$;

comment on function public.payroll_bn_sync_gps_attendance_for_period(uuid) is
  'Authenticated on-open GPS fill for one unapproved, unlocked period up to yesterday ICT. Checks payroll edit permission first, locks the period row, and returns {skipped:approved|locked} without writing for approved/locked periods.';

revoke all on function public.payroll_bn_sync_gps_attendance_for_period(uuid)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_sync_gps_attendance_for_period(uuid)
  to authenticated;

-- ---------------------------------------------------------------------------
-- 7b) Approval guard: the client sends the newest import timestamp it loaded.
--     If a cron/on-open sync added an import since then, approval is rejected
--     so the approver must reload and review the new rows first. The original
--     two-argument RPC keeps its signature and grants; this is an additive
--     overload used by the web client.
-- ---------------------------------------------------------------------------
create or replace function public.payroll_bn_set_attendance_approved(
  _period_id uuid,
  _approved boolean,
  _known_imported_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_period public.payroll_bn_periods%rowtype;
begin
  if not (
    public.has_role(v_uid, 'owner')
    or public.has_module_permission(v_uid, 'payroll', 'edit')
  ) then
    raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501';
  end if;

  -- Lock the period row to serialize with the sync paths and the approval.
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

  if _approved then
    if exists (
      select 1
      from public.payroll_bn_attendance_imports i
      where i.period_id = _period_id
        and (
          _known_imported_at is null
          or i.imported_at > _known_imported_at
        )
    ) then
      raise exception 'payroll_bn_attendance_data_changed' using errcode = '40001';
    end if;

    update public.payroll_bn_periods
       set attendance_approved_at = now(),
           attendance_approved_by = v_uid
     where id = _period_id;
  else
    update public.payroll_bn_periods
       set attendance_approved_at = null,
           attendance_approved_by = null
     where id = _period_id;
  end if;
end;
$$;

comment on function public.payroll_bn_set_attendance_approved(uuid, boolean, timestamptz) is
  'Approve or clear attendance, rejecting approval when an import newer than the client-loaded marker exists. Payroll edit or owner; locked period rejected.';

revoke all on function public.payroll_bn_set_attendance_approved(uuid, boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function public.payroll_bn_set_attendance_approved(uuid, boolean, timestamptz)
  to authenticated;

-- ---------------------------------------------------------------------------
-- 8) pg_cron — 22:10 UTC = 05:10 Asia/Ho_Chi_Minh. Unschedule the same name
--    first so the migration is re-runnable; no-op without pg_cron.
-- ---------------------------------------------------------------------------
do $payroll_bn_gps_auto_sync_cron$
declare
  existing_job_id bigint;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    for existing_job_id in
      select jobid
      from cron.job
      where jobname = 'payroll-bn-gps-auto-sync'
    loop
      perform cron.unschedule(existing_job_id);
    end loop;

    perform cron.schedule(
      'payroll-bn-gps-auto-sync',
      '10 22 * * *',
      $job$select public.payroll_bn_auto_sync_gps_attendance();$job$
    );
  end if;
end;
$payroll_bn_gps_auto_sync_cron$;
