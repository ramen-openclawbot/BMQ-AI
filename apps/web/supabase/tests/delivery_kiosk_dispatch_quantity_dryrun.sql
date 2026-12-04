-- ============================================================================
-- Rollback-only dry run: kiosk dispatch quantity on delivery points.
--
-- Run from the repository root (psql is required because this file includes the
-- new migration with \i so the whole run is one transaction):
--
--   psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
--     -f apps/web/supabase/tests/delivery_kiosk_dispatch_quantity_dryrun.sql
--
-- The file starts a transaction, applies 20261204170000 (re-runnable), seeds
-- throwaway customers / kiosk locations / dispatches, asserts, and ends with
-- ROLLBACK. A failed assertion aborts the transaction and the psql session, so
-- no real delivery, notification or CRM row is left behind either way.
--
-- Prefer a staging copy or off-hours. This file sets a short lock_timeout and a
-- statement_timeout right after BEGIN so an accidental run against a shared
-- database fails fast instead of holding DDL/backfill locks during working
-- hours.
--
-- Covered:
--   1. Dispatch queued AFTER tasks were generated (refresh trigger).
--   2. Dispatch queued BEFORE tasks were generated (insert trigger).
--   3. Two regenerations keep the same quantity and do not duplicate the note.
--   4. Approved late warehouse corrections are overlaid per kiosk location:
--      two kiosks can be corrected independently, the latest correction per
--      location wins even when an older one is retried later, and an unapproved
--      draft is ignored until approved.
--   5. A completed kiosk task keeps its values and is not falsely flagged when
--      nothing changed, but is flagged when a new dealer order, an edited
--      extra-stop note, or a changed dispatch appears afterwards.
--   6. A pending task is reset to 0 / [] / standing note when a re-queued
--      dispatch drops its location or totals zero.
--   7. Two kiosk locations mapped to the same CRM customer are summed.
--   8. Owner-reopened tasks are not enriched/reset by either trigger.
--   9. A dealer-order destination is not overridden, and its driver/units stay.
--  10. An unmapped location and a zero-total dispatch leave the task as today.
--  11. The migration maps HCM001-BV / HCM004-BHN only when both rows exist.
-- ============================================================================
\set ON_ERROR_STOP on

begin;

set local lock_timeout = '5s';
set local statement_timeout = '180s';

\i apps/web/supabase/migrations/20261204170000_delivery_kiosk_dispatch_quantity.sql

do $$
declare
  v_owner uuid;
  v_period_id uuid;
  v_suffix text := substr(md5(clock_timestamp()::text), 1, 8);
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_date_after date := (now() at time zone 'Asia/Ho_Chi_Minh')::date + 400;
  v_date_before date := (now() at time zone 'Asia/Ho_Chi_Minh')::date + 401;
  v_date_zero date := (now() at time zone 'Asia/Ho_Chi_Minh')::date + 402;
  v_date_multi date := (now() at time zone 'Asia/Ho_Chi_Minh')::date + 403;
  v_emp text := 'DRYRUN-KIOSK-' || v_suffix;

  v_c_after uuid;
  v_c_before uuid;
  v_c_unmapped uuid;
  v_c_dealer uuid;
  v_c_extra uuid;
  v_c_zero uuid;
  v_c_reset uuid;
  v_c_multi uuid;

  v_code_after text := 'DRYRUN-KIOSK-' || v_suffix || '-A';
  v_code_before text := 'DRYRUN-KIOSK-' || v_suffix || '-B';
  v_code_extra text := 'DRYRUN-KIOSK-' || v_suffix || '-E';
  v_code_dealer text := 'DRYRUN-KIOSK-' || v_suffix || '-D';
  v_code_zero text := 'DRYRUN-KIOSK-' || v_suffix || '-Z';
  v_code_reset text := 'DRYRUN-KIOSK-' || v_suffix || '-R';
  v_code_multi_a text := 'DRYRUN-KIOSK-' || v_suffix || '-M1';
  v_code_multi_b text := 'DRYRUN-KIOSK-' || v_suffix || '-M2';

  v_loc_multi_a_id uuid;
  v_loc_multi_b_id uuid;
  v_report_multi_a uuid;
  v_report_multi_b uuid;
  v_loc_before_id uuid;
  v_report_before uuid;
  v_correction_multi_id uuid;

  v_sku_id uuid;
  v_sku_code text;
  v_sku_name text;
  v_sku_unit text;
  v_order_id uuid;

  v_notif_after uuid;
  v_notif_before uuid;
  v_notif_zero uuid;
  v_notif_multi uuid;
  v_snapshot jsonb;

  v_task public.delivery_tasks%rowtype;
  v_quantity numeric;
  v_items jsonb;
  v_note text;
  v_flag boolean;
begin
  -- -------------------------------------------------------------------------
  -- Permissions for generate_delivery_tasks (owner can edit payroll).
  -- -------------------------------------------------------------------------
  select ur.user_id
  into v_owner
  from public.user_roles ur
  where ur.role = 'owner'
  order by ur.user_id
  limit 1;

  if v_owner is null then
    raise exception 'CHECK FAIL: no owner user_roles row for generate_delivery_tasks';
  end if;

  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config(
    'request.jwt.claims',
    json_build_object('sub', v_owner, 'role', 'authenticated')::text,
    true
  );

  -- -------------------------------------------------------------------------
  -- Throwaway driver and customers.
  -- -------------------------------------------------------------------------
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
      'DRYRUN-KIOSK-' || v_suffix,
      'Dry run kiosk dispatch period',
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
    v_period_id, v_emp, 'Dry Run Kiosk Driver', 'Giao hàng', 'delivery',
    2000000, 0.5
  )
  on conflict (period_id, employee_code) do nothing;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN KIOSK AFTER ' || v_suffix, 'Dry run after address', 'b2b', true)
  returning id into v_c_after;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN KIOSK BEFORE ' || v_suffix, 'Dry run before address', 'b2b', true)
  returning id into v_c_before;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN KIOSK UNMAPPED ' || v_suffix, 'Dry run unmapped address', 'b2b', true)
  returning id into v_c_unmapped;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN KIOSK DEALER ' || v_suffix, 'Dry run dealer address', 'b2b', true)
  returning id into v_c_dealer;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN KIOSK EXTRA ' || v_suffix, 'Dry run extra address', 'b2b', true)
  returning id into v_c_extra;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN KIOSK ZERO ' || v_suffix, 'Dry run zero address', 'b2b', true)
  returning id into v_c_zero;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN KIOSK RESET ' || v_suffix, 'Dry run reset address', 'b2b', true)
  returning id into v_c_reset;

  insert into public.mini_crm_customers(customer_name, address, customer_group, is_active)
  values ('DRYRUN KIOSK MULTI ' || v_suffix, 'Dry run multi address', 'b2b', true)
  returning id into v_c_multi;

  insert into public.delivery_destination_assignments(
    destination_customer_id, employee_code, units, sort_order, active, weekdays
  ) values
    (v_c_after, v_emp, 2, 10, true,
      array[extract(isodow from v_date_after)::smallint]),
    (v_c_before, v_emp, 2, 11, true,
      array[extract(isodow from v_date_before)::smallint]),
    (v_c_unmapped, v_emp, 2, 12, true,
      array[extract(isodow from v_date_after)::smallint]),
    (v_c_dealer, v_emp, 2, 13, true,
      array[extract(isodow from v_date_after)::smallint]),
    (v_c_zero, v_emp, 2, 14, true,
      array[extract(isodow from v_date_zero)::smallint]),
    (v_c_reset, v_emp, 2, 15, true,
      array[extract(isodow from v_date_after)::smallint]),
    (v_c_multi, v_emp, 2, 16, true,
      array[extract(isodow from v_date_multi)::smallint]);

  -- One-off stop: its "Giao thêm" note must survive dispatch enrichment.
  insert into public.delivery_extra_stops(
    delivery_date, destination_customer_id, employee_code, units, note
  ) values (
    v_date_after, v_c_extra, v_emp, 1.5, 'Giao trước 6h'
  );

  -- Kiosk report locations. v_c_unmapped deliberately has no row.
  insert into public.kiosk_report_locations(
    location_code, location_name, active, delivery_customer_id
  ) values
    (v_code_after, 'Dry run kiosk after', true, v_c_after),
    (v_code_before, 'Dry run kiosk before', true, v_c_before),
    (v_code_extra, 'Dry run kiosk extra', true, v_c_extra),
    (v_code_dealer, 'Dry run kiosk dealer', true, v_c_dealer),
    (v_code_zero, 'Dry run kiosk zero', true, v_c_zero),
    (v_code_reset, 'Dry run kiosk reset', true, v_c_reset),
    (v_code_multi_a, 'Dry run kiosk multi A', true, v_c_multi),
    (v_code_multi_b, 'Dry run kiosk multi B', true, v_c_multi);

  select id into v_loc_multi_a_id
  from public.kiosk_report_locations
  where location_code = v_code_multi_a;

  select id into v_loc_multi_b_id
  from public.kiosk_report_locations
  where location_code = v_code_multi_b;

  -- Two submitted reports so each approved correction can be attributed to one
  -- kiosk location via source_snapshot.report_id.
  insert into public.kiosk_daily_reports(
    location_id, report_date, status, submitted_at,
    staff_name_snapshot, staff_phone_normalized_snapshot, location_name_snapshot
  ) values (
    v_loc_multi_a_id, v_date_multi - 1, 'submitted', now(),
    'Dry Run Multi A', '84900000000', 'Dry Run Multi A'
  )
  returning id into v_report_multi_a;

  insert into public.kiosk_daily_reports(
    location_id, report_date, status, submitted_at,
    staff_name_snapshot, staff_phone_normalized_snapshot, location_name_snapshot
  ) values (
    v_loc_multi_b_id, v_date_multi - 1, 'submitted', now(),
    'Dry Run Multi B', '84900000001', 'Dry Run Multi B'
  )
  returning id into v_report_multi_b;

  -- A submitted report for the "before" kiosk so its approved correction can
  -- be attributed to the right location.
  select id into v_loc_before_id
  from public.kiosk_report_locations
  where location_code = v_code_before;

  insert into public.kiosk_daily_reports(
    location_id, report_date, status, submitted_at,
    staff_name_snapshot, staff_phone_normalized_snapshot, location_name_snapshot
  ) values (
    v_loc_before_id, v_date_before - 1, 'submitted', now(),
    'Dry Run Before', '84900000002', 'Dry Run Before'
  )
  returning id into v_report_before;

  -- A real dealer order for v_c_dealer. It must keep its own quantity/items/note
  -- even though the same customer is also kiosk-mapped.
  select s.id, s.sku_code, s.product_name, s.unit
  into v_sku_id, v_sku_code, v_sku_name, v_sku_unit
  from public.product_skus s
  where upper(s.sku_code) = 'BMQ-001'
  order by s.created_at
  limit 1;

  if v_sku_id is null then
    select s.id, s.sku_code, s.product_name, s.unit
    into v_sku_id, v_sku_code, v_sku_name, v_sku_unit
    from public.product_skus s
    order by s.sku_code
    limit 1;
  end if;

  if v_sku_id is null then
    raise exception 'CHECK FAIL: no product_skus row to seed a dealer order';
  end if;

  insert into public.dealer_orders(
    order_number, customer_id, status, requested_delivery_date, is_test, delivery_note
  ) values (
    'DRYRUN-KIOSK-ORDER-' || v_suffix,
    v_c_dealer,
    'confirmed',
    v_date_after,
    false,
    'dryrun dealer note'
  )
  returning id into v_order_id;

  insert into public.dealer_order_items(
    order_id, sku_id, sku_code, product_name, unit, quantity,
    unit_price_vnd, line_total_vnd
  ) values (
    v_order_id, v_sku_id, v_sku_code, v_sku_name, coalesce(v_sku_unit, 'que'), 7,
    0, 0
  );

  -- -------------------------------------------------------------------------
  -- 1) Dispatch queued AFTER tasks were generated.
  -- -------------------------------------------------------------------------
  perform public.generate_delivery_tasks(v_date_after);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_after;

  if v_task.id is null then
    raise exception 'CHECK FAIL: after-order kiosk task was not generated';
  end if;
  if v_task.quantity <> 0
     or v_task.items <> '[]'::jsonb
     or v_task.dealer_note is distinct from 'Giao cố định' then
    raise exception 'CHECK FAIL: without a dispatch the standing task must stay quantity 0 / [] / Giao cố định';
  end if;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_unmapped;

  if v_task.id is null
     or v_task.quantity <> 0
     or v_task.dealer_note is distinct from 'Giao cố định' then
    raise exception 'CHECK FAIL: unmapped standing task must start as today';
  end if;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_extra;

  if v_task.id is null
     or v_task.quantity <> 0
     or position('Giao thêm' in coalesce(v_task.dealer_note, '')) = 0 then
    raise exception 'CHECK FAIL: extra-stop task must start as a Giao thêm point';
  end if;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_reset;

  if v_task.id is null or v_task.quantity <> 0 then
    raise exception 'CHECK FAIL: reset fixture task must start at 0';
  end if;

  -- Same physical total for the "before" date: 100 + 5 + 2 + 1 = 108.
  v_snapshot := jsonb_build_object(
    'source', 'baocao.banhmique.vn',
    'order_date', v_date_after::text,
    'locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_after,
        'orderQuantity', 100,
        'shortageQuantity', 5,
        'returnsQuantity', 2,
        'wasteQuantity', 1
      ),
      jsonb_build_object(
        'locationCode', v_code_extra,
        'orderQuantity', 20,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      ),
      jsonb_build_object(
        'locationCode', v_code_dealer,
        'orderQuantity', 50,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      ),
      jsonb_build_object(
        'locationCode', v_code_reset,
        'orderQuantity', 30,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      ),
      jsonb_build_object(
        'locationCode', 'DRYRUN-KIOSK-' || v_suffix || '-NOBODY',
        'orderQuantity', 9,
        'shortageQuantity', 1,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      )
    )
  );

  insert into public.dealer_order_notifications(
    order_id, notification_type, digest_date, channel, group_name,
    message_body, source_snapshot, status, attempt_count, max_attempts,
    next_attempt_at
  ) values (
    null, 'warehouse_kiosk_bread_dispatch', v_date_after, 'zalo_gmf',
    'BMQ - Kho Tân Tạo', 'dryrun dispatch after ' || v_suffix,
    v_snapshot, 'pending', 0, 5, now()
  )
  returning id into v_notif_after;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_after;

  if v_task.quantity <> 108 then
    raise exception 'CHECK FAIL: after-dispatch quantity is %, expected 108', v_task.quantity;
  end if;
  if jsonb_array_length(v_task.items) <> 1
     or v_task.items->0->>'sku_code' is distinct from 'BMQ-001'
     or (v_task.items->0->>'quantity')::numeric <> 108 then
    raise exception 'CHECK FAIL: after-dispatch items must be one BMQ-001 line of 108';
  end if;
  if position('đặt 100 que' in coalesce(v_task.dealer_note, '')) = 0
     or position('bù 5 que' in coalesce(v_task.dealer_note, '')) = 0
     or position('đổi 3 que' in coalesce(v_task.dealer_note, '')) = 0 then
    raise exception 'CHECK FAIL: after-dispatch note must show đặt/bù/đổi: %', v_task.dealer_note;
  end if;
  if v_task.employee_code is distinct from v_emp or v_task.units <> 2 then
    raise exception 'CHECK FAIL: enrichment changed the driver or units';
  end if;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_extra;

  if v_task.quantity <> 20 then
    raise exception 'CHECK FAIL: extra-stop kiosk quantity is %, expected 20', v_task.quantity;
  end if;
  if position('Giao thêm' in coalesce(v_task.dealer_note, '')) = 0
     or position('Giao trước 6h' in coalesce(v_task.dealer_note, '')) = 0
     or position('đặt 20 que' in coalesce(v_task.dealer_note, '')) = 0 then
    raise exception 'CHECK FAIL: extra-stop note was not preserved: %', v_task.dealer_note;
  end if;
  if v_task.employee_code is distinct from v_emp or v_task.units <> 1.5 then
    raise exception 'CHECK FAIL: extra-stop driver or units changed';
  end if;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_unmapped;

  if v_task.quantity <> 0
     or v_task.items <> '[]'::jsonb
     or v_task.dealer_note is distinct from 'Giao cố định' then
    raise exception 'CHECK FAIL: unmapped location was touched by the dispatch';
  end if;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_dealer;

  if v_task.quantity <> 7
     or coalesce(cardinality(v_task.order_ids), 0) <> 1
     or jsonb_array_length(v_task.items) <> 1
     or (v_task.items->0->>'quantity')::numeric <> 7
     or v_task.dealer_note is distinct from 'dryrun dealer note' then
    raise exception 'CHECK FAIL: dealer-order destination was overridden by the kiosk dispatch';
  end if;
  if v_task.employee_code is distinct from v_emp or v_task.units <> 2 then
    raise exception 'CHECK FAIL: dealer destination driver or units changed';
  end if;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_reset;

  if v_task.quantity <> 30 then
    raise exception 'CHECK FAIL: reset fixture quantity is %, expected 30', v_task.quantity;
  end if;

  -- Two regenerations must keep the enriched values and not append the note.
  perform public.generate_delivery_tasks(v_date_after);
  perform public.generate_delivery_tasks(v_date_after);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_after;

  if v_task.quantity <> 108
     or (v_task.items->0->>'quantity')::numeric <> 108
     or v_task.dealer_note is distinct from 'đặt 100 que · bù 5 que · đổi 3 que' then
    raise exception 'CHECK FAIL: after two regenerations the kiosk task changed: % / %',
      v_task.quantity, v_task.dealer_note;
  end if;
  if (length(v_task.dealer_note) - length(replace(v_task.dealer_note, 'đặt ', '')))
       / length('đặt ') <> 1 then
    raise exception 'CHECK FAIL: regenerated kiosk note duplicated đặt: %', v_task.dealer_note;
  end if;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_extra;

  if v_task.quantity <> 20
     or (length(v_task.dealer_note) - length(replace(v_task.dealer_note, 'Giao thêm', '')))
          / length('Giao thêm') <> 1 then
    raise exception 'CHECK FAIL: extra-stop note duplicated after regeneration: %', v_task.dealer_note;
  end if;

  -- -------------------------------------------------------------------------
  -- 2) Dispatch queued BEFORE tasks were generated, snapshot change, approved
  --    correction, and completed-task flagging.
  -- -------------------------------------------------------------------------
  v_snapshot := jsonb_build_object(
    'source', 'baocao.banhmique.vn',
    'order_date', v_date_before::text,
    'locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_before,
        'orderQuantity', 100,
        'shortageQuantity', 5,
        'returnsQuantity', 2,
        'wasteQuantity', 1
      )
    )
  );

  insert into public.dealer_order_notifications(
    order_id, notification_type, digest_date, channel, group_name,
    message_body, source_snapshot, status, attempt_count, max_attempts,
    next_attempt_at
  ) values (
    null, 'warehouse_kiosk_bread_dispatch', v_date_before, 'zalo_gmf',
    'BMQ - Kho Tân Tạo', 'dryrun dispatch before ' || v_suffix,
    v_snapshot, 'pending', 0, 5, now()
  )
  returning id into v_notif_before;

  perform public.generate_delivery_tasks(v_date_before);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_before
    and destination_customer_id = v_c_before;

  if v_task.id is null or v_task.quantity <> 108 then
    raise exception 'CHECK FAIL: before-order kiosk task quantity is %, expected 108',
      v_task.quantity;
  end if;
  if position('đặt 100 que' in coalesce(v_task.dealer_note, '')) = 0
     or position('bù 5 que' in coalesce(v_task.dealer_note, '')) = 0
     or position('đổi 3 que' in coalesce(v_task.dealer_note, '')) = 0 then
    raise exception 'CHECK FAIL: before-order note must show đặt/bù/đổi: %', v_task.dealer_note;
  end if;

  -- A snapshot change must refresh the already generated pending task.
  v_snapshot := jsonb_build_object(
    'source', 'baocao.banhmique.vn',
    'order_date', v_date_before::text,
    'locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_before,
        'orderQuantity', 45,
        'shortageQuantity', 5,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      )
    )
  );

  update public.dealer_order_notifications
  set source_snapshot = v_snapshot,
      updated_at = now()
  where id = v_notif_before;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_before
    and destination_customer_id = v_c_before;

  if v_task.quantity <> 50 then
    raise exception 'CHECK FAIL: snapshot change did not refresh quantity: %, expected 50',
      v_task.quantity;
  end if;
  if position('đặt 45 que' in coalesce(v_task.dealer_note, '')) = 0
     or position('bù 5 que' in coalesce(v_task.dealer_note, '')) = 0
     or position('đổi 0 que' in coalesce(v_task.dealer_note, '')) = 0 then
    raise exception 'CHECK FAIL: refreshed note must show the new đặt/bù/đổi: %',
      v_task.dealer_note;
  end if;

  perform public.generate_delivery_tasks(v_date_before);
  perform public.generate_delivery_tasks(v_date_before);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_before
    and destination_customer_id = v_c_before;

  if v_task.quantity <> 50
     or v_task.dealer_note is distinct from 'đặt 45 que · bù 5 que · đổi 0 que' then
    raise exception 'CHECK FAIL: before-order task changed after two regenerations: % / %',
      v_task.quantity, v_task.dealer_note;
  end if;

  -- An approved warehouse correction supersedes the original dispatch row.
  v_snapshot := jsonb_build_object(
    'approved_by_owner', true,
    'approval_status', 'approved',
    'full_replacement', true,
    'report_id', v_report_before,
    'report_updated_at', now() - interval '2 hours',
    'corrected_locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_before,
        'orderQuantity', 30,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      )
    )
  );

  insert into public.dealer_order_notifications(
    order_id, notification_type, digest_date, channel, group_name,
    message_body, source_snapshot, status, attempt_count, max_attempts,
    next_attempt_at
  ) values (
    null, 'production_bread_order_correction', v_date_before, 'zalo_gmf',
    'BMQ - Kho Tân Tạo', 'dryrun approved correction ' || v_suffix,
    v_snapshot, 'pending', 0, 5, now()
  );

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_before
    and destination_customer_id = v_c_before;

  if v_task.quantity <> 30
     or v_task.dealer_note is distinct from 'đặt 30 que · bù 0 que · đổi 0 que' then
    raise exception 'CHECK FAIL: approved correction did not replace the task: % / %',
      v_task.quantity, v_task.dealer_note;
  end if;

  perform public.generate_delivery_tasks(v_date_before);
  perform public.generate_delivery_tasks(v_date_before);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_before
    and destination_customer_id = v_c_before;

  if v_task.quantity <> 30 then
    raise exception 'CHECK FAIL: approved correction did not survive regeneration: %', v_task.quantity;
  end if;

  -- Complete at 30, then correct the approved dispatch to 25: values stay, the
  -- owner is flagged because the dispatch really changed.
  update public.delivery_tasks
  set status = 'completed',
      completed_at = now()
  where delivery_date = v_date_before
    and destination_customer_id = v_c_before;

  select quantity, items, dealer_note, changed_after_completion
  into v_quantity, v_items, v_note, v_flag
  from public.delivery_tasks
  where delivery_date = v_date_before
    and destination_customer_id = v_c_before;

  perform public.generate_delivery_tasks(v_date_before);
  perform public.generate_delivery_tasks(v_date_before);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_before
    and destination_customer_id = v_c_before;

  if v_task.quantity <> v_quantity
     or v_task.items <> v_items
     or v_task.dealer_note is distinct from v_note then
    raise exception 'CHECK FAIL: completed before-order kiosk task was rewritten';
  end if;
  if v_task.changed_after_completion then
    raise exception 'CHECK FAIL: completed before-order kiosk task was falsely flagged';
  end if;

  v_snapshot := jsonb_build_object(
    'approved_by_owner', true,
    'approval_status', 'approved',
    'full_replacement', true,
    'report_id', v_report_before,
    'report_updated_at', now() - interval '1 hour',
    'corrected_locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_before,
        'orderQuantity', 25,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      )
    )
  );

  update public.dealer_order_notifications
  set source_snapshot = v_snapshot,
      updated_at = now()
  where notification_type = 'production_bread_order_correction'
    and digest_date = v_date_before
    and group_name = 'BMQ - Kho Tân Tạo';

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_before
    and destination_customer_id = v_c_before;

  if v_task.quantity <> v_quantity
     or v_task.items <> v_items
     or v_task.dealer_note is distinct from v_note then
    raise exception 'CHECK FAIL: approved correction rewrote a completed task';
  end if;
  if not v_task.changed_after_completion then
    raise exception 'CHECK FAIL: a changed dispatch after completion was not flagged';
  end if;

  perform public.generate_delivery_tasks(v_date_before);
  perform public.generate_delivery_tasks(v_date_before);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_before
    and destination_customer_id = v_c_before;

  if v_task.quantity <> v_quantity
     or not v_task.changed_after_completion then
    raise exception 'CHECK FAIL: completed correction task did not keep its audit flag';
  end if;

  -- -------------------------------------------------------------------------
  -- 3) Completed kiosk task: no false flag when unchanged, but a new dealer
  --    order after completion is never hidden.
  -- -------------------------------------------------------------------------
  update public.delivery_tasks
  set status = 'completed',
      completed_at = now()
  where delivery_date = v_date_after
    and destination_customer_id = v_c_after;

  select quantity, items, dealer_note, changed_after_completion
  into v_quantity, v_items, v_note, v_flag
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_after;

  perform public.generate_delivery_tasks(v_date_after);
  perform public.generate_delivery_tasks(v_date_after);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_after;

  if v_task.status is distinct from 'completed' then
    raise exception 'CHECK FAIL: completed kiosk task changed status to %', v_task.status;
  end if;
  if v_task.quantity <> v_quantity
     or v_task.items <> v_items
     or v_task.dealer_note is distinct from v_note then
    raise exception 'CHECK FAIL: completed kiosk task was rewritten on regeneration';
  end if;
  if v_task.changed_after_completion then
    raise exception 'CHECK FAIL: completed kiosk task was falsely flagged changed_after_completion';
  end if;

  insert into public.dealer_orders(
    order_number, customer_id, status, requested_delivery_date, is_test, delivery_note
  ) values (
    'DRYRUN-KIOSK-LATE-' || v_suffix,
    v_c_after,
    'confirmed',
    v_date_after,
    false,
    'late dealer note'
  )
  returning id into v_order_id;

  insert into public.dealer_order_items(
    order_id, sku_id, sku_code, product_name, unit, quantity,
    unit_price_vnd, line_total_vnd
  ) values (
    v_order_id, v_sku_id, v_sku_code, v_sku_name, coalesce(v_sku_unit, 'que'), 7,
    0, 0
  );

  perform public.generate_delivery_tasks(v_date_after);
  perform public.generate_delivery_tasks(v_date_after);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_after;

  if v_task.quantity <> v_quantity
     or v_task.items <> v_items
     or v_task.dealer_note is distinct from v_note then
    raise exception 'CHECK FAIL: a new dealer order rewrote the completed kiosk task';
  end if;
  if not v_task.changed_after_completion then
    raise exception 'CHECK FAIL: a new dealer order after completion was hidden';
  end if;

  -- -------------------------------------------------------------------------
  -- 4) Completed extra-stop task: an edited stop note is a real change.
  -- -------------------------------------------------------------------------
  update public.delivery_tasks
  set status = 'completed',
      completed_at = now()
  where delivery_date = v_date_after
    and destination_customer_id = v_c_extra;

  select quantity, items, dealer_note, changed_after_completion
  into v_quantity, v_items, v_note, v_flag
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_extra;

  perform public.generate_delivery_tasks(v_date_after);
  perform public.generate_delivery_tasks(v_date_after);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_extra;

  if v_task.changed_after_completion then
    raise exception 'CHECK FAIL: completed extra-stop task was falsely flagged';
  end if;

  update public.delivery_extra_stops
  set note = 'Giao trước 5h'
  where delivery_date = v_date_after
    and destination_customer_id = v_c_extra;

  perform public.generate_delivery_tasks(v_date_after);
  perform public.generate_delivery_tasks(v_date_after);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_extra;

  if v_task.quantity <> v_quantity
     or v_task.items <> v_items
     or v_task.dealer_note is distinct from v_note then
    raise exception 'CHECK FAIL: an edited extra-stop note rewrote the completed task';
  end if;
  if not v_task.changed_after_completion then
    raise exception 'CHECK FAIL: an edited extra-stop note after completion was hidden';
  end if;

  -- -------------------------------------------------------------------------
  -- 5) Re-queued dispatch drops the reset location and changes the extra stop:
  --    pending reset row goes back to today's shape; completed rows keep their
  --    values but stay flagged; a reopened row is not enriched.
  -- -------------------------------------------------------------------------
  v_snapshot := jsonb_build_object(
    'source', 'baocao.banhmique.vn',
    'order_date', v_date_after::text,
    'locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_after,
        'orderQuantity', 0,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      ),
      jsonb_build_object(
        'locationCode', v_code_extra,
        'orderQuantity', 50,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      ),
      jsonb_build_object(
        'locationCode', v_code_dealer,
        'orderQuantity', 50,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      )
    )
  );

  update public.dealer_order_notifications
  set source_snapshot = v_snapshot,
      updated_at = now()
  where id = v_notif_after;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_reset;

  if v_task.quantity <> 0
     or v_task.items <> '[]'::jsonb
     or v_task.dealer_note is distinct from 'Giao cố định' then
    raise exception 'CHECK FAIL: a dropped dispatch location was not reset to today''s shape: % / % / %',
      v_task.quantity, v_task.items, v_task.dealer_note;
  end if;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_after;

  if v_task.quantity <> 108 or v_task.dealer_note is distinct from 'đặt 100 que · bù 5 que · đổi 3 que' then
    raise exception 'CHECK FAIL: dispatch change rewrote the completed kiosk task';
  end if;
  if not v_task.changed_after_completion then
    raise exception 'CHECK FAIL: dispatch change after completion was not flagged';
  end if;

  perform public.generate_delivery_tasks(v_date_after);
  perform public.generate_delivery_tasks(v_date_after);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_reset;

  if v_task.quantity <> 0
     or v_task.items <> '[]'::jsonb
     or v_task.dealer_note is distinct from 'Giao cố định' then
    raise exception 'CHECK FAIL: reset task changed after regeneration';
  end if;

  update public.delivery_tasks
  set status = 'pending',
      completed_at = null,
      reopened_at = now(),
      changed_after_completion = false
  where delivery_date = v_date_after
    and destination_customer_id = v_c_extra;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_extra;

  if v_task.quantity <> v_quantity
     or v_task.items <> v_items
     or v_task.dealer_note is distinct from v_note then
    raise exception 'CHECK FAIL: reopening a task was enriched from the new dispatch: % / %',
      v_task.quantity, v_task.dealer_note;
  end if;

  perform public.generate_delivery_tasks(v_date_after);
  perform public.generate_delivery_tasks(v_date_after);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_after
    and destination_customer_id = v_c_extra;

  if v_task.quantity <> v_quantity
     or v_task.items <> v_items
     or v_task.dealer_note is distinct from v_note then
    raise exception 'CHECK FAIL: a reopened task was enriched on regeneration';
  end if;

  -- -------------------------------------------------------------------------
  -- 6) Two locations mapped to the same customer are summed; an unapproved
  --    correction is ignored until the owner approves it.
  -- -------------------------------------------------------------------------
  v_snapshot := jsonb_build_object(
    'source', 'baocao.banhmique.vn',
    'order_date', v_date_multi::text,
    'locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_multi_a,
        'orderQuantity', 80,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      ),
      jsonb_build_object(
        'locationCode', v_code_multi_b,
        'orderQuantity', 60,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      )
    )
  );

  insert into public.dealer_order_notifications(
    order_id, notification_type, digest_date, channel, group_name,
    message_body, source_snapshot, status, attempt_count, max_attempts,
    next_attempt_at
  ) values (
    null, 'warehouse_kiosk_bread_dispatch', v_date_multi, 'zalo_gmf',
    'BMQ - Kho Tân Tạo', 'dryrun dispatch multi ' || v_suffix,
    v_snapshot, 'pending', 0, 5, now()
  )
  returning id into v_notif_multi;

  perform public.generate_delivery_tasks(v_date_multi);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_multi
    and destination_customer_id = v_c_multi;

  if v_task.quantity <> 140
     or (v_task.items->0->>'quantity')::numeric <> 140
     or v_task.dealer_note is distinct from 'đặt 140 que · bù 0 que · đổi 0 que' then
    raise exception 'CHECK FAIL: two mapped locations were not summed: % / %',
      v_task.quantity, v_task.dealer_note;
  end if;

  perform public.generate_delivery_tasks(v_date_multi);
  perform public.generate_delivery_tasks(v_date_multi);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_multi
    and destination_customer_id = v_c_multi;

  if v_task.quantity <> 140 then
    raise exception 'CHECK FAIL: summed multi-location task changed after regeneration';
  end if;

  -- Approved correction A corrects kiosk A only. Its snapshot is the original
  -- full replacement (A=70, B=60), but the overlay must use only the report's
  -- own location (A).
  v_snapshot := jsonb_build_object(
    'approved_by_owner', true,
    'approval_status', 'approved',
    'full_replacement', true,
    'report_id', v_report_multi_a,
    'report_updated_at', now() - interval '3 hours',
    'corrected_locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_multi_a,
        'orderQuantity', 70,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      ),
      jsonb_build_object(
        'locationCode', v_code_multi_b,
        'orderQuantity', 60,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      )
    )
  );

  insert into public.dealer_order_notifications(
    order_id, notification_type, digest_date, channel, group_name,
    message_body, source_snapshot, status, attempt_count, max_attempts,
    next_attempt_at, updated_at
  ) values (
    null, 'production_bread_order_correction', v_date_multi, 'zalo_gmf',
    'BMQ - Kho Tân Tạo', 'dryrun correction A ' || v_suffix,
    v_snapshot, 'pending', 0, 5, now(), now()
  );

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_multi
    and destination_customer_id = v_c_multi;

  if v_task.quantity <> 130
     or v_task.dealer_note is distinct from 'đặt 130 que · bù 0 que · đổi 0 que' then
    raise exception 'CHECK FAIL: correction A was not overlaid per location: % / %',
      v_task.quantity, v_task.dealer_note;
  end if;

  -- Correction B corrects kiosk B only, with an older updated_at than A (a
  -- retried/sent status must not reorder it). B's snapshot still contains
  -- A=80, but A must stay at 70 and B must become 30.
  v_snapshot := jsonb_build_object(
    'approved_by_owner', true,
    'approval_status', 'approved',
    'full_replacement', true,
    'report_id', v_report_multi_b,
    'report_updated_at', now() - interval '2 hours',
    'corrected_locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_multi_a,
        'orderQuantity', 80,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      ),
      jsonb_build_object(
        'locationCode', v_code_multi_b,
        'orderQuantity', 30,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      )
    )
  );

  insert into public.dealer_order_notifications(
    order_id, notification_type, digest_date, channel, group_name,
    message_body, source_snapshot, status, attempt_count, max_attempts,
    next_attempt_at, updated_at
  ) values (
    null, 'production_bread_order_correction', v_date_multi, 'zalo_gmf',
    'BMQ - Kho Tân Tạo', 'dryrun correction B ' || v_suffix,
    v_snapshot, 'pending', 0, 5, now(), now() - interval '2 hours'
  );

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_multi
    and destination_customer_id = v_c_multi;

  if v_task.quantity <> 100
     or v_task.dealer_note is distinct from 'đặt 100 que · bù 0 que · đổi 0 que' then
    raise exception 'CHECK FAIL: correction B undid correction A: % / %',
      v_task.quantity, v_task.dealer_note;
  end if;

  -- A newer correction for the same kiosk A (report_updated_at -1h) with an
  -- older updated_at must win over A (-3h): stable content time, not send/retry
  -- time. B stays at 30, so the total is 95.
  v_snapshot := jsonb_build_object(
    'approved_by_owner', true,
    'approval_status', 'approved',
    'full_replacement', true,
    'report_id', v_report_multi_a,
    'report_updated_at', now() - interval '1 hour',
    'corrected_locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_multi_a,
        'orderQuantity', 65,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      ),
      jsonb_build_object(
        'locationCode', v_code_multi_b,
        'orderQuantity', 60,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      )
    )
  );

  insert into public.dealer_order_notifications(
    order_id, notification_type, digest_date, channel, group_name,
    message_body, source_snapshot, status, attempt_count, max_attempts,
    next_attempt_at, updated_at
  ) values (
    null, 'production_bread_order_correction', v_date_multi, 'zalo_gmf',
    'BMQ - Kho Tân Tạo', 'dryrun correction A2 ' || v_suffix,
    v_snapshot, 'pending', 0, 5, now(), now() - interval '3 hours'
  );

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_multi
    and destination_customer_id = v_c_multi;

  if v_task.quantity <> 95
     or v_task.dealer_note is distinct from 'đặt 95 que · bù 0 que · đổi 0 que' then
    raise exception 'CHECK FAIL: a retried older correction won over a newer one: % / %',
      v_task.quantity, v_task.dealer_note;
  end if;

  perform public.generate_delivery_tasks(v_date_multi);
  perform public.generate_delivery_tasks(v_date_multi);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_multi
    and destination_customer_id = v_c_multi;

  if v_task.quantity <> 95 then
    raise exception 'CHECK FAIL: per-location correction overlay changed after regeneration: %',
      v_task.quantity;
  end if;

  -- Unapproved correction draft: must not be consumed.
  v_snapshot := jsonb_build_object(
    'approved_by_owner', false,
    'approval_status', 'pending_owner_review',
    'full_replacement', true,
    'report_id', v_report_multi_a,
    'report_updated_at', now() - interval '30 minutes',
    'corrected_locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_multi_a,
        'orderQuantity', 999,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      )
    )
  );

  insert into public.dealer_order_notifications(
    order_id, notification_type, digest_date, channel, group_name,
    message_body, source_snapshot, status, attempt_count, max_attempts,
    next_attempt_at, updated_at
  ) values (
    null, 'production_bread_order_correction', v_date_multi, 'zalo_gmf',
    'BMQ - Kho Tân Tạo', 'dryrun unapproved correction ' || v_suffix,
    v_snapshot, 'pending_owner_review', 0, 5, now(), now() - interval '4 hours'
  )
  returning id into v_correction_multi_id;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_multi
    and destination_customer_id = v_c_multi;

  if v_task.quantity <> 95 then
    raise exception 'CHECK FAIL: an unapproved correction changed the task: %', v_task.quantity;
  end if;

  -- Approval makes the correction effective for the pending task. It is the
  -- latest report content for kiosk A (report_updated_at -15m), but its
  -- updated_at is older than every other row, proving send/retry order is not
  -- used.
  v_snapshot := jsonb_build_object(
    'approved_by_owner', true,
    'approval_status', 'approved',
    'full_replacement', true,
    'report_id', v_report_multi_a,
    'report_updated_at', now() - interval '15 minutes',
    'corrected_locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_multi_a,
        'orderQuantity', 50,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      ),
      jsonb_build_object(
        'locationCode', v_code_multi_b,
        'orderQuantity', 30,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      )
    )
  );

  update public.dealer_order_notifications
  set source_snapshot = v_snapshot,
      status = 'pending',
      updated_at = now() - interval '5 hours'
  where id = v_correction_multi_id;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_multi
    and destination_customer_id = v_c_multi;

  if v_task.quantity <> 80
     or v_task.dealer_note is distinct from 'đặt 80 que · bù 0 que · đổi 0 que' then
    raise exception 'CHECK FAIL: an approved per-location correction was not applied: % / %',
      v_task.quantity, v_task.dealer_note;
  end if;

  -- -------------------------------------------------------------------------
  -- 7) No dispatch and a zero-total dispatch leave the task as today.
  -- -------------------------------------------------------------------------
  perform public.generate_delivery_tasks(v_date_zero);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_zero
    and destination_customer_id = v_c_zero;

  if v_task.id is null
     or v_task.quantity <> 0
     or v_task.items <> '[]'::jsonb
     or v_task.dealer_note is distinct from 'Giao cố định' then
    raise exception 'CHECK FAIL: no-dispatch standing task is not today''s shape';
  end if;

  v_snapshot := jsonb_build_object(
    'source', 'baocao.banhmique.vn',
    'order_date', v_date_zero::text,
    'locations', jsonb_build_array(
      jsonb_build_object(
        'locationCode', v_code_zero,
        'orderQuantity', 0,
        'shortageQuantity', 0,
        'returnsQuantity', 0,
        'wasteQuantity', 0
      )
    )
  );

  insert into public.dealer_order_notifications(
    order_id, notification_type, digest_date, channel, group_name,
    message_body, source_snapshot, status, attempt_count, max_attempts,
    next_attempt_at
  ) values (
    null, 'warehouse_kiosk_bread_dispatch', v_date_zero, 'zalo_gmf',
    'BMQ - Kho Tân Tạo', 'dryrun dispatch zero ' || v_suffix,
    v_snapshot, 'pending', 0, 5, now()
  )
  returning id into v_notif_zero;

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_zero
    and destination_customer_id = v_c_zero;

  if v_task.quantity <> 0
     or v_task.items <> '[]'::jsonb
     or v_task.dealer_note is distinct from 'Giao cố định' then
    raise exception 'CHECK FAIL: zero-total dispatch changed the standing task';
  end if;

  perform public.generate_delivery_tasks(v_date_zero);
  perform public.generate_delivery_tasks(v_date_zero);

  select *
  into v_task
  from public.delivery_tasks
  where delivery_date = v_date_zero
    and destination_customer_id = v_c_zero;

  if v_task.quantity <> 0
     or v_task.items <> '[]'::jsonb
     or v_task.dealer_note is distinct from 'Giao cố định' then
    raise exception 'CHECK FAIL: zero-total task changed after regeneration';
  end if;

  -- -------------------------------------------------------------------------
  -- 8) Migration shape and the two owner-approved mappings.
  -- -------------------------------------------------------------------------
  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'kiosk_report_locations'
      and column_name = 'delivery_customer_id'
      and is_nullable = 'YES'
  ) then
    raise exception 'CHECK FAIL: kiosk_report_locations.delivery_customer_id is missing or not nullable';
  end if;

  if not exists (
    select 1
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_class frel on frel.oid = con.confrelid
    where con.contype = 'f'
      and rel.relname = 'kiosk_report_locations'
      and frel.relname = 'mini_crm_customers'
  ) then
    raise exception 'CHECK FAIL: delivery_customer_id has no mini_crm_customers foreign key';
  end if;

  if exists (
       select 1 from public.kiosk_report_locations
       where upper(btrim(location_code)) = 'HCM001-BV'
     )
     and exists (
       select 1 from public.mini_crm_customers
       where id = 'e818d953-0cf7-4fcc-bcf4-387ec691019c'::uuid
     )
     and not exists (
       select 1 from public.kiosk_report_locations
       where upper(btrim(location_code)) = 'HCM001-BV'
         and delivery_customer_id = 'e818d953-0cf7-4fcc-bcf4-387ec691019c'::uuid
     ) then
    raise exception 'CHECK FAIL: HCM001-BV was not mapped to e818d953-0cf7-4fcc-bcf4-387ec691019c';
  end if;

  if exists (
       select 1 from public.kiosk_report_locations
       where upper(btrim(location_code)) = 'HCM004-BHN'
     )
     and exists (
       select 1 from public.mini_crm_customers
       where id = 'e8857da1-1b4d-412f-9547-466b8a59f8a1'::uuid
     )
     and not exists (
       select 1 from public.kiosk_report_locations
       where upper(btrim(location_code)) = 'HCM004-BHN'
         and delivery_customer_id = 'e8857da1-1b4d-412f-9547-466b8a59f8a1'::uuid
     ) then
    raise exception 'CHECK FAIL: HCM004-BHN was not mapped to e8857da1-1b4d-412f-9547-466b8a59f8a1';
  end if;

  raise notice 'PASS: kiosk dispatch quantity dry run (before/after, corrections, regeneration, completed flag, reset, multi-location, reopen, dealer, unmapped, zero).';
end;
$$;

rollback;
