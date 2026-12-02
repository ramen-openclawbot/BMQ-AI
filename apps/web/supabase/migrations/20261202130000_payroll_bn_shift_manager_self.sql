-- ============================================================================
-- Migration: Bếp phó tự xếp ca và tự duyệt cho chính mình (owner 2026-12-02)
--
-- 20261202100000 refused a shift manager acting on their own code. Owner
-- decision: the manager may set their own shift and approve their own fixed day
-- off and change/leave requests. Every other rule is unchanged: group scope,
-- today/past lock of a published week, and no access to late minutes.
-- Redefines only the three manager functions, copied from 20261202100000 with
-- the self-check removed.
-- ============================================================================

create or replace function public.manager_set_payroll_bn_shift_entry(
  p_manager_code text,
  p_employee_code text,
  p_work_date date,
  p_shift_code text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_manager text := btrim(coalesce(p_manager_code, ''));
  v_employee text := btrim(coalesce(p_employee_code, ''));
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_group text;
  v_week date;
  v_week_row public.payroll_bn_shift_weeks%rowtype;
  v_result jsonb;
begin
  v_group := public.payroll_bn_shift_employee_group(v_employee);

  if v_group is null
     or not (v_group = any (public.payroll_bn_shift_manager_groups(v_manager))) then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  v_week := public.payroll_bn_shift_week_start(p_work_date);

  if p_work_date is not null then
    select * into v_week_row
    from public.payroll_bn_shift_weeks
    where week_start = v_week;

    -- Past cells are never back-filled, even in an open week. Today is only
    -- locked once the week is published. Closed dates are never editable.
    if p_work_date < v_today then
      raise exception 'shift_date_locked' using errcode = '42501';
    end if;

    if p_work_date = v_today and v_week_row.status = 'published' then
      raise exception 'shift_date_locked' using errcode = '42501';
    end if;

    if p_work_date = any (coalesce(v_week_row.closed_dates, '{}'::date[])) then
      raise exception 'shift_date_locked' using errcode = '42501';
    end if;
  end if;

  v_result := public.payroll_bn_shift_set_entry_internal(
    v_week,
    v_employee,
    p_work_date,
    p_shift_code,
    'manager',
    null
  );

  -- The entry trigger already keeps the full row history; this extra event
  -- carries the manager employee code (there is no auth.users row for a psp_
  -- session, and updated_by must stay null for manager edits).
  insert into public.payroll_bn_shift_events(
    week_start,
    employee_code,
    work_date,
    action,
    actor_id,
    payload
  ) values (
    v_week,
    v_employee,
    p_work_date,
    'manager_entry_set',
    null,
    jsonb_build_object(
      'manager_code', v_manager,
      'entry', v_result->'entry'
    )
  );

  return v_result;
end;
$$;

create or replace function public.manager_decide_payroll_bn_shift_request(
  p_manager_code text,
  p_request_id uuid,
  p_approve boolean,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_manager text := btrim(coalesce(p_manager_code, ''));
  v_target_employee text;
  v_group text;
begin
  if p_request_id is not null then
    select r.employee_code, public.payroll_bn_shift_employee_group(r.employee_code)
    into v_target_employee, v_group
    from public.payroll_bn_shift_requests r
    where r.id = p_request_id;
  end if;

  if v_group is null
     or not (v_group = any (public.payroll_bn_shift_manager_groups(v_manager))) then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  return public.payroll_bn_shift_decide_request_internal(
    p_request_id,
    p_approve,
    p_note,
    null,
    true
  );
end;
$$;

create or replace function public.manager_decide_payroll_bn_day_off(
  p_manager_code text,
  p_employee_code text,
  p_approve boolean,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_manager text := btrim(coalesce(p_manager_code, ''));
  v_employee text := btrim(coalesce(p_employee_code, ''));
  v_approve boolean := coalesce(p_approve, false);
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_group text;
  v_row public.payroll_bn_employee_day_off%rowtype;
  v_week record;
  v_target_date date;
  v_existing public.payroll_bn_shift_entries%rowtype;
  v_max integer := 2;
  v_taken integer := 0;
  v_updated integer := 0;
  v_created integer := 0;
  v_removed integer := 0;
  v_skipped_pending integer := 0;
  v_skipped_waitlist integer := 0;
  v_row_count integer := 0;
begin
  v_group := public.payroll_bn_shift_employee_group(v_employee);

  if v_group is null
     or not (v_group = any (public.payroll_bn_shift_manager_groups(v_manager))) then
    raise exception 'payroll_shift_forbidden' using errcode = '42501';
  end if;

  if v_note is not null and length(v_note) > 500 then
    raise exception 'day_off_note_too_long' using errcode = '22023';
  end if;

  select * into v_row
  from public.payroll_bn_employee_day_off
  where employee_code = v_employee
  for update;

  if v_row.employee_code is null then
    raise exception 'day_off_not_found' using errcode = 'P0002';
  end if;

  if v_row.state = 'pending' then
    if v_approve then
      -- Same group/day lock as submit_payroll_bn_day_off: approval re-checks
      -- the max and writes under the same serialisation.
      perform pg_advisory_xact_lock(
        hashtextextended(
          'payroll_bn_day_off:' || coalesce(v_group, '') || ':' || v_row.iso_dow::text,
          0
        )
      );

      select coalesce(s.max_off_per_day, 2)
      into v_max
      from public.payroll_bn_shift_settings s
      where s.id;

      select count(distinct o.employee_code)
      into v_taken
      from public.payroll_bn_employee_day_off o
      where o.iso_dow = v_row.iso_dow
        and o.state in ('pending', 'approved')
        and o.employee_code <> v_employee
        and public.payroll_bn_shift_employee_group(o.employee_code) = v_group;

      if v_taken >= coalesce(v_max, 2) then
        raise exception 'day_off_full' using errcode = '22023';
      end if;

      update public.payroll_bn_employee_day_off
      set state = 'approved',
          decided_by_code = v_manager,
          decided_at = now(),
          decision_note = v_note
      where employee_code = v_employee
      returning * into v_row;

      -- Only OPEN weeks are touched: a published week is never rewritten by a
      -- fixed day-off approval. Inside open weeks, waitlist cells and cells
      -- with a pending change/leave request are left alone.
      for v_week in
        select w.week_start
        from public.payroll_bn_shift_weeks w
        where w.status = 'open'
        order by w.week_start
      loop
        v_target_date := v_week.week_start + (v_row.iso_dow - 1);

        if v_target_date <= v_today or v_target_date > v_week.week_start + 6 then
          continue;
        end if;

        if exists (
          select 1
          from public.payroll_bn_shift_requests r
          where r.employee_code = v_employee
            and r.work_date = v_target_date
            and r.state = 'pending'
        ) then
          v_skipped_pending := v_skipped_pending + 1;
          continue;
        end if;

        select * into v_existing
        from public.payroll_bn_shift_entries
        where employee_code = v_employee
          and work_date = v_target_date;

        if v_existing.id is not null and v_existing.state = 'waitlist' then
          v_skipped_waitlist := v_skipped_waitlist + 1;
          continue;
        end if;

        update public.payroll_bn_shift_entries en
        set shift_code = null,
            state = 'registered',
            source = 'manager',
            previous_shift_code = en.shift_code,
            updated_by = null,
            day_off_created = false,
            day_off_touched = true
        where en.employee_code = v_employee
          and en.work_date = v_target_date
          and en.source in ('employee', 'carried');

        get diagnostics v_row_count = row_count;
        v_updated := v_updated + v_row_count;

        select * into v_existing
        from public.payroll_bn_shift_entries
        where employee_code = v_employee
          and work_date = v_target_date;

        if v_existing.id is null then
          insert into public.payroll_bn_shift_entries(
            week_start,
            employee_code,
            work_date,
            shift_code,
            state,
            source,
            previous_shift_code,
            updated_by,
            day_off_created
          ) values (
            v_week.week_start,
            v_employee,
            v_target_date,
            null,
            'registered',
            'manager',
            null,
            null,
            true
          )
          on conflict (employee_code, work_date) do nothing;

          get diagnostics v_row_count = row_count;
          v_created := v_created + v_row_count;
        end if;
      end loop;
    else
      update public.payroll_bn_employee_day_off
      set state = 'rejected',
          decided_by_code = v_manager,
          decided_at = now(),
          decision_note = v_note
      where employee_code = v_employee
      returning * into v_row;
    end if;
  elsif v_row.state = 'approved' and not v_approve then
    -- Revoking a previously approved choice: restore the employee cells that
    -- approval turned into off, and delete only the cells approval created.
    for v_week in
      select w.week_start
      from public.payroll_bn_shift_weeks w
      where w.status = 'open'
      order by w.week_start
    loop
      v_target_date := v_week.week_start + (v_row.iso_dow - 1);

      if v_target_date <= v_today or v_target_date > v_week.week_start + 6 then
        continue;
      end if;

      update public.payroll_bn_shift_entries en
      set shift_code = en.previous_shift_code,
          previous_shift_code = null,
          state = 'registered',
          source = 'employee',
          updated_by = null,
          day_off_created = false,
          day_off_touched = false
      where en.employee_code = v_employee
        and en.work_date = v_target_date
        and en.source = 'manager'
        and en.shift_code is null
        and en.day_off_touched = true;

      get diagnostics v_row_count = row_count;
      v_updated := v_updated + v_row_count;

      delete from public.payroll_bn_shift_entries en
      where en.employee_code = v_employee
        and en.work_date = v_target_date
        and en.source = 'manager'
        and en.shift_code is null
        and en.day_off_created = true;

      get diagnostics v_row_count = row_count;
      v_removed := v_removed + v_row_count;
    end loop;

    update public.payroll_bn_employee_day_off
    set state = 'rejected',
        decided_by_code = v_manager,
        decided_at = now(),
        decision_note = v_note
    where employee_code = v_employee
    returning * into v_row;
  else
    raise exception 'day_off_not_pending' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'day_off', to_jsonb(v_row),
    'cells_updated', v_updated,
    'cells_created', v_created,
    'cells_removed', v_removed,
    'cells_skipped_pending', v_skipped_pending,
    'cells_skipped_waitlist', v_skipped_waitlist
  );
end;
$$;
