-- ============================================================================
-- Migration: Chuyển đơn giao hàng giữa nhân viên (delivery task transfers)
--
-- Additive only:
--   (a) delivery_task_transfers — one handover request of all pending points of
--       one delivery date (today or tomorrow, Asia/Ho_Chi_Minh) from one
--       delivery employee to another active delivery employee. The recipient
--       accepts or declines; the requester can cancel while it is pending.
--   (b) delivery_employee_display_name — the registered full employee name from
--       the latest payroll_bn_period_employees row, falling back to the code.
--   (c) request/respond/cancel/list_my RPCs for the payslip portal (service
--       role only; the Edge Function resolves the employee from the session).
--   (d) generate_delivery_tasks keeps every existing rule and overrides the
--       generated driver for an accepted transfer of the same date and
--       destination (winning over a later standing-assignment change, while a
--       later one-off stop keeps its own driver). Chained transfers apply in
--       responded_at order. Generation and acceptance take the same per-date
--       advisory lock so a refresh cannot restore the sender after an accept.
--   (e) upsert_delivery_assignment / _v2 skip pending tasks covered by an
--       accepted transfer for that task's date and destination.
--   (f) list_delivery_transfers for owner/payroll.view management visibility,
--       reporting past pending requests as expired and the actual moved counts.
--
-- The existing delivery source rules, the kiosk dispatch trigger, fixed points,
-- one-off stops and the standing assignments are untouched. No Zalo, no paid
-- API, no React change. This migration has NOT been applied to production.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- (a) Handover request table
-- ---------------------------------------------------------------------------
create table if not exists public.delivery_task_transfers (
  id uuid primary key default gen_random_uuid(),
  delivery_date date not null,
  from_employee_code text not null,
  to_employee_code text not null,
  destination_customer_ids uuid[] not null,
  status text not null default 'pending',
  requested_at timestamptz not null default now(),
  responded_at timestamptz,
  note text,
  -- Filled at accept time with the points that actually moved, so the outbox
  -- and management view never report the request-time snapshot as delivered.
  moved_points integer,
  moved_quantity numeric,
  moved_units numeric,
  -- Only the destinations whose task actually moved at accept time. The
  -- request-time destination_customer_ids stays as the requested snapshot.
  moved_destination_customer_ids uuid[],
  constraint delivery_task_transfers_to_not_from_check
    check (to_employee_code <> from_employee_code),
  constraint delivery_task_transfers_destinations_check
    check (cardinality(destination_customer_ids) >= 1),
  constraint delivery_task_transfers_status_check
    check (status in ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
  constraint delivery_task_transfers_note_check
    check (note is null or length(note) <= 300),
  constraint delivery_task_transfers_moved_points_check
    check (moved_points is null or moved_points >= 0),
  constraint delivery_task_transfers_moved_quantity_check
    check (moved_quantity is null or moved_quantity >= 0),
  constraint delivery_task_transfers_moved_units_check
    check (moved_units is null or moved_units >= 0),
  constraint delivery_task_transfers_moved_subset_check
    check (moved_destination_customer_ids is null
           or moved_destination_customer_ids <@ destination_customer_ids)
);

comment on table public.delivery_task_transfers is
  'Giao hàng — one handover request of all pending points of one delivery date. The recipient accepts/declines; the requester can cancel while pending. An accepted transfer wins over the standing assignment for that date only; moved_destination_customer_ids/moved_points/quantity/units are filled from the rows actually moved at accept time, while destination_customer_ids stays the request-time snapshot.';

-- One live request per sender and date. The sender can ask again after the
-- previous request was declined, cancelled or expired.
create unique index if not exists delivery_task_transfers_one_pending_idx
  on public.delivery_task_transfers(delivery_date, from_employee_code)
  where status = 'pending';

create index if not exists delivery_task_transfers_recipient_idx
  on public.delivery_task_transfers(to_employee_code, status);

comment on index public.delivery_task_transfers_one_pending_idx is
  'Giao hàng — at most one pending handover request per delivery_date and from_employee_code.';

alter table public.delivery_task_transfers enable row level security;

-- The Edge Function uses the service role; browsers have no direct access.
revoke all on table public.delivery_task_transfers from public, anon, authenticated;
grant all on table public.delivery_task_transfers to service_role;

-- ---------------------------------------------------------------------------
-- (b) Registered full employee name (latest payroll catalogue row)
-- ---------------------------------------------------------------------------
create or replace function public.delivery_employee_display_name(p_code text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (
      select nullif(btrim(e.employee_name), '')
      from public.payroll_bn_period_employees e
      join public.payroll_bn_periods p on p.id = e.period_id
      where e.employee_code = btrim(coalesce(p_code, ''))
      order by p.date_from desc, p.created_at desc, e.created_at desc
      limit 1
    ),
    btrim(coalesce(p_code, ''))
  );
$$;

revoke all on function public.delivery_employee_display_name(text)
  from public, anon, authenticated;
grant execute on function public.delivery_employee_display_name(text) to service_role;

comment on function public.delivery_employee_display_name(text) is
  'Giao hàng — the latest registered payroll_bn_period_employees.employee_name of the code (period date_from/created_at, then row created_at), falling back to the code. Never adds an honorific.';

-- ---------------------------------------------------------------------------
-- (c) Request a handover of all pending points of one date
-- ---------------------------------------------------------------------------
create or replace function public.request_delivery_transfer(
  p_from text,
  p_to text,
  p_date date,
  p_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_from text := btrim(coalesce(p_from, ''));
  v_to text := btrim(coalesce(p_to, ''));
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_ids uuid[] := '{}'::uuid[];
  v_transfer public.delivery_task_transfers%rowtype;
  v_tasks jsonb := '[]'::jsonb;
  v_points integer := 0;
  v_quantity numeric := 0;
  v_units numeric := 0;
begin
  if v_from = '' or v_to = '' then
    raise exception 'delivery_transfer_employee_required' using errcode = '22023';
  end if;

  if not public.payroll_bn_is_delivery_employee(v_from)
     or not public.payroll_bn_is_delivery_employee(v_to) then
    raise exception 'delivery_transfer_employee_invalid' using errcode = '42501';
  end if;

  if v_to = v_from then
    raise exception 'delivery_transfer_same_employee' using errcode = '22023';
  end if;

  -- The recipient must still be an active delivery driver: an inactive setting
  -- must not receive work that the portal no longer shows.
  if not exists (
    select 1
    from public.delivery_driver_settings s
    where s.employee_code = v_to
      and s.active = true
  ) then
    raise exception 'delivery_transfer_recipient_unavailable' using errcode = '22023';
  end if;

  if p_date is null or p_date not in (v_today, v_today + 1) then
    raise exception 'delivery_transfer_date_invalid' using errcode = '22023';
  end if;

  if v_note is not null and length(v_note) > 300 then
    raise exception 'delivery_transfer_note_too_long' using errcode = '22023';
  end if;

  -- Tomorrow's points may not exist yet; generate them first so the request
  -- covers exactly the points the recipient will see.
  if p_date = v_today + 1 then
    perform public.generate_delivery_tasks(p_date);
  end if;

  select coalesce(
    array_agg(distinct t.destination_customer_id order by t.destination_customer_id),
    '{}'::uuid[]
  )
  into v_ids
  from public.delivery_tasks t
  where t.delivery_date = p_date
    and t.employee_code = v_from
    and t.status = 'pending'
    and t.reopened_at is null;

  if coalesce(cardinality(v_ids), 0) = 0 then
    raise exception 'delivery_transfer_nothing_pending' using errcode = '22023';
  end if;

  if exists (
    select 1
    from public.delivery_task_transfers tr
    where tr.delivery_date = p_date
      and tr.from_employee_code = v_from
      and tr.status = 'pending'
  ) then
    raise exception 'delivery_transfer_pending_exists' using errcode = '22023';
  end if;

  -- The exists check above is a friendly error; the partial unique index is the
  -- real guard. Two concurrent taps must still return the stable pending code.
  begin
    insert into public.delivery_task_transfers(
      delivery_date,
      from_employee_code,
      to_employee_code,
      destination_customer_ids,
      status,
      note
    ) values (
      p_date,
      v_from,
      v_to,
      v_ids,
      'pending',
      v_note
    )
    returning * into v_transfer;
  exception when unique_violation then
    raise exception 'delivery_transfer_pending_exists' using errcode = '22023';
  end;

  select
    count(*)::integer,
    coalesce(sum(t.quantity), 0),
    coalesce(sum(t.units), 0),
    coalesce(
      jsonb_agg(
        jsonb_build_object(
          'destination_name', t.destination_name,
          'quantity', t.quantity,
          'units', t.units
        )
        order by t.sort_order, t.destination_name
      ),
      '[]'::jsonb
    )
  into v_points, v_quantity, v_units, v_tasks
  from public.delivery_tasks t
  where t.delivery_date = p_date
    and t.destination_customer_id = any(v_ids)
    and t.employee_code = v_from
    and t.status = 'pending'
    and t.reopened_at is null;

  return jsonb_build_object(
    'transfer', to_jsonb(v_transfer),
    'from_name', public.delivery_employee_display_name(v_from),
    'to_name', public.delivery_employee_display_name(v_to),
    'tasks', v_tasks,
    'points', v_points,
    'quantity', v_quantity,
    'units_moved', v_units
  );
end;
$$;

revoke all on function public.request_delivery_transfer(text, text, date, text)
  from public, anon, authenticated;
grant execute on function public.request_delivery_transfer(text, text, date, text) to service_role;

comment on function public.request_delivery_transfer(text, text, date, text) is
  'Giao hàng — service-role only. Requests a handover of every pending, non-reopened point of one Vietnam today/tomorrow from one delivery employee to another active delivery driver. Generates tomorrow first. Returns the transfer, registered names and the point/quantity/units summary.';

-- ---------------------------------------------------------------------------
-- (d) Accept or decline a handover request
-- ---------------------------------------------------------------------------
create or replace function public.respond_delivery_transfer(
  p_transfer_id uuid,
  p_employee_code text,
  p_accept boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := btrim(coalesce(p_employee_code, ''));
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_transfer public.delivery_task_transfers%rowtype;
  v_moved integer := 0;
  v_moved_quantity numeric := 0;
  v_moved_units numeric := 0;
  v_moved_ids uuid[] := '{}'::uuid[];
  v_summary_quantity numeric := 0;
  v_summary_units numeric := 0;
begin
  select *
  into v_transfer
  from public.delivery_task_transfers
  where id = p_transfer_id
  for update;

  if not found then
    raise exception 'delivery_transfer_not_found' using errcode = 'P0002';
  end if;

  if v_transfer.status <> 'pending' then
    raise exception 'delivery_transfer_not_pending' using errcode = '22023';
  end if;

  if v_transfer.to_employee_code <> v_code then
    raise exception 'delivery_transfer_not_recipient' using errcode = '42501';
  end if;

  if v_transfer.delivery_date < v_today then
    -- The persistent expiry is also applied by list_my_delivery_transfers;
    -- this RAISE aborts the statement, so it cannot leave the row changed by
    -- itself. The caller receives the stable expired code.
    update public.delivery_task_transfers
    set status = 'expired',
        responded_at = coalesce(responded_at, now())
    where id = v_transfer.id
      and status = 'pending';
    raise exception 'delivery_transfer_expired' using errcode = '22023';
  end if;

  if p_accept is null then
    raise exception 'delivery_transfer_accept_required' using errcode = '22023';
  end if;

  -- Answering is also a permission checkpoint: the recipient may have been
  -- deactivated after the request was created.
  if p_accept and (
    not public.payroll_bn_is_delivery_employee(v_transfer.to_employee_code)
    or not exists (
      select 1
      from public.delivery_driver_settings s
      where s.employee_code = v_transfer.to_employee_code
        and s.active = true
    )
  ) then
    raise exception 'delivery_transfer_recipient_unavailable' using errcode = '22023';
  end if;

  if not p_accept then
    select coalesce(sum(t.quantity), 0), coalesce(sum(t.units), 0)
    into v_summary_quantity, v_summary_units
    from public.delivery_tasks t
    where t.delivery_date = v_transfer.delivery_date
      and t.destination_customer_id = any(v_transfer.destination_customer_ids)
      and t.employee_code = v_transfer.from_employee_code
      and t.status = 'pending'
      and t.reopened_at is null;

    update public.delivery_task_transfers
    set status = 'declined',
        responded_at = now()
    where id = v_transfer.id
    returning * into v_transfer;

    return jsonb_build_object(
      'transfer', to_jsonb(v_transfer) || jsonb_build_object(
        'points', cardinality(v_transfer.destination_customer_ids),
        'quantity', v_summary_quantity,
        'units', v_summary_units
      ),
      'moved_points', 0,
      'from_name', public.delivery_employee_display_name(v_transfer.from_employee_code),
      'to_name', public.delivery_employee_display_name(v_transfer.to_employee_code)
    );
  end if;

  -- Serialise with generate_delivery_tasks for this date. A scheduled refresh
  -- that started before this accept must not write the sender back afterwards.
  perform pg_advisory_xact_lock(
    hashtextextended('delivery_tasks:' || v_transfer.delivery_date::text, 0)
  );

  -- Only the pending points that still belong to the sender move. Completed,
  -- cancelled and owner-reopened rows keep their driver. The moved summary is
  -- captured from the rows actually updated, not the request-time snapshot.
  with moved as (
    update public.delivery_tasks t
    set employee_code = v_transfer.to_employee_code
    where t.delivery_date = v_transfer.delivery_date
      and t.destination_customer_id = any(v_transfer.destination_customer_ids)
      and t.employee_code = v_transfer.from_employee_code
      and t.status = 'pending'
      and t.reopened_at is null
    returning t.destination_customer_id, t.quantity, t.units
  )
  select
    count(*)::integer,
    coalesce(sum(quantity), 0),
    coalesce(sum(units), 0),
    coalesce(
      array_agg(destination_customer_id order by destination_customer_id),
      '{}'::uuid[]
    )
  into v_moved, v_moved_quantity, v_moved_units, v_moved_ids
  from moved;

  update public.delivery_task_transfers
  set status = 'accepted',
      responded_at = now(),
      moved_points = v_moved,
      moved_quantity = v_moved_quantity,
      moved_units = v_moved_units,
      moved_destination_customer_ids = v_moved_ids
  where id = v_transfer.id
  returning * into v_transfer;

  return jsonb_build_object(
    'transfer', to_jsonb(v_transfer) || jsonb_build_object(
      'points', v_moved,
      'quantity', v_moved_quantity,
      'units', v_moved_units
    ),
    'moved_points', v_moved,
    'from_name', public.delivery_employee_display_name(v_transfer.from_employee_code),
    'to_name', public.delivery_employee_display_name(v_transfer.to_employee_code)
  );
end;
$$;

revoke all on function public.respond_delivery_transfer(uuid, text, boolean)
  from public, anon, authenticated;
grant execute on function public.respond_delivery_transfer(uuid, text, boolean) to service_role;

comment on function public.respond_delivery_transfer(uuid, text, boolean) is
  'Giao hàng — service-role only. Locks the request, requires pending status and the exact recipient, and rechecks that the recipient is still an active delivery driver when accepting. Decline marks declined; accept marks accepted and moves only the still-pending, non-reopened points of that date, storing the actual moved points/quantity/units.';

-- ---------------------------------------------------------------------------
-- (e) Requester cancels a pending handover
-- ---------------------------------------------------------------------------
create or replace function public.cancel_delivery_transfer(
  p_transfer_id uuid,
  p_employee_code text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := btrim(coalesce(p_employee_code, ''));
  v_transfer public.delivery_task_transfers%rowtype;
  v_summary_quantity numeric := 0;
  v_summary_units numeric := 0;
begin
  select *
  into v_transfer
  from public.delivery_task_transfers
  where id = p_transfer_id
  for update;

  if not found then
    raise exception 'delivery_transfer_not_found' using errcode = 'P0002';
  end if;

  if v_transfer.status <> 'pending' then
    raise exception 'delivery_transfer_not_pending' using errcode = '22023';
  end if;

  if v_transfer.from_employee_code <> v_code then
    raise exception 'delivery_transfer_not_requester' using errcode = '42501';
  end if;

  select coalesce(sum(t.quantity), 0), coalesce(sum(t.units), 0)
  into v_summary_quantity, v_summary_units
  from public.delivery_tasks t
  where t.delivery_date = v_transfer.delivery_date
    and t.destination_customer_id = any(v_transfer.destination_customer_ids)
    and t.employee_code = v_transfer.from_employee_code
    and t.status = 'pending'
    and t.reopened_at is null;

  update public.delivery_task_transfers
  set status = 'cancelled',
      responded_at = now()
  where id = v_transfer.id
  returning * into v_transfer;

  return jsonb_build_object(
    'transfer', to_jsonb(v_transfer) || jsonb_build_object(
      'points', cardinality(v_transfer.destination_customer_ids),
      'quantity', v_summary_quantity,
      'units', v_summary_units
    ),
    'from_name', public.delivery_employee_display_name(v_transfer.from_employee_code),
    'to_name', public.delivery_employee_display_name(v_transfer.to_employee_code)
  );
end;
$$;

revoke all on function public.cancel_delivery_transfer(uuid, text)
  from public, anon, authenticated;
grant execute on function public.cancel_delivery_transfer(uuid, text) to service_role;

comment on function public.cancel_delivery_transfer(uuid, text) is
  'Giao hàng — service-role only. The requester can cancel a request only while it is still pending.';

-- ---------------------------------------------------------------------------
-- (f) The driver's own inbox/outbox and other active drivers
-- ---------------------------------------------------------------------------
create or replace function public.list_my_delivery_transfers(p_employee_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text := btrim(coalesce(p_employee_code, ''));
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_tomorrow date := v_today + 1;
  v_incoming jsonb := '[]'::jsonb;
  v_outgoing jsonb := '[]'::jsonb;
  v_drivers jsonb := '[]'::jsonb;
begin
  if v_code = '' then
    raise exception 'delivery_transfer_employee_required' using errcode = '22023';
  end if;

  -- A request for a past date can no longer be accepted. Persist the expiry so
  -- the sender can ask again and the recipient no longer sees a dead request.
  update public.delivery_task_transfers
  set status = 'expired',
      responded_at = coalesce(responded_at, now())
  where status = 'pending'
    and delivery_date < v_today;

  select coalesce(jsonb_agg(row_data order by sort_key), '[]'::jsonb)
  into v_incoming
  from (
    select
      tr.requested_at as sort_key,
      jsonb_build_object(
        'id', tr.id,
        'delivery_date', tr.delivery_date,
        'from_employee_code', tr.from_employee_code,
        'from_name', public.delivery_employee_display_name(tr.from_employee_code),
        'to_employee_code', tr.to_employee_code,
        'to_name', public.delivery_employee_display_name(tr.to_employee_code),
        'status', tr.status,
        'note', tr.note,
        'requested_at', tr.requested_at,
        'responded_at', tr.responded_at,
        'points', summary.points,
        'quantity', summary.quantity,
        'units', summary.units,
        'tasks', summary.tasks
      ) as row_data
    from public.delivery_task_transfers tr
    cross join lateral (
      select
        count(*)::integer as points,
        coalesce(sum(t.quantity), 0) as quantity,
        coalesce(sum(t.units), 0) as units,
        coalesce(
          jsonb_agg(
            jsonb_build_object(
              'destination_name', t.destination_name,
              'quantity', t.quantity,
              'units', t.units
            )
            order by t.sort_order, t.destination_name
          ),
          '[]'::jsonb
        ) as tasks
      from public.delivery_tasks t
      where t.delivery_date = tr.delivery_date
        and t.destination_customer_id = any(
          coalesce(tr.moved_destination_customer_ids, tr.destination_customer_ids)
        )
        and t.employee_code = tr.from_employee_code
        and t.status = 'pending'
        and t.reopened_at is null
    ) summary
    where tr.to_employee_code = v_code
      and tr.status = 'pending'
      and tr.delivery_date in (v_today, v_tomorrow)
  ) incoming;

  select coalesce(jsonb_agg(row_data order by sort_key desc), '[]'::jsonb)
  into v_outgoing
  from (
    select
      tr.requested_at as sort_key,
      jsonb_build_object(
        'id', tr.id,
        'delivery_date', tr.delivery_date,
        'from_employee_code', tr.from_employee_code,
        'from_name', public.delivery_employee_display_name(tr.from_employee_code),
        'to_employee_code', tr.to_employee_code,
        'to_name', public.delivery_employee_display_name(tr.to_employee_code),
        'status', tr.status,
        'note', tr.note,
        'requested_at', tr.requested_at,
        'responded_at', tr.responded_at,
        'points', case
          when tr.status = 'accepted'
            then coalesce(tr.moved_points, cardinality(tr.destination_customer_ids))
          else cardinality(tr.destination_customer_ids)
        end,
        'moved_points', case
          when tr.status = 'accepted'
            then coalesce(tr.moved_points, cardinality(tr.destination_customer_ids))
          else 0
        end,
        'quantity', case when tr.status = 'accepted' then tr.moved_quantity else summary.quantity end,
        'units', case when tr.status = 'accepted' then tr.moved_units else summary.units end
      ) as row_data
    from public.delivery_task_transfers tr
    cross join lateral (
      select
        coalesce(sum(t.quantity), 0) as quantity,
        coalesce(sum(t.units), 0) as units
      from public.delivery_tasks t
      where t.delivery_date = tr.delivery_date
        and t.destination_customer_id = any(
          coalesce(tr.moved_destination_customer_ids, tr.destination_customer_ids)
        )
        and t.employee_code = tr.from_employee_code
        and t.status = 'pending'
        and t.reopened_at is null
    ) summary
    where tr.from_employee_code = v_code
      and tr.delivery_date in (v_today, v_tomorrow)
  ) outgoing;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'code', s.employee_code,
        'name', public.delivery_employee_display_name(s.employee_code),
        'today_pending_points', (
          select count(*)::integer
          from public.delivery_tasks t
          where t.delivery_date = v_today
            and t.employee_code = s.employee_code
            and t.status = 'pending'
            and t.reopened_at is null
        ),
        'tomorrow_pending_points', (
          select count(*)::integer
          from public.delivery_tasks t
          where t.delivery_date = v_tomorrow
            and t.employee_code = s.employee_code
            and t.status = 'pending'
            and t.reopened_at is null
        )
      )
      order by public.delivery_employee_display_name(s.employee_code), s.employee_code
    ),
    '[]'::jsonb
  )
  into v_drivers
  from public.delivery_driver_settings s
  where s.active = true
    and s.employee_code <> v_code
    and s.employee_code not ilike 'TEST%'
    and public.payroll_bn_is_delivery_employee(s.employee_code);

  return jsonb_build_object(
    'incoming', v_incoming,
    'outgoing', v_outgoing,
    'drivers', v_drivers
  );
end;
$$;

revoke all on function public.list_my_delivery_transfers(text)
  from public, anon, authenticated;
grant execute on function public.list_my_delivery_transfers(text) to service_role;

comment on function public.list_my_delivery_transfers(text) is
  'Giao hàng — service-role only. Pending incoming handovers for today/tomorrow with registered from name and task summary, the caller''s outgoing requests of those dates in any status with the registered to name, and the other active delivery drivers (no TEST codes) with today/tomorrow pending point counts. Expires stale pending requests of past dates first.';

-- ---------------------------------------------------------------------------
-- (g) Management visibility (owner or payroll.view)
-- ---------------------------------------------------------------------------
create or replace function public.list_delivery_transfers(p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_rows jsonb := '[]'::jsonb;
begin
  if not public.delivery_can_view(v_uid) then
    raise exception 'insufficient_privilege: payroll view required' using errcode = '42501';
  end if;

  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'delivery_date_range_invalid' using errcode = '22007';
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', tr.id,
        'delivery_date', tr.delivery_date,
        'from_employee_code', tr.from_employee_code,
        'from_name', public.delivery_employee_display_name(tr.from_employee_code),
        'to_employee_code', tr.to_employee_code,
        'to_name', public.delivery_employee_display_name(tr.to_employee_code),
        -- A request nobody answered must not keep showing as pending forever.
        'status', case
          when tr.status = 'pending' and tr.delivery_date < v_today then 'expired'
          else tr.status
        end,
        'requested_points', cardinality(tr.destination_customer_ids),
        'points', case
          when tr.status = 'accepted'
            then coalesce(tr.moved_points, cardinality(tr.destination_customer_ids))
          else cardinality(tr.destination_customer_ids)
        end,
        'moved_points', case
          when tr.status = 'accepted'
            then coalesce(tr.moved_points, cardinality(tr.destination_customer_ids))
          else 0
        end,
        'quantity', case when tr.status = 'accepted' then tr.moved_quantity else null end,
        'units', case when tr.status = 'accepted' then tr.moved_units else null end,
        'requested_at', tr.requested_at,
        'responded_at', tr.responded_at,
        'note', tr.note
      )
      order by tr.delivery_date desc, tr.requested_at desc
    ),
    '[]'::jsonb
  )
  into v_rows
  from public.delivery_task_transfers tr
  where tr.delivery_date between p_from and p_to;

  return v_rows;
end;
$$;

revoke all on function public.list_delivery_transfers(date, date)
  from public, anon, authenticated;
grant execute on function public.list_delivery_transfers(date, date)
  to authenticated, service_role;

comment on function public.list_delivery_transfers(date, date) is
  'Giao hàng — management view of handover requests in a date range with the registered full names, status (a past pending request is reported as expired), requested and actually moved point counts, and request/response times. Owner or payroll.view.';

-- ---------------------------------------------------------------------------
-- (h) Generate tasks — the newest definition (20261204150000) with only the
--     driver choice extended by accepted transfers of the same date.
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
  v_transfer record;
begin
  if not public.delivery_can_edit(v_uid) then
    raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501';
  end if;

  if p_date is null then
    raise exception 'delivery_date_required' using errcode = '22023';
  end if;

  -- Serialise with respond_delivery_transfer for this date: an accept that
  -- commits while this generation is running must not be overwritten by the
  -- sender's stale driver choice.
  perform pg_advisory_xact_lock(hashtextextended('delivery_tasks:' || p_date::text, 0));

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

  -- An accepted handover for this date wins over the standing assignment for
  -- that date, even when the assignment is changed afterwards. Chains
  -- (A -> B then B -> C) apply in responded_at order, so the last accepted
  -- transfer for a destination is the final driver.
  --
  -- A one-off stop created after the transfer is an explicit, date-specific
  -- owner change and keeps its driver; the transfer does not overwrite it.
  for v_transfer in
    select
      tr.from_employee_code,
      tr.to_employee_code,
      coalesce(tr.moved_destination_customer_ids, tr.destination_customer_ids)
        as destination_customer_ids,
      tr.responded_at
    from public.delivery_task_transfers tr
    where tr.delivery_date = p_date
      and tr.status = 'accepted'
    order by tr.responded_at nulls last, tr.requested_at, tr.id
  loop
    update _delivery_generated g
    set employee_code = v_transfer.to_employee_code
    where g.destination_customer_id = any(v_transfer.destination_customer_ids)
      and not exists (
        select 1
        from public.delivery_extra_stops e
        where e.delivery_date = p_date
          and e.destination_customer_id = g.destination_customer_id
          and e.cancelled_at is null
          and e.created_at > v_transfer.responded_at
      );
  end loop;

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
  'Idempotent Giao hàng task generation for one date from real dealer orders (non-test, non-cancelled), active standing assignments whose weekdays contain the ISO weekday, and active one-off stops of the date. Destination = item.route_customer_id when present, else order.customer_id. Destinations with delivery_excluded = true are never a source. Non-order points get quantity 0/items []/order_ids {}; completed rows are preserved with changed_after_completion (not raised for an excluded destination). An accepted delivery transfer for the same date/destination wins over the standing assignment (chained transfers apply in responded_at order); a one-off stop created after the transfer keeps its own driver.';

-- ---------------------------------------------------------------------------
-- (i) Assignment upserts — the newest definitions (20261204150000) with the
--     pending-task push skipping tasks covered by an accepted transfer.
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

  -- Same per-date locks as respond/generate, taken in date order before the
  -- assignment row and any task row. All owner actions use this order.
  perform pg_advisory_xact_lock(hashtextextended('delivery_tasks:' || v_today::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('delivery_tasks:' || (v_today + 1)::text, 0));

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
    )
    and not exists (
      select 1
      from public.delivery_task_transfers tr
      where tr.status = 'accepted'
        and tr.delivery_date = t.delivery_date
        and t.destination_customer_id = any(
          coalesce(tr.moved_destination_customer_ids, tr.destination_customer_ids)
        )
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
  'Giao hàng — upsert one destination assignment including ISO weekdays (owner or payroll.edit). Rejects a delivery-excluded destination. Same validation as upsert_delivery_assignment plus weekdays 1..7 and a required driver when weekdays are set; pushes driver/units/sort to pending tasks from today onward (except one-off stop dates and tasks covered by an accepted transfer for that date/destination), then regenerates today and tomorrow. v2 always activates the assignment and does not support deactivation; the assignment list/search expose the active flag.';

-- Compatibility: the legacy 5-argument upsert keeps its signature and gains
-- the same accepted-transfer skip; it does not regenerate today/tomorrow.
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

  -- The legacy upsert does not regenerate, so it takes the date locks before
  -- the assignment row/UPDATE; otherwise its NOT EXISTS could use the
  -- pre-accept snapshot and write the sender back.
  perform pg_advisory_xact_lock(hashtextextended('delivery_tasks:' || v_today::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('delivery_tasks:' || (v_today + 1)::text, 0));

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
    )
    and not exists (
      select 1
      from public.delivery_task_transfers tr
      where tr.status = 'accepted'
        and tr.delivery_date = t.delivery_date
        and t.destination_customer_id = any(
          coalesce(tr.moved_destination_customer_ids, tr.destination_customer_ids)
        )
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
  'Giao hàng — legacy assignment upsert kept for the current UI (same signature/validation). Rejects a delivery-excluded destination. Pushes driver/units/sort to pending tasks from today onward, except dates that have an active one-off stop or tasks covered by an accepted transfer for that date/destination.';

-- ---------------------------------------------------------------------------
-- (j) The exclusion owner action keeps the same per-date lock order as
--     accept/generate before it touches delivery_tasks. This replaces the
--     function from 20261204150000 without changing its behaviour.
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

  -- Same per-date locks as accept/generate, taken in date order before any
  -- task row lock. Otherwise this function (tasks first, generate lock later)
  -- can deadlock with a concurrent accept.
  perform pg_advisory_xact_lock(hashtextextended('delivery_tasks:' || v_today::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('delivery_tasks:' || (v_today + 1)::text, 0));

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
