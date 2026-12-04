-- ============================================================================
-- Rollback-only dry run for delivery handovers (chuyển đơn giao hàng).
--
-- This file is body-only (no begin/commit/rollback); the verify script wraps it
-- in one transaction that is always rolled back. The wrapper MUST concatenate
-- the delivery_tasks migrations (including the kiosk dispatch quantity one) and
-- 20261205090000_delivery_task_transfers.sql before this body.
--
-- It seeds two throwaway delivery employees A/B with active driver settings,
-- one delivery employee C with an inactive setting, one TEST driver, two
-- customers X/Y assigned to A for every weekday, dealer orders for today, and
-- then exercises: request A->B, duplicate rejection, recipient inbox, a
-- non-recipient response, acceptance, regeneration, an assignment push, a
-- completed point, a second handover B->A, tomorrow's generation, decline,
-- cancel, stale expiry, permissions and delivery_units_by_day.
-- No real delivery row is left behind.
-- ============================================================================

create temporary table if not exists _delivery_transfer_dryrun (
  employee_a text,
  employee_b text,
  employee_c text,
  employee_test text,
  name_a text,
  name_b text,
  name_c text,
  customer_x uuid,
  customer_y uuid,
  today_date date,
  tomorrow_date date,
  past_date date,
  order_x uuid,
  order_y uuid,
  transfer_today uuid,
  transfer_tomorrow_decline uuid,
  transfer_tomorrow_cancel uuid
) on commit drop;
truncate table _delivery_transfer_dryrun;

-- ---------------------------------------------------------------------------
-- 1) Seed throwaway employees/customers/orders and generate today's points
-- ---------------------------------------------------------------------------
do $$
declare
  v_period_id uuid;
  v_suffix text := substr(md5(clock_timestamp()::text), 1, 8);
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_tomorrow date := (now() at time zone 'Asia/Ho_Chi_Minh')::date + 1;
  v_past date := (now() at time zone 'Asia/Ho_Chi_Minh')::date - 3;
  v_emp_a text := 'DRYRUN_XFER_A_' || v_suffix;
  v_emp_b text := 'DRYRUN_XFER_B_' || v_suffix;
  v_emp_c text := 'DRYRUN_XFER_C_' || v_suffix;
  v_emp_test text := 'TEST_DRYRUN_XFER_' || v_suffix;
  v_name_a text := 'Nguyễn Văn Dryrun A ' || v_suffix;
  v_name_b text := 'Trần Thị Dryrun B ' || v_suffix;
  v_name_c text := 'Lê Văn Dryrun C ' || v_suffix;
  v_name_test text := 'TEST Dryrun Driver ' || v_suffix;
  v_cust_x uuid;
  v_cust_y uuid;
  v_sku_id uuid;
  v_sku_code text;
  v_sku_name text;
  v_sku_unit text;
  v_order_x uuid;
  v_order_y uuid;
  v_task public.delivery_tasks%rowtype;
begin
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role')::text,
    true
  );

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
      'DRYRUN-XFER-' || v_suffix,
      'Dry run delivery transfer period',
      date_trunc('month', v_today)::date,
      (date_trunc('month', v_today) + interval '1 month - 1 day')::date,
      'draft'
    )
    returning id into v_period_id;
  end if;

  insert into public.payroll_bn_period_employees(
    period_id, employee_code, employee_name, group_name, employment_type,
    monthly_salary, delivery_unit_base
  ) values
    (v_period_id, v_emp_a, v_name_a, 'Giao hàng', 'delivery', 0, 0.5),
    (v_period_id, v_emp_b, v_name_b, 'Giao hàng', 'delivery', 0, 0.5),
    (v_period_id, v_emp_c, v_name_c, 'Giao hàng', 'delivery', 0, 0.5),
    (v_period_id, v_emp_test, v_name_test, 'Giao hàng', 'delivery', 0, 0.5)
  on conflict (period_id, employee_code) do update
  set employee_name = excluded.employee_name,
      group_name = excluded.group_name,
      employment_type = excluded.employment_type;

  if not public.payroll_bn_is_delivery_employee(v_emp_a)
     or not public.payroll_bn_is_delivery_employee(v_emp_b)
     or not public.payroll_bn_is_delivery_employee(v_emp_c) then
    raise exception 'CHECK FAIL: seeded A/B/C are not delivery employees';
  end if;

  insert into public.delivery_driver_settings(employee_code, base_units_per_day, active)
  values
    (v_emp_a, 0.5, true),
    (v_emp_b, 0.5, true),
    (v_emp_c, 0.5, false),
    (v_emp_test, 0.5, true)
  on conflict (employee_code) do update
  set base_units_per_day = excluded.base_units_per_day,
      active = excluded.active;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN XFER X ' || v_suffix, 'Dry run transfer address X', 'b2b', true)
  returning id into v_cust_x;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN XFER Y ' || v_suffix, 'Dry run transfer address Y', 'b2b', true)
  returning id into v_cust_y;

  insert into public.delivery_destination_assignments(
    destination_customer_id, employee_code, units, sort_order, active, weekdays
  ) values
    (v_cust_x, v_emp_a, 1, 0, true, array[1, 2, 3, 4, 5, 6, 7]::smallint[]),
    (v_cust_y, v_emp_a, 2, 1, true, array[1, 2, 3, 4, 5, 6, 7]::smallint[]);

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
    'DRYRUN-XFER-X-' || v_suffix,
    v_cust_x,
    'submitted',
    v_today,
    false,
    'dryrun transfer order X'
  )
  returning id into v_order_x;

  insert into public.dealer_order_items(
    order_id, sku_id, sku_code, product_name, unit, quantity,
    unit_price_vnd, line_total_vnd
  ) values (
    v_order_x, v_sku_id, v_sku_code, v_sku_name, coalesce(v_sku_unit, 'kg'), 2,
    0, 0
  );

  insert into public.dealer_orders(
    order_number, customer_id, status, requested_delivery_date, is_test, delivery_note
  ) values (
    'DRYRUN-XFER-Y-' || v_suffix,
    v_cust_y,
    'submitted',
    v_today,
    false,
    'dryrun transfer order Y'
  )
  returning id into v_order_y;

  insert into public.dealer_order_items(
    order_id, sku_id, sku_code, product_name, unit, quantity,
    unit_price_vnd, line_total_vnd
  ) values (
    v_order_y, v_sku_id, v_sku_code, v_sku_name, coalesce(v_sku_unit, 'kg'), 3,
    0, 0
  );

  perform public.generate_delivery_tasks(v_today);

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v_today
    and destination_customer_id = v_cust_x;

  if v_task.id is null
     or v_task.status <> 'pending'
     or v_task.employee_code is distinct from v_emp_a then
    raise exception 'CHECK FAIL: X was not generated pending for A';
  end if;

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v_today
    and destination_customer_id = v_cust_y;

  if v_task.id is null
     or v_task.status <> 'pending'
     or v_task.employee_code is distinct from v_emp_a then
    raise exception 'CHECK FAIL: Y was not generated pending for A';
  end if;

  insert into _delivery_transfer_dryrun(
    employee_a, employee_b, employee_c, employee_test, name_a, name_b, name_c,
    customer_x, customer_y, today_date, tomorrow_date, past_date, order_x, order_y
  ) values (
    v_emp_a, v_emp_b, v_emp_c, v_emp_test, v_name_a, v_name_b, v_name_c,
    v_cust_x, v_cust_y, v_today, v_tomorrow, v_past, v_order_x, v_order_y
  );
end $$;

-- ---------------------------------------------------------------------------
-- 2) A requests today's points for B; duplicate and recipient checks; B
--    accepts, then regeneration and a standing assignment push keep B
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_transfer_dryrun%rowtype;
  v_result jsonb;
  v_list jsonb;
  v_transfer_id uuid;
  v_task public.delivery_tasks%rowtype;
  v_rejected boolean;
  v_count integer;
  v_assignment_result jsonb;
  v_management jsonb;
begin
  select * into v from _delivery_transfer_dryrun;
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role')::text,
    true
  );

  v_result := public.request_delivery_transfer(
    v.employee_a, v.employee_b, v.today_date, 'dryrun handover'
  );

  if v_result is null then
    raise exception 'CHECK FAIL: request_delivery_transfer returned null';
  end if;
  if (v_result->>'points')::integer is distinct from 2 then
    raise exception 'CHECK FAIL: request points %, expected 2', v_result->>'points';
  end if;
  if jsonb_array_length(v_result->'tasks') is distinct from 2 then
    raise exception 'CHECK FAIL: request tasks %, expected 2',
      jsonb_array_length(v_result->'tasks');
  end if;
  if (v_result->>'quantity')::numeric is distinct from 5 then
    raise exception 'CHECK FAIL: request quantity %, expected 5', v_result->>'quantity';
  end if;
  if (v_result->>'units_moved')::numeric is distinct from 3 then
    raise exception 'CHECK FAIL: request units_moved %, expected 3', v_result->>'units_moved';
  end if;
  if v_result->>'from_name' is distinct from v.name_a then
    raise exception 'CHECK FAIL: from_name % is not the registered name %',
      v_result->>'from_name', v.name_a;
  end if;
  if v_result->>'to_name' is distinct from v.name_b then
    raise exception 'CHECK FAIL: to_name % is not the registered name %',
      v_result->>'to_name', v.name_b;
  end if;

  v_transfer_id := (v_result->'transfer'->>'id')::uuid;
  if v_transfer_id is null then
    raise exception 'CHECK FAIL: request returned no transfer id';
  end if;

  -- The sender's pending outbox must show the current task sums, not 0.
  v_list := public.list_my_delivery_transfers(v.employee_a);
  if not exists (
    select 1
    from jsonb_array_elements(v_list->'outgoing') elem
    where (elem->>'id')::uuid = v_transfer_id
      and (elem->>'points')::integer = 2
      and (elem->>'quantity')::numeric = 5
      and (elem->>'units')::numeric = 3
  ) then
    raise exception 'CHECK FAIL: pending outgoing summary is not 2/5/3: %',
      v_list->'outgoing';
  end if;

  -- A second pending request for the same date/sender is rejected.
  v_rejected := false;
  begin
    perform public.request_delivery_transfer(
      v.employee_a, v.employee_b, v.today_date, 'duplicate'
    );
  exception when sqlstate '22023' then
    if sqlerrm not like '%delivery_transfer_pending_exists%' then
      raise exception 'CHECK FAIL: unexpected duplicate error: %', sqlerrm;
    end if;
    v_rejected := true;
  end;
  if not v_rejected then
    raise exception 'CHECK FAIL: a duplicate pending request was accepted';
  end if;

  -- C is a delivery employee but has no active driver setting.
  v_rejected := false;
  begin
    perform public.request_delivery_transfer(
      v.employee_a, v.employee_c, v.tomorrow_date, null
    );
  exception when sqlstate '22023' then
    if sqlerrm not like '%delivery_transfer_recipient_unavailable%' then
      raise exception 'CHECK FAIL: unexpected inactive recipient error: %', sqlerrm;
    end if;
    v_rejected := true;
  end;
  if not v_rejected then
    raise exception 'CHECK FAIL: an inactive driver received a request';
  end if;

  -- The recipient sees exactly this pending request, with the sender's
  -- registered name and the current task summary.
  v_list := public.list_my_delivery_transfers(v.employee_b);
  if jsonb_array_length(v_list->'incoming') is distinct from 1 then
    raise exception 'CHECK FAIL: B incoming has % rows, expected 1',
      jsonb_array_length(v_list->'incoming');
  end if;
  if (v_list->'incoming'->0->>'id')::uuid is distinct from v_transfer_id then
    raise exception 'CHECK FAIL: B incoming is not the new request';
  end if;
  if v_list->'incoming'->0->>'from_name' is distinct from v.name_a then
    raise exception 'CHECK FAIL: incoming from_name is not the registered name';
  end if;
  if (v_list->'incoming'->0->>'points')::integer is distinct from 2
     or (v_list->'incoming'->0->>'quantity')::numeric is distinct from 5
     or (v_list->'incoming'->0->>'units')::numeric is distinct from 3 then
    raise exception 'CHECK FAIL: incoming summary is %, expected 2/5/3',
      v_list->'incoming'->0;
  end if;
  if jsonb_array_length(v_list->'incoming'->0->'tasks') is distinct from 2 then
    raise exception 'CHECK FAIL: incoming task summary is not 2 rows';
  end if;

  if not exists (
    select 1
    from jsonb_array_elements(v_list->'drivers') d
    where d->>'code' = v.employee_a
      and d->>'name' = v.name_a
  ) then
    raise exception 'CHECK FAIL: A is missing from B drivers with the registered name';
  end if;
  if exists (
    select 1 from jsonb_array_elements(v_list->'drivers') d
    where d->>'code' in (v.employee_b, v.employee_c, v.employee_test)
  ) then
    raise exception 'CHECK FAIL: drivers list includes self, inactive C or a TEST code';
  end if;

  -- C is not the recipient and cannot answer.
  v_rejected := false;
  begin
    perform public.respond_delivery_transfer(v_transfer_id, v.employee_c, true);
  exception when sqlstate '42501' then
    if sqlerrm not like '%delivery_transfer_not_recipient%' then
      raise exception 'CHECK FAIL: unexpected non-recipient error: %', sqlerrm;
    end if;
    v_rejected := true;
  end;
  if not v_rejected then
    raise exception 'CHECK FAIL: a non-recipient responded to the request';
  end if;

  v_result := public.respond_delivery_transfer(v_transfer_id, v.employee_b, true);
  if (v_result->>'moved_points')::integer is distinct from 2 then
    raise exception 'CHECK FAIL: accept moved %, expected 2', v_result->>'moved_points';
  end if;
  if (v_result->'transfer'->>'points')::integer is distinct from 2
     or (v_result->'transfer'->>'quantity')::numeric is distinct from 5
     or (v_result->'transfer'->>'units')::numeric is distinct from 3 then
    raise exception 'CHECK FAIL: accept transfer summary is %, expected 2/5/3',
      v_result->'transfer';
  end if;

  -- The whole dry run is one transaction, so now() is identical for both
  -- accepts; stamp this one earlier so chained resolution is deterministic.
  update public.delivery_task_transfers
  set responded_at = now() - interval '1 minute'
  where id = v_transfer_id;

  if not exists (
    select 1
    from public.delivery_task_transfers tr
    where tr.id = v_transfer_id
      and tr.moved_points = 2
      and tr.moved_quantity = 5
      and tr.moved_units = 3
  ) then
    raise exception 'CHECK FAIL: accept did not store the moved 2/5/3 summary';
  end if;

  v_management := public.list_delivery_transfers(v.today_date, v.today_date);

  if not exists (
    select 1
    from jsonb_array_elements(v_management) elem
    where (elem->>'id')::uuid = v_transfer_id
      and elem->>'status' = 'accepted'
      and (elem->>'points')::integer = 2
      and (elem->>'moved_points')::integer = 2
      and (elem->>'quantity')::numeric = 5
      and (elem->>'units')::numeric = 3
  ) then
    raise exception 'CHECK FAIL: management accepted summary is wrong: %', v_management;
  end if;

  select count(*) into v_count
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id in (v.customer_x, v.customer_y)
    and employee_code = v.employee_b
    and status = 'pending';

  if v_count <> 2 then
    raise exception 'CHECK FAIL: accept left % pending tasks with B, expected 2', v_count;
  end if;

  -- A full regeneration must keep the accepted handover for that date.
  perform public.generate_delivery_tasks(v.today_date);

  select count(*) into v_count
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id in (v.customer_x, v.customer_y)
    and employee_code = v.employee_b
    and status = 'pending';

  if v_count <> 2 then
    raise exception 'CHECK FAIL: regeneration moved % transferred tasks, expected 0', 2 - v_count;
  end if;

  -- A later standing-assignment change to a third driver must not steal the
  -- transferred point: the accepted transfer wins for that date.
  update public.delivery_destination_assignments
  set employee_code = v.employee_c,
      updated_at = now()
  where destination_customer_id = v.customer_x;

  perform public.generate_delivery_tasks(v.today_date);

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_x;

  if v_task.employee_code is distinct from v.employee_b then
    raise exception 'CHECK FAIL: a later assignment change moved X to %',
      v_task.employee_code;
  end if;

  -- The assignment push must skip a task covered by the accepted transfer.
  v_assignment_result := public.upsert_delivery_assignment(
    v.customer_x, v.employee_a, 1, 0, 'dryrun assignment push'
  );
  if (v_assignment_result->>'updated_pending_tasks')::integer is distinct from 0 then
    raise exception 'CHECK FAIL: assignment push updated % transferred tasks, expected 0',
      v_assignment_result->>'updated_pending_tasks';
  end if;

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_x;

  if v_task.employee_code is distinct from v.employee_b then
    raise exception 'CHECK FAIL: assignment push changed today''s X to %', v_task.employee_code;
  end if;

  update _delivery_transfer_dryrun
  set transfer_today = v_transfer_id;
end $$;

-- ---------------------------------------------------------------------------
-- 3) A completed point is never moved; tomorrow still belongs to A
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_transfer_dryrun%rowtype;
  v_result jsonb;
  v_transfer_id uuid;
  v_transfer_back uuid;
  v_decline_id uuid;
  v_cancel_id uuid;
  v_task public.delivery_tasks%rowtype;
  v_count integer;
  v_rejected boolean;
begin
  select * into v from _delivery_transfer_dryrun;
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role')::text,
    true
  );

  -- B completed X before handing the remaining point back to A.
  update public.delivery_tasks
  set status = 'completed',
      completed_at = now(),
      photo_path = 'DRYRUN/transfer/x.jpg'
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_x
    and employee_code = v.employee_b
    and status = 'pending';

  get diagnostics v_count = row_count;
  if v_count <> 1 then
    raise exception 'CHECK FAIL: completed % X rows, expected 1', v_count;
  end if;

  v_result := public.request_delivery_transfer(
    v.employee_b, v.employee_a, v.today_date, 'take back remaining points'
  );
  if (v_result->>'points')::integer is distinct from 1 then
    raise exception 'CHECK FAIL: B request points %, expected 1 (completed X excluded)',
      v_result->>'points';
  end if;
  v_transfer_back := (v_result->'transfer'->>'id')::uuid;

  v_result := public.respond_delivery_transfer(v_transfer_back, v.employee_a, true);
  if (v_result->>'moved_points')::integer is distinct from 1 then
    raise exception 'CHECK FAIL: B->A moved %, expected 1', v_result->>'moved_points';
  end if;

  -- Ensure the second accept sorts after the first even inside one transaction.
  update public.delivery_task_transfers
  set responded_at = now()
  where id = v_transfer_back;

  if not exists (
    select 1
    from public.delivery_task_transfers tr
    where tr.id = v_transfer_back
      and tr.moved_points = 1
      and tr.moved_quantity = 3
      and tr.moved_units = 2
  ) then
    raise exception 'CHECK FAIL: B->A did not store the moved 1/3/2 summary';
  end if;

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_x;

  if v_task.status <> 'completed' or v_task.employee_code is distinct from v.employee_b then
    raise exception 'CHECK FAIL: the completed X changed to % / %',
      v_task.status, v_task.employee_code;
  end if;

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_y;

  if v_task.status <> 'pending' or v_task.employee_code is distinct from v.employee_a then
    raise exception 'CHECK FAIL: Y is % / %, expected pending A',
      v_task.status, v_task.employee_code;
  end if;

  -- Chained accepted transfers (A->B then B->A) resolve in responded_at order.
  perform public.generate_delivery_tasks(v.today_date);

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_x;
  if v_task.status <> 'completed' or v_task.employee_code is distinct from v.employee_b then
    raise exception 'CHECK FAIL: regeneration rewrote the completed X';
  end if;

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_y;
  if v_task.employee_code is distinct from v.employee_a then
    raise exception 'CHECK FAIL: chained transfer did not return Y to A';
  end if;

  -- A one-off stop created after the transfer is an explicit, date-specific
  -- owner override; it keeps its driver until cancelled.
  insert into public.delivery_extra_stops(
    delivery_date, destination_customer_id, employee_code, units, note, created_at
  ) values (
    v.today_date, v.customer_y, v.employee_b, 2, 'later owner stop',
    now() + interval '1 minute'
  );

  perform public.generate_delivery_tasks(v.today_date);

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_y;

  if v_task.employee_code is distinct from v.employee_b then
    raise exception 'CHECK FAIL: a later one-off stop did not keep Y with B';
  end if;

  update public.delivery_extra_stops
  set cancelled_at = now()
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_y
    and cancelled_at is null;

  perform public.generate_delivery_tasks(v.today_date);

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.today_date
    and destination_customer_id = v.customer_y;

  if v_task.employee_code is distinct from v.employee_a then
    raise exception 'CHECK FAIL: cancelling the later stop did not restore Y to A';
  end if;

  -- Tomorrow is generated from the standing assignments and has no accepted
  -- transfer, so both points are A again.
  perform public.generate_delivery_tasks(v.tomorrow_date);

  select count(*) into v_count
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id in (v.customer_x, v.customer_y)
    and employee_code = v.employee_a
    and status = 'pending';

  if v_count <> 2 then
    raise exception 'CHECK FAIL: tomorrow has % A points, expected 2', v_count;
  end if;

  -- Decline path: tomorrow's points stay with A.
  v_result := public.request_delivery_transfer(
    v.employee_a, v.employee_b, v.tomorrow_date, 'dryrun decline'
  );
  v_decline_id := (v_result->'transfer'->>'id')::uuid;
  v_result := public.respond_delivery_transfer(v_decline_id, v.employee_b, false);

  if (v_result->'transfer'->>'status') is distinct from 'declined' then
    raise exception 'CHECK FAIL: decline status is %', v_result->'transfer'->>'status';
  end if;
  if (v_result->>'moved_points')::integer is distinct from 0 then
    raise exception 'CHECK FAIL: decline moved points';
  end if;

  select count(*) into v_count
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id in (v.customer_x, v.customer_y)
    and employee_code = v.employee_a
    and status = 'pending';
  if v_count <> 2 then
    raise exception 'CHECK FAIL: decline changed tomorrow''s A points';
  end if;

  -- Cancel: only the requester can cancel while pending.
  v_result := public.request_delivery_transfer(
    v.employee_a, v.employee_b, v.tomorrow_date, 'dryrun cancel'
  );
  v_cancel_id := (v_result->'transfer'->>'id')::uuid;

  v_rejected := false;
  begin
    perform public.cancel_delivery_transfer(v_cancel_id, v.employee_b);
  exception when sqlstate '42501' then
    if sqlerrm not like '%delivery_transfer_not_requester%' then
      raise exception 'CHECK FAIL: unexpected cancel error: %', sqlerrm;
    end if;
    v_rejected := true;
  end;
  if not v_rejected then
    raise exception 'CHECK FAIL: the recipient cancelled the request';
  end if;

  v_result := public.cancel_delivery_transfer(v_cancel_id, v.employee_a);
  if (v_result->'transfer'->>'status') is distinct from 'cancelled' then
    raise exception 'CHECK FAIL: cancel status is %', v_result->'transfer'->>'status';
  end if;

  select count(*) into v_count
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id in (v.customer_x, v.customer_y)
    and employee_code = v.employee_a
    and status = 'pending';
  if v_count <> 2 then
    raise exception 'CHECK FAIL: cancel changed tomorrow''s A points';
  end if;

  update _delivery_transfer_dryrun
  set transfer_tomorrow_decline = v_decline_id,
      transfer_tomorrow_cancel = v_cancel_id;
end $$;

-- ---------------------------------------------------------------------------
-- 3b) Accepting rechecks that the recipient is still an active driver
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_transfer_dryrun%rowtype;
  v_transfer_id uuid;
  v_rejected boolean := false;
  v_task public.delivery_tasks%rowtype;
begin
  select * into v from _delivery_transfer_dryrun;
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role')::text,
    true
  );

  insert into public.delivery_task_transfers(
    delivery_date, from_employee_code, to_employee_code,
    destination_customer_ids, status, note
  ) values (
    v.tomorrow_date, v.employee_a, v.employee_b,
    array[v.customer_x], 'pending', 'inactive recipient dryrun'
  )
  returning id into v_transfer_id;

  update public.delivery_driver_settings
  set active = false
  where employee_code = v.employee_b;

  begin
    perform public.respond_delivery_transfer(v_transfer_id, v.employee_b, true);
  exception when sqlstate '22023' then
    if sqlerrm not like '%delivery_transfer_recipient_unavailable%' then
      raise exception 'CHECK FAIL: unexpected inactive accept error: %', sqlerrm;
    end if;
    v_rejected := true;
  end;
  if not v_rejected then
    raise exception 'CHECK FAIL: an inactive driver accepted a handover';
  end if;

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.customer_x;

  if v_task.employee_code is distinct from v.employee_a then
    raise exception 'CHECK FAIL: inactive accept moved tomorrow''s X to %',
      v_task.employee_code;
  end if;

  update public.delivery_driver_settings
  set active = true
  where employee_code = v.employee_b;

  delete from public.delivery_task_transfers where id = v_transfer_id;
end $$;

-- ---------------------------------------------------------------------------
-- 4) A stale pending request of a past date becomes expired on the next read
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_transfer_dryrun%rowtype;
  v_transfer_id uuid;
  v_status text;
  v_reported_status text;
  v_management jsonb;
begin
  select * into v from _delivery_transfer_dryrun;
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role')::text,
    true
  );

  insert into public.delivery_task_transfers(
    delivery_date, from_employee_code, to_employee_code,
    destination_customer_ids, status, note
  ) values (
    v.past_date, v.employee_a, v.employee_b,
    array[v.customer_x], 'pending', 'stale dryrun request'
  )
  returning id into v_transfer_id;

  -- The management view must report a past pending request as expired even
  -- before any driver opens the transfer screen (and must not rewrite it).
  v_management := public.list_delivery_transfers(v.past_date, v.past_date);

  select elem->>'status'
  into v_reported_status
  from jsonb_array_elements(v_management) elem
  where (elem->>'id')::uuid = v_transfer_id;

  if v_reported_status is distinct from 'expired' then
    raise exception 'CHECK FAIL: management reported past request as %', v_reported_status;
  end if;

  select status into v_status
  from public.delivery_task_transfers
  where id = v_transfer_id;

  if v_status <> 'pending' then
    raise exception 'CHECK FAIL: management read persisted % instead of pending', v_status;
  end if;

  perform public.list_my_delivery_transfers(v.employee_a);

  select status into v_status
  from public.delivery_task_transfers
  where id = v_transfer_id;

  if v_status <> 'expired' then
    raise exception 'CHECK FAIL: stale request is %, expected expired', v_status;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 5) delivery_units_by_day credits B for today's completed moved point
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_transfer_dryrun%rowtype;
  v_units numeric;
begin
  select * into v from _delivery_transfer_dryrun;
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role')::text,
    true
  );

  select u.units into v_units
  from public.delivery_units_by_day(v.today_date, v.today_date) u
  where u.employee_code = v.employee_b;

  if v_units is null or v_units <> 1.5 then
    raise exception 'CHECK FAIL: B today units %, expected base 0.5 + X 1.0', v_units;
  end if;

  if exists (
    select 1
    from public.delivery_units_by_day(v.today_date, v.today_date) u
    where u.employee_code = v.employee_a
  ) then
    raise exception 'CHECK FAIL: A was credited for a day with no completed point';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 5b) Accept moves only the destinations still owned by the sender; the
--     request-time snapshot must not steal a stop moved to another driver.
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_transfer_dryrun%rowtype;
  v_result jsonb;
  v_transfer_id uuid;
  v_task public.delivery_tasks%rowtype;
  v_management jsonb;
begin
  select * into v from _delivery_transfer_dryrun;
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role')::text,
    true
  );

  v_result := public.request_delivery_transfer(
    v.employee_a, v.employee_b, v.tomorrow_date, 'partial accept'
  );
  v_transfer_id := (v_result->'transfer'->>'id')::uuid;
  if (v_result->>'points')::integer is distinct from 2 then
    raise exception 'CHECK FAIL: partial request points %, expected 2',
      v_result->>'points';
  end if;

  -- The owner moves X to C after the request but before B accepts.
  insert into public.delivery_extra_stops(
    delivery_date, destination_customer_id, employee_code, units, note, created_at
  ) values (
    v.tomorrow_date, v.customer_x, v.employee_c, 1, 'moved before accept',
    now() + interval '1 minute'
  );

  perform public.generate_delivery_tasks(v.tomorrow_date);

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.customer_x;
  if v_task.employee_code is distinct from v.employee_c then
    raise exception 'CHECK FAIL: pre-accept move left X with %', v_task.employee_code;
  end if;

  v_result := public.respond_delivery_transfer(v_transfer_id, v.employee_b, true);
  if (v_result->>'moved_points')::integer is distinct from 1 then
    raise exception 'CHECK FAIL: partial accept moved %, expected 1',
      v_result->>'moved_points';
  end if;

  if not exists (
    select 1
    from public.delivery_task_transfers tr
    where tr.id = v_transfer_id
      and tr.moved_points = 1
      and tr.moved_destination_customer_ids = array[v.customer_y]
  ) then
    raise exception 'CHECK FAIL: accept did not store only Y as moved';
  end if;

  -- A later refresh must use the moved ids, not the X/Y request snapshot.
  perform public.generate_delivery_tasks(v.tomorrow_date);

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.customer_x;
  if v_task.employee_code is distinct from v.employee_c then
    raise exception 'CHECK FAIL: refresh stole the pre-accept X to %',
      v_task.employee_code;
  end if;

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.customer_y;
  if v_task.employee_code is distinct from v.employee_b then
    raise exception 'CHECK FAIL: refresh did not keep the moved Y with B';
  end if;

  v_management := public.list_delivery_transfers(v.tomorrow_date, v.tomorrow_date);
  if not exists (
    select 1
    from jsonb_array_elements(v_management) elem
    where (elem->>'id')::uuid = v_transfer_id
      and (elem->>'requested_points')::integer = 2
      and (elem->>'points')::integer = 1
      and (elem->>'moved_points')::integer = 1
  ) then
    raise exception 'CHECK FAIL: partial management summary is wrong: %', v_management;
  end if;

  -- X was not moved by the accept, so the owner can still reassign it. The
  -- legacy push must skip only Y (the actually moved id), not the X snapshot.
  update public.delivery_extra_stops
  set cancelled_at = now()
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.customer_x
    and cancelled_at is null;

  v_result := public.upsert_delivery_assignment(
    v.customer_x, v.employee_a, 1, 0, 'partial accept owner push'
  );
  if (v_result->>'updated_pending_tasks')::integer is distinct from 1 then
    raise exception 'CHECK FAIL: owner push updated %, expected 1 (X only)',
      v_result->>'updated_pending_tasks';
  end if;

  perform public.generate_delivery_tasks(v.tomorrow_date);

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.customer_x;
  if v_task.employee_code is distinct from v.employee_a then
    raise exception 'CHECK FAIL: owner push did not keep X with A';
  end if;

  select * into v_task
  from public.delivery_tasks
  where delivery_date = v.tomorrow_date
    and destination_customer_id = v.customer_y;
  if v_task.employee_code is distinct from v.employee_b then
    raise exception 'CHECK FAIL: owner push moved the accepted Y away from B';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 6) The transfer table and RPCs are closed to browser roles
-- ---------------------------------------------------------------------------
do $$
declare
  v _delivery_transfer_dryrun%rowtype;
  v_signature text;
begin
  select * into v from _delivery_transfer_dryrun;

  if not exists (
    select 1
    from pg_class c
    where c.oid = 'public.delivery_task_transfers'::regclass
      and c.relrowsecurity
  ) then
    raise exception 'CHECK FAIL: delivery_task_transfers has RLS disabled';
  end if;

  if exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'delivery_task_transfers'
  ) then
    raise exception 'CHECK FAIL: delivery_task_transfers has a browser policy';
  end if;

  if has_table_privilege('anon', 'public.delivery_task_transfers', 'SELECT')
     or has_table_privilege('anon', 'public.delivery_task_transfers', 'INSERT')
     or has_table_privilege('anon', 'public.delivery_task_transfers', 'UPDATE')
     or has_table_privilege('anon', 'public.delivery_task_transfers', 'DELETE') then
    raise exception 'CHECK FAIL: anon has delivery_task_transfers table privileges';
  end if;

  if has_table_privilege('authenticated', 'public.delivery_task_transfers', 'SELECT')
     or has_table_privilege('authenticated', 'public.delivery_task_transfers', 'INSERT')
     or has_table_privilege('authenticated', 'public.delivery_task_transfers', 'UPDATE')
     or has_table_privilege('authenticated', 'public.delivery_task_transfers', 'DELETE') then
    raise exception 'CHECK FAIL: authenticated has delivery_task_transfers table privileges';
  end if;

  foreach v_signature in array array[
    'public.request_delivery_transfer(text,text,date,text)',
    'public.respond_delivery_transfer(uuid,text,boolean)',
    'public.cancel_delivery_transfer(uuid,text)',
    'public.list_my_delivery_transfers(text)'
  ] loop
    if has_function_privilege('anon', v_signature, 'EXECUTE') then
      raise exception 'CHECK FAIL: anon can execute %', v_signature;
    end if;
    if has_function_privilege('authenticated', v_signature, 'EXECUTE') then
      raise exception 'CHECK FAIL: authenticated can execute %', v_signature;
    end if;
    if not has_function_privilege('service_role', v_signature, 'EXECUTE') then
      raise exception 'CHECK FAIL: service_role cannot execute %', v_signature;
    end if;
  end loop;

  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claim.role', '', true);
  perform set_config('request.jwt.claims', '', true);
end $$;
