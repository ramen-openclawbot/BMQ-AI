-- Rollback-only smoke for 20261202100000_payroll_bn_shift_manager.sql.
--
-- Maestro only: the Harness never runs this file against a live database.
-- Run from apps/web after the migration is reviewed/applied:
--   psql -v ON_ERROR_STOP=1 -f scripts/smoke_payroll_bn_shift_manager.sql
--
-- Pure SQL: one transaction wraps one DO block. It sets service_role JWT
-- claims, seeds throwaway periods/employees/managers/shift types (all codes
-- prefixed TASK_MGR, groups TASK_MGR_GROUP_A / TASK_MGR_GROUP_B) and asserts:
--   * an employee submits a fixed day off and a full group weekday is blocked;
--   * a manager outside the target group is forbidden;
--   * a non-manager is forbidden;
--   * copy week never overwrites an existing cell;
--   * a manager cannot set today's cell on a published week;
--   * approving a day off fills only future empty/employee cells;
--   * coverage counts separately inside each employee group.
-- A final rollback leaves no fixture and restores the group check constraint.

begin;

do $$
declare
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_current_week date := public.payroll_bn_shift_week_start(v_today);
  v_prev_week date := v_current_week + 7;
  v_copy_week date := v_current_week + 14;
  v_future_week date := v_current_week + 21;
  v_future_week2 date := v_current_week + 28;
  v_future_week3 date := v_current_week + 35;
  v_period_id uuid;
  v_result jsonb;
  v_board jsonb;
  v_coverage jsonb;
  v_day date;
  v_entry public.payroll_bn_shift_entries%rowtype;
  v_day_off public.payroll_bn_employee_day_off%rowtype;
begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);

  -- -----------------------------------------------------------------------
  -- Throwaway configuration. The TASK groups are not in the production group
  -- check; the constraint is restored by the final rollback.
  -- -----------------------------------------------------------------------
  alter table public.payroll_bn_period_employees
    drop constraint if exists payroll_bn_period_employees_group_check;

  insert into public.payroll_bn_shift_types(
    code, label, start_time, end_time, sort, active, group_names
  ) values
    ('TASK_MGR_SA', 'Task ca A', '08:00', '12:00', 1, true, array['TASK_MGR_GROUP_A']::text[]),
    ('TASK_MGR_SB', 'Task ca B', '09:00', '13:00', 2, true, array['TASK_MGR_GROUP_B']::text[]),
    ('TASK_MGR_SH', 'Task ca chung', '10:00', '14:00', 3, true, null)
  on conflict (code) do update
  set label = excluded.label,
      start_time = excluded.start_time,
      end_time = excluded.end_time,
      sort = excluded.sort,
      active = true,
      group_names = excluded.group_names;

  delete from public.payroll_bn_shift_quotas
  where shift_code in ('TASK_MGR_SA', 'TASK_MGR_SB', 'TASK_MGR_SH');

  insert into public.payroll_bn_shift_quotas(shift_code, iso_dow, needed, quota_group)
  values
    ('TASK_MGR_SA', null, 5, null),
    ('TASK_MGR_SB', null, 5, null),
    ('TASK_MGR_SH', null, 5, null);

  v_result := public.upsert_payroll_bn_shift_config(jsonb_build_object(
    'settings', jsonb_build_object(
      'eligible_groups', jsonb_build_array('TASK_MGR_GROUP_A', 'TASK_MGR_GROUP_B'),
      'open_iso_dow', 1,
      'deadline_iso_dow', 7,
      'deadline_time', '23:59',
      'max_off_per_day', 1,
      'min_staff_per_day', 999,
      'min_off_days_per_week', 1,
      'late_grace_minutes', 5
    )
  ));

  -- A far-future latest period makes these employees the eligible roster.
  insert into public.payroll_bn_periods(
    period_code, period_name, date_from, date_to, default_standard_days
  ) values (
    'TASK-SHIFT-MGR-SMOKE',
    'Task shift manager smoke',
    v_current_week + 3650,
    v_current_week + 3680,
    26
  ) returning id into v_period_id;

  insert into public.payroll_bn_period_employees(
    period_id, employee_code, employee_name, group_name, employment_type, end_date
  ) values
    (v_period_id, 'TASK_MGR_E1', 'Task Manager E1', 'TASK_MGR_GROUP_A', 'official', null),
    (v_period_id, 'TASK_MGR_E2', 'Task Manager E2', 'TASK_MGR_GROUP_A', 'official', null),
    (v_period_id, 'TASK_MGR_E3', 'Task Manager E3', 'TASK_MGR_GROUP_B', 'official', null),
    (v_period_id, 'TASK_MGR_E4', 'Task Manager E4', 'TASK_MGR_GROUP_A', 'official', null);

  -- Manager rows: one manager for group A, one outside group A, no non-manager.
  insert into public.payroll_bn_shift_managers(employee_code, group_names, active)
  values
    ('TASK_MGR_AN', array['TASK_MGR_GROUP_A']::text[], true),
    ('TASK_MGR_BOTH', array['TASK_MGR_GROUP_A', 'TASK_MGR_GROUP_B']::text[], true),
    ('TASK_MGR_OUT', array['TASK_MGR_GROUP_B']::text[], true)
  on conflict (employee_code) do update
  set group_names = excluded.group_names,
      active = true;

  -- -----------------------------------------------------------------------
  -- Week rows are always inserted first, using week_start(date).
  -- -----------------------------------------------------------------------
  insert into public.payroll_bn_shift_weeks(week_start, status, published_at)
  values
    (v_current_week, 'published', now()),
    (v_prev_week, 'open', null),
    (v_copy_week, 'open', null),
    (v_future_week, 'open', null),
    (v_future_week2, 'open', null),
    (v_future_week3, 'open', null)
  on conflict (week_start) do update
  set status = excluded.status,
      published_at = excluded.published_at;

  -- -----------------------------------------------------------------------
  -- Copy week: previous week has two days; the copy week already has one cell.
  -- -----------------------------------------------------------------------
  insert into public.payroll_bn_shift_entries(
    week_start, employee_code, work_date, shift_code, state, source
  ) values
    (v_prev_week, 'TASK_MGR_E1', v_prev_week + 0, 'TASK_MGR_SA', 'registered', 'employee'),
    (v_prev_week, 'TASK_MGR_E1', v_prev_week + 1, 'TASK_MGR_SA', 'registered', 'employee'),
    (v_copy_week, 'TASK_MGR_E1', v_copy_week + 0, 'TASK_MGR_SH', 'registered', 'employee');

  -- -----------------------------------------------------------------------
  -- Day off: E2 already approved on iso 3, so E4 must be blocked as full.
  -- E1 successfully submits iso 2.
  -- -----------------------------------------------------------------------
  insert into public.payroll_bn_employee_day_off(
    employee_code, iso_dow, state, submitted_at, decided_by_code, decided_at
  ) values (
    'TASK_MGR_E2', 3, 'approved', now(), 'TASK_MGR_AN', now()
  );

  v_result := public.submit_payroll_bn_day_off('TASK_MGR_E1', 2);
  if (v_result->'day_off'->>'state') is distinct from 'pending' then
    raise exception 'day_off_not_pending: %', v_result;
  end if;

  begin
    perform public.submit_payroll_bn_day_off('TASK_MGR_E4', 3);
    raise exception 'day_off_full_not_blocked';
  exception when sqlstate '22023' then
    if sqlerrm not like '%day_off_full%' then
      raise exception 'day_off_full_wrong_error: %', sqlerrm;
    end if;
  end;

  begin
    perform public.submit_payroll_bn_day_off('TASK_MGR_E1', 4);
    raise exception 'day_off_already_set_not_blocked';
  exception when sqlstate '22023' then
    if sqlerrm not like '%day_off_already_set%' then
      raise exception 'day_off_already_set_wrong_error: %', sqlerrm;
    end if;
  end;

  -- -----------------------------------------------------------------------
  -- Copy week: never overwrites an existing cell, fills only missing cells.
  -- -----------------------------------------------------------------------
  v_result := public.manager_copy_payroll_bn_shift_week(
    'TASK_MGR_AN',
    v_copy_week,
    'TASK_MGR_GROUP_A'
  );

  if (v_result->>'cells_added')::integer < 1 then
    raise exception 'copy_week_added_nothing: %', v_result;
  end if;

  select * into v_entry
  from public.payroll_bn_shift_entries
  where employee_code = 'TASK_MGR_E1'
    and work_date = v_copy_week + 0;
  if v_entry.shift_code is distinct from 'TASK_MGR_SH' then
    raise exception 'copy_week_overwrote_existing: %', v_entry;
  end if;

  select * into v_entry
  from public.payroll_bn_shift_entries
  where employee_code = 'TASK_MGR_E1'
    and work_date = v_copy_week + 1;
  if v_entry.shift_code is distinct from 'TASK_MGR_SA' then
    raise exception 'copy_week_missing_previous: %', v_entry;
  end if;

  -- -----------------------------------------------------------------------
  -- Manager outside the target group and a non-manager are both forbidden.
  -- -----------------------------------------------------------------------
  begin
    perform public.get_payroll_bn_shift_manager_board(
      'TASK_MGR_OUT',
      v_copy_week,
      'TASK_MGR_GROUP_A'
    );
    raise exception 'manager_outside_group_not_blocked';
  exception when sqlstate '42501' then
    if sqlerrm not like '%payroll_shift_forbidden%' then
      raise exception 'manager_outside_wrong_error: %', sqlerrm;
    end if;
  end;

  begin
    perform public.get_payroll_bn_shift_manager_board(
      'TASK_NON_MANAGER',
      v_copy_week,
      'TASK_MGR_GROUP_A'
    );
    raise exception 'non_manager_not_blocked';
  exception when sqlstate '42501' then
    if sqlerrm not like '%payroll_shift_forbidden%' then
      raise exception 'non_manager_wrong_error: %', sqlerrm;
    end if;
  end;

  v_board := public.get_payroll_bn_shift_manager_board(
    'TASK_MGR_AN',
    v_copy_week,
    'TASK_MGR_GROUP_A'
  );
  if v_board->>'group_name' is distinct from 'TASK_MGR_GROUP_A' then
    raise exception 'manager_board_group_missing: %', v_board;
  end if;
  if jsonb_array_length(coalesce(v_board->'employees', '[]'::jsonb)) < 1 then
    raise exception 'manager_board_employees_empty: %', v_board;
  end if;

  -- -----------------------------------------------------------------------
  -- A published week's today cell is locked for the manager.
  -- -----------------------------------------------------------------------
  begin
    perform public.manager_set_payroll_bn_shift_entry(
      'TASK_MGR_AN',
      'TASK_MGR_E1',
      v_today,
      'TASK_MGR_SA'
    );
    raise exception 'today_published_not_blocked';
  exception when sqlstate '42501' then
    if sqlerrm not like '%shift_date_locked%' then
      raise exception 'today_published_wrong_error: %', sqlerrm;
    end if;
  end;

  -- -----------------------------------------------------------------------
  -- Approving E1's iso 2 day off fills only future empty/employee cells.
  -- -----------------------------------------------------------------------
  insert into public.payroll_bn_shift_entries(
    week_start, employee_code, work_date, shift_code, state, source
  ) values
    (v_future_week, 'TASK_MGR_E1', v_future_week + 1, 'TASK_MGR_SA', 'registered', 'employee'),
    (v_future_week2, 'TASK_MGR_E1', v_future_week2 + 1, 'TASK_MGR_SH', 'registered', 'manager');

  v_result := public.manager_decide_payroll_bn_day_off(
    'TASK_MGR_AN',
    'TASK_MGR_E1',
    true,
    'Duyệt nghỉ cố định'
  );
  if (v_result->'day_off'->>'state') is distinct from 'approved' then
    raise exception 'day_off_not_approved: %', v_result;
  end if;

  select * into v_entry
  from public.payroll_bn_shift_entries
  where employee_code = 'TASK_MGR_E1'
    and work_date = v_future_week + 1;
  if v_entry.shift_code is not null or v_entry.source is distinct from 'manager' then
    raise exception 'employee_future_cell_not_off: %', v_entry;
  end if;

  select * into v_entry
  from public.payroll_bn_shift_entries
  where employee_code = 'TASK_MGR_E1'
    and work_date = v_future_week2 + 1;
  if v_entry.shift_code is distinct from 'TASK_MGR_SH' then
    raise exception 'manager_future_cell_overwritten: %', v_entry;
  end if;

  select * into v_entry
  from public.payroll_bn_shift_entries
  where employee_code = 'TASK_MGR_E1'
    and work_date = v_future_week3 + 1;
  if v_entry.employee_code is null or v_entry.shift_code is not null then
    raise exception 'empty_future_cell_not_filled_off: %', v_entry;
  end if;

  -- A carried cell from copy-week is also turned into the approved day off.
  select * into v_entry
  from public.payroll_bn_shift_entries
  where employee_code = 'TASK_MGR_E1'
    and work_date = v_copy_week + 1;
  if v_entry.shift_code is not null or v_entry.source is distinct from 'manager' then
    raise exception 'carried_cell_not_off: %', v_entry;
  end if;

  -- -----------------------------------------------------------------------
  -- Coverage counts separately inside each group.
  -- -----------------------------------------------------------------------
  insert into public.payroll_bn_shift_entries(
    week_start, employee_code, work_date, shift_code, state, source
  ) values
    (v_copy_week, 'TASK_MGR_E1', v_copy_week + 3, 'TASK_MGR_SH', 'registered', 'employee'),
    (v_copy_week, 'TASK_MGR_E3', v_copy_week + 3, 'TASK_MGR_SH', 'registered', 'employee')
  on conflict (employee_code, work_date) do update
  set shift_code = excluded.shift_code,
      state = excluded.state,
      source = excluded.source;

  v_coverage := public.payroll_bn_shift_coverage(v_copy_week);

  if not exists (
    select 1
    from jsonb_array_elements(v_coverage->'dates') d
    where d->>'work_date' = (v_copy_week + 3)::text
      and d->>'group_name' = 'TASK_MGR_GROUP_A'
      and exists (
        select 1
        from jsonb_array_elements(d->'shifts') s
        where s->>'code' = 'TASK_MGR_SH'
          and (s->>'registered')::integer = 1
      )
  ) then
    raise exception 'group_a_coverage_wrong: %', v_coverage;
  end if;

  if not exists (
    select 1
    from jsonb_array_elements(v_coverage->'dates') d
    where d->>'work_date' = (v_copy_week + 3)::text
      and d->>'group_name' = 'TASK_MGR_GROUP_B'
      and exists (
        select 1
        from jsonb_array_elements(d->'shifts') s
        where s->>'code' = 'TASK_MGR_SH'
          and (s->>'registered')::integer = 1
      )
  ) then
    raise exception 'group_b_coverage_wrong: %', v_coverage;
  end if;

  -- A group-restricted shift must not appear in the other group's coverage.
  if exists (
    select 1
    from jsonb_array_elements(v_coverage->'dates') d
    cross join lateral jsonb_array_elements(d->'shifts') s
    where d->>'group_name' = 'TASK_MGR_GROUP_B'
      and s->>'code' = 'TASK_MGR_SA'
  ) then
    raise exception 'group_restricted_shift_leaked: %', v_coverage;
  end if;

  -- Rejecting an approved choice restores employee cells and removes only the
  -- cells the approval created.
  v_result := public.manager_decide_payroll_bn_day_off(
    'TASK_MGR_AN',
    'TASK_MGR_E1',
    false,
    'Rút duyệt nghỉ'
  );
  if (v_result->'day_off'->>'state') is distinct from 'rejected' then
    raise exception 'day_off_revoke_not_rejected: %', v_result;
  end if;

  select * into v_entry
  from public.payroll_bn_shift_entries
  where employee_code = 'TASK_MGR_E1'
    and work_date = v_future_week + 1;
  if v_entry.shift_code is distinct from 'TASK_MGR_SA'
     or v_entry.source is distinct from 'employee' then
    raise exception 'approved_off_cell_not_restored: %', v_entry;
  end if;

  select * into v_entry
  from public.payroll_bn_shift_entries
  where employee_code = 'TASK_MGR_E1'
    and work_date = v_copy_week + 1;
  if v_entry.shift_code is distinct from 'TASK_MGR_SA' then
    raise exception 'carried_cell_not_restored_on_revoke: %', v_entry;
  end if;

  select * into v_entry
  from public.payroll_bn_shift_entries
  where employee_code = 'TASK_MGR_E1'
    and work_date = v_future_week2 + 1;
  if v_entry.shift_code is distinct from 'TASK_MGR_SH' then
    raise exception 'manager_cell_changed_on_revoke: %', v_entry;
  end if;

  if exists (
    select 1
    from public.payroll_bn_shift_entries
    where employee_code = 'TASK_MGR_E1'
      and work_date = v_future_week3 + 1
  ) then
    raise exception 'approval_created_cell_not_removed';
  end if;

  -- A rejected choice can no longer be approved directly.
  begin
    perform public.manager_decide_payroll_bn_day_off(
      'TASK_MGR_AN',
      'TASK_MGR_E1',
      true,
      'Duyệt lại'
    );
    raise exception 'decided_day_off_not_blocked';
  exception when sqlstate '22023' then
    if sqlerrm not like '%day_off_not_pending%' then
      raise exception 'decided_day_off_wrong_error: %', sqlerrm;
    end if;
  end;

  -- Day-off audit is append-only and was written.
  if not exists (
    select 1
    from public.payroll_bn_shift_events
    where employee_code = 'TASK_MGR_E1'
      and action like 'day_off_%'
  ) then
    raise exception 'day_off_not_audited';
  end if;

  raise notice 'SHIFT_MANAGER_SMOKE_PASS';
end;
$$;

rollback;
