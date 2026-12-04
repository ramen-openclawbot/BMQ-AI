-- VAT on revenue ledger lines.
--
-- The ledger keeps gross_revenue as the VAT-exclusive revenue figure. Unit prices and
-- gross_revenue are never rewritten by this migration. vat_rate is resolved from an
-- effective-dated customer history (direct customer, then route customer, then NPP
-- parent, then an exact normalised name match), can be overridden on one line, and
-- the database derives vat_amount / total_with_vat. Receivable consumers use
-- total_with_vat; revenue / P&L consumers keep gross_revenue.

-- ---------------------------------------------------------------------------
-- 1. Line columns and database-derived amounts.
-- ---------------------------------------------------------------------------
alter table public.revenue_ledger_lines
  add column if not exists vat_rate numeric(5,2),
  add column if not exists vat_rate_overridden boolean not null default false,
  add column if not exists vat_amount numeric(16,2)
    generated always as (
      case when (coalesce(raw_payload->>'amount_includes_vat', '') = 'true'
        or coalesce(raw_payload->>'vat_handling', '') = 'no_extra_multiplier') then 0
      else round(coalesce(gross_revenue, 0) * coalesce(vat_rate, 0) / 100, 2) end
    ) stored,
  add column if not exists total_with_vat numeric(16,2)
    generated always as (
      coalesce(gross_revenue, 0)
      + case when (coalesce(raw_payload->>'amount_includes_vat', '') = 'true'
        or coalesce(raw_payload->>'vat_handling', '') = 'no_extra_multiplier') then 0
        else round(coalesce(gross_revenue, 0) * coalesce(vat_rate, 0) / 100, 2) end
    ) stored;

alter table public.revenue_ledger_lines
  drop constraint if exists revenue_ledger_lines_vat_rate_check;
alter table public.revenue_ledger_lines
  add constraint revenue_ledger_lines_vat_rate_check
  check (vat_rate is null or (vat_rate >= 0 and vat_rate <= 100));

comment on column public.revenue_ledger_lines.vat_rate is
  'VAT rate (%) for this revenue line; null means no VAT. gross_revenue stays VAT-exclusive.';
comment on column public.revenue_ledger_lines.vat_rate_overridden is
  'True when staff set vat_rate manually, so customer VAT settings must not overwrite it.';
comment on column public.revenue_ledger_lines.vat_amount is
  'Database-derived VAT to add on top of gross_revenue; 0 when raw_payload says the amount already includes VAT.';
comment on column public.revenue_ledger_lines.total_with_vat is
  'Database-derived receivable amount = gross_revenue + vat_amount.';

create index if not exists idx_revenue_ledger_lines_source_ref_superseded
  on public.revenue_ledger_lines(source_ref, approval_status)
  where source_ref is not null;

create index if not exists idx_revenue_ledger_lines_vat_dedupe_superseded
  on public.revenue_ledger_lines((raw_payload->>'source_dedupe_key'))
  where approval_status = 'superseded';

create index if not exists idx_revenue_ledger_lines_vat_customer_date
  on public.revenue_ledger_lines(customer_id, revenue_date)
  where vat_rate_overridden = false and approval_status <> 'superseded';

create index if not exists idx_revenue_ledger_lines_vat_parent_date
  on public.revenue_ledger_lines(parent_customer_id, revenue_date)
  where vat_rate_overridden = false and approval_status <> 'superseded';

-- ---------------------------------------------------------------------------
-- 2. Customer VAT setting and effective-dated history.
-- ---------------------------------------------------------------------------
alter table public.mini_crm_customers
  add column if not exists vat_rate numeric(5,2),
  add column if not exists vat_effective_from date;

alter table public.mini_crm_customers
  drop constraint if exists mini_crm_customers_vat_rate_check;
alter table public.mini_crm_customers
  add constraint mini_crm_customers_vat_rate_check
  check (vat_rate is null or (vat_rate >= 0 and vat_rate <= 100));

comment on column public.mini_crm_customers.vat_rate is
  'Current/default VAT rate (%) applied to new revenue lines on/after vat_effective_from.';
comment on column public.mini_crm_customers.vat_effective_from is
  'First revenue date that may receive vat_rate automatically.';

create table if not exists public.customer_vat_rate_history (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.mini_crm_customers(id) on delete cascade,
  vat_rate numeric(5,2),
  effective_from date not null,
  created_at timestamptz not null default clock_timestamp(),
  created_by uuid references auth.users(id) on delete set null
);

create index if not exists idx_customer_vat_rate_history_lookup
  on public.customer_vat_rate_history(customer_id, effective_from desc, created_at desc);

alter table public.customer_vat_rate_history enable row level security;

revoke all on table public.customer_vat_rate_history from anon, authenticated;
grant select on table public.customer_vat_rate_history to authenticated;

drop policy if exists "finance_read_customer_vat_rate_history" on public.customer_vat_rate_history;
create policy "finance_read_customer_vat_rate_history"
  on public.customer_vat_rate_history for select to authenticated
  using (public.has_role((select auth.uid()), 'owner') or public.has_role((select auth.uid()), 'staff'));

-- Seed the current setting once so a later rate change keeps earlier periods.
insert into public.customer_vat_rate_history (customer_id, vat_rate, effective_from)
select c.id, c.vat_rate, c.vat_effective_from
from public.mini_crm_customers c
where c.vat_effective_from is not null
  and not exists (
    select 1
    from public.customer_vat_rate_history h
    where h.customer_id = c.id
      and h.effective_from = c.vat_effective_from
      and h.vat_rate is not distinct from c.vat_rate
  );

-- Direct PostgREST writes must not bypass set_customer_vat (and its audit).
create or replace function public.guard_customer_vat_direct_write()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'INSERT' then
    if (new.vat_rate is not null or new.vat_effective_from is not null)
       and coalesce(current_setting('bmq.customer_vat_rpc', true), 'off') <> 'on' then
      raise exception 'use_set_customer_vat_to_change_customer_vat' using errcode = '42501';
    end if;
    return new;
  end if;

  if (new.vat_rate is distinct from old.vat_rate
      or new.vat_effective_from is distinct from old.vat_effective_from)
     and coalesce(current_setting('bmq.customer_vat_rpc', true), 'off') <> 'on' then
    raise exception 'use_set_customer_vat_to_change_customer_vat' using errcode = '42501';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_customer_vat_direct_write() from public, anon, authenticated;

drop trigger if exists trg_guard_customer_vat_direct_insert on public.mini_crm_customers;
create trigger trg_guard_customer_vat_direct_insert
  before insert on public.mini_crm_customers
  for each row execute function public.guard_customer_vat_direct_write();

drop trigger if exists trg_guard_customer_vat_direct_write on public.mini_crm_customers;
create trigger trg_guard_customer_vat_direct_write
  before update of vat_rate, vat_effective_from on public.mini_crm_customers
  for each row execute function public.guard_customer_vat_direct_write();

-- New customers created through CRM also need a history row so the resolver
-- does not depend on the mutable current columns.
create or replace function public.record_customer_vat_history()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.vat_effective_from is not null then
    insert into public.customer_vat_rate_history (customer_id, vat_rate, effective_from, created_by)
    select new.id, new.vat_rate, new.vat_effective_from, auth.uid()
    where not exists (
      select 1
      from public.customer_vat_rate_history h
      where h.customer_id = new.id
        and h.effective_from = new.vat_effective_from
        and h.vat_rate is not distinct from new.vat_rate
    );
  end if;

  return new;
end;
$$;

revoke all on function public.record_customer_vat_history() from public, anon, authenticated;

drop trigger if exists trg_record_customer_vat_history_insert on public.mini_crm_customers;
create trigger trg_record_customer_vat_history_insert
  after insert on public.mini_crm_customers
  for each row execute function public.record_customer_vat_history();

drop trigger if exists trg_record_customer_vat_history_update on public.mini_crm_customers;
create trigger trg_record_customer_vat_history_update
  after update of vat_rate, vat_effective_from on public.mini_crm_customers
  for each row execute function public.record_customer_vat_history();

-- ---------------------------------------------------------------------------
-- 3. Which customer governs a line's VAT?
--    direct customer_id > route (id or name) > NPP parent > normalised name.
-- ---------------------------------------------------------------------------
create or replace function public.normalize_revenue_customer_name(_name text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select lower(regexp_replace(btrim(coalesce(_name, '')), '\s+', ' ', 'g'));
$$;

create index if not exists idx_mini_crm_customers_vat_normalized_name
  on public.mini_crm_customers (public.normalize_revenue_customer_name(customer_name));

create or replace function public.revenue_line_route_customer_name(_raw_payload jsonb)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select coalesce(
    nullif(btrim(_raw_payload->>'route_customer_name'), ''),
    nullif(btrim(_raw_payload->>'routeCustomerName'), ''),
    nullif(btrim(_raw_payload->>'agency_customer_name'), ''),
    nullif(btrim(_raw_payload->>'route'), '')
  );
$$;

create or replace function public.revenue_line_route_customer_id_raw(_raw_payload jsonb)
returns uuid
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when coalesce(_raw_payload->>'route_customer_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (_raw_payload->>'route_customer_id')::uuid
    when coalesce(_raw_payload->>'routeCustomerId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (_raw_payload->>'routeCustomerId')::uuid
    when coalesce(_raw_payload->>'agency_customer_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (_raw_payload->>'agency_customer_id')::uuid
    else null
  end;
$$;

create or replace function public.revenue_line_route_customer_id(_raw_payload jsonb)
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with parsed as (
    select public.revenue_line_route_customer_id_raw(_raw_payload) as id,
           public.revenue_line_route_customer_name(_raw_payload) as name
  )
  select coalesce(
    parsed.id,
    (
      select (array_agg(c.id))[1]
      from public.mini_crm_customers c
      where parsed.id is null
        and parsed.name is not null
        and public.normalize_revenue_customer_name(c.customer_name) =
            public.normalize_revenue_customer_name(parsed.name)
      having count(*) = 1
    )
  )
  from parsed;
$$;

create or replace function public.revenue_line_vat_customer_id(
  _customer_id uuid,
  _parent_customer_id uuid,
  _customer_name text,
  _revenue_date date,
  _raw_payload jsonb default '{}'::jsonb
)
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with route as (
    select p.id,
           p.name,
           (
             select count(*)
             from public.mini_crm_customers c
             where public.normalize_revenue_customer_name(c.customer_name) =
                   public.normalize_revenue_customer_name(p.name)
           ) as name_match_count,
           exists (
             select 1
             from public.mini_crm_customers rc
             where rc.id = p.id
               and (
                 rc.supplied_by_npp_customer_id = _customer_id
                 or rc.supplied_by_npp_customer_id = _parent_customer_id
               )
           ) as route_first
    from (
      select public.revenue_line_route_customer_id(_raw_payload) as id,
             public.revenue_line_route_customer_name(_raw_payload) as name
    ) p
  ),
  parents as (
    select coalesce(
      _parent_customer_id,
      (select c.supplied_by_npp_customer_id from public.mini_crm_customers c where c.id = _customer_id),
      (select c.supplied_by_npp_customer_id from public.mini_crm_customers c where c.id = route.id)
    ) as id
    from route
  ),
  unique_name as (
    select (array_agg(c.id))[1] as id
    from public.mini_crm_customers c
    where public.normalize_revenue_customer_name(c.customer_name) =
          public.normalize_revenue_customer_name(_customer_name)
    having count(*) = 1
  )
  select h.customer_id
  from public.customer_vat_rate_history h
  cross join route r
  cross join parents p
  where h.effective_from <= _revenue_date
    and (
      h.customer_id = _customer_id
      or h.customer_id = r.id
      or h.customer_id = p.id
      or (
        _customer_id is null
        and r.id is null
        and p.id is null
        and (r.name is null or r.name_match_count = 0)
        and h.customer_id = (select id from unique_name)
      )
    )
  order by
    case
      when r.route_first and h.customer_id = r.id then 0
      when not r.route_first and h.customer_id = _customer_id then 0
      when r.route_first and h.customer_id = _customer_id then 1
      when h.customer_id = r.id then 1
      when h.customer_id = p.id then 2
      else 3
    end,
    h.effective_from desc,
    h.created_at desc
  limit 1;
$$;

create or replace function public.revenue_line_vat_rate(
  _customer_id uuid,
  _parent_customer_id uuid,
  _customer_name text,
  _revenue_date date,
  _raw_payload jsonb default '{}'::jsonb
)
returns numeric
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select h.vat_rate
  from public.customer_vat_rate_history h
  where h.customer_id = public.revenue_line_vat_customer_id(
          _customer_id,
          _parent_customer_id,
          _customer_name,
          _revenue_date,
          _raw_payload
        )
    and h.effective_from <= _revenue_date
  order by h.effective_from desc, h.created_at desc
  limit 1;
$$;

revoke all on function public.normalize_revenue_customer_name(text) from public, anon;
grant execute on function public.normalize_revenue_customer_name(text) to authenticated, service_role;
revoke all on function public.revenue_line_route_customer_name(jsonb) from public, anon, authenticated;
revoke all on function public.revenue_line_route_customer_id_raw(jsonb) from public, anon, authenticated;
revoke all on function public.revenue_line_route_customer_id(jsonb) from public, anon, authenticated;
revoke all on function public.revenue_line_vat_customer_id(uuid, uuid, text, date, jsonb) from public, anon, authenticated;
revoke all on function public.revenue_line_vat_rate(uuid, uuid, text, date, jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. Fill on insert, refresh on date/customer changes.
-- ---------------------------------------------------------------------------
create or replace function public.fill_revenue_line_vat_from_customer()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  _prior_rate numeric;
  _prior_overridden boolean;
begin
  -- An explicit rate, including 0, was supplied by the caller: it is an override.
  if new.vat_rate_overridden then
    return new;
  end if;

  if new.vat_rate is not null then
    new.vat_rate_overridden := true;
    return new;
  end if;

  -- Re-posting supersedes the old row and inserts a replacement without VAT.
  -- Use the most recent superseded generation of the same per-line key
  -- (dealer_order_item_id, else source_dedupe_key/raw_line + product/date, else
  -- row/product/date). source_ref alone is shared by every item of a PO/order,
  -- so it must not spread one override to all items.
  if new.source_ref is not null then
    select l.vat_rate, l.vat_rate_overridden
    into _prior_rate, _prior_overridden
    from public.revenue_ledger_lines l
    where (
        l.source_ref = new.source_ref
        or (
          nullif(new.raw_payload->>'source_dedupe_key', '') is not null
          and l.raw_payload->>'source_dedupe_key' = new.raw_payload->>'source_dedupe_key'
          and l.product_name is not distinct from new.product_name
          and l.revenue_date = new.revenue_date
        )
      )
      and l.approval_status = 'superseded'
      and l.customer_id is not distinct from new.customer_id
      and public.normalize_revenue_customer_name(l.customer_name) =
          public.normalize_revenue_customer_name(new.customer_name)
      and (
        (
          nullif(new.raw_payload->>'dealer_order_item_id', '') is not null
          and l.raw_payload->>'dealer_order_item_id' = new.raw_payload->>'dealer_order_item_id'
        )
        or (
          nullif(new.raw_payload->>'dealer_order_item_id', '') is null
          and (
            (
              nullif(new.raw_payload->>'source_dedupe_key', '') is not null
              and l.raw_payload->>'source_dedupe_key' = new.raw_payload->>'source_dedupe_key'
            )
            or (
              nullif(new.raw_payload->>'raw_line', '') is not null
              and l.raw_payload->>'raw_line' = new.raw_payload->>'raw_line'
              and l.product_name is not distinct from new.product_name
              and l.revenue_date = new.revenue_date
            )
            or (
              nullif(new.raw_payload->>'source_dedupe_key', '') is null
              and nullif(new.raw_payload->>'raw_line', '') is null
              and l.source_row_number = new.source_row_number
              and l.product_name is not distinct from new.product_name
              and l.revenue_date = new.revenue_date
            )
          )
        )
      )
    order by l.updated_at desc, l.id desc
    limit 1;

    if found and _prior_overridden then
      new.vat_rate := _prior_rate;
      new.vat_rate_overridden := true;
      return new;
    end if;
  end if;

  new.vat_rate := public.revenue_line_vat_rate(
    new.customer_id,
    new.parent_customer_id,
    new.customer_name,
    new.revenue_date,
    new.raw_payload
  );

  return new;
end;
$$;

-- Recompute non-overridden rates when a line moves across an effective date or
-- is reassigned to another customer. An intentional clear has
-- vat_rate_overridden = true, so it is preserved.
create or replace function public.refresh_revenue_line_vat_from_customer()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- ON DELETE SET NULL on customer_id/parent_customer_id must not erase VAT
  -- from already-billed lines. Detect a deleted owner (the row is already gone
  -- when the FK action runs) and preserve the stored rate.
  if (old.customer_id is not null
      and new.customer_id is null
      and not exists (
        select 1 from public.mini_crm_customers c where c.id = old.customer_id
      ))
     or (old.parent_customer_id is not null
      and new.parent_customer_id is null
      and not exists (
        select 1 from public.mini_crm_customers c where c.id = old.parent_customer_id
      )) then
    new.vat_rate := old.vat_rate;
    new.vat_rate_overridden := old.vat_rate_overridden;
    return new;
  end if;

  new.vat_rate := public.revenue_line_vat_rate(
    new.customer_id,
    new.parent_customer_id,
    new.customer_name,
    new.revenue_date,
    new.raw_payload
  );
  return new;
end;
$$;

revoke all on function public.fill_revenue_line_vat_from_customer() from public, anon, authenticated;
revoke all on function public.refresh_revenue_line_vat_from_customer() from public, anon, authenticated;

drop trigger if exists trg_fill_revenue_line_vat_from_customer on public.revenue_ledger_lines;
create trigger trg_fill_revenue_line_vat_from_customer
  before insert on public.revenue_ledger_lines
  for each row execute function public.fill_revenue_line_vat_from_customer();

drop trigger if exists trg_refresh_revenue_line_vat_from_customer on public.revenue_ledger_lines;
create trigger trg_refresh_revenue_line_vat_from_customer
  before update of revenue_date, customer_id, parent_customer_id, customer_name
  on public.revenue_ledger_lines
  for each row
  when (
    new.vat_rate_overridden = false
    and (
      old.revenue_date is distinct from new.revenue_date
      or old.customer_id is distinct from new.customer_id
      or old.parent_customer_id is distinct from new.parent_customer_id
      or old.customer_name is distinct from new.customer_name
    )
  )
  execute function public.refresh_revenue_line_vat_from_customer();

-- ---------------------------------------------------------------------------
-- 5. Audit for customer-level VAT changes.
-- ---------------------------------------------------------------------------
create table if not exists public.customer_vat_rate_audit_logs (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.mini_crm_customers(id) on delete cascade,
  actor_id uuid references auth.users(id) on delete set null,
  before_rate numeric(5,2),
  after_rate numeric(5,2),
  before_effective_from date,
  after_effective_from date,
  affected_line_count integer not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists idx_customer_vat_rate_audit_logs_customer
  on public.customer_vat_rate_audit_logs(customer_id, created_at desc);

alter table public.customer_vat_rate_audit_logs enable row level security;

revoke all on table public.customer_vat_rate_audit_logs from anon, authenticated;
grant select on table public.customer_vat_rate_audit_logs to authenticated;

drop policy if exists "finance_read_customer_vat_rate_audit_logs" on public.customer_vat_rate_audit_logs;
create policy "finance_read_customer_vat_rate_audit_logs"
  on public.customer_vat_rate_audit_logs for select to authenticated
  using (public.has_role((select auth.uid()), 'owner') or public.has_role((select auth.uid()), 'staff'));

-- ---------------------------------------------------------------------------
-- 6. Customer RPC, gated exactly like edit_revenue_ledger_line (owner or staff).
-- ---------------------------------------------------------------------------
create or replace function public.set_customer_vat(
  _customer_id uuid,
  _rate numeric,
  _effective_from date
)
returns public.mini_crm_customers
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  _actor_id uuid := auth.uid();
  _before public.mini_crm_customers;
  _after public.mini_crm_customers;
  _affected_lines integer := 0;
  _recalc_from date;
  _old_governed_ids uuid[];
begin
  if _actor_id is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  if not (public.has_role(_actor_id, 'owner') or public.has_role(_actor_id, 'staff')) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  if _customer_id is null then
    raise exception 'customer_id_required' using errcode = '23502';
  end if;

  if _rate is not null and (_rate < 0 or _rate > 100) then
    raise exception 'invalid_vat_rate' using errcode = '22023';
  end if;

  -- A null rate is an explicit "no VAT" setting, not "inherit from parent".
  -- Inheritance would require a separate action that removes this customer's
  -- history point rather than writing a null-rate point.
  -- Even a clear must carry a date. This prevents null/null from wiping VAT
  -- from every historical, already-billed line.
  if _effective_from is null then
    raise exception 'vat_effective_from_required' using errcode = '23502';
  end if;

  select * into _before
  from public.mini_crm_customers
  where id = _customer_id
  for update;

  if not found then
    raise exception 'customer not found: %', _customer_id using errcode = 'P0002';
  end if;

  _recalc_from := coalesce(least(_before.vat_effective_from, _effective_from), _effective_from);

  -- Remember lines this customer governed with the old history. A correction to
  -- a later date can leave no new governing customer for the gap; those lines
  -- must still be recomputed (to null or to the parent rate).
  select array_agg(l.id)
  into _old_governed_ids
  from public.revenue_ledger_lines l
  where l.vat_rate_overridden = false
    and l.approval_status <> 'superseded'
    and l.revenue_date >= _recalc_from
    and (
      l.customer_id = _customer_id
      or l.parent_customer_id = _customer_id
      or l.customer_id in (
        select child.id
        from public.mini_crm_customers child
        where child.supplied_by_npp_customer_id = _customer_id
      )
      or public.revenue_line_route_customer_id_raw(l.raw_payload) = _customer_id
      or public.revenue_line_route_customer_id_raw(l.raw_payload) in (
        select child.id
        from public.mini_crm_customers child
        where child.supplied_by_npp_customer_id = _customer_id
      )
      or public.normalize_revenue_customer_name(public.revenue_line_route_customer_name(l.raw_payload)) in (
        select public.normalize_revenue_customer_name(c.customer_name)
        from public.mini_crm_customers c
        where c.id = _customer_id
           or c.supplied_by_npp_customer_id = _customer_id
      )
      or (
        l.customer_id is null
        and l.parent_customer_id is null
        and public.revenue_line_route_customer_id_raw(l.raw_payload) is null
      )
    )
    and public.revenue_line_vat_customer_id(
          l.customer_id,
          l.parent_customer_id,
          l.customer_name,
          l.revenue_date,
          l.raw_payload
        ) = _customer_id;

  -- A new setting replaces the timeline from its effective date onward. Earlier
  -- history points stay, so earlier periods keep their old rate.
  delete from public.customer_vat_rate_history
  where customer_id = _customer_id
    and effective_from >= _effective_from;

  -- A pure non-null effective-date correction also replaces the old history
  -- point when it was earlier than the new date. Null-rate clears keep the
  -- earlier null point, so moving a clear from March to April does not revive
  -- the pre-March rate for March.
  if _before.vat_effective_from is not null
     and _before.vat_effective_from is distinct from _effective_from
     and _before.vat_rate is not distinct from _rate
     and _rate is not null then
    delete from public.customer_vat_rate_history
    where customer_id = _customer_id
      and effective_from = _before.vat_effective_from
      and vat_rate is not distinct from _before.vat_rate;
  end if;

  perform set_config('bmq.customer_vat_rpc', 'on', true);
  update public.mini_crm_customers
  set vat_rate = _rate,
      vat_effective_from = _effective_from,
      updated_at = now()
  where id = _customer_id
  returning * into _after;
  perform set_config('bmq.customer_vat_rpc', 'off', true);

  insert into public.customer_vat_rate_history (customer_id, vat_rate, effective_from, created_by)
  select _customer_id, _after.vat_rate, _after.vat_effective_from, _actor_id
  where not exists (
    select 1
    from public.customer_vat_rate_history h
    where h.customer_id = _customer_id
      and h.effective_from = _after.vat_effective_from
      and h.vat_rate is not distinct from _after.vat_rate
  );

  with normalized_customers as (
    select c.id,
           public.normalize_revenue_customer_name(c.customer_name) as normalized_name
    from public.mini_crm_customers c
  ),
  unique_names as (
    select normalized_name, (array_agg(id))[1] as id
    from normalized_customers
    group by normalized_name
    having count(*) = 1
  ),
  raw_base as (
    select f.*
    from (
      select l.id,
             l.customer_id,
             l.parent_customer_id,
             l.customer_name,
             l.revenue_date,
             l.raw_payload,
             public.revenue_line_route_customer_name(l.raw_payload) as route_name,
             public.revenue_line_route_customer_id_raw(l.raw_payload) as raw_route_id
      from public.revenue_ledger_lines l
      where l.vat_rate_overridden = false
        and l.approval_status <> 'superseded'
        and l.revenue_date >= _recalc_from
    ) f
    where f.customer_id = _customer_id
       or f.parent_customer_id = _customer_id
       or f.customer_id in (
         select child.id
         from public.mini_crm_customers child
         where child.supplied_by_npp_customer_id = _customer_id
       )
       or f.raw_route_id = _customer_id
       or f.raw_route_id in (
         select child.id
         from public.mini_crm_customers child
         where child.supplied_by_npp_customer_id = _customer_id
       )
       or public.normalize_revenue_customer_name(f.route_name) in (
         select un.normalized_name
         from unique_names un
         where un.id = _customer_id
            or un.id in (
              select child.id
              from public.mini_crm_customers child
              where child.supplied_by_npp_customer_id = _customer_id
            )
       )
       or (
         f.customer_id is null
         and f.parent_customer_id is null
         and f.raw_route_id is null
       )
  ),
  base as (
    select b.id,
           b.customer_id,
           b.parent_customer_id,
           b.customer_name,
           b.revenue_date,
           b.raw_payload,
           b.route_name,
           coalesce(b.raw_route_id, route_name.id) as route_id,
           (
             select count(*)
             from normalized_customers nc
             where nc.normalized_name = public.normalize_revenue_customer_name(b.route_name)
           ) as route_name_match_count,
           line_name.id as name_id
    from raw_base b
    left join unique_names route_name
      on route_name.normalized_name = public.normalize_revenue_customer_name(
           public.revenue_line_route_customer_name(b.raw_payload)
         )
    left join unique_names line_name
      on line_name.normalized_name = public.normalize_revenue_customer_name(b.customer_name)
  ),
  candidates as (
    select b.*,
           coalesce(
             b.parent_customer_id,
             (select direct.supplied_by_npp_customer_id from public.mini_crm_customers direct where direct.id = b.customer_id),
             (select route_customer.supplied_by_npp_customer_id from public.mini_crm_customers route_customer where route_customer.id = b.route_id)
           ) as parent_id,
           exists (
             select 1
             from public.mini_crm_customers rc
             where rc.id = b.route_id
               and (
                 rc.supplied_by_npp_customer_id = b.customer_id
                 or rc.supplied_by_npp_customer_id = b.parent_customer_id
               )
           ) as route_first
    from base b
    where b.customer_id = _customer_id
       or b.parent_customer_id = _customer_id
       or b.customer_id in (
         select child.id
         from public.mini_crm_customers child
         where child.supplied_by_npp_customer_id = _customer_id
       )
       or b.route_id = _customer_id
       or b.route_id in (
         select child.id
         from public.mini_crm_customers child
         where child.supplied_by_npp_customer_id = _customer_id
       )
       or (
         b.customer_id is null
         and b.route_id is null
         and b.parent_customer_id is null
         and b.name_id = _customer_id
       )
  ),
  resolved as (
    select c.id,
           case
             when c.route_first and route_history.customer_id is not null then route_history.vat_rate
             when direct_history.customer_id is not null then direct_history.vat_rate
             when route_history.customer_id is not null then route_history.vat_rate
             when parent_history.customer_id is not null then parent_history.vat_rate
             when c.customer_id is null
               and c.route_id is null
               and c.parent_id is null
               and c.route_name_match_count = 0
               and name_history.customer_id is not null then name_history.vat_rate
             else null
           end as new_rate,
           case
             when c.route_first and route_history.customer_id is not null then route_history.customer_id
             when direct_history.customer_id is not null then direct_history.customer_id
             when route_history.customer_id is not null then route_history.customer_id
             when parent_history.customer_id is not null then parent_history.customer_id
             when c.customer_id is null
               and c.route_id is null
               and c.parent_id is null
               and c.route_name_match_count = 0
               and name_history.customer_id is not null then name_history.customer_id
             else null
           end as governing_customer_id
    from candidates c
    left join lateral (
      select h.customer_id, h.vat_rate
      from public.customer_vat_rate_history h
      where h.customer_id = c.customer_id
        and h.effective_from <= c.revenue_date
      order by h.effective_from desc, h.created_at desc
      limit 1
    ) direct_history on true
    left join lateral (
      select h.customer_id, h.vat_rate
      from public.customer_vat_rate_history h
      where h.customer_id = c.route_id
        and h.effective_from <= c.revenue_date
      order by h.effective_from desc, h.created_at desc
      limit 1
    ) route_history on true
    left join lateral (
      select h.customer_id, h.vat_rate
      from public.customer_vat_rate_history h
      where h.customer_id = c.parent_id
        and h.effective_from <= c.revenue_date
      order by h.effective_from desc, h.created_at desc
      limit 1
    ) parent_history on true
    left join lateral (
      select h.customer_id, h.vat_rate
      from public.customer_vat_rate_history h
      where h.customer_id = c.name_id
        and h.effective_from <= c.revenue_date
      order by h.effective_from desc, h.created_at desc
      limit 1
    ) name_history on true
  )
  update public.revenue_ledger_lines l
  set vat_rate = r.new_rate,
      vat_rate_overridden = false
  from resolved r
  where l.id = r.id
    and (l.id = any(_old_governed_ids) or r.governing_customer_id = _customer_id)
    and l.vat_rate_overridden = false
    and l.approval_status <> 'superseded'
    and l.vat_rate is distinct from r.new_rate;
  get diagnostics _affected_lines = row_count;

  insert into public.customer_vat_rate_audit_logs (
    customer_id,
    actor_id,
    before_rate,
    after_rate,
    before_effective_from,
    after_effective_from,
    affected_line_count
  ) values (
    _customer_id,
    _actor_id,
    _before.vat_rate,
    _after.vat_rate,
    _before.vat_effective_from,
    _after.vat_effective_from,
    _affected_lines
  );

  return _after;
end;
$$;

revoke all on function public.set_customer_vat(uuid, numeric, date) from public, anon, authenticated;
grant execute on function public.set_customer_vat(uuid, numeric, date) to authenticated;

-- ---------------------------------------------------------------------------
-- 7. edit_revenue_ledger_line: live definition plus VAT/customer patch keys.
--    - vat_rate absent   -> keep vat_rate and the override flag
--    - vat_rate numeric  -> set vat_rate and mark it as a manual override
--    - vat_rate null     -> clear VAT and keep it cleared as an override
--    - reset_vat_override true -> clear the override flag and use customer VAT
--    - customer_name changed without customer_id -> re-resolve the CRM id
--    - customer_id / parent_customer_id may be patched explicitly
-- ---------------------------------------------------------------------------
create or replace function public.edit_revenue_ledger_line(
  _ledger_line_id uuid,
  _patch jsonb,
  _note text default null
)
returns public.revenue_ledger_lines
language plpgsql
security definer
set search_path = public
as $$
declare
  _before public.revenue_ledger_lines;
  _after public.revenue_ledger_lines;
  _actor_id uuid := auth.uid();
  _has_vat_patch boolean := coalesce((_patch ? 'vat_rate'), false);
  _reset_vat_override boolean := coalesce((_patch->>'reset_vat_override')::boolean, false);
  _vat_rate numeric := null;
  _vat_rate_overridden boolean := false;
  _has_customer_patch boolean := coalesce((_patch ? 'customer_id'), false);
  _has_parent_patch boolean := coalesce((_patch ? 'parent_customer_id'), false);
  _new_customer_name text := nullif(btrim(_patch->>'customer_name'), '');
  _name_changed boolean := false;
  _customer_changed boolean := false;
  _parent_changed boolean := false;
  _resolved_customer_id uuid;
  _resolved_parent_id uuid;
  _name_match_count integer := 0;
  _raw_payload jsonb;
begin
  if _actor_id is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  if not (public.has_role(_actor_id, 'owner') or public.has_role(_actor_id, 'staff')) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  select * into _before
  from public.revenue_ledger_lines
  where id = _ledger_line_id
  for update;

  if not found then
    raise exception 'revenue ledger line not found: %', _ledger_line_id using errcode = 'P0002';
  end if;

  _resolved_customer_id := _before.customer_id;
  _resolved_parent_id := _before.parent_customer_id;

  if _has_vat_patch then
    if jsonb_typeof(_patch->'vat_rate') = 'null'
       or nullif(btrim(_patch->>'vat_rate'), '') is null then
      _vat_rate := null;
      _vat_rate_overridden := true;
    else
      _vat_rate := (_patch->>'vat_rate')::numeric;
      if _vat_rate < 0 or _vat_rate > 100 then
        raise exception 'invalid_vat_rate' using errcode = '22023';
      end if;
      _vat_rate_overridden := true;
    end if;
  end if;

  _name_changed := _new_customer_name is not null
    and public.normalize_revenue_customer_name(_new_customer_name) is distinct from
        public.normalize_revenue_customer_name(_before.customer_name);

  if _has_customer_patch then
    _resolved_customer_id := nullif(_patch->>'customer_id', '')::uuid;
    _customer_changed := true;
    if _has_parent_patch then
      _resolved_parent_id := nullif(_patch->>'parent_customer_id', '')::uuid;
    else
      select c.supplied_by_npp_customer_id
      into _resolved_parent_id
      from public.mini_crm_customers c
      where c.id = _resolved_customer_id;
    end if;
    _parent_changed := true;
  elsif _name_changed then
    select count(*)
    into _name_match_count
    from public.mini_crm_customers c
    where public.normalize_revenue_customer_name(c.customer_name) =
          public.normalize_revenue_customer_name(_new_customer_name);

    if _name_match_count = 1 then
      select c.id, c.supplied_by_npp_customer_id
      into _resolved_customer_id, _resolved_parent_id
      from public.mini_crm_customers c
      where public.normalize_revenue_customer_name(c.customer_name) =
            public.normalize_revenue_customer_name(_new_customer_name);
    else
      -- No unique CRM match: renaming text must not detach the line from its
      -- current customer. Keep the existing ids and only refresh the name.
      _resolved_customer_id := _before.customer_id;
      _resolved_parent_id := _before.parent_customer_id;
    end if;

    _customer_changed := true;
    _parent_changed := true;
  end if;

  if _has_parent_patch then
    _resolved_parent_id := nullif(_patch->>'parent_customer_id', '')::uuid;
    _parent_changed := true;
  end if;

  _raw_payload := coalesce(_patch->'raw_payload', _before.raw_payload);

  -- When the line actually moves to another customer/parent, old route keys in
  -- raw_payload would keep the line under the old agency on the debt page/export
  -- and could keep resolving the old route's VAT. Clear them.
  if (_customer_changed and _resolved_customer_id is distinct from _before.customer_id)
     or (_parent_changed and _resolved_parent_id is distinct from _before.parent_customer_id) then
    _raw_payload := _raw_payload
      - 'route_customer_id'
      - 'routeCustomerId'
      - 'agency_customer_id'
      - 'route_customer_name'
      - 'routeCustomerName'
      - 'agency_customer_name'
      - 'route';
  end if;

  update public.revenue_ledger_lines
  set
    revenue_date = coalesce(nullif(_patch->>'revenue_date', '')::date, revenue_date),
    invoice_no = nullif(_patch->>'invoice_no', ''),
    customer_id = case when _customer_changed then _resolved_customer_id else customer_id end,
    parent_customer_id = case when _parent_changed then _resolved_parent_id else parent_customer_id end,
    customer_name = coalesce(_new_customer_name, customer_name),
    product_name = nullif(_patch->>'product_name', ''),
    item_note = nullif(_patch->>'item_note', ''),
    quantity = coalesce((_patch->>'quantity')::numeric, quantity),
    unit_price = coalesce((_patch->>'unit_price')::numeric, unit_price),
    gross_revenue = coalesce((_patch->>'gross_revenue')::numeric, gross_revenue),
    vat_rate = case when _has_vat_patch then _vat_rate else vat_rate end,
    vat_rate_overridden = case when _has_vat_patch then _vat_rate_overridden else vat_rate_overridden end,
    approval_status = _before.approval_status,
    audit_status = 'adjusted',
    confidence_status = 'manual_review',
    review_status = 'resolved',
    reconciliation_status = 'manual_override',
    raw_payload = _raw_payload,
    updated_at = now()
  where id = _ledger_line_id
  returning * into _after;

  if _reset_vat_override then
    update public.revenue_ledger_lines
    set vat_rate_overridden = false,
        vat_rate = public.revenue_line_vat_rate(
          customer_id,
          parent_customer_id,
          customer_name,
          revenue_date,
          raw_payload
        )
    where id = _ledger_line_id
    returning * into _after;
  end if;

  insert into public.revenue_ledger_line_audit_logs (
    ledger_line_id,
    actor_id,
    action,
    before_payload,
    after_payload,
    note
  ) values (
    _ledger_line_id,
    _actor_id,
    'edit',
    to_jsonb(_before),
    to_jsonb(_after),
    nullif(btrim(_note), '')
  );

  return _after;
end;
$$;

revoke all on function public.edit_revenue_ledger_line(uuid, jsonb, text) from public, anon, authenticated;
grant execute on function public.edit_revenue_ledger_line(uuid, jsonb, text) to authenticated;
