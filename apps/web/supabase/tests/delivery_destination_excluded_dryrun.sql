-- ============================================================================
-- Rollback-only dry run for delivery-excluded destinations ("Không giao hàng").
--
-- This file is body-only (no begin/commit/rollback); the verify script wraps it
-- in one transaction that is always rolled back. The wrapper MUST concatenate
-- the delivery_tasks migration, the driver_note migration, the standing/extra
-- stops migration, 20261203090000_delivery_search_unaccent.sql and
-- 20261204150000_delivery_destination_excluded.sql before this body.
--
-- It seeds two throwaway customers, one delivery employee, one dealer order per
-- customer on today's Vietnam date, an already-cancelled point for tomorrow, a
-- future one-off stop, a completed order that still matches its task, and a
-- completed order that was cancelled after completion. No real delivery row is
-- left behind.
-- ============================================================================

create temporary table if not exists _delivery_excluded_dryrun (
  customer_a uuid,
  customer_b uuid,
  today_date date,
  tomorrow_date date,
  other_date date,
  cancel_date date,
  future_date date,
  employee_code text,
  order_a uuid,
  order_b uuid,
  completed_task_id uuid,
  cancelled_completed_task_id uuid,
  future_extra_id uuid
) on commit drop;
truncate table _delivery_excluded_dryrun;

-- ---------------------------------------------------------------------------
-- 1) Seed throwaway customers/driver, today's dealer orders, a future one-off
--    stop and the two completed points used by the audit checks
-- ---------------------------------------------------------------------------
do $$
declare
  v_owner uuid;
  v_period_id uuid;
  v_suffix text := substr(md5(clock_timestamp()::text), 1, 8);
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_tomorrow date := (now() at time zone 'Asia/Ho_Chi_Minh')::date + 1;
  v_other date := (now() at time zone 'Asia/Ho_Chi_Minh')::date - 7;
  v_cancel date := (now() at time zone 'Asia/Ho_Chi_Minh')::date - 10;
  v_future date := (now() at time zone 'Asia/Ho_Chi_Minh')::date + 3;
  v_emp text := 'DRYRUN_EXCLUDE_' || v_suffix;
  v_cust_a uuid;
  v_cust_b uuid;
  v_sku_id uuid;
  v_sku_code text;
  v_sku_name text;
  v_sku_unit text;
  v_order_a uuid;
  v_order_b uuid;
  v_old_order_id uuid;
  v_cancel_order_id uuid;
  v_task_a public.delivery_tasks%rowtype;
  v_task_b public.delivery_tasks%rowtype;
  v_completed_id uuid;
  v_cancelled_completed_id uuid;
  v_extra jsonb;
  v_extra_id uuid;
begin
  select ur.user_id
  into v_owner
  from public.user_roles ur
  where ur.role = 'owner'
  order by ur.user_id
  limit 1;

  if v_owner is null then
    raise exception 'CHECK FAIL: no owner user_roles row';
  end if;

  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', v_owner, 'role', 'authenticated')::text,
    true
  );

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN EXCLUDE A ' || v_suffix, 'Dry run excluded address A', 'b2b', true)
  returning id into v_cust_a;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN EXCLUDE B ' || v_suffix, 'Dry run excluded address B', 'b2b', true)
  returning id into v_cust_b;

  select p.id
  into v_period_id
  from public.payroll_bn_periods p
  where p.status = 'draft'
  order by p.date_from desc
  limit 1;

  if v_period_id is null then
    insert into public.payroll_bn_periods(
      period_code, period_name, date_from, date_to, status
    ) values (
      'DRYRUN-EXCLUDE-' || v_suffix,
      'Dry run delivery exclude period',
      date_trunc('month', v_today)::date,
      (date_trunc('month', v_today) + interval '1 month - 1 day')::date,
      'draft'
    )
    returning id into v_period_id;
  end if;

  insert into public.payroll_bn_period_employees(
    period_id, employee_code, employee_name, group_name, employment_type,
    monthly_salary, delivery_unit_base
  ) values (
    v_period_id, v_emp, 'Dry Run Exclude Delivery', 'Giao hàng', 'delivery',
    2000000, 0.5
  )
  on conflict (period_id, employee_code) do nothing;

  if not public.payroll_bn_is_delivery_employee(v_emp) then
    raise exception 'CHECK FAIL: seeded dry-run employee is not a delivery employee';
  end if;

  select s.id, s.sku_code, s.product_name, s.unit
  into v_sku_id, v_sku_code, v_sku_name, v_sku_unit
  from public.product_skus s
  order by s.sku_code
  limit 1;

  if v_sku_id is null then
    raise exception 'CHECK FAIL: no product_skus row to seed a dealer order';
  end if;

  insert into public.dealer_orders(
    order_number, customer_id, status, requested_delivery_date, is_test, delivery_note
  ) values (
    'DRYRUN-EXCLUDE-A-' || v_suffix,
    v_cust_a,
    'submitted',
    v_today,
    false,
    'dryrun excluded order A'
  )
  returning id into v_order_a;

  insert into public.dealer_order_items(
    order_id, sku_id, sku_code, product_name, unit, quantity,
    unit_price_vnd, line_total_vnd
  ) values (
    v_order_a, v_sku_id, v_sku_code, v_sku_name, coalesce(v_sku_unit, 'kg'), 2,
    0, 0
  );

  insert into public.dealer_orders(
    order_number, customer_id, status, requested_delivery_date, is_test, delivery_note
  ) values (
    'DRYRUN-EXCLUDE-B-' || v_suffix,
    v_cust_b,
    'submitted',
    v_today,
    false,
    'dryrun excluded order B'
  )
  returning id into v_order_b;

  insert into public.dealer_order_items(
    order_id, sku_id, sku_code, product_name, unit, quantity,
    unit_price_vnd, line_total_vnd
  ) values (
    v_order_b, v_sku_id, v_sku_code, v_sku_name, coalesce(v_sku_unit, 'kg'), 2,
    0, 0
  );

  perform public.generate_delivery_tasks(v_today);

  select * into v_task_a
  from public.delivery_tasks
  where delivery_date = v_today
    and destination_customer_id = v_cust_a;

  select * into v_task_b
  from public.delivery_tasks
  where delivery_date = v_today
    and destination_customer_id = v_cust_b;

  if v_task_a.id is null or v_task_a.status <> 'pending' then
    raise exception 'CHECK FAIL: dealer order for A was not generated pending';
  end if;
  if v_task_b.id is null or v_task_b.status <> 'pending' then
    raise exception 'CHECK FAIL: dealer order for B was not generated pending';
  end if;

  -- A task for tomorrow that was cancelled before marking: it must not be
  -- counted by set_delivery_destination_excluded (only this call's pending
  -- tasks are counted).
  insert into public.delivery_tasks(
    delivery_date, destination_customer_id, destination_name, address,
    employee_code, units, sort_order, status, order_ids, quantity, items,
    dealer_note, generated_at
  ) values (
    v_tomorrow, v_cust_a, 'DRYRUN EXCLUDE A ' || v_suffix, 'Dry run excluded address A',
    v_emp, 1, 0, 'cancelled', '{}'::uuid[], 0, '[]'::jsonb,
    'cancelled before marking', now()
  );

  -- A manually generated point on a later date must also disappear on marking
  -- (not only today/tomorrow/reopened rows).
  insert into public.delivery_tasks(
    delivery_date, destination_customer_id, destination_name, address,
    employee_code, units, sort_order, status, order_ids, quantity, items,
    dealer_note, generated_at
  ) values (
    v_tomorrow + 3, v_cust_a, 'DRYRUN EXCLUDE A ' || v_suffix, 'Dry run excluded address A',
    v_emp, 1, 0, 'pending', '{}'::uuid[], 0, '[]'::jsonb,
    'manual future point', now()
  );

  -- A one-off stop stored before the exclusion must be cancelled by marking.
  v_extra := public.add_delivery_extra_stop(
    v_future, v_cust_a, v_emp, 1, 'stop before exclusion'
  );
  v_extra_id := (v_extra->'stop'->>'id')::uuid;
  if v_extra_id is null then
    raise exception 'CHECK FAIL: pre-exclusion one-off stop returned no id';
  end if;
  if (v_extra->>'generated')::boolean is not false then
    raise exception 'CHECK FAIL: a stop 3 days ahead auto-generated';
  end if;

  -- Completed point whose real order still exists and matches: excluding A
  -- must not raise changed_after_completion for it.
  insert into public.dealer_orders(
    order_number, customer_id, status, requested_delivery_date, is_test, delivery_note
  ) values (
    'DRYRUN-EXCLUDE-OLD-A-' || v_suffix,
    v_cust_a,
    'submitted',
    v_other,
    false,
    'old matching order'
  )
  returning id into v_old_order_id;

  insert into public.dealer_order_items(
    order_id, sku_id, sku_code, product_name, unit, quantity,
    unit_price_vnd, line_total_vnd
  ) values (
    v_old_order_id, v_sku_id, v_sku_code, v_sku_name, coalesce(v_sku_unit, 'kg'), 1,
    0, 0
  );

  perform public.generate_delivery_tasks(v_other);

  update public.delivery_tasks
  set status = 'completed',
      completed_at = now(),
      photo_path = 'DRYRUN/excluded/matching.jpg'
  where delivery_date = v_other
    and destination_customer_id = v_cust_a
    and status = 'pending'
  returning id into v_completed_id;

  if v_completed_id is null then
    raise exception 'CHECK FAIL: matching-order completed task was not generated';
  end if;

  -- Completed point whose order is cancelled after completion: the real order
  -- change must still raise changed_after_completion even while A is excluded.
  insert into public.dealer_orders(
    order_number, customer_id, status, requested_delivery_date, is_test, delivery_note
  ) values (
    'DRYRUN-EXCLUDE-CANCEL-A-' || v_suffix,
    v_cust_a,
    'submitted',
    v_cancel,
    false,
    'old order later cancelled'
  )
  returning id into v_cancel_order_id;

  insert into public.dealer_order_items(
    order_id, sku_id, sku_code, product_name, unit, quantity,
    unit_price_vnd, line_total_vnd
  ) values (
    v_cancel_order_id, v_sku_id, v_sku_code, v_sku_name, coalesce(v_sku_unit, 'kg'), 1,
    0, 0
  );

  perform public.generate_delivery_tasks(v_cancel);

  update public.delivery_tasks
  set status = 'completed',
      completed_at = now(),
      photo_path = 'DRYRUN/excluded/cancelled.jpg'
  where delivery_date = v_cancel
    and destination_customer_id = v_cust_a
    and status = 'pending'
  returning id into v_cancelled_completed_id;

  if v_cancelled_completed_id is null then
    raise exception 'CHECK FAIL: cancelled-order completed task was not generated';
  end if;

  update public.dealer_orders
  set status = 'cancelled'
  where id = v_cancel_order_id;

  insert into _delivery_excluded_dryrun(
    customer_a, customer_b, today_date, tomorrow_date, other_date, cancel_date,
    future_date, employee_code, order_a, order_b, completed_task_id,
    cancelled_completed_task_id, future_extra_id
  ) values (
    v_cust_a, v_cust_b, v_today, v_tomorrow, v_other, v_cancel,
    v_future, v_emp, v_order_a, v_order_b, v_completed_id,
    v_cancelled_completed_id, v_extra_id
  );
end $$;

-- ---------------------------------------------------------------------------
-- 1b) Marking is rejected while a reopened pending point exists (cancelling it
--     would silently remove earned delivery units, possibly in a locked month)
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_excluded_dryrun%rowtype;
  v_task public.delivery_tasks%rowtype;
  v_owner uuid;
  v_rejected boolean := false;
  v_assignment_exists boolean;
begin
  select * into v from _delivery_excluded_dryrun;

  select ur.user_id
  into v_owner
  from public.user_roles ur
  where ur.role = 'owner'
  order by ur.user_id
  limit 1;

  update public.delivery_tasks
  set reopened_at = now(),
      reopened_by = v_owner,
      reopen_reason = 'dryrun reopen before exclusion'
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_a;

  begin
    perform public.set_delivery_destination_excluded(v.customer_a, true);
  exception when sqlstate '22023' then
    if sqlerrm not like '%delivery_destination_reopened_task%' then
      raise exception 'CHECK FAIL: unexpected error marking with a reopened point: %', sqlerrm;
    end if;
    v_rejected := true;
  end;

  if not v_rejected then
    raise exception 'CHECK FAIL: marking accepted a reopened pending point';
  end if;

  select exists (
    select 1
    from public.delivery_destination_assignments a
    where a.destination_customer_id = v.customer_a
  ) into v_assignment_exists;

  if v_assignment_exists then
    raise exception 'CHECK FAIL: rejected marking created an assignment row';
  end if;

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_a;

  if v_task.status <> 'pending' or v_task.reopened_at is null then
    raise exception 'CHECK FAIL: rejected marking changed the reopened point';
  end if;

  -- Resolve the fixture as the owner would (redo/complete), then continue.
  update public.delivery_tasks
  set reopened_at = null,
      reopened_by = null,
      reopen_reason = null
  where id = v_task.id;
end $$;

-- ---------------------------------------------------------------------------
-- 2) Marking A excluded cancels today's pending point at once; B is untouched
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_excluded_dryrun%rowtype;
  v_result jsonb;
  v_task_a public.delivery_tasks%rowtype;
  v_task_b public.delivery_tasks%rowtype;
  v_before_b public.delivery_tasks%rowtype;
  v_assignment public.delivery_destination_assignments%rowtype;
begin
  select * into v from _delivery_excluded_dryrun;

  select * into v_before_b
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_b;

  v_result := public.set_delivery_destination_excluded(v.customer_a, true);

  if v_result is null then
    raise exception 'CHECK FAIL: set_delivery_destination_excluded returned null';
  end if;
  if (v_result->'assignment'->>'delivery_excluded')::boolean is not true then
    raise exception 'CHECK FAIL: returned assignment is not marked delivery_excluded';
  end if;
  if (v_result->>'cancelled_pending_today_tomorrow')::integer <> 1 then
    raise exception 'CHECK FAIL: cancelled count is %, expected exactly 1 (pre-cancelled tomorrow must not count)',
      v_result->>'cancelled_pending_today_tomorrow';
  end if;
  if (v_result->>'cancelled_extra_stops')::integer <> 1 then
    raise exception 'CHECK FAIL: marking cancelled % extra stops, expected 1',
      v_result->>'cancelled_extra_stops';
  end if;

  select * into v_task_a
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_a;

  if v_task_a.status <> 'cancelled' then
    raise exception 'CHECK FAIL: A task today is %, expected cancelled', v_task_a.status;
  end if;
  if v_task_a.reopened_at is not null then
    raise exception 'CHECK FAIL: the fixture reopened point was not resolved before marking';
  end if;

  if exists (
    select 1
    from public.delivery_extra_stops e
    where e.id = v.future_extra_id
      and e.cancelled_at is null
  ) then
    raise exception 'CHECK FAIL: an active one-off stop survived the exclusion';
  end if;

  if exists (
    select 1
    from public.delivery_tasks t
    where t.destination_customer_id = v.customer_a
      and t.delivery_date = v.tomorrow_date + 3
      and t.status <> 'cancelled'
  ) then
    raise exception 'CHECK FAIL: a manually generated future point survived the exclusion';
  end if;

  select * into v_task_b
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_b;

  if v_task_b.status <> 'pending' then
    raise exception 'CHECK FAIL: B task changed to % when A was excluded', v_task_b.status;
  end if;
  if v_task_b.employee_code is distinct from v_before_b.employee_code
     or v_task_b.units is distinct from v_before_b.units
     or v_task_b.order_ids is distinct from v_before_b.order_ids
     or v_task_b.quantity is distinct from v_before_b.quantity
     or v_task_b.items is distinct from v_before_b.items
     or v_task_b.dealer_note is distinct from v_before_b.dealer_note then
    raise exception 'CHECK FAIL: B task content changed when A was excluded';
  end if;

  -- Marking a destination without an assignment inserts a neutral row.
  select * into v_assignment
  from public.delivery_destination_assignments
  where destination_customer_id = v.customer_a;

  if v_assignment.id is null or v_assignment.delivery_excluded is not true then
    raise exception 'CHECK FAIL: exclusion assignment row was not inserted';
  end if;
  if v_assignment.employee_code is not null
     or v_assignment.units <> 0
     or v_assignment.sort_order <> 0
     or v_assignment.active is not true
     or v_assignment.weekdays is not null then
    raise exception 'CHECK FAIL: inserted exclusion row has unexpected driver/units/sort/active/weekdays';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2b) Both assignment upserts reject an excluded destination without changing
--     its stored driver/units/weekdays
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_excluded_dryrun%rowtype;
  v_assignment public.delivery_destination_assignments%rowtype;
  v_rejected boolean;
begin
  select * into v from _delivery_excluded_dryrun;

  v_rejected := false;
  begin
    perform public.upsert_delivery_assignment_v2(
      v.customer_a, v.employee_code, 1, 3, 'should be rejected', null
    );
  exception when sqlstate '22023' then
    if sqlerrm not like '%delivery_destination_excluded%' then
      raise exception 'CHECK FAIL: unexpected v2 upsert error: %', sqlerrm;
    end if;
    v_rejected := true;
  end;
  if not v_rejected then
    raise exception 'CHECK FAIL: v2 upsert accepted an excluded destination';
  end if;

  v_rejected := false;
  begin
    perform public.upsert_delivery_assignment(
      v.customer_a, v.employee_code, 1, 3, 'should be rejected'
    );
  exception when sqlstate '22023' then
    if sqlerrm not like '%delivery_destination_excluded%' then
      raise exception 'CHECK FAIL: unexpected legacy upsert error: %', sqlerrm;
    end if;
    v_rejected := true;
  end;
  if not v_rejected then
    raise exception 'CHECK FAIL: legacy upsert accepted an excluded destination';
  end if;

  select * into v_assignment
  from public.delivery_destination_assignments
  where destination_customer_id = v.customer_a;

  if v_assignment.delivery_excluded is not true
     or v_assignment.employee_code is not null
     or v_assignment.units <> 0
     or v_assignment.sort_order <> 0
     or v_assignment.weekdays is not null then
    raise exception 'CHECK FAIL: rejected upsert changed the exclusion assignment';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3) Regenerating keeps A cancelled, creates no duplicate and leaves B pending
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_excluded_dryrun%rowtype;
  v_count_a integer;
  v_task_a public.delivery_tasks%rowtype;
  v_task_b public.delivery_tasks%rowtype;
begin
  select * into v from _delivery_excluded_dryrun;

  perform public.generate_delivery_tasks(v.today_date);
  perform public.generate_delivery_tasks(v.today_date);

  select count(*) into v_count_a
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_a;

  if v_count_a <> 1 then
    raise exception 'CHECK FAIL: A has % tasks today after reruns, expected 1', v_count_a;
  end if;

  select * into v_task_a
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_a;

  if v_task_a.status <> 'cancelled' then
    raise exception 'CHECK FAIL: rerun revived the excluded A task to %', v_task_a.status;
  end if;

  select * into v_task_b
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_b;

  if v_task_b.status <> 'pending' then
    raise exception 'CHECK FAIL: B task is %, expected pending after reruns', v_task_b.status;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 4) Completed points keep their evidence; exclusion alone raises no flag, but
--    an order cancelled after completion is still reported
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_excluded_dryrun%rowtype;
  v_before public.delivery_tasks%rowtype;
  v_after public.delivery_tasks%rowtype;
begin
  select * into v from _delivery_excluded_dryrun;

  select * into v_before
  from public.delivery_tasks
  where id = v.completed_task_id;

  if v_before.changed_after_completion is not false then
    raise exception 'CHECK FAIL: matching completed task was flagged before regeneration';
  end if;

  perform public.generate_delivery_tasks(v.other_date);

  select * into v_after
  from public.delivery_tasks
  where id = v.completed_task_id;

  if v_after.status <> 'completed' then
    raise exception 'CHECK FAIL: matching completed A task changed to %', v_after.status;
  end if;
  if v_after.changed_after_completion is not false then
    raise exception 'CHECK FAIL: exclusion alone raised changed_after_completion on a matching completed task';
  end if;
  if v_after.employee_code is distinct from v_before.employee_code
     or v_after.units is distinct from v_before.units
     or v_after.order_ids is distinct from v_before.order_ids
     or v_after.quantity is distinct from v_before.quantity
     or v_after.items is distinct from v_before.items
     or v_after.completed_at is distinct from v_before.completed_at
     or v_after.photo_path is distinct from v_before.photo_path then
    raise exception 'CHECK FAIL: matching completed A task was rewritten by generation';
  end if;

  select * into v_before
  from public.delivery_tasks
  where id = v.cancelled_completed_task_id;

  if v_before.changed_after_completion is not false then
    raise exception 'CHECK FAIL: cancelled-order task was already flagged before regeneration';
  end if;

  perform public.generate_delivery_tasks(v.cancel_date);

  select * into v_after
  from public.delivery_tasks
  where id = v.cancelled_completed_task_id;

  if v_after.status <> 'completed' then
    raise exception 'CHECK FAIL: cancelled-order completed A task changed to %', v_after.status;
  end if;
  if v_after.changed_after_completion is not true then
    raise exception 'CHECK FAIL: a real order cancellation was not reported on a completed task';
  end if;
  if v_after.employee_code is distinct from v_before.employee_code
     or v_after.units is distinct from v_before.units
     or v_after.order_ids is distinct from v_before.order_ids
     or v_after.quantity is distinct from v_before.quantity
     or v_after.items is distinct from v_before.items
     or v_after.completed_at is distinct from v_before.completed_at
     or v_after.photo_path is distinct from v_before.photo_path then
    raise exception 'CHECK FAIL: cancelled-order completed task was rewritten by generation';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 5) A one-off stop for an excluded destination is rejected
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_excluded_dryrun%rowtype;
begin
  select * into v from _delivery_excluded_dryrun;

  begin
    perform public.add_delivery_extra_stop(
      v.today_date, v.customer_a, v.employee_code, 1, 'excluded stop'
    );
    raise exception 'CHECK FAIL: a one-off stop was accepted for an excluded destination';
  exception when sqlstate '22023' then
    if sqlerrm not like '%delivery_destination_excluded%'
       or position('Không giao hàng' in sqlerrm) = 0 then
      raise exception 'CHECK FAIL: unexpected error for an excluded one-off stop: %', sqlerrm;
    end if;
  end;
end $$;

-- ---------------------------------------------------------------------------
-- 6) Standing weekdays on A produce no pending task while it is excluded
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_excluded_dryrun%rowtype;
  v_tomorrow_weekday smallint;
  v_pending integer;
  v_task public.delivery_tasks%rowtype;
begin
  select * into v from _delivery_excluded_dryrun;

  v_tomorrow_weekday := extract(isodow from v.tomorrow_date)::smallint;

  -- Keep a driver/units/weekdays on the assignment: unmarking must preserve them.
  update public.delivery_destination_assignments
  set employee_code = v.employee_code,
      units = 2.5,
      sort_order = 7,
      weekdays = array[v_tomorrow_weekday]::smallint[]
  where destination_customer_id = v.customer_a;

  perform public.generate_delivery_tasks(v.tomorrow_date);

  select count(*) into v_pending
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.customer_a
    and status = 'pending';

  if v_pending <> 0 then
    raise exception 'CHECK FAIL: a standing weekday created % pending task(s) for an excluded destination', v_pending;
  end if;

  -- The task cancelled before marking must stay cancelled, not be re-created.
  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.customer_a;

  if v_task.id is null or v_task.status <> 'cancelled' then
    raise exception 'CHECK FAIL: standing weekday changed the excluded tomorrow task to %', v_task.status;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 7) The assignment list and search return the delivery_excluded flag
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_excluded_dryrun%rowtype;
  v_row jsonb;
begin
  select * into v from _delivery_excluded_dryrun;

  select x into v_row
  from jsonb_array_elements(public.list_delivery_assignments()) x
  where (x->>'destination_customer_id')::uuid = v.customer_a;

  if v_row is null then
    raise exception 'CHECK FAIL: list_delivery_assignments omitted the excluded destination';
  end if;
  if (v_row->>'delivery_excluded')::boolean is not true then
    raise exception 'CHECK FAIL: list_delivery_assignments did not return delivery_excluded true (%)',
      v_row->>'delivery_excluded';
  end if;

  select x into v_row
  from jsonb_array_elements(public.search_delivery_destinations('dryrun exclude a', 20)) x
  where (x->>'id')::uuid = v.customer_a;

  if v_row is null then
    raise exception 'CHECK FAIL: search_delivery_destinations did not find the excluded customer';
  end if;
  if (v_row->>'delivery_excluded')::boolean is not true then
    raise exception 'CHECK FAIL: search did not return delivery_excluded true (%)',
      v_row->>'delivery_excluded';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 7b) Reopening a completed point of an excluded destination is rejected
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_excluded_dryrun%rowtype;
  v_task public.delivery_tasks%rowtype;
  v_rejected boolean := false;
begin
  select * into v from _delivery_excluded_dryrun;

  begin
    perform public.reopen_delivery_task(
      v.completed_task_id, 'try reopening an excluded destination'
    );
  exception when sqlstate '22023' then
    if sqlerrm not like '%delivery_destination_excluded%' then
      raise exception 'CHECK FAIL: unexpected reopen error: %', sqlerrm;
    end if;
    v_rejected := true;
  end;

  if not v_rejected then
    raise exception 'CHECK FAIL: reopen accepted an excluded destination';
  end if;

  select * into v_task
  from public.delivery_tasks
  where id = v.completed_task_id;

  if v_task.status <> 'completed' or v_task.completed_at is null then
    raise exception 'CHECK FAIL: rejected reopen changed the completed task';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 8) Unmarking restores generation and keeps the driver/units/weekdays intact
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_excluded_dryrun%rowtype;
  v_result jsonb;
  v_assignment public.delivery_destination_assignments%rowtype;
  v_task_a public.delivery_tasks%rowtype;
  v_task_b public.delivery_tasks%rowtype;
  v_count_a integer;
  v_tomorrow_weekday smallint;
begin
  select * into v from _delivery_excluded_dryrun;

  v_tomorrow_weekday := extract(isodow from v.tomorrow_date)::smallint;

  v_result := public.set_delivery_destination_excluded(v.customer_a, false);

  if (v_result->'assignment'->>'delivery_excluded')::boolean is not false then
    raise exception 'CHECK FAIL: unmarking did not clear delivery_excluded';
  end if;
  if (v_result->>'cancelled_pending_today_tomorrow')::integer <> 0 then
    raise exception 'CHECK FAIL: unmarking reported % cancelled tasks, expected 0',
      v_result->>'cancelled_pending_today_tomorrow';
  end if;
  if (v_result->>'cancelled_extra_stops')::integer <> 0 then
    raise exception 'CHECK FAIL: unmarking reported % cancelled extra stops, expected 0',
      v_result->>'cancelled_extra_stops';
  end if;

  select * into v_assignment
  from public.delivery_destination_assignments
  where destination_customer_id = v.customer_a;

  if v_assignment.delivery_excluded is not false then
    raise exception 'CHECK FAIL: assignment row still delivery_excluded after unmark';
  end if;
  if v_assignment.employee_code is distinct from v.employee_code
     or v_assignment.units <> 2.5
     or v_assignment.sort_order <> 7
     or v_assignment.active is not true
     or v_assignment.weekdays is distinct from array[v_tomorrow_weekday]::smallint[] then
    raise exception 'CHECK FAIL: unmark changed driver/units/sort/active/weekdays';
  end if;

  select count(*) into v_count_a
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_a;

  if v_count_a <> 1 then
    raise exception 'CHECK FAIL: unmark created % A tasks today, expected 1', v_count_a;
  end if;

  select * into v_task_a
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_a;

  if v_task_a.status <> 'pending' then
    raise exception 'CHECK FAIL: unmarked A task today is %, expected pending', v_task_a.status;
  end if;

  select * into v_task_b
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_b;

  if v_task_b.status <> 'pending' then
    raise exception 'CHECK FAIL: B task is % after A was unmarked', v_task_b.status;
  end if;

  -- The standing weekday is active again and now yields tomorrow's point.
  select * into v_task_a
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.customer_a;

  if v_task_a.id is null or v_task_a.status <> 'pending' then
    raise exception 'CHECK FAIL: unmarking did not restore the standing weekday point';
  end if;

  -- The stop cancelled at marking must not silently come back on unmark.
  if exists (
    select 1
    from public.delivery_extra_stops e
    where e.id = v.future_extra_id
      and e.cancelled_at is null
  ) then
    raise exception 'CHECK FAIL: unmarking revived a cancelled one-off stop';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 9) The RPC is closed to anon, gated by payroll.edit and rejects a missing
--    customer and a null flag
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_excluded_dryrun%rowtype;
  v_denied boolean := false;
  v_missing boolean := false;
  v_null_flag boolean := false;
  v_nobody uuid := gen_random_uuid();
begin
  select * into v from _delivery_excluded_dryrun;

  if has_function_privilege(
    'anon',
    'public.set_delivery_destination_excluded(uuid,boolean)',
    'EXECUTE'
  ) then
    raise exception 'CHECK FAIL: anon can execute set_delivery_destination_excluded';
  end if;

  begin
    perform public.set_delivery_destination_excluded(gen_random_uuid(), true);
  exception when sqlstate 'P0002' then
    v_missing := true;
  end;

  if not v_missing then
    raise exception 'CHECK FAIL: a missing customer was accepted';
  end if;

  begin
    perform public.set_delivery_destination_excluded(v.customer_a, null);
  exception when sqlstate '22023' then
    v_null_flag := true;
  end;

  if not v_null_flag then
    raise exception 'CHECK FAIL: a null p_excluded was accepted';
  end if;

  perform set_config('request.jwt.claim.sub', v_nobody::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', v_nobody, 'role', 'authenticated')::text,
    true
  );

  begin
    perform public.set_delivery_destination_excluded(v.customer_a, true);
  exception when sqlstate '42501' then
    v_denied := true;
  end;

  if not v_denied then
    raise exception 'CHECK FAIL: a user without payroll.edit marked a destination excluded';
  end if;

  -- Clear the impersonated claims after the security checks.
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', '', true);
  perform set_config('request.jwt.claims', '', true);
end $$;
