-- ============================================================================
-- Rollback-only dry run for standing (weekday) delivery points and one-off
-- delivery stops.
--
-- This file is body-only (no begin/commit/rollback); the verify script wraps it
-- in one transaction that is always rolled back. The wrapper MUST concatenate
-- the delivery_tasks migration, the driver_note migration and
-- 20261202150000_delivery_standing_and_extra_stops.sql before this body.
--
-- It seeds its own throwaway customers, delivery employees, assignment rows,
-- one dealer order and extra stops; no real delivery row is left behind.
-- ============================================================================

create temporary table if not exists _delivery_stop_dryrun (
  standing_customer_id uuid,
  order_customer_id uuid,
  extra_customer_id uuid,
  cancel_customer_id uuid,
  nomatch_customer_id uuid,
  tomorrow_customer_id uuid,
  inactive_customer_id uuid,
  order_id uuid,
  order_item_id uuid,
  sku_code text,
  employee_a text,
  employee_b text,
  future_date date,
  tomorrow_date date,
  weekday smallint,
  extra_id uuid,
  cancel_extra_id uuid,
  tomorrow_extra_id uuid
) on commit drop;
truncate table _delivery_stop_dryrun;

-- ---------------------------------------------------------------------------
-- 1) Seed throwaway customers/drivers, one order, standing rows and stops
-- ---------------------------------------------------------------------------
do $$
declare
  v_owner uuid;
  v_period_id uuid;
  v_suffix text := substr(md5(clock_timestamp()::text), 1, 8);
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_future date := (now() at time zone 'Asia/Ho_Chi_Minh')::date + 3;
  v_tomorrow date := (now() at time zone 'Asia/Ho_Chi_Minh')::date + 1;
  v_weekday smallint := extract(isodow from (now() at time zone 'Asia/Ho_Chi_Minh')::date + 3)::smallint;
  v_other_weekday smallint;
  v_emp_a text := 'DRYRUN_STAND_A_' || v_suffix;
  v_emp_b text := 'DRYRUN_STAND_B_' || v_suffix;
  v_cust_standing uuid;
  v_cust_order uuid;
  v_cust_extra uuid;
  v_cust_cancel uuid;
  v_cust_nomatch uuid;
  v_cust_tomorrow uuid;
  v_cust_inactive uuid;
  v_sku_id uuid;
  v_sku_code text;
  v_sku_name text;
  v_sku_unit text;
  v_order_id uuid;
  v_order_item_id uuid;
  v_extra jsonb;
  v_extra_id uuid;
  v_cancel_extra_id uuid;
  v_tomorrow_extra_id uuid;
  v_task public.delivery_tasks%rowtype;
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

  v_other_weekday := case when v_weekday = 1 then 2::smallint else 1::smallint end;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN STOP STANDING ' || v_suffix, 'Dry run standing address', 'b2b', true)
  returning id into v_cust_standing;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN STOP ORDER ' || v_suffix, 'Dry run order address', 'b2b', true)
  returning id into v_cust_order;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN STOP EXTRA ' || v_suffix, 'Dry run extra address', 'b2b', true)
  returning id into v_cust_extra;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN STOP CANCEL ' || v_suffix, 'Dry run cancel address', 'b2b', true)
  returning id into v_cust_cancel;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN STOP NOMATCH ' || v_suffix, 'Dry run nomatch address', 'b2b', true)
  returning id into v_cust_nomatch;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN STOP TOMORROW ' || v_suffix, 'Dry run tomorrow address', 'b2b', true)
  returning id into v_cust_tomorrow;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN STOP INACTIVE ' || v_suffix, 'Dry run inactive address', 'b2b', false)
  returning id into v_cust_inactive;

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
      'DRYRUN-DELIVERY-' || v_suffix,
      'Dry run delivery period',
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
    v_period_id, v_emp_a, 'Dry Run Standing A', 'Giao hàng', 'delivery',
    2000000, 0.5
  )
  on conflict (period_id, employee_code) do nothing;

  insert into public.payroll_bn_period_employees(
    period_id, employee_code, employee_name, group_name, employment_type,
    monthly_salary, delivery_unit_base
  ) values (
    v_period_id, v_emp_b, 'Dry Run Standing B', 'Giao hàng', 'delivery',
    2000000, 0.5
  )
  on conflict (period_id, employee_code) do nothing;

  if not public.payroll_bn_is_delivery_employee(v_emp_a)
     or not public.payroll_bn_is_delivery_employee(v_emp_b) then
    raise exception 'CHECK FAIL: seeded dry-run employees are not delivery employees';
  end if;

  -- Standing rows: matching weekday on three customers, non-matching on one.
  perform public.upsert_delivery_assignment_v2(
    v_cust_standing, v_emp_a, 1.25, 5, 'standing assignment', array[v_weekday]::smallint[]
  );
  perform public.upsert_delivery_assignment_v2(
    v_cust_order, v_emp_a, 2, 9, 'order standing assignment', array[v_weekday]::smallint[]
  );
  perform public.upsert_delivery_assignment_v2(
    v_cust_extra, v_emp_a, 2, 4, 'extra assignment', array[v_weekday]::smallint[]
  );
  perform public.upsert_delivery_assignment_v2(
    v_cust_nomatch, v_emp_a, 1, 3, 'other weekday assignment', array[v_other_weekday]::smallint[]
  );
  perform public.upsert_delivery_assignment_v2(
    v_cust_inactive, v_emp_a, 1, 2, 'inactive customer assignment', array[v_weekday]::smallint[]
  );

  -- One real dealer-order destination on the same future date.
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
    'DRYRUN-STAND-' || v_suffix,
    v_cust_order,
    'confirmed',
    v_future,
    false,
    'dryrun order note'
  )
  returning id into v_order_id;

  insert into public.dealer_order_items(
    order_id, sku_id, sku_code, product_name, unit, quantity,
    unit_price_vnd, line_total_vnd
  ) values (
    v_order_id, v_sku_id, v_sku_code, v_sku_name, coalesce(v_sku_unit, 'kg'), 2.5,
    0, 0
  )
  returning id into v_order_item_id;

  -- One-off stop on a future date (not today/tomorrow, so no auto generation).
  v_extra := public.add_delivery_extra_stop(
    v_future, v_cust_extra, v_emp_b, 3, 'one-off note'
  );
  v_extra_id := (v_extra->'stop'->>'id')::uuid;
  if v_extra_id is null then
    raise exception 'CHECK FAIL: add_delivery_extra_stop returned no id';
  end if;
  if (v_extra->>'generated')::boolean is not false then
    raise exception 'CHECK FAIL: a stop 3 days ahead must not auto-generate';
  end if;

  -- Extra stop without any assignment: cancelling it must cancel its task.
  v_extra := public.add_delivery_extra_stop(
    v_future, v_cust_cancel, v_emp_b, 2, 'cancel me'
  );
  v_cancel_extra_id := (v_extra->'stop'->>'id')::uuid;

  -- An inactive customer keeps its assignment in this fixture; section 8
  -- checks that adding a one-off stop for it is rejected.

  -- Tomorrow's stop must appear immediately, before any manual generation.
  v_extra := public.add_delivery_extra_stop(
    v_tomorrow, v_cust_tomorrow, v_emp_b, 1, 'tomorrow note'
  );
  v_tomorrow_extra_id := (v_extra->'stop'->>'id')::uuid;
  if (v_extra->>'generated')::boolean is not true then
    raise exception 'CHECK FAIL: tomorrow stop did not auto-generate';
  end if;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_tomorrow
    and destination_customer_id = v_cust_tomorrow;

  if v_task.id is null then
    raise exception 'CHECK FAIL: tomorrow stop is not visible immediately';
  end if;
  if v_task.status <> 'pending'
     or v_task.employee_code <> v_emp_b
     or v_task.units <> 1 then
    raise exception 'CHECK FAIL: tomorrow stop task has wrong status/driver/units';
  end if;

  insert into _delivery_stop_dryrun(
    standing_customer_id, order_customer_id, extra_customer_id,
    cancel_customer_id, nomatch_customer_id, tomorrow_customer_id,
    inactive_customer_id,
    order_id, order_item_id, sku_code, employee_a, employee_b,
    future_date, tomorrow_date, weekday, extra_id, cancel_extra_id,
    tomorrow_extra_id
  ) values (
    v_cust_standing, v_cust_order, v_cust_extra,
    v_cust_cancel, v_cust_nomatch, v_cust_tomorrow,
    v_cust_inactive,
    v_order_id, v_order_item_id, v_sku_code, v_emp_a, v_emp_b,
    v_future, v_tomorrow, v_weekday, v_extra_id, v_cancel_extra_id,
    v_tomorrow_extra_id
  );
end $$;

-- ---------------------------------------------------------------------------
-- 2) Standing weekday / non-matching weekday / extra override / order rows
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_stop_dryrun%rowtype;
  v_standing public.delivery_tasks%rowtype;
  v_order public.delivery_tasks%rowtype;
  v_extra public.delivery_tasks%rowtype;
  v_cancel public.delivery_tasks%rowtype;
  v_nomatch integer;
  v_inactive integer;
  v_result jsonb;
  v_extra_result jsonb;
begin
  select * into v from _delivery_stop_dryrun;

  v_result := public.generate_delivery_tasks(v.future_date);
  if v_result is null then
    raise exception 'CHECK FAIL: generate_delivery_tasks returned null';
  end if;

  select * into v_standing
  from public.delivery_tasks
  where delivery_date = v.future_date
    and destination_customer_id = v.standing_customer_id;

  if v_standing.id is null then
    raise exception 'CHECK FAIL: matching weekday standing point was not generated';
  end if;
  if v_standing.status <> 'pending' then
    raise exception 'CHECK FAIL: standing point is %, expected pending', v_standing.status;
  end if;
  if v_standing.quantity <> 0
     or v_standing.order_ids is distinct from '{}'::uuid[]
     or v_standing.items is distinct from '[]'::jsonb then
    raise exception 'CHECK FAIL: standing point did not get quantity 0 / empty items / empty order_ids';
  end if;
  if v_standing.employee_code <> v.employee_a
     or v_standing.units <> 1.25
     or v_standing.sort_order <> 5 then
    raise exception 'CHECK FAIL: standing point lost its assignment driver/units/sort';
  end if;
  if v_standing.dealer_note is distinct from 'Giao cố định' then
    raise exception 'CHECK FAIL: standing dealer_note is %', v_standing.dealer_note;
  end if;

  select count(*) into v_nomatch
  from public.delivery_tasks
  where delivery_date = v.future_date
    and destination_customer_id = v.nomatch_customer_id;

  if v_nomatch <> 0 then
    raise exception 'CHECK FAIL: a non-matching weekday created a task';
  end if;

  select * into v_extra
  from public.delivery_tasks
  where delivery_date = v.future_date
    and destination_customer_id = v.extra_customer_id;

  if v_extra.id is null then
    raise exception 'CHECK FAIL: extra stop task was not generated';
  end if;
  if v_extra.employee_code <> v.employee_b then
    raise exception 'CHECK FAIL: extra stop driver % <> % (assignment must be overridden)',
      v_extra.employee_code, v.employee_b;
  end if;
  if v_extra.units <> 3 then
    raise exception 'CHECK FAIL: extra stop units % <> 3', v_extra.units;
  end if;
  if v_extra.quantity <> 0
     or v_extra.order_ids is distinct from '{}'::uuid[]
     or v_extra.items is distinct from '[]'::jsonb then
    raise exception 'CHECK FAIL: extra stop did not get quantity 0 / empty items / empty order_ids';
  end if;
  if v_extra.dealer_note is null
     or v_extra.dealer_note not like 'Giao thêm%'
     or position('one-off note' in v_extra.dealer_note) = 0 then
    raise exception 'CHECK FAIL: extra stop dealer_note is %', v_extra.dealer_note;
  end if;

  -- A dealer-order destination with a standing assignment keeps its order data.
  select * into v_order
  from public.delivery_tasks
  where delivery_date = v.future_date
    and destination_customer_id = v.order_customer_id;

  if v_order.id is null then
    raise exception 'CHECK FAIL: dealer-order destination was not generated';
  end if;
  if v_order.order_ids is distinct from array[v.order_id]::uuid[] then
    raise exception 'CHECK FAIL: dealer-order order_ids changed (%)', v_order.order_ids;
  end if;
  if v_order.quantity <> 2.5 then
    raise exception 'CHECK FAIL: dealer-order quantity % <> 2.5', v_order.quantity;
  end if;
  if jsonb_array_length(v_order.items) <> 1
     or (v_order.items->0->>'sku_code') is distinct from v.sku_code
     or (v_order.items->0->>'quantity')::numeric <> 2.5 then
    raise exception 'CHECK FAIL: dealer-order items changed (%)', v_order.items;
  end if;
  if v_order.employee_code <> v.employee_a
     or v_order.units <> 2
     or v_order.sort_order <> 9 then
    raise exception 'CHECK FAIL: order destination lost its standing assignment driver/units/sort';
  end if;
  if v_order.dealer_note is distinct from 'dryrun order note' then
    raise exception 'CHECK FAIL: dealer-order note changed to %', v_order.dealer_note;
  end if;

  -- An extra stop on the dealer-order destination keeps the order data, wins
  -- the driver/units and appends its own instruction to the dealer note.
  v_extra_result := public.add_delivery_extra_stop(
    v.future_date, v.order_customer_id, v.employee_b, 3, 'order extra note'
  );
  if (v_extra_result->>'generated')::boolean is not false then
    raise exception 'CHECK FAIL: a future order extra stop auto-generated';
  end if;

  perform public.generate_delivery_tasks(v.future_date);

  select * into v_order
  from public.delivery_tasks
  where delivery_date = v.future_date
    and destination_customer_id = v.order_customer_id;

  if v_order.order_ids is distinct from array[v.order_id]::uuid[]
     or v_order.quantity <> 2.5
     or jsonb_array_length(v_order.items) <> 1 then
    raise exception 'CHECK FAIL: extra stop rewrote dealer-order data';
  end if;
  if v_order.employee_code <> v.employee_b or v_order.units <> 3 then
    raise exception 'CHECK FAIL: extra stop did not override the order assignment driver/units';
  end if;
  if v_order.dealer_note is null
     or position('dryrun order note' in v_order.dealer_note) = 0
     or position('order extra note' in v_order.dealer_note) = 0
     or position('Giao thêm' in v_order.dealer_note) = 0 then
    raise exception 'CHECK FAIL: extra stop note was not appended to the order note (%)',
      v_order.dealer_note;
  end if;

  -- An inactive customer gets neither a standing nor a one-off point.
  select count(*) into v_inactive
  from public.delivery_tasks
  where delivery_date = v.future_date
    and destination_customer_id = v.inactive_customer_id;

  if v_inactive <> 0 then
    raise exception 'CHECK FAIL: an inactive customer received a delivery point';
  end if;

  select * into v_cancel
  from public.delivery_tasks
  where delivery_date = v.future_date
    and destination_customer_id = v.cancel_customer_id;

  if v_cancel.id is null or v_cancel.status <> 'pending' then
    raise exception 'CHECK FAIL: extra-only stop was not generated pending';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2b) Editing an assignment must not steal a one-off stop's driver/units and
--     must regenerate today/tomorrow so a weekday change takes effect at once.
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_stop_dryrun%rowtype;
  v_extra public.delivery_tasks%rowtype;
  v_nomatch public.delivery_tasks%rowtype;
  v_tomorrow_task public.delivery_tasks%rowtype;
  v_tomorrow_weekday smallint;
  v_not_tomorrow_weekday smallint;
  v_result jsonb;
begin
  select * into v from _delivery_stop_dryrun;

  -- The legacy UI RPC must not steal tomorrow's one-off stop driver/units.
  perform public.upsert_delivery_assignment(
    v.tomorrow_customer_id, v.employee_a, 0.5, 2, 'old ui edit'
  );

  select * into v_tomorrow_task
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.tomorrow_customer_id;

  if v_tomorrow_task.employee_code is distinct from v.employee_b
     or v_tomorrow_task.units <> 1 then
    raise exception 'CHECK FAIL: legacy assignment edit overwrote the tomorrow stop (% / %)',
      v_tomorrow_task.employee_code, v_tomorrow_task.units;
  end if;

  -- A standing weekday assignment must have a driver.
  begin
    perform public.upsert_delivery_assignment_v2(
      v.standing_customer_id, null, 1.25, 5, null, array[v.weekday]::smallint[]
    );
    raise exception 'CHECK FAIL: a weekday assignment without a driver was accepted';
  exception when sqlstate '22023' then
    null;
  end;

  -- C_EXTRA has an active one-off stop on the future date with driver B/3 units.
  perform public.upsert_delivery_assignment_v2(
    v.extra_customer_id, v.employee_a, 5, 7, 'edited assignment', array[v.weekday]::smallint[]
  );

  select * into v_extra
  from public.delivery_tasks
  where delivery_date = v.future_date
    and destination_customer_id = v.extra_customer_id;

  if v_extra.employee_code is distinct from v.employee_b or v_extra.units <> 3 then
    raise exception 'CHECK FAIL: assignment edit overwrote the one-off stop task (% / %)',
      v_extra.employee_code, v_extra.units;
  end if;

  v_tomorrow_weekday := extract(isodow from v.tomorrow_date)::smallint;
  v_not_tomorrow_weekday := case
    when v_tomorrow_weekday = 1 then 2::smallint
    else 1::smallint
  end;

  -- Adding tomorrow to a destination must create tomorrow's point immediately.
  v_result := public.upsert_delivery_assignment_v2(
    v.nomatch_customer_id, v.employee_a, 1.5, 3, 'tomorrow standing',
    array[v_tomorrow_weekday]::smallint[]
  );

  if (v_result->>'updated_pending_tasks')::integer < 1 then
    raise exception 'CHECK FAIL: v2 count did not include the regenerated tomorrow point (%)',
      v_result->>'updated_pending_tasks';
  end if;

  select * into v_nomatch
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.nomatch_customer_id;

  if v_nomatch.id is null
     or v_nomatch.status <> 'pending'
     or v_nomatch.employee_code <> v.employee_a
     or v_nomatch.units <> 1.5 then
    raise exception 'CHECK FAIL: adding a weekday did not create tomorrow''s standing point';
  end if;

  -- Removing tomorrow must cancel that pending point immediately.
  perform public.upsert_delivery_assignment_v2(
    v.nomatch_customer_id, v.employee_a, 1.5, 3, 'removed tomorrow',
    array[v_not_tomorrow_weekday]::smallint[]
  );

  select * into v_nomatch
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.nomatch_customer_id;

  if v_nomatch.status <> 'cancelled' then
    raise exception 'CHECK FAIL: removing a weekday left tomorrow''s point in status %',
      v_nomatch.status;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3) Running generation twice creates no duplicate and cancels nothing
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_stop_dryrun%rowtype;
  v_before integer;
  v_after integer;
  v_before_hash text;
  v_after_hash text;
  v_cancelled integer;
begin
  select * into v from _delivery_stop_dryrun;

  select count(*), md5(string_agg(
      t.id::text || '|' || t.status || '|' || coalesce(t.employee_code, '') || '|'
      || t.units::text || '|' || t.order_ids::text || '|' || t.quantity::text || '|'
      || t.items::text || '|' || coalesce(t.dealer_note, ''),
      ';' order by t.id
    ))
  into v_before, v_before_hash
  from public.delivery_tasks t
  where t.delivery_date = v.future_date
    and t.destination_customer_id in (
      v.standing_customer_id, v.order_customer_id, v.extra_customer_id, v.cancel_customer_id
    );

  perform public.generate_delivery_tasks(v.future_date);
  perform public.generate_delivery_tasks(v.future_date);

  select count(*), md5(string_agg(
      t.id::text || '|' || t.status || '|' || coalesce(t.employee_code, '') || '|'
      || t.units::text || '|' || t.order_ids::text || '|' || t.quantity::text || '|'
      || t.items::text || '|' || coalesce(t.dealer_note, ''),
      ';' order by t.id
    ))
  into v_after, v_after_hash
  from public.delivery_tasks t
  where t.delivery_date = v.future_date
    and t.destination_customer_id in (
      v.standing_customer_id, v.order_customer_id, v.extra_customer_id, v.cancel_customer_id
    );

  if v_after <> v_before then
    raise exception 'CHECK FAIL: rerun changed the task count % -> %', v_before, v_after;
  end if;
  if v_after_hash is distinct from v_before_hash then
    raise exception 'CHECK FAIL: rerun rewrote pending task content';
  end if;

  select count(*) into v_cancelled
  from public.delivery_tasks
  where delivery_date = v.future_date
    and destination_customer_id in (
      v.standing_customer_id, v.order_customer_id, v.extra_customer_id, v.cancel_customer_id
    )
    and status = 'cancelled';

  if v_cancelled <> 0 then
    raise exception 'CHECK FAIL: rerun cancelled % pending points', v_cancelled;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 4) The assignment list includes an assigned customer without recent orders
--    and the search finds an active customer by name (case-insensitive)
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_stop_dryrun%rowtype;
  v_row jsonb;
  v_short_rejected boolean := false;
begin
  select * into v from _delivery_stop_dryrun;

  select x into v_row
  from jsonb_array_elements(public.list_delivery_assignments()) x
  where (x->>'destination_customer_id')::uuid = v.standing_customer_id;

  if v_row is null then
    raise exception 'CHECK FAIL: list_delivery_assignments omitted an assigned customer without recent orders';
  end if;
  if (v_row->>'assigned')::boolean is not true then
    raise exception 'CHECK FAIL: assigned flag is false for an assignment row';
  end if;
  if not ((v_row->'weekdays') @> to_jsonb(v.weekday::integer)) then
    raise exception 'CHECK FAIL: list_delivery_assignments did not return weekdays (%)',
      v_row->'weekdays';
  end if;

  select x into v_row
  from jsonb_array_elements(public.search_delivery_destinations('dryrun stop standing', 20)) x
  where (x->>'id')::uuid = v.standing_customer_id;

  if v_row is null then
    raise exception 'CHECK FAIL: search_delivery_destinations did not find the active customer';
  end if;
  if v_row->>'employee_code' is distinct from v.employee_a then
    raise exception 'CHECK FAIL: search did not return the current assignment driver (%)',
      v_row->>'employee_code';
  end if;
  if not ((v_row->'weekdays') @> to_jsonb(v.weekday::integer)) then
    raise exception 'CHECK FAIL: search did not return assignment weekdays (%)',
      v_row->'weekdays';
  end if;
  if (v_row->>'active')::boolean is not true then
    raise exception 'CHECK FAIL: search did not return the assignment active flag (%)',
      v_row->'active';
  end if;
  if (v_row->>'has_location')::boolean is not false then
    raise exception 'CHECK FAIL: seeded customer unexpectedly has a location';
  end if;

  -- LIKE metacharacters are literal: '%%' must not match every customer.
  if exists (
    select 1
    from jsonb_array_elements(public.search_delivery_destinations('%%', 100)) x
    where (x->>'id')::uuid = v.standing_customer_id
  ) then
    raise exception 'CHECK FAIL: search treated %% as a wildcard';
  end if;

  begin
    perform public.search_delivery_destinations('d', 20);
    v_short_rejected := false;
  exception when sqlstate '22023' then
    v_short_rejected := true;
  end;

  if not v_short_rejected then
    raise exception 'CHECK FAIL: a 1-character search query was accepted';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 5) A completed task is never rewritten, even when its assignment changes
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_stop_dryrun%rowtype;
  v_task public.delivery_tasks%rowtype;
  v_before public.delivery_tasks%rowtype;
begin
  select * into v from _delivery_stop_dryrun;

  select * into v_before
  from public.delivery_tasks
  where delivery_date = v.future_date
    and destination_customer_id = v.standing_customer_id;

  update public.delivery_tasks
  set status = 'completed',
      completed_at = now(),
      photo_path = 'DRYRUN/standing/proof.jpg'
  where id = v_before.id;

  -- Compare against the completed row, not the pending one.
  select * into v_before from public.delivery_tasks where id = v_before.id;

  perform public.upsert_delivery_assignment_v2(
    v.standing_customer_id, v.employee_b, 4, 6, 'changed after completion',
    array[v.weekday]::smallint[]
  );

  perform public.generate_delivery_tasks(v.future_date);

  select * into v_task from public.delivery_tasks where id = v_before.id;

  if v_task.status <> 'completed' then
    raise exception 'CHECK FAIL: completed task status changed to %', v_task.status;
  end if;
  if v_task.employee_code is distinct from v_before.employee_code
     or v_task.units is distinct from v_before.units
     or v_task.sort_order is distinct from v_before.sort_order then
    raise exception 'CHECK FAIL: completed task driver/units/sort were rewritten';
  end if;
  if v_task.order_ids is distinct from v_before.order_ids
     or v_task.quantity is distinct from v_before.quantity
     or v_task.items is distinct from v_before.items then
    raise exception 'CHECK FAIL: completed task order data was rewritten';
  end if;
  if v_task.completed_at is distinct from v_before.completed_at
     or v_task.photo_path is distinct from v_before.photo_path then
    raise exception 'CHECK FAIL: completed task evidence was rewritten';
  end if;

  -- A new one-off stop for the same completed date must be rejected instead of
  -- being stored without ever reaching the driver.
  begin
    perform public.add_delivery_extra_stop(
      v.future_date, v.standing_customer_id, v.employee_b, 1, 'completed stop'
    );
    raise exception 'CHECK FAIL: an extra stop was accepted for a completed task';
  exception when sqlstate '22023' then
    null;
  end;
end $$;

-- ---------------------------------------------------------------------------
-- 6) Cancelling an extra stop cancels its pending task on regeneration
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_stop_dryrun%rowtype;
  v_result jsonb;
  v_task public.delivery_tasks%rowtype;
begin
  select * into v from _delivery_stop_dryrun;

  v_result := public.cancel_delivery_extra_stop(v.cancel_extra_id);

  if (v_result->'stop'->>'cancelled_at') is null then
    raise exception 'CHECK FAIL: cancel_delivery_extra_stop did not set cancelled_at';
  end if;

  -- The date is 3 days ahead, so cancel does not auto-generate; generate it.
  perform public.generate_delivery_tasks(v.future_date);

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.future_date
    and destination_customer_id = v.cancel_customer_id;

  if v_task.status <> 'cancelled' then
    raise exception 'CHECK FAIL: cancelled extra stop left its task in status %', v_task.status;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 7) Cancelling tomorrow's extra stop regenerates tomorrow immediately
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_stop_dryrun%rowtype;
  v_result jsonb;
  v_task public.delivery_tasks%rowtype;
begin
  select * into v from _delivery_stop_dryrun;

  v_result := public.cancel_delivery_extra_stop(v.tomorrow_extra_id);

  if (v_result->>'generated')::boolean is not true then
    raise exception 'CHECK FAIL: cancelling tomorrow stop did not regenerate tomorrow';
  end if;

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.tomorrow_customer_id;

  if v_task.status <> 'cancelled' then
    raise exception 'CHECK FAIL: tomorrow cancelled stop left its task in status %', v_task.status;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 8) Extra stop window, unit step and customer state are enforced
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_stop_dryrun%rowtype;
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_rejected boolean := false;
begin
  select * into v from _delivery_stop_dryrun;

  begin
    insert into public.delivery_extra_stops(
      delivery_date, destination_customer_id, employee_code, units
    ) values (
      v.future_date, v.nomatch_customer_id, v.employee_a, 0.3
    );
    raise exception 'CHECK FAIL: a 0.3 unit extra stop was accepted';
  exception when check_violation then
    null;
  end;

  begin
    perform public.add_delivery_extra_stop(
      v.future_date, v.inactive_customer_id, v.employee_b, 1.5, 'inactive stop'
    );
    raise exception 'CHECK FAIL: an extra stop was accepted for an inactive customer';
  exception when sqlstate '22023' then
    null;
  end;

  begin
    perform public.add_delivery_extra_stop(
      v.future_date, gen_random_uuid(), v.employee_b, 1, 'missing customer'
    );
    raise exception 'CHECK FAIL: an extra stop was accepted for a missing customer';
  exception when sqlstate 'P0002' then
    null;
  end;

  begin
    perform public.add_delivery_extra_stop(
      v_today - 1, v.standing_customer_id, v.employee_a, 1, null
    );
  exception when sqlstate '22023' then
    v_rejected := true;
  end;

  if not v_rejected then
    raise exception 'CHECK FAIL: a past-date extra stop was accepted';
  end if;

  v_rejected := false;
  begin
    perform public.add_delivery_extra_stop(
      v_today + 15, v.standing_customer_id, v.employee_a, 1, null
    );
  exception when sqlstate '22023' then
    v_rejected := true;
  end;

  if not v_rejected then
    raise exception 'CHECK FAIL: an extra stop more than 14 days ahead was accepted';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 9) New surface is closed to anon / browser table writes and non-payroll users
-- ---------------------------------------------------------------------------
do $$
begin
  if has_function_privilege('anon', 'public.add_delivery_extra_stop(date,uuid,text,numeric,text)', 'EXECUTE') then
    raise exception 'CHECK FAIL: anon can execute add_delivery_extra_stop';
  end if;
  if has_function_privilege('anon', 'public.cancel_delivery_extra_stop(uuid)', 'EXECUTE') then
    raise exception 'CHECK FAIL: anon can execute cancel_delivery_extra_stop';
  end if;
  if has_function_privilege('anon', 'public.list_delivery_extra_stops(date,date)', 'EXECUTE') then
    raise exception 'CHECK FAIL: anon can execute list_delivery_extra_stops';
  end if;
  if has_function_privilege('anon', 'public.upsert_delivery_assignment_v2(uuid,text,numeric,integer,text,smallint[])', 'EXECUTE') then
    raise exception 'CHECK FAIL: anon can execute upsert_delivery_assignment_v2';
  end if;
  if has_function_privilege('anon', 'public.search_delivery_destinations(text,integer)', 'EXECUTE') then
    raise exception 'CHECK FAIL: anon can execute search_delivery_destinations';
  end if;

  if has_table_privilege('anon', 'public.delivery_extra_stops', 'SELECT')
     or has_table_privilege('anon', 'public.delivery_extra_stops', 'INSERT')
     or has_table_privilege('anon', 'public.delivery_extra_stops', 'UPDATE')
     or has_table_privilege('anon', 'public.delivery_extra_stops', 'DELETE') then
    raise exception 'CHECK FAIL: anon has a delivery_extra_stops table privilege';
  end if;

  if has_table_privilege('authenticated', 'public.delivery_extra_stops', 'SELECT')
     or has_table_privilege('authenticated', 'public.delivery_extra_stops', 'INSERT')
     or has_table_privilege('authenticated', 'public.delivery_extra_stops', 'UPDATE')
     or has_table_privilege('authenticated', 'public.delivery_extra_stops', 'DELETE') then
    raise exception 'CHECK FAIL: authenticated has a delivery_extra_stops table privilege';
  end if;

  if not exists (
    select 1
    from pg_class
    where oid = 'public.delivery_extra_stops'::regclass
      and relrowsecurity
  ) then
    raise exception 'CHECK FAIL: delivery_extra_stops does not have RLS enabled';
  end if;
end $$;

do $$
declare
  v _delivery_stop_dryrun%rowtype;
  v_nobody uuid := gen_random_uuid();
  v_denied boolean := false;
begin
  select * into v from _delivery_stop_dryrun;

  perform set_config('request.jwt.claim.sub', v_nobody::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', v_nobody, 'role', 'authenticated')::text,
    true
  );

  begin
    perform public.add_delivery_extra_stop(
      v.tomorrow_date, v.standing_customer_id, v.employee_a, 1, null
    );
  exception when sqlstate '42501' then
    v_denied := true;
  end;

  if not v_denied then
    raise exception 'CHECK FAIL: a user without payroll.edit added an extra stop';
  end if;

  v_denied := false;
  begin
    perform public.search_delivery_destinations('dryrun', 20);
  exception when sqlstate '42501' then
    v_denied := true;
  end;

  if not v_denied then
    raise exception 'CHECK FAIL: a user without payroll.view searched destinations';
  end if;

  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', '', true);
  perform set_config('request.jwt.claims', '', true);
end $$;
