-- ============================================================================
-- Migration: Khách "Không giao hàng" (delivery-excluded destination) — máy chủ
--
-- Additive only:
--   (a) delivery_destination_assignments.delivery_excluded boolean not null
--       default false — marks a destination that must never get a delivery
--       point, whatever its dealer orders, standing weekdays or one-off stops
--       say.
--   (b) generate_delivery_tasks source set excludes every destination whose
--       assignment row has delivery_excluded = true (regardless of active).
--       The completed/pending cancellation logic is unchanged. The
--       "completed point with no source row" audit flag is suppressed only
--       while the date's real orders still match the completed task: the
--       exclusion alone raises nothing, but a later order cancellation/edit
--       is still reported.
--   (c) set_delivery_destination_excluded(p_customer_id, p_excluded) marks or
--       unmarks one destination (owner or payroll.edit). On an existing row it
--       only touches delivery_excluded/updated_at/updated_by, never the driver,
--       units, weekdays or active flag. Marking rejects a reopened pending
--       point (earned delivery awaiting redo) and a pending point in a locked
--       month, cancels every other pending point and future active one-off
--       stops, then regenerates today and tomorrow in Asia/Ho_Chi_Minh so
--       points are cancelled or restored at once.
--   (d) add_delivery_extra_stop rejects an excluded destination with a
--       Vietnamese message.
--   (e) upsert_delivery_assignment and upsert_delivery_assignment_v2 reject an
--       excluded destination instead of saving an assignment that can never
--       generate a point.
--   (f) list_delivery_assignments and search_delivery_destinations return the
--       delivery_excluded flag (coalesced to false when there is no row).
--       search_delivery_destinations keeps the unaccent matching from
--       20261203090000_delivery_search_unaccent.sql.
--   (g) reopen_delivery_task rejects reopening a completed task of an excluded
--       destination, so an owner reopen cannot put the point back on a driver's
--       screen behind the exclusion's back.
--
-- This migration has NOT been applied to production.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- (a) Delivery-excluded flag on a destination assignment
-- ---------------------------------------------------------------------------
alter table public.delivery_destination_assignments
  add column if not exists delivery_excluded boolean not null default false;

comment on column public.delivery_destination_assignments.delivery_excluded is
  'Giao hàng — when true this destination is never a delivery point: generation skips its dealer orders, standing weekdays and one-off stops. Marked/unmarked with set_delivery_destination_excluded.';

-- ---------------------------------------------------------------------------
-- (b) Generate tasks for one delivery date (idempotent)
--     Copied from 20261202150000_delivery_standing_and_extra_stops.sql; only
--     the source set and the completed-no-source audit guard are changed.
-- ---------------------------------------------------------------------------
create or replace function public.generate_delivery_tasks(p_date date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_tasks integer := 0;
  v_pending integer := 0;
  v_completed integer := 0;
  v_cancelled integer := 0;
  v_quantity numeric := 0;
begin
  if not public.delivery_can_edit(v_uid) then
    raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501';
  end if;

  if p_date is null then
    raise exception 'delivery_date_required' using errcode = '22023';
  end if;

  create temporary table if not exists _delivery_generated (
    destination_customer_id uuid primary key,
    destination_name text,
    address text,
    employee_code text,
    units numeric,
    sort_order integer,
    order_ids uuid[],
    quantity numeric,
    items jsonb,
    dealer_note text
  ) on commit drop;

  truncate table _delivery_generated;

  insert into _delivery_generated(
    destination_customer_id,
    destination_name,
    address,
    employee_code,
    units,
    sort_order,
    order_ids,
    quantity,
    items,
    dealer_note
  )
  with order_lines as (
    select
      o.id as order_id,
      coalesce(i.route_customer_id, o.customer_id) as destination_customer_id,
      i.sku_code,
      i.product_name,
      i.unit,
      i.quantity,
      o.delivery_note,
      o.customer_note
    from public.dealer_orders o
    join public.dealer_order_items i on i.order_id = o.id
    where o.requested_delivery_date = p_date
      and o.is_test = false
      and o.status <> 'cancelled'
  ),
  destinations as (
    select
      destination_customer_id,
      array_agg(distinct order_id order by order_id) as order_ids,
      sum(quantity) as quantity
    from order_lines
    group by destination_customer_id
  ),
  items as (
    select
      grouped.destination_customer_id,
      jsonb_agg(
        jsonb_build_object(
          'sku_code', grouped.sku_code,
          'product_name', grouped.product_name,
          'unit', grouped.unit,
          'quantity', grouped.quantity
        )
        order by grouped.sku_code
      ) as items
    from (
      select
        destination_customer_id,
        sku_code,
        max(product_name) as product_name,
        max(unit) as unit,
        sum(quantity) as quantity
      from order_lines
      group by destination_customer_id, sku_code
    ) grouped
    group by grouped.destination_customer_id
  ),
  notes as (
    select
      destination_customer_id,
      string_agg(distinct note, ' · ' order by note) as dealer_note
    from (
      select destination_customer_id, nullif(btrim(coalesce(delivery_note, '')), '') as note
      from order_lines
      union
      select destination_customer_id, nullif(btrim(coalesce(customer_note, '')), '') as note
      from order_lines
    ) raw_notes
    where note is not null
    group by destination_customer_id
  ),
  standing_assignments as (
    select
      a.destination_customer_id
    from public.delivery_destination_assignments a
    join public.mini_crm_customers c on c.id = a.destination_customer_id
    where a.active = true
      and c.is_active = true
      and a.weekdays is not null
      and extract(isodow from p_date)::smallint = any(a.weekdays)
  ),
  extra_stops as (
    select
      e.destination_customer_id,
      e.employee_code,
      e.units,
      nullif(btrim(coalesce(e.note, '')), '') as note
    from public.delivery_extra_stops e
    join public.mini_crm_customers c on c.id = e.destination_customer_id
    where e.delivery_date = p_date
      and e.cancelled_at is null
      and c.is_active = true
  ),
  excluded_destinations as (
    select
      a.destination_customer_id
    from public.delivery_destination_assignments a
    where a.delivery_excluded = true
  ),
  source_destinations as (
    select s.destination_customer_id
    from (
      select destination_customer_id from destinations
      union
      select destination_customer_id from standing_assignments
      union
      select destination_customer_id from extra_stops
    ) s
    where not exists (
      select 1
      from excluded_destinations x
      where x.destination_customer_id = s.destination_customer_id
    )
  )
  select
    s.destination_customer_id,
    c.customer_name,
    c.address,
    coalesce(x.employee_code, a.employee_code),
    coalesce(x.units, a.units, 0),
    coalesce(a.sort_order, 0),
    coalesce(d.order_ids, '{}'::uuid[]),
    coalesce(d.quantity, 0),
    coalesce(i.items, '[]'::jsonb),
    case
      when d.destination_customer_id is not null then
        case
          when x.destination_customer_id is not null then
            concat_ws(
              ' · ',
              n.dealer_note,
              'Giao thêm' || case when x.note is null then '' else ' · ' || x.note end
            )
          else n.dealer_note
        end
      when x.destination_customer_id is not null then
        'Giao thêm' || case when x.note is null then '' else ' · ' || x.note end
      else 'Giao cố định'
    end
  from source_destinations s
  join public.mini_crm_customers c on c.id = s.destination_customer_id
  left join destinations d on d.destination_customer_id = s.destination_customer_id
  left join items i on i.destination_customer_id = s.destination_customer_id
  left join notes n on n.destination_customer_id = s.destination_customer_id
  left join public.delivery_destination_assignments a
    on a.destination_customer_id = s.destination_customer_id
   and a.active = true
  left join extra_stops x on x.destination_customer_id = s.destination_customer_id;

  insert into public.delivery_tasks(
    delivery_date,
    destination_customer_id,
    destination_name,
    address,
    employee_code,
    units,
    sort_order,
    status,
    order_ids,
    quantity,
    items,
    dealer_note,
    generated_at
  )
  select
    p_date,
    g.destination_customer_id,
    g.destination_name,
    g.address,
    g.employee_code,
    g.units,
    g.sort_order,
    'pending',
    g.order_ids,
    g.quantity,
    g.items,
    g.dealer_note,
    now()
  from _delivery_generated g
  on conflict (delivery_date, destination_customer_id) do update
  set destination_name = excluded.destination_name,
      address = excluded.address,
      employee_code = excluded.employee_code,
      units = excluded.units,
      sort_order = excluded.sort_order,
      order_ids = excluded.order_ids,
      quantity = excluded.quantity,
      items = excluded.items,
      dealer_note = excluded.dealer_note,
      status = 'pending',
      changed_after_completion = false
  -- Pending rows are refreshed; a previously cancelled point is revived when a
  -- new/restored order appears again for the same destination and date.
  where delivery_tasks.status in ('pending', 'cancelled')
    -- An owner-reopened task keeps its driver, units and order until redone.
    and delivery_tasks.reopened_at is null;

  -- A completed destination is never rewritten. If the dealer order changed
  -- after completion, only the audit flag is raised.
  update public.delivery_tasks t
  set changed_after_completion = true
  from _delivery_generated g
  where t.delivery_date = p_date
    and t.destination_customer_id = g.destination_customer_id
    and t.status = 'completed'
    and (
      t.order_ids is distinct from g.order_ids
      or t.quantity is distinct from g.quantity
      or t.items is distinct from g.items
      or t.dealer_note is distinct from g.dealer_note
    );

  -- A completed point whose orders were all cancelled no longer has a source
  -- row; flag it for review instead of silently losing the order change.
  -- A completed standing/one-off point (no orders) is not an order change.
  -- An excluded destination alone is not an order change either: suppress the
  -- flag only while the date's real orders still match the completed task, so
  -- a later cancellation or edit is still reported.
  with order_lines as (
    select
      o.id as order_id,
      coalesce(i.route_customer_id, o.customer_id) as destination_customer_id,
      i.sku_code,
      i.product_name,
      i.unit,
      i.quantity
    from public.dealer_orders o
    join public.dealer_order_items i on i.order_id = o.id
    where o.requested_delivery_date = p_date
      and o.is_test = false
      and o.status <> 'cancelled'
  ),
  current_items as (
    select
      grouped.destination_customer_id,
      jsonb_agg(
        jsonb_build_object(
          'sku_code', grouped.sku_code,
          'product_name', grouped.product_name,
          'unit', grouped.unit,
          'quantity', grouped.quantity
        )
        order by grouped.sku_code
      ) as items
    from (
      select
        destination_customer_id,
        sku_code,
        max(product_name) as product_name,
        max(unit) as unit,
        sum(quantity) as quantity
      from order_lines
      group by destination_customer_id, sku_code
    ) grouped
    group by grouped.destination_customer_id
  ),
  current_orders as (
    select
      destination_customer_id,
      array_agg(distinct order_id order by order_id) as order_ids,
      sum(quantity) as quantity
    from order_lines
    group by destination_customer_id
  )
  update public.delivery_tasks t
  set changed_after_completion = true
  where t.delivery_date = p_date
    and t.status = 'completed'
    and coalesce(cardinality(t.order_ids), 0) > 0
    and not exists (
      select 1
      from _delivery_generated g
      where g.destination_customer_id = t.destination_customer_id
    )
    and (
      not exists (
        select 1
        from public.delivery_destination_assignments x
        where x.destination_customer_id = t.destination_customer_id
          and x.delivery_excluded
      )
      or not exists (
        select 1
        from current_orders c
        join current_items ci
          on ci.destination_customer_id = c.destination_customer_id
        where c.destination_customer_id = t.destination_customer_id
          and c.order_ids is not distinct from t.order_ids
          and c.quantity is not distinct from t.quantity
          and ci.items is not distinct from t.items
      )
    );

  -- A pending point whose orders were all cancelled disappears from the source
  -- set; it is cancelled rather than left with a zero total.
  update public.delivery_tasks t
  set status = 'cancelled'
  where t.delivery_date = p_date
    and t.status = 'pending'
    and t.reopened_at is null
    and not exists (
      select 1
      from _delivery_generated g
      where g.destination_customer_id = t.destination_customer_id
    );

  select
    count(*),
    count(*) filter (where status = 'pending'),
    count(*) filter (where status = 'completed'),
    count(*) filter (where status = 'cancelled'),
    coalesce(sum(quantity) filter (where status <> 'cancelled'), 0)
  into v_tasks, v_pending, v_completed, v_cancelled, v_quantity
  from public.delivery_tasks
  where delivery_date = p_date;

  return jsonb_build_object(
    'delivery_date', p_date,
    'tasks', v_tasks,
    'pending', v_pending,
    'completed', v_completed,
    'cancelled', v_cancelled,
    'quantity', v_quantity
  );
end;
$$;

revoke all on function public.generate_delivery_tasks(date) from public, anon, authenticated;
grant execute on function public.generate_delivery_tasks(date) to authenticated, service_role;

comment on function public.generate_delivery_tasks(date) is
  'Idempotent Giao hàng task generation for one date from real dealer orders (non-test, non-cancelled), active standing assignments whose weekdays contain the ISO weekday, and active one-off stops of the date. Destination = item.route_customer_id when present, else order.customer_id. Destinations with delivery_excluded = true are never a source. Non-order points get quantity 0/items []/order_ids {}; completed rows are preserved with changed_after_completion (not raised for an excluded destination).';

-- ---------------------------------------------------------------------------
-- (c) Mark / unmark one destination as delivery-excluded
-- ---------------------------------------------------------------------------
create or replace function public.set_delivery_destination_excluded(
  p_customer_id uuid,
  p_excluded boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_row public.delivery_destination_assignments%rowtype;
  v_pending_ids uuid[] := '{}'::uuid[];
  v_cancelled integer := 0;
  v_cancelled_stops integer := 0;
begin
  if not public.delivery_can_edit(v_uid) then
    raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501';
  end if;

  if not exists (
    select 1
    from public.mini_crm_customers c
    where c.id = p_customer_id
  ) then
    raise exception 'delivery_destination_not_found' using errcode = 'P0002';
  end if;

  if p_excluded is null then
    raise exception 'delivery_excluded_required' using errcode = '22023';
  end if;

  if p_excluded then
    -- A reopened point is a completed delivery awaiting redo. Cancelling it
    -- would silently remove earned units (possibly in a locked month), so the
    -- owner must resolve it before the exclusion can be applied.
    if exists (
      select 1
      from public.delivery_tasks t
      where t.destination_customer_id = p_customer_id
        and t.status = 'pending'
        and t.reopened_at is not null
    ) then
      raise exception 'Khách còn điểm giao đang mở lại; xử lý xong trước khi đánh dấu Không giao hàng (delivery_destination_reopened_task)'
        using errcode = '22023';
    end if;

    -- A locked month is immutable. Refuse to mark while a pending point still
    -- falls in it instead of silently cancelling a locked-period row.
    if exists (
      select 1
      from public.delivery_tasks t
      join public.payroll_bn_periods p
        on t.delivery_date between p.date_from and p.date_to
      where t.destination_customer_id = p_customer_id
        and t.status = 'pending'
        and p.status = 'locked'
    ) then
      raise exception 'Không thể đánh dấu: còn điểm giao chưa xử lý trong kỳ lương đã khoá (delivery_destination_locked_pending)'
        using errcode = '55006';
    end if;
  end if;

  -- Remember today/tomorrow's pending points before anything changes so the
  -- returned count only covers tasks this call cancelled.
  select coalesce(array_agg(t.id), '{}'::uuid[])
  into v_pending_ids
  from public.delivery_tasks t
  where t.destination_customer_id = p_customer_id
    and t.delivery_date in (v_today, v_today + 1)
    and t.status = 'pending';

  -- Only the exclusion flag is touched on an existing row: a driver, units,
  -- weekdays or active flag set elsewhere must survive marking/unmarking.
  insert into public.delivery_destination_assignments(
    destination_customer_id,
    employee_code,
    units,
    sort_order,
    active,
    delivery_excluded,
    updated_at,
    updated_by
  ) values (
    p_customer_id,
    null,
    0,
    0,
    true,
    p_excluded,
    now(),
    v_uid
  )
  on conflict (destination_customer_id) do update
  set delivery_excluded = excluded.delivery_excluded,
      updated_at = now(),
      updated_by = v_uid
  returning * into v_row;

  if p_excluded then
    -- No reopened or locked-period pending row remains (rejected above), so
    -- cancelling every pending point is safe and also covers yesterday's
    -- 06:00 window and manually generated future dates.
    update public.delivery_tasks
    set status = 'cancelled'
    where destination_customer_id = p_customer_id
      and status = 'pending';

    -- A stored one-off stop must not stay scheduled either. Keep the row for
    -- audit; unmarking does not silently revive a stop cancelled this way.
    update public.delivery_extra_stops
    set cancelled_at = now(),
        cancelled_by = v_uid
    where destination_customer_id = p_customer_id
      and cancelled_at is null
      and delivery_date >= v_today;
    get diagnostics v_cancelled_stops = row_count;
  end if;

  -- Regenerate today and tomorrow so pending points are cancelled (when
  -- excluded) or created again (when unexcluded) immediately.
  perform public.generate_delivery_tasks(v_today);
  perform public.generate_delivery_tasks(v_today + 1);

  select count(*)
  into v_cancelled
  from public.delivery_tasks
  where id = any(v_pending_ids)
    and status = 'cancelled';

  return jsonb_build_object(
    'assignment', to_jsonb(v_row),
    'cancelled_pending_today_tomorrow', v_cancelled,
    'cancelled_extra_stops', v_cancelled_stops
  );
end;
$$;

revoke all on function public.set_delivery_destination_excluded(uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.set_delivery_destination_excluded(uuid, boolean)
  to authenticated, service_role;

comment on function public.set_delivery_destination_excluded(uuid, boolean) is
  'Giao hàng — mark or unmark one destination as delivery-excluded (owner or payroll.edit). Only delivery_excluded/updated_at/updated_by are written on an existing assignment. Marking rejects a reopened pending point (earned delivery awaiting redo) or a pending point in a locked month, cancels every other pending point and future active one-off stops, then regenerates today and tomorrow (Asia/Ho_Chi_Minh). Returns the assignment row, the number of tasks pending today/tomorrow that this call cancelled, and the number of one-off stops cancelled.';

-- ---------------------------------------------------------------------------
-- (d) One-off stops cannot be added for an excluded destination
--     Copied from 20261202150000_delivery_standing_and_extra_stops.sql; one
--     check is added right after the active-customer check.
-- ---------------------------------------------------------------------------
create or replace function public.add_delivery_extra_stop(
  p_date date,
  p_customer_id uuid,
  p_employee_code text,
  p_units numeric,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_employee_code text := btrim(coalesce(p_employee_code, ''));
  v_units numeric := coalesce(p_units, 0);
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_row public.delivery_extra_stops%rowtype;
  v_generated boolean := false;
begin
  if not public.delivery_can_edit(v_uid) then
    raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501';
  end if;

  if p_date is null or p_date < v_today or p_date > v_today + 14 then
    raise exception 'delivery_extra_stop_date_invalid' using errcode = '22023';
  end if;

  if p_customer_id is null then
    raise exception 'delivery_destination_required' using errcode = '22023';
  end if;

  if not exists (
    select 1
    from public.mini_crm_customers c
    where c.id = p_customer_id
      and c.is_active = true
  ) then
    if exists (
      select 1
      from public.mini_crm_customers c
      where c.id = p_customer_id
    ) then
      raise exception 'delivery_extra_stop_customer_inactive' using errcode = '22023';
    end if;
    raise exception 'delivery_destination_not_found' using errcode = 'P0002';
  end if;

  if exists (
    select 1
    from public.delivery_destination_assignments a
    where a.destination_customer_id = p_customer_id
      and a.delivery_excluded = true
  ) then
    raise exception 'Khách đã được đánh dấu Không giao hàng (delivery_destination_excluded)'
      using errcode = '22023';
  end if;

  if v_employee_code = '' then
    raise exception 'delivery_employee_required' using errcode = '22023';
  end if;

  if not public.payroll_bn_is_delivery_employee(v_employee_code) then
    raise exception 'delivery_employee_not_in_catalogue' using errcode = '22023';
  end if;

  if v_units < 0 or (v_units * 4) <> trunc(v_units * 4) then
    raise exception 'delivery_units_invalid: units must be a non-negative multiple of 0.25'
      using errcode = '22023';
  end if;

  if v_note is not null and length(v_note) > 300 then
    raise exception 'delivery_extra_stop_note_too_long' using errcode = '22023';
  end if;

  if exists (
    select 1
    from public.delivery_extra_stops e
    where e.delivery_date = p_date
      and e.destination_customer_id = p_customer_id
      and e.cancelled_at is null
  ) then
    raise exception 'delivery_extra_stop_exists' using errcode = '23505';
  end if;

  -- Generation never rewrites a completed task, so a new one-off stop for the
  -- same date would be stored without ever reaching the driver. Reject it.
  if exists (
    select 1
    from public.delivery_tasks t
    where t.delivery_date = p_date
      and t.destination_customer_id = p_customer_id
      and t.status = 'completed'
  ) then
    raise exception 'delivery_extra_stop_task_completed' using errcode = '22023';
  end if;

  -- An owner-reopened task keeps its driver/units until redone, so a stop
  -- would be stored without reaching the driver. Reject it as well.
  if exists (
    select 1
    from public.delivery_tasks t
    where t.delivery_date = p_date
      and t.destination_customer_id = p_customer_id
      and t.reopened_at is not null
      and t.status <> 'completed'
  ) then
    raise exception 'delivery_extra_stop_task_reopened' using errcode = '22023';
  end if;

  begin
    insert into public.delivery_extra_stops(
      delivery_date,
      destination_customer_id,
      employee_code,
      units,
      note,
      created_by
    ) values (
      p_date,
      p_customer_id,
      v_employee_code,
      v_units,
      v_note,
      v_uid
    )
    returning * into v_row;
  exception when unique_violation then
    raise exception 'delivery_extra_stop_exists' using errcode = '23505';
  end;

  if p_date in (v_today, v_today + 1) then
    perform public.generate_delivery_tasks(p_date);
    v_generated := true;
  end if;

  return jsonb_build_object(
    'stop', to_jsonb(v_row),
    'generated', v_generated
  );
end;
$$;

revoke all on function public.add_delivery_extra_stop(date, uuid, text, numeric, text)
  from public, anon, authenticated;
grant execute on function public.add_delivery_extra_stop(date, uuid, text, numeric, text)
  to authenticated, service_role;

comment on function public.add_delivery_extra_stop(date, uuid, text, numeric, text) is
  'Giao hàng — add one active one-off stop for an active, not delivery-excluded customer (owner or payroll.edit). Rejects dates before today / more than 14 Vietnam days ahead, an inactive/missing customer, an excluded destination, a completed task for that date/destination, and a duplicate active stop; generates that date immediately when it is today or tomorrow.';

-- ---------------------------------------------------------------------------
-- (e) Assignment upserts reject an excluded destination
--     Copied from 20261202150000_delivery_standing_and_extra_stops.sql; one
--     check is added after the customer-required validation. Assigning a
--     driver/weekday to an excluded destination would otherwise look saved
--     while generation intentionally never creates a point for it.
-- ---------------------------------------------------------------------------
create or replace function public.upsert_delivery_assignment_v2(
  p_customer_id uuid,
  p_employee_code text,
  p_units numeric,
  p_sort_order integer,
  p_note text,
  p_weekdays smallint[]
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_employee_code text := nullif(btrim(coalesce(p_employee_code, '')), '');
  v_units numeric := coalesce(p_units, 0);
  v_sort_order integer := coalesce(p_sort_order, 0);
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_weekdays smallint[];
  v_row public.delivery_destination_assignments%rowtype;
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_tasks integer := 0;
begin
  if not public.delivery_can_edit(v_uid) then
    raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501';
  end if;

  if p_customer_id is null then
    raise exception 'delivery_destination_required' using errcode = '22023';
  end if;

  if exists (
    select 1
    from public.delivery_destination_assignments a
    where a.destination_customer_id = p_customer_id
      and a.delivery_excluded = true
  ) then
    raise exception 'Khách đã được đánh dấu Không giao hàng (delivery_destination_excluded)'
      using errcode = '22023';
  end if;

  if v_employee_code is not null
     and not public.payroll_bn_is_delivery_employee(v_employee_code) then
    raise exception 'delivery_employee_not_in_catalogue' using errcode = '22023';
  end if;

  if v_units < 0 or (v_units * 4) <> trunc(v_units * 4) then
    raise exception 'delivery_units_invalid: units must be a non-negative multiple of 0.25'
      using errcode = '22023';
  end if;

  if v_sort_order < 0 then
    raise exception 'delivery_sort_order_invalid' using errcode = '22023';
  end if;

  if p_weekdays is null then
    v_weekdays := null;
  else
    if cardinality(p_weekdays) < 1 or cardinality(p_weekdays) > 7
       or exists (
         select 1
         from unnest(p_weekdays) w
         where w is null or w < 1 or w > 7
       ) then
      raise exception 'delivery_weekdays_invalid: weekdays must be 1..7' using errcode = '22023';
    end if;

    select array_agg(distinct w order by w)::smallint[]
    into v_weekdays
    from unnest(p_weekdays) w;
  end if;

  -- A standing point must have a driver; otherwise it would generate a
  -- driverless task every matching weekday.
  if v_weekdays is not null and v_employee_code is null then
    raise exception 'delivery_employee_required_for_weekdays' using errcode = '22023';
  end if;

  -- v2 always (re)activates the assignment; deactivation is not supported here.
  insert into public.delivery_destination_assignments(
    destination_customer_id,
    employee_code,
    units,
    sort_order,
    active,
    note,
    weekdays,
    updated_at,
    updated_by
  ) values (
    p_customer_id,
    v_employee_code,
    v_units,
    v_sort_order,
    true,
    v_note,
    v_weekdays,
    now(),
    v_uid
  )
  on conflict (destination_customer_id) do update
  set employee_code = excluded.employee_code,
      units = excluded.units,
      sort_order = excluded.sort_order,
      active = true,
      note = excluded.note,
      weekdays = excluded.weekdays,
      updated_at = now(),
      updated_by = v_uid
  returning * into v_row;

  update public.delivery_tasks t
  set employee_code = v_employee_code,
      units = v_units,
      sort_order = v_sort_order
  where t.destination_customer_id = p_customer_id
    and t.delivery_date >= v_today
    and t.status = 'pending'
    -- A pending one-off stop keeps its own driver/units for that date.
    and not exists (
      select 1
      from public.delivery_extra_stops e
      where e.delivery_date = t.delivery_date
        and e.destination_customer_id = p_customer_id
        and e.cancelled_at is null
    );

  -- Apply an added/removed weekday to today and tomorrow immediately. Extra
  -- stop rows are excluded above, so their driver/units survive the update and
  -- generation re-applies the extra-stop override.
  perform public.generate_delivery_tasks(v_today);
  perform public.generate_delivery_tasks(v_today + 1);

  -- The count reflects the pending tasks that exist after regeneration (some
  -- may have been created or cancelled there), not only the earlier UPDATE.
  select count(*)
  into v_tasks
  from public.delivery_tasks
  where destination_customer_id = p_customer_id
    and delivery_date >= v_today
    and status = 'pending';

  return jsonb_build_object(
    'assignment', to_jsonb(v_row),
    'updated_pending_tasks', v_tasks
  );
end;
$$;

revoke all on function public.upsert_delivery_assignment_v2(uuid, text, numeric, integer, text, smallint[])
  from public, anon, authenticated;
grant execute on function public.upsert_delivery_assignment_v2(uuid, text, numeric, integer, text, smallint[])
  to authenticated, service_role;

comment on function public.upsert_delivery_assignment_v2(uuid, text, numeric, integer, text, smallint[]) is
  'Giao hàng — upsert one destination assignment including ISO weekdays (owner or payroll.edit). Rejects a delivery-excluded destination. Same validation as upsert_delivery_assignment plus weekdays 1..7 and a required driver when weekdays are set; pushes driver/units/sort to pending tasks from today onward (except one-off stop dates), then regenerates today and tomorrow. v2 always activates the assignment and does not support deactivation; the assignment list/search expose the active flag.';

-- Compatibility: the legacy 5-argument upsert keeps its signature/validation and gains the same stop/exclusion guards.
-- The current UI still calls the old 5-argument RPC. Keep its signature and
-- validation, but do not let it overwrite a pending one-off stop's own driver
-- and units (v2 has the same guard) or change an excluded destination.
create or replace function public.upsert_delivery_assignment(
  p_customer_id uuid,
  p_employee_code text,
  p_units numeric,
  p_sort_order integer,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_employee_code text := nullif(btrim(coalesce(p_employee_code, '')), '');
  v_units numeric := coalesce(p_units, 0);
  v_sort_order integer := coalesce(p_sort_order, 0);
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_row public.delivery_destination_assignments%rowtype;
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_tasks integer := 0;
begin
  if not public.delivery_can_edit(v_uid) then
    raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501';
  end if;

  if p_customer_id is null then
    raise exception 'delivery_destination_required' using errcode = '22023';
  end if;

  if exists (
    select 1
    from public.delivery_destination_assignments a
    where a.destination_customer_id = p_customer_id
      and a.delivery_excluded = true
  ) then
    raise exception 'Khách đã được đánh dấu Không giao hàng (delivery_destination_excluded)'
      using errcode = '22023';
  end if;

  if v_employee_code is not null
     and not public.payroll_bn_is_delivery_employee(v_employee_code) then
    raise exception 'delivery_employee_not_in_catalogue' using errcode = '22023';
  end if;

  if v_units < 0 or (v_units * 4) <> trunc(v_units * 4) then
    raise exception 'delivery_units_invalid: units must be a non-negative multiple of 0.25'
      using errcode = '22023';
  end if;

  if v_sort_order < 0 then
    raise exception 'delivery_sort_order_invalid' using errcode = '22023';
  end if;

  insert into public.delivery_destination_assignments(
    destination_customer_id,
    employee_code,
    units,
    sort_order,
    active,
    note,
    updated_at,
    updated_by
  ) values (
    p_customer_id,
    v_employee_code,
    v_units,
    v_sort_order,
    true,
    v_note,
    now(),
    v_uid
  )
  on conflict (destination_customer_id) do update
  set employee_code = excluded.employee_code,
      units = excluded.units,
      sort_order = excluded.sort_order,
      active = true,
      note = excluded.note,
      -- Clearing the driver also clears standing weekdays: a standing point
      -- must never generate driverless tasks.
      weekdays = case
        when excluded.employee_code is null then null
        else delivery_destination_assignments.weekdays
      end,
      updated_at = now(),
      updated_by = v_uid
  returning * into v_row;

  update public.delivery_tasks t
  set employee_code = v_employee_code,
      units = v_units,
      sort_order = v_sort_order
  where t.destination_customer_id = p_customer_id
    and t.delivery_date >= v_today
    and t.status = 'pending'
    and not exists (
      select 1
      from public.delivery_extra_stops e
      where e.delivery_date = t.delivery_date
        and e.destination_customer_id = p_customer_id
        and e.cancelled_at is null
    );

  get diagnostics v_tasks = row_count;

  return jsonb_build_object(
    'assignment', to_jsonb(v_row),
    'updated_pending_tasks', v_tasks
  );
end;
$$;

revoke all on function public.upsert_delivery_assignment(uuid, text, numeric, integer, text)
  from public, anon, authenticated;
grant execute on function public.upsert_delivery_assignment(uuid, text, numeric, integer, text)
  to authenticated, service_role;

comment on function public.upsert_delivery_assignment(uuid, text, numeric, integer, text) is
  'Giao hàng — legacy assignment upsert kept for the current UI (same signature/validation). Rejects a delivery-excluded destination. Pushes driver/units/sort to pending tasks from today onward, except dates that have an active one-off stop.';

-- ---------------------------------------------------------------------------
-- (f) Assignment list: recent order destinations UNION every assigned row
--     Copied from 20261202150000_delivery_standing_and_extra_stops.sql; only
--     delivery_excluded is added to each returned row.
-- ---------------------------------------------------------------------------
create or replace function public.list_delivery_assignments()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_rows jsonb;
begin
  if not public.delivery_can_view(v_uid) then
    raise exception 'insufficient_privilege: payroll view required' using errcode = '42501';
  end if;

  with recent_destinations as (
    select distinct coalesce(i.route_customer_id, o.customer_id) as destination_customer_id
    from public.dealer_orders o
    join public.dealer_order_items i on i.order_id = o.id
    where o.is_test = false
      and o.status <> 'cancelled'
      and coalesce(o.requested_delivery_date, o.created_at::date)
        >= (now() at time zone 'Asia/Ho_Chi_Minh')::date - 60
  ),
  assigned_destinations as (
    select a.destination_customer_id
    from public.delivery_destination_assignments a
  ),
  source_destinations as (
    select destination_customer_id from recent_destinations
    union
    select destination_customer_id from assigned_destinations
  )
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', a.id,
      'destination_customer_id', c.id,
      'destination_name', c.customer_name,
      'area', c.customer_group,
      'address', c.address,
      'employee_code', a.employee_code,
      'units', coalesce(a.units, 0),
      'sort_order', coalesce(a.sort_order, 0),
      'note', a.note,
      'weekdays', a.weekdays,
      'active', coalesce(a.active, false),
      'delivery_excluded', coalesce(a.delivery_excluded, false),
      'assigned', a.id is not null,
      'has_location', (c.location_lat is not null and c.location_lng is not null),
      'latitude', c.location_lat,
      'longitude', c.location_lng
    )
    order by coalesce(a.sort_order, 2147483647), c.customer_name, c.id
  ), '[]'::jsonb)
  into v_rows
  from source_destinations r
  join public.mini_crm_customers c on c.id = r.destination_customer_id
  left join public.delivery_destination_assignments a
    on a.destination_customer_id = c.id;

  return v_rows;
end;
$$;

revoke all on function public.list_delivery_assignments() from public, anon, authenticated;
grant execute on function public.list_delivery_assignments() to authenticated, service_role;

comment on function public.list_delivery_assignments() is
  'Giao hàng — every destination in the last 60 days of real orders plus every destination that has an assignment row (active or not), with area/address, weekdays, delivery_excluded and whether coordinates exist. Owner or payroll.view.';

-- ---------------------------------------------------------------------------
-- (g) Search any active mini CRM customer for the assignment page
--     Copied from 20261203090000_delivery_search_unaccent.sql; the unaccent
--     matching is unchanged and delivery_excluded is added to each row.
-- ---------------------------------------------------------------------------
create or replace function public.search_delivery_destinations(
  p_query text,
  p_limit integer default 20
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_query text := btrim(coalesce(p_query, ''));
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 100);
  v_pattern text;
  v_rows jsonb;
begin
  if not public.delivery_can_view(v_uid) then
    raise exception 'insufficient_privilege: payroll view required' using errcode = '42501';
  end if;

  if length(v_query) < 2 then
    raise exception 'delivery_search_query_too_short' using errcode = '22023';
  end if;

  -- Escape LIKE metacharacters so a literal % or _ is searched, not a wildcard.
  v_pattern := '%' || replace(
    replace(
      replace(public.delivery_fold_vi(v_query), E'\\', E'\\\\'),
      '%', E'\\%'
    ),
    '_', E'\\_'
  ) || '%';

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', s.id,
      'customer_name', s.customer_name,
      'address', s.address,
      'customer_group', s.customer_group,
      'has_location', (s.location_lat is not null and s.location_lng is not null),
      'employee_code', s.employee_code,
      'weekdays', s.weekdays,
      'active', s.active,
      'delivery_excluded', s.delivery_excluded
    )
    order by s.customer_name, s.id
  ), '[]'::jsonb)
  into v_rows
  from (
    select
      c.id,
      c.customer_name,
      c.address,
      c.customer_group,
      c.location_lat,
      c.location_lng,
      a.employee_code,
      a.weekdays,
      a.active,
      coalesce(a.delivery_excluded, false) as delivery_excluded
    from public.mini_crm_customers c
    left join public.delivery_destination_assignments a
      on a.destination_customer_id = c.id
    where c.is_active = true
      and (
        public.delivery_fold_vi(c.customer_name) like v_pattern
        or public.delivery_fold_vi(coalesce(c.address, '')) like v_pattern
      )
    order by c.customer_name, c.id
    limit v_limit
  ) s;

  return v_rows;
end;
$$;

revoke all on function public.search_delivery_destinations(text, integer)
  from public, anon, authenticated;
grant execute on function public.search_delivery_destinations(text, integer)
  to authenticated, service_role;

comment on function public.search_delivery_destinations(text, integer) is
  'Giao hàng — search active mini CRM customers by name/address (case-insensitive accent-insensitive contains with LIKE metacharacters escaped, query >= 2 characters, limit 1..100) with current assignment driver/weekdays, active and delivery_excluded flags. Owner or payroll.view.';

-- ---------------------------------------------------------------------------
-- (h) Reopening a completed point of an excluded destination
--     Copied from 20261127120000_delivery_task_driver_note.sql (keeps the
--     driver_note evidence); one check is added after the completed-task lookup and before the locked-month check. An owner
--     reopen must not put an excluded point back on a driver's screen.
-- ---------------------------------------------------------------------------
create or replace function public.reopen_delivery_task(
  p_task_id uuid,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_reason text := btrim(coalesce(p_reason, ''));
  v_row public.delivery_tasks%rowtype;
  v_existing public.delivery_tasks%rowtype;
  v_evidence jsonb;
begin
  if not public.has_role(v_uid, 'owner') then
    raise exception 'delivery_reopen_owner_only' using errcode = '42501';
  end if;

  if v_reason = '' then
    raise exception 'delivery_reopen_reason_required' using errcode = '22023';
  end if;

  select * into v_existing
  from public.delivery_tasks
  where id = p_task_id
    and status = 'completed'
  for update;

  if v_existing.id is null then
    raise exception 'delivery_task_not_completed' using errcode = 'P0002';
  end if;

  if exists (
    select 1
    from public.delivery_destination_assignments a
    where a.destination_customer_id = v_existing.destination_customer_id
      and a.delivery_excluded = true
  ) then
    raise exception 'Khách đã được đánh dấu Không giao hàng, không thể mở lại điểm giao (delivery_destination_excluded)'
      using errcode = '22023';
  end if;

  -- A locked month is immutable: reopening would change its delivery units.
  if exists (
    select 1
    from public.payroll_bn_periods p
    where p.status = 'locked'
      and v_existing.delivery_date between p.date_from and p.date_to
  ) then
    raise exception 'payroll_bn_period_locked' using errcode = '55006';
  end if;

  -- If this completion attached the destination pin, undo it when the pin is
  -- still exactly the evidence coordinates. A later CRM pin / different pin is
  -- kept untouched.
  if v_existing.location_attached
     and v_existing.latitude is not null
     and v_existing.longitude is not null then
    update public.mini_crm_customers
    set location_lat = null,
        location_lng = null,
        location_source = null
    where id = v_existing.destination_customer_id
      and location_source = 'delivery_gps'
      and location_lat = v_existing.latitude
      and location_lng = v_existing.longitude;
  end if;

  v_evidence := jsonb_build_object(
    'completed_at', v_existing.completed_at,
    'completed_session_id', v_existing.completed_session_id,
    'device_captured_at', v_existing.device_captured_at,
    'latitude', v_existing.latitude,
    'longitude', v_existing.longitude,
    'accuracy_m', v_existing.accuracy_m,
    'distance_m', v_existing.distance_m,
    'location_attached', v_existing.location_attached,
    'photo_path', v_existing.photo_path,
    'device_hash', v_existing.device_hash,
    'driver_note', v_existing.driver_note
  );

  update public.delivery_tasks
  set status = 'pending',
      completed_at = null,
      completed_session_id = null,
      device_captured_at = null,
      latitude = null,
      longitude = null,
      accuracy_m = null,
      distance_m = null,
      location_attached = false,
      photo_path = null,
      device_hash = null,
      driver_note = null,
      changed_after_completion = false,
      reopened_at = now(),
      reopened_by = v_uid,
      reopen_reason = v_reason,
      reopen_evidence = v_evidence
  where id = p_task_id
    and status = 'completed'
  returning * into v_row;

  if v_row.id is null then
    raise exception 'delivery_task_not_completed' using errcode = 'P0002';
  end if;

  return jsonb_build_object(
    'task', to_jsonb(v_row),
    'reason', v_reason,
    'reopened_by', v_uid,
    'previous_evidence', v_evidence
  );
end;
$$;

revoke all on function public.reopen_delivery_task(uuid, text)
  from public, anon, authenticated;
grant execute on function public.reopen_delivery_task(uuid, text) to authenticated, service_role;

comment on function public.reopen_delivery_task(uuid, text) is
  'Giao hàng — owner-only reopen of a completed task in an open month: back to pending, completion evidence kept in reopen_evidence, reason/actor stored, and the task may be completed again outside the normal date window. An excluded destination cannot be reopened.';

