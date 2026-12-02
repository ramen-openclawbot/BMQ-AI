-- ============================================================================
-- Migration: Điểm giao cố định theo thứ và điểm giao 1 lần — máy chủ
--
-- Additive only:
--   (a) delivery_destination_assignments.weekdays smallint[] — null keeps the
--       current meaning (a point exists only when a dealer order exists); a
--       non-null ISO weekday list (1 = Monday .. 7 = Sunday) makes the
--       destination a standing point on those weekdays.
--   (b) public.delivery_extra_stops — one-off stops for a single date, with
--       its own driver/units, created/cancelled audit fields and a partial
--       unique index so only one active stop per date+destination exists.
--   (c) generate_delivery_tasks source set = dealer-order destinations UNION
--       active standing assignments of active customers matching the ISO
--       weekday UNION active extra stops of active customers for the date.
--       Non-order rows get quantity 0, items '[]', order_ids '{}' and
--       dealer_note 'Giao cố định' / 'Giao thêm' + note. An extra-stop note is
--       appended to an order note. Everything else (completed protection,
--       changed_after_completion, reopened_at protection, pending cancellation,
--       counts) is unchanged.
--   (d) upsert_delivery_assignment_v2 — same permission/validation as the old
--       upsert plus weekdays and a required driver when weekdays are set. It
--       never overwrites a pending one-off stop's driver/units and regenerates
--       today/tomorrow so a weekday change takes effect at once. v2 always
--       activates and does not support deactivation. The legacy 5-argument
--       upsert keeps its signature/validation and gains the same stop guard
--       because the current UI still calls it.
--   (e) add/cancel/list_delivery_extra_stops RPCs (payroll.edit). Add/cancel
--       regenerate the date immediately when it is today or tomorrow.
--   (f) list_delivery_assignments now also lists every destination that has an
--       assignment row (active or not) and returns weekdays.
--   (g) search_delivery_destinations — payroll.view, >= 2 characters with LIKE
--       metacharacters escaped, case-insensitive contains over name/address,
--       active customers only.
--
-- The existing pg_cron jobs are intentionally left untouched: the daily 00:05
-- Vietnam job already generates the new day when it becomes today, and adding
-- tomorrow to its command would change its today semantics. A one-off stop for
-- today/tomorrow is generated immediately by add_delivery_extra_stop.
--
-- This migration has NOT been applied to production.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- (a) Standing weekdays on a destination assignment
-- ---------------------------------------------------------------------------
alter table public.delivery_destination_assignments
  add column if not exists weekdays smallint[];

alter table public.delivery_destination_assignments
  drop constraint if exists delivery_destination_assignments_weekdays_check;
alter table public.delivery_destination_assignments
  add constraint delivery_destination_assignments_weekdays_check
  check (
    weekdays is null
    or (
      cardinality(weekdays) between 1 and 7
      and weekdays <@ array[1, 2, 3, 4, 5, 6, 7]::smallint[]
    )
  );

comment on column public.delivery_destination_assignments.weekdays is
  'Giao hàng — ISO weekdays (1=Monday .. 7=Sunday) on which this destination is a standing delivery point. Null keeps the old behaviour: a point exists only when a dealer order exists.';

-- ---------------------------------------------------------------------------
-- (b) One-off delivery stops
-- ---------------------------------------------------------------------------
create table if not exists public.delivery_extra_stops (
  id uuid primary key default gen_random_uuid(),
  delivery_date date not null,
  destination_customer_id uuid not null
    references public.mini_crm_customers(id) on delete restrict,
  employee_code text not null,
  units numeric not null default 0
    constraint delivery_extra_stops_units_check check (units >= 0),
  note text
    constraint delivery_extra_stops_note_check
      check (note is null or length(note) <= 300),
  created_at timestamptz default now(),
  created_by uuid,
  cancelled_at timestamptz,
  cancelled_by uuid,
  constraint delivery_extra_stops_employee_code_check
    check (length(btrim(employee_code)) > 0)
);

-- Same 0,25 unit step as delivery_tasks, also for direct service-role writes.
alter table public.delivery_extra_stops
  drop constraint if exists delivery_extra_stops_units_step_check;
alter table public.delivery_extra_stops
  add constraint delivery_extra_stops_units_step_check
  check ((units * 4) = trunc(units * 4));

create unique index if not exists delivery_extra_stops_active_unique
  on public.delivery_extra_stops(delivery_date, destination_customer_id)
  where cancelled_at is null;

create index if not exists delivery_extra_stops_date_idx
  on public.delivery_extra_stops(delivery_date);

comment on table public.delivery_extra_stops is
  'Giao hàng — one-off delivery points for one date. A cancelled row is kept for audit; only one active stop per date+destination is allowed. Access is RPC-only.';

-- Employee code must be a delivery employee, also for service-role writes.
create or replace function public.delivery_extra_stops_guard_employee()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.employee_code := btrim(new.employee_code);
  if not public.payroll_bn_is_delivery_employee(new.employee_code) then
    raise exception 'delivery_employee_not_in_catalogue' using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke all on function public.delivery_extra_stops_guard_employee()
  from public, anon, authenticated;

drop trigger if exists delivery_extra_stops_guard_employee
  on public.delivery_extra_stops;
create trigger delivery_extra_stops_guard_employee
before insert or update of employee_code on public.delivery_extra_stops
for each row execute function public.delivery_extra_stops_guard_employee();

alter table public.delivery_extra_stops enable row level security;

-- No browser policies: reads/writes go through the RPCs below only.
revoke all on table public.delivery_extra_stops
  from public, anon, authenticated;
grant all on table public.delivery_extra_stops to service_role;

-- ---------------------------------------------------------------------------
-- (c) Generate tasks for one delivery date (idempotent)
--     Copied from 20261125170000_delivery_tasks.sql; only the source rows are
--     extended. The upsert/audit/cancel/count logic is unchanged.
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
  source_destinations as (
    select destination_customer_id from destinations
    union
    select destination_customer_id from standing_assignments
    union
    select destination_customer_id from extra_stops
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
  update public.delivery_tasks t
  set changed_after_completion = true
  where t.delivery_date = p_date
    and t.status = 'completed'
    and coalesce(cardinality(t.order_ids), 0) > 0
    and not exists (
      select 1
      from _delivery_generated g
      where g.destination_customer_id = t.destination_customer_id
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
  'Idempotent Giao hàng task generation for one date from real dealer orders (non-test, non-cancelled), active standing assignments whose weekdays contain the ISO weekday, and active one-off stops of the date. Destination = item.route_customer_id when present, else order.customer_id. Non-order points get quantity 0/items []/order_ids {}; completed rows are preserved with changed_after_completion.';

-- ---------------------------------------------------------------------------
-- (d) Assignment upsert with weekdays
--     v2 keeps the old permission/validation, adds weekdays, protects one-off
--     stops and regenerates today/tomorrow. The old 5-argument RPC keeps the
--     same signature and validation (the current UI still calls it); it only
--     gains the same one-off stop guard so it cannot steal a stop's driver.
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
  'Giao hàng — upsert one destination assignment including ISO weekdays (owner or payroll.edit). Same validation as upsert_delivery_assignment plus weekdays 1..7 and a required driver when weekdays are set; pushes driver/units/sort to pending tasks from today onward (except one-off stop dates), then regenerates today and tomorrow. v2 always activates the assignment and does not support deactivation; the assignment list/search expose the active flag.';

-- Compatibility: the legacy 5-argument upsert keeps its signature/validation and gains the same stop guard.
-- The current UI still calls the old 5-argument RPC. Keep its signature and
-- validation, but do not let it overwrite a pending one-off stop's own driver
-- and units (v2 has the same guard).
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
  'Giao hàng — legacy assignment upsert kept for the current UI (same signature/validation). Pushes driver/units/sort to pending tasks from today onward, except dates that have an active one-off stop.';

-- ---------------------------------------------------------------------------
-- (e) One-off stop RPCs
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
  'Giao hàng — add one active one-off stop for an active customer (owner or payroll.edit). Rejects dates before today / more than 14 Vietnam days ahead, an inactive/missing customer, a completed task for that date/destination, and a duplicate active stop; generates that date immediately when it is today or tomorrow.';

create or replace function public.cancel_delivery_extra_stop(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_row public.delivery_extra_stops%rowtype;
  v_generated boolean := false;
begin
  if not public.delivery_can_edit(v_uid) then
    raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501';
  end if;

  if p_id is null then
    raise exception 'delivery_extra_stop_required' using errcode = '22023';
  end if;

  select * into v_row
  from public.delivery_extra_stops
  where id = p_id
  for update;

  if v_row.id is null then
    raise exception 'delivery_extra_stop_not_found' using errcode = 'P0002';
  end if;

  if v_row.cancelled_at is null then
    update public.delivery_extra_stops
    set cancelled_at = now(),
        cancelled_by = v_uid
    where id = p_id
    returning * into v_row;

    if v_row.delivery_date in (v_today, v_today + 1) then
      perform public.generate_delivery_tasks(v_row.delivery_date);
      v_generated := true;
    end if;
  end if;

  return jsonb_build_object(
    'stop', to_jsonb(v_row),
    'generated', v_generated
  );
end;
$$;

revoke all on function public.cancel_delivery_extra_stop(uuid)
  from public, anon, authenticated;
grant execute on function public.cancel_delivery_extra_stop(uuid)
  to authenticated, service_role;

comment on function public.cancel_delivery_extra_stop(uuid) is
  'Giao hàng — cancel one one-off stop (owner or payroll.edit), keeping the row for audit. Regenerates the date immediately when it is today or tomorrow so its pending task is cancelled.';

create or replace function public.list_delivery_extra_stops(p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_rows jsonb;
begin
  if not public.delivery_can_edit(v_uid) then
    raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501';
  end if;

  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    raise exception 'delivery_date_range_invalid' using errcode = '22007';
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', e.id,
      'delivery_date', e.delivery_date,
      'destination_customer_id', e.destination_customer_id,
      'destination_name', c.customer_name,
      'address', c.address,
      'employee_code', e.employee_code,
      'driver_name', driver.employee_name,
      'units', e.units,
      'note', e.note,
      'task_status', t.status,
      'created_at', e.created_at,
      'created_by', e.created_by,
      'cancelled_at', e.cancelled_at,
      'cancelled_by', e.cancelled_by
    )
    order by e.delivery_date desc, c.customer_name, e.id
  ), '[]'::jsonb)
  into v_rows
  from public.delivery_extra_stops e
  join public.mini_crm_customers c on c.id = e.destination_customer_id
  left join lateral (
    select pe.employee_name
    from public.payroll_bn_period_employees pe
    join public.payroll_bn_periods p on p.id = pe.period_id
    where pe.employee_code = e.employee_code
    order by p.date_from desc, pe.created_at desc
    limit 1
  ) driver on true
  left join public.delivery_tasks t
    on t.delivery_date = e.delivery_date
   and t.destination_customer_id = e.destination_customer_id
  where e.delivery_date between p_from and p_to;

  return v_rows;
end;
$$;

revoke all on function public.list_delivery_extra_stops(date, date)
  from public, anon, authenticated;
grant execute on function public.list_delivery_extra_stops(date, date)
  to authenticated, service_role;

comment on function public.list_delivery_extra_stops(date, date) is
  'Giao hàng — one-off stops in a date range with destination name, driver name and the current task status (owner or payroll.edit).';

-- ---------------------------------------------------------------------------
-- (f) Assignment list: recent order destinations UNION every assigned row
--     Copied from 20261125170000_delivery_tasks.sql; only the source rows and
--     the returned weekdays are added.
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
  'Giao hàng — every destination in the last 60 days of real orders plus every destination that has an assignment row (active or not), with area/address, weekdays and whether coordinates exist. Owner or payroll.view.';

-- ---------------------------------------------------------------------------
-- (g) Search any active mini CRM customer for the assignment page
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
      replace(v_query, E'\\', E'\\\\'),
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
      'active', s.active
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
      a.active
    from public.mini_crm_customers c
    left join public.delivery_destination_assignments a
      on a.destination_customer_id = c.id
    where c.is_active = true
      and (
        c.customer_name ilike v_pattern
        or coalesce(c.address, '') ilike v_pattern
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
  'Giao hàng — search active mini CRM customers by name/address (case-insensitive contains with LIKE metacharacters escaped, query >= 2 characters, limit 1..100) with current assignment driver/weekdays and active flag. Owner or payroll.view.';
