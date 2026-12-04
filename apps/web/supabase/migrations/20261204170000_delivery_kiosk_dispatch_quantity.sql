-- ============================================================================
-- Migration: Điểm giao bán lẻ tự lấy số bánh từ baocao mỗi ngày
--
-- Kiosk-mapped CRM destinations (HCM001-BV, HCM004-BHN) have no dealer order,
-- so generate_delivery_tasks leaves them at quantity 0 / items [] / "Giao cố
-- định". The daily warehouse_kiosk_bread_dispatch notification already carries
-- the physical bread quantity per kiosk location:
--
--   orderQuantity + shortageQuantity + returnsQuantity + wasteQuantity
--
-- This migration enriches those delivery tasks from that snapshot without
-- redefining generate_delivery_tasks (another unreleased migration,
-- 20261204150000_delivery_destination_excluded, redefines it):
--
--   (a) kiosk_report_locations.delivery_customer_id — optional link from a
--       kiosk report location to its CRM delivery destination. It is set for
--       HCM001-BV = e818d953-0cf7-4fcc-bcf4-387ec691019c and
--       HCM004-BHN = e8857da1-1b4d-412f-9547-466b8a59f8a1 only when both the
--       location row and the mini_crm_customers row exist.
--   (b) BEFORE INSERT OR UPDATE trigger on delivery_tasks — only pending,
--       non-reopened rows with an empty order_ids array are enriched; units,
--       employee_code, sort_order, destination data and dealer-order tasks are
--       untouched. When the dispatch drops the location or totals zero, a
--       previously enriched pending row is reset to 0 / [] / the standing or
--       "Giao thêm" note.
--   (c) AFTER INSERT OR UPDATE OF source_snapshot trigger on
--       dealer_order_notifications — refreshes non-completed tasks of the
--       dispatch order_date when the dispatch is queued or its snapshot
--       changes, and raises changed_after_completion on a completed order-less
--       kiosk task when the dispatch now differs from what was delivered.
--   (d) Approved late warehouse corrections (production_bread_order_correction,
--       group_name "BMQ - Kho Tân Tạo", corrected_locations, approved by the
--       owner) are overlaid per kiosk location on top of the original dispatch.
--       Each correction only replaces its own report's location; the latest
--       one per location is chosen by source_snapshot->>'report_updated_at',
--       then created_at, so a later send/retry cannot reorder corrections.
--       Unapproved correction drafts are ignored.
--   (e) The completed-task audit suppression in the same BEFORE trigger: when
--       generate_delivery_tasks compares a completed kiosk task with the
--       unenriched generated row it would otherwise flag
--       changed_after_completion on every run. The trigger restores the old
--       flag only while the completed row still equals the current dispatch
--       AND no dealer order and no changed/removed "Giao thêm" stop exists.
--       Real order/stop/dispatch changes are never hidden.
--
-- Enrichment is best effort. Any failure is swallowed with a WARNING and the
-- task or the notification keeps its previous contents, so queuing a Zalo
-- dispatch can never be blocked by delivery enrichment.
--
-- A dispatch with no matching location or a zero total leaves a fresh standing
-- task exactly as today (quantity 0, items [], "Giao cố định").
--
-- The migration ends with a one-time catch-up touch for pending order-less
-- mapped tasks of today onward whose dispatch is already queued.
--
-- This migration has NOT been applied to production. It is re-runnable.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- (a) Kiosk location -> CRM delivery destination
-- ---------------------------------------------------------------------------
alter table public.kiosk_report_locations
  add column if not exists delivery_customer_id uuid
    references public.mini_crm_customers(id) on delete set null;

create index if not exists kiosk_report_locations_delivery_customer_idx
  on public.kiosk_report_locations(delivery_customer_id)
  where delivery_customer_id is not null;

comment on column public.kiosk_report_locations.delivery_customer_id is
  'Giao hàng — optional CRM customer that receives this kiosk location''s daily bread dispatch. Null keeps the location out of delivery enrichment.';

-- Set the two owner-approved mappings only when both rows exist. Joining
-- mini_crm_customers means a missing/deleted customer leaves the column null
-- instead of failing the migration; the IS DISTINCT FROM guard makes a re-run
-- a no-op.
with mapping(location_code, customer_id) as (
  values
    ('HCM001-BV', 'e818d953-0cf7-4fcc-bcf4-387ec691019c'::uuid),
    ('HCM004-BHN', 'e8857da1-1b4d-412f-9547-466b8a59f8a1'::uuid)
)
update public.kiosk_report_locations k
set delivery_customer_id = m.customer_id,
    updated_at = now()
from mapping m
join public.mini_crm_customers c on c.id = m.customer_id
where upper(btrim(k.location_code)) = m.location_code
  and k.delivery_customer_id is distinct from m.customer_id;

-- ---------------------------------------------------------------------------
-- (b) Dispatch-derived values for one destination/date
--     Prefers an owner-approved warehouse correction over the original
--     dispatch and sums every location mapped to the destination.
--     Returns:
--       {"state":"matched", quantity, order_quantity, shortage_quantity,
--        returns_quantity, waste_quantity, note, items}
--       {"state":"empty", quantity:0}  -- dispatch/mapping exists, no row or 0
--       null                           -- no dispatch / no mapping
-- ---------------------------------------------------------------------------
create or replace function public.delivery_kiosk_dispatch_values(
  p_destination_customer_id uuid,
  p_delivery_date date
)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with mapped as (
    select array_agg(upper(btrim(k.location_code))) as location_codes
    from public.kiosk_report_locations k
    where k.delivery_customer_id = p_destination_customer_id
  ),
  base as (
    select
      case
        when jsonb_typeof(n.source_snapshot->'locations') = 'array'
          then n.source_snapshot->'locations'
        else '[]'::jsonb
      end as locations,
      n.created_at
    from public.dealer_order_notifications n
    where n.notification_type = 'warehouse_kiosk_bread_dispatch'
      and n.source_snapshot->>'order_date' = p_delivery_date::text
    order by n.created_at desc
    limit 1
  ),
  base_locations as (
    select loc
    from base b
    cross join lateral jsonb_array_elements(b.locations) loc
  ),
  corrections as (
    select
      nullif(n.source_snapshot->>'report_id', '')::uuid as report_id,
      nullif(n.source_snapshot->>'report_updated_at', '')::timestamptz
        as report_updated_at,
      n.created_at,
      n.source_snapshot->'corrected_locations' as corrected_locations
    from public.dealer_order_notifications n
    where n.notification_type = 'production_bread_order_correction'
      and n.digest_date = p_delivery_date
      and n.group_name = 'BMQ - Kho Tân Tạo'
      and n.source_snapshot->>'approved_by_owner' = 'true'
      and n.source_snapshot->>'approval_status' = 'approved'
      and jsonb_typeof(n.source_snapshot->'corrected_locations') = 'array'
  ),
  correction_locations as (
    select
      upper(btrim(k.location_code)) as location_code,
      c.report_updated_at,
      c.created_at,
      (
        select loc
        from jsonb_array_elements(c.corrected_locations) loc
        where upper(btrim(loc->>'locationCode')) = upper(btrim(k.location_code))
        limit 1
      ) as corrected_location
    from corrections c
    join public.kiosk_daily_reports r on r.id = c.report_id
    join public.kiosk_report_locations k on k.id = r.location_id
  ),
  latest_corrections as (
    select distinct on (location_code)
      location_code,
      corrected_location
    from correction_locations
    where corrected_location is not null
    order by
      location_code,
      report_updated_at desc nulls last,
      created_at desc
  ),
  merged_locations as (
    -- Keep every base location that was not corrected, then overlay the latest
    -- correction for each corrected location. Corrections are per-report, not
    -- whole-dispatch replacements, so one kiosk's correction cannot undo
    -- another kiosk's correction.
    select loc
    from base_locations bl
    where not exists (
      select 1
      from latest_corrections lc
      where lc.location_code = upper(btrim(bl.loc->>'locationCode'))
    )
    union all
    select lc.corrected_location as loc
    from latest_corrections lc
  ),
  dispatch_state as (
    select
      exists (select 1 from base) or exists (select 1 from corrections)
        as present
  ),
  matched_locations as (
    select loc
    from merged_locations ml
    join mapped m
      on upper(btrim(ml.loc->>'locationCode')) = any(m.location_codes)
  ),
  totals as (
    select
      coalesce(sum(coalesce((loc->>'orderQuantity')::numeric, 0)), 0) as ordered,
      coalesce(sum(coalesce((loc->>'shortageQuantity')::numeric, 0)), 0) as makeup,
      coalesce(sum(coalesce((loc->>'returnsQuantity')::numeric, 0)), 0) as returned,
      coalesce(sum(coalesce((loc->>'wasteQuantity')::numeric, 0)), 0) as wasted
    from matched_locations
  ),
  physical as (
    select
      ordered,
      makeup,
      returned,
      wasted,
      ordered + makeup + returned + wasted as total
    from totals
  )
  select case
    when p.total > 0 then jsonb_build_object(
      'state', 'matched',
      'quantity', p.total,
      'order_quantity', p.ordered,
      'shortage_quantity', p.makeup,
      'returns_quantity', p.returned,
      'waste_quantity', p.wasted,
      'note',
        'đặt ' || trim_scale(p.ordered)::text || ' que'
        || ' · bù ' || trim_scale(p.makeup)::text || ' que'
        || ' · đổi ' || trim_scale(p.returned + p.wasted)::text || ' que',
      'items', jsonb_build_array(
        jsonb_build_object(
          'sku_code', 'BMQ-001',
          'product_name', 'Bánh mì que',
          'unit', 'que',
          'quantity', p.total
        )
      )
    )
    when d.present and m.location_codes is not null then
      jsonb_build_object('state', 'empty', 'quantity', 0)
  end
  from (select 1) seed
  left join dispatch_state d on true
  left join mapped m on true
  left join physical p on true;
$$;

revoke all on function public.delivery_kiosk_dispatch_values(uuid, date)
  from public, anon, authenticated;

comment on function public.delivery_kiosk_dispatch_values(uuid, date) is
  'Giao hàng — dispatch/correction-derived quantity, items and note for one kiosk-mapped CRM destination. Returns state=empty when a dispatch exists but no mapped location row or the total is zero; null when there is no dispatch or no mapping.';

-- ---------------------------------------------------------------------------
-- The standing/one-off base note of a destination, independent of the
-- dispatch: "Giao cố định" or "Giao thêm" + optional stop note.
-- ---------------------------------------------------------------------------
create or replace function public.delivery_kiosk_standing_note(
  p_destination_customer_id uuid,
  p_delivery_date date
)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (
      select 'Giao thêm'
        || case
             when nullif(btrim(coalesce(e.note, '')), '') is null then ''
             else ' · ' || btrim(e.note)
           end
      from public.delivery_extra_stops e
      where e.delivery_date = p_delivery_date
        and e.destination_customer_id = p_destination_customer_id
        and e.cancelled_at is null
      limit 1
    ),
    'Giao cố định'
  );
$$;

revoke all on function public.delivery_kiosk_standing_note(uuid, date)
  from public, anon, authenticated;

comment on function public.delivery_kiosk_standing_note(uuid, date) is
  'Giao hàng — current standing/one-off base note for a destination and date: Giao cố định, or Giao thêm with the active extra-stop note.';

-- ---------------------------------------------------------------------------
-- Expected enriched values for a task, including the zero/removed-dispatch
-- reset shape. Null when the destination is not kiosk-mapped or no dispatch
-- exists for the date (leave the task untouched).
-- ---------------------------------------------------------------------------
create or replace function public.delivery_kiosk_dispatch_expected(
  p_destination_customer_id uuid,
  p_delivery_date date,
  p_base_note text
)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with dispatch as (
    select public.delivery_kiosk_dispatch_values(
      p_destination_customer_id,
      p_delivery_date
    ) as value
  ),
  extra as (
    select case
      when position('Giao thêm' in coalesce(p_base_note, '')) > 0
        then substring(
          p_base_note
          from position('Giao thêm' in coalesce(p_base_note, ''))
        )
    end as note
  )
  select case
    when d.value is null then null
    when d.value->>'state' = 'empty' then jsonb_build_object(
      'quantity', 0,
      'items', '[]'::jsonb,
      'dealer_note', coalesce(e.note, 'Giao cố định')
    )
    else jsonb_build_object(
      'quantity', (d.value->>'quantity')::numeric,
      'items', coalesce(d.value->'items', '[]'::jsonb),
      'dealer_note', concat_ws(' · ', d.value->>'note', e.note)
    )
  end
  from dispatch d
  cross join extra e;
$$;

revoke all on function public.delivery_kiosk_dispatch_expected(uuid, date, text)
  from public, anon, authenticated;

comment on function public.delivery_kiosk_dispatch_expected(uuid, date, text) is
  'Giao hàng — expected quantity/items/note for a kiosk task: current dispatch values, zero/[] plus the standing note when the dispatch is empty, or null when there is no dispatch/mapping.';

-- ---------------------------------------------------------------------------
-- (c) Enrich/reset pending delivery tasks and protect the completed audit
-- ---------------------------------------------------------------------------
create or replace function public.delivery_tasks_kiosk_dispatch_enrich()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_expected jsonb;
  v_base_note text;
begin
  -- Pending, not owner-reopened, without dealer orders: the only enrichment
  -- and zero-reset target.
  if new.status = 'pending'
     and new.reopened_at is null
     and coalesce(cardinality(new.order_ids), 0) = 0
     -- Unmapped destinations never pay for the dispatch lookup.
     and exists (
       select 1
       from public.kiosk_report_locations k
       where k.delivery_customer_id = new.destination_customer_id
     ) then
    begin
      v_expected := public.delivery_kiosk_dispatch_expected(
        new.destination_customer_id,
        new.delivery_date,
        new.dealer_note
      );

      if v_expected is not null then
        new.quantity := (v_expected->>'quantity')::numeric;
        new.items := coalesce(v_expected->'items', '[]'::jsonb);
        new.dealer_note := v_expected->>'dealer_note';
      end if;
    exception when others then
      -- Regeneration proposes unenriched values: keep what the driver already sees.
      if tg_op = 'UPDATE' then
        if old.status = 'pending' and coalesce(cardinality(old.order_ids), 0) = 0 then
          new.quantity := old.quantity;
          new.items := old.items;
          new.dealer_note := old.dealer_note;
        end if;
      end if;
      raise warning
        'delivery_kiosk_dispatch_enrich_failed destination=% date=% error=%',
        new.destination_customer_id,
        new.delivery_date,
        sqlerrm;
    end;

  -- Suppress the false changed_after_completion raised by regeneration of an
  -- unchanged completed kiosk task. A new dealer order, a new/edited/cancelled
  -- "Giao thêm" stop, or a changed dispatch must still raise the flag.
  elsif tg_op = 'UPDATE' then
    if new.status = 'completed'
       and new.changed_after_completion
       and not coalesce(old.changed_after_completion, false)
       and coalesce(cardinality(old.order_ids), 0) = 0 then
      begin
        if not exists (
          select 1
          from public.dealer_orders o
          join public.dealer_order_items i on i.order_id = o.id
          where o.requested_delivery_date = old.delivery_date
            and o.is_test = false
            and o.status <> 'cancelled'
            and coalesce(i.route_customer_id, o.customer_id)
              = old.destination_customer_id
        ) then
          v_base_note := public.delivery_kiosk_standing_note(
            old.destination_customer_id,
            old.delivery_date
          );

          v_expected := public.delivery_kiosk_dispatch_expected(
            old.destination_customer_id,
            old.delivery_date,
            v_base_note
          );

          if v_expected is not null
             and old.quantity = (v_expected->>'quantity')::numeric
             and old.items = coalesce(v_expected->'items', '[]'::jsonb)
             and old.dealer_note is not distinct from v_expected->>'dealer_note' then
            new.changed_after_completion := old.changed_after_completion;
          end if;
        end if;
      exception when others then
        raise warning
          'delivery_kiosk_dispatch_suppress_failed destination=% date=% error=%',
          old.destination_customer_id,
          old.delivery_date,
          sqlerrm;
      end;
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.delivery_tasks_kiosk_dispatch_enrich()
  from public, anon, authenticated;

drop trigger if exists delivery_tasks_kiosk_dispatch_enrich
  on public.delivery_tasks;
create trigger delivery_tasks_kiosk_dispatch_enrich
before insert or update on public.delivery_tasks
for each row execute function public.delivery_tasks_kiosk_dispatch_enrich();

comment on function public.delivery_tasks_kiosk_dispatch_enrich() is
  'Giao hàng — fills or zero-resets pending, non-reopened, order-less kiosk tasks from the dispatch/correction snapshot, and suppresses only a false changed_after_completion when the completed values still match the current source.';

-- ---------------------------------------------------------------------------
-- (d) Refresh pending tasks and flag completed kiosk tasks on dispatch change
-- ---------------------------------------------------------------------------
create or replace function public.delivery_kiosk_dispatch_refresh_tasks()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_date date;
  v_old_lock_timeout text := current_setting('lock_timeout');
begin
  if new.notification_type = 'warehouse_kiosk_bread_dispatch' then
    v_date := nullif(new.source_snapshot->>'order_date', '')::date;
  elsif new.notification_type = 'production_bread_order_correction'
        and new.group_name = 'BMQ - Kho Tân Tạo'
        and new.source_snapshot->>'approved_by_owner' = 'true'
        and new.source_snapshot->>'approval_status' = 'approved'
        and jsonb_typeof(new.source_snapshot->'corrected_locations') = 'array' then
    v_date := new.digest_date;
  else
    return new;
  end if;

  if v_date is null then
    return new;
  end if;

  -- Touch only pending, non-reopened, order-less, kiosk-mapped tasks. The
  -- BEFORE trigger turns the touch into the current dispatch values (or the
  -- zero/removed-location reset).
  -- Short wait: this runs inside the Zalo dispatch write and must not delay it.
  perform set_config('lock_timeout', '500ms', true);

  -- Each update is independent: a locked completed row must not roll back a
  -- pending refresh that already succeeded. A miss is logged by the WARNING;
  -- the next dispatch change or generate_delivery_tasks run re-derives it.
  begin
    update public.delivery_tasks t
    set quantity = t.quantity
    where t.delivery_date = v_date
      and t.status = 'pending'
      and t.reopened_at is null
      and coalesce(cardinality(t.order_ids), 0) = 0
      and exists (
        select 1
        from public.kiosk_report_locations k
        where k.delivery_customer_id = t.destination_customer_id
      );
  exception when others then
    raise warning
      'delivery_kiosk_dispatch_pending_refresh_failed date=% notification=% error=%',
      v_date,
      new.id,
      sqlerrm;
  end;

  -- A dispatch that arrives or changes after completion is a real change:
  -- raise the audit flag without rewriting the completed task.
  begin
    with expected_rows as (
      select
        t.id,
        public.delivery_kiosk_dispatch_expected(
          t.destination_customer_id,
          t.delivery_date,
          public.delivery_kiosk_standing_note(
            t.destination_customer_id,
            t.delivery_date
          )
        ) as expected
      from public.delivery_tasks t
      where t.delivery_date = v_date
        and t.status = 'completed'
        and not t.changed_after_completion
        and coalesce(cardinality(t.order_ids), 0) = 0
        and exists (
          select 1
          from public.kiosk_report_locations k
          where k.delivery_customer_id = t.destination_customer_id
        )
    )
    update public.delivery_tasks t
    set changed_after_completion = true
    from expected_rows e
    where t.id = e.id
      and e.expected is not null
      and (
        (e.expected->>'quantity')::numeric is distinct from t.quantity
        or coalesce(e.expected->'items', '[]'::jsonb) is distinct from t.items
        or (e.expected->>'dealer_note') is distinct from t.dealer_note
      );
  exception when others then
    raise warning
      'delivery_kiosk_dispatch_completed_flag_failed date=% notification=% error=%',
      v_date,
      new.id,
      sqlerrm;
  end;

  perform set_config('lock_timeout', v_old_lock_timeout, true);
  return new;
exception when others then
  -- Never block or alter the notification itself.
  perform set_config('lock_timeout', v_old_lock_timeout, true);
  raise warning
    'delivery_kiosk_dispatch_refresh_outer_failed notification=% type=% error=%',
    new.id,
    new.notification_type,
    sqlerrm;
  return new;
end;
$$;

revoke all on function public.delivery_kiosk_dispatch_refresh_tasks()
  from public, anon, authenticated;

drop trigger if exists delivery_kiosk_dispatch_refresh_tasks
  on public.dealer_order_notifications;
create trigger delivery_kiosk_dispatch_refresh_tasks
after insert or update of source_snapshot, notification_type
on public.dealer_order_notifications
for each row execute function public.delivery_kiosk_dispatch_refresh_tasks();

comment on function public.delivery_kiosk_dispatch_refresh_tasks() is
  'Giao hàng — refreshes pending kiosk tasks and raises changed_after_completion on completed ones when a dispatch or an approved late warehouse correction is inserted/changed. Failures/timeouts never block the notification.';

-- ---------------------------------------------------------------------------
-- (e) One-time catch-up for dispatches already queued before this migration.
--     Only pending, non-reopened, order-less mapped tasks of today onward.
-- ---------------------------------------------------------------------------
update public.delivery_tasks t
set quantity = t.quantity
where t.status = 'pending'
  and t.reopened_at is null
  and t.delivery_date >= (now() at time zone 'Asia/Ho_Chi_Minh')::date
  and coalesce(cardinality(t.order_ids), 0) = 0
  and exists (
    select 1
    from public.kiosk_report_locations k
    where k.delivery_customer_id = t.destination_customer_id
  )
  and exists (
    select 1
    from public.dealer_order_notifications n
    where (
      n.notification_type = 'warehouse_kiosk_bread_dispatch'
      and n.source_snapshot->>'order_date' = t.delivery_date::text
    )
    or (
      n.notification_type = 'production_bread_order_correction'
      and n.digest_date = t.delivery_date
      and n.group_name = 'BMQ - Kho Tân Tạo'
      and n.source_snapshot->>'approved_by_owner' = 'true'
      and n.source_snapshot->>'approval_status' = 'approved'
      and jsonb_typeof(n.source_snapshot->'corrected_locations') = 'array'
    )
  );
