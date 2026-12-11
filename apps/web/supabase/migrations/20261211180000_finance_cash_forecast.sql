-- ============================================================================
-- Finance: eight-week cash forecast (server storage + read model)
--
-- Adds two small finance-owned tables and four RPCs:
--   * finance_cash_settings / finance_cash_items store the forecast inputs;
--   * finance_cash_save_settings(p jsonb) upserts the single settings row;
--   * finance_cash_save_item(...) inserts or edits one expected item;
--   * finance_cash_delete_item(p_id) soft-deletes one expected item;
--   * finance_cash_forecast_inputs() returns everything the pure TypeScript
--     forecast needs in one read.
--
-- Source business tables are read-only here. This migration never inserts,
-- updates or deletes a revenue line, payment request, payment, salary payout
-- or salary payout line. Direct client access to both new tables is
-- select-only through RLS and grants; every writer is a SECURITY DEFINER RPC.
-- ============================================================================

-- ===========================================================================
-- 1. Tables
-- ===========================================================================

create table if not exists public.finance_cash_settings (
  id boolean primary key default true check (id),
  opening_cash numeric,
  opening_date date,
  min_cash numeric not null default 50000000,
  b2b_delay_days int not null default 30
    check (b2b_delay_days >= 0 and b2b_delay_days <= 90),
  other_delay_days int not null default 0
    check (other_delay_days >= 0 and other_delay_days <= 90),
  payroll_monthly_override numeric
    check (payroll_monthly_override is null or payroll_monthly_override >= 0),
  payroll_days int[] not null default '{5,20}'
    check (
      cardinality(payroll_days) between 1 and 4
      and payroll_days <@ array[
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
        11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
        21, 22, 23, 24, 25, 26, 27, 28
      ]
      and array_position(payroll_days, null::int) is null
    ),
  pending_max_age_days int not null default 30
    check (pending_max_age_days >= 0 and pending_max_age_days <= 365),
  updated_by uuid,
  updated_at timestamptz not null default now()
);

create table if not exists public.finance_cash_items (
  id uuid primary key default gen_random_uuid(),
  label text not null
    check (char_length(btrim(label)) between 1 and 120),
  direction text not null
    check (direction in ('in', 'out')),
  amount numeric(15, 0) not null check (amount > 0),
  due_date date not null,
  repeat text not null default 'none'
    check (repeat in ('none', 'monthly')),
  created_by uuid,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create index if not exists idx_finance_cash_items_due_date
  on public.finance_cash_items (due_date)
  where deleted_at is null;

alter table public.finance_cash_settings enable row level security;
alter table public.finance_cash_items enable row level security;

-- Finance viewers only. This table pair has no write policy at all: the RPCs
-- below are the only write path.
drop policy if exists finance_cash_settings_select on public.finance_cash_settings;
create policy finance_cash_settings_select
  on public.finance_cash_settings
  for select
  to authenticated
  using (public.finance_can_view_self());

drop policy if exists finance_cash_items_select on public.finance_cash_items;
create policy finance_cash_items_select
  on public.finance_cash_items
  for select
  to authenticated
  using (public.finance_can_view_self());

revoke all on public.finance_cash_settings from public, anon, authenticated;
revoke all on public.finance_cash_items from public, anon, authenticated;
grant select on public.finance_cash_settings to authenticated;
grant select on public.finance_cash_items to authenticated;
grant all on public.finance_cash_settings to service_role;
grant all on public.finance_cash_items to service_role;

-- ===========================================================================
-- 2. Save settings
-- ===========================================================================

create or replace function public.finance_cash_save_settings(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_opening_cash numeric;
  v_opening_date date;
  v_min_cash numeric;
  v_b2b_delay_days int;
  v_other_delay_days int;
  v_payroll_monthly_override numeric;
  v_payroll_days int[] := '{5,20}'::int[];
  v_pending_max_age_days int;
begin
  if not public.finance_bank_can_edit(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'invalid_settings' using errcode = '22023';
  end if;

  v_opening_cash := nullif(btrim(coalesce(p ->> 'opening_cash', '')), '')::numeric;
  v_opening_date := nullif(btrim(coalesce(p ->> 'opening_date', '')), '')::date;
  -- A cash balance without a date is ambiguous. Stamp the Vietnam date it was
  -- entered so a later forecast can detect that it is stale.
  if v_opening_cash is not null and v_opening_date is null then
    v_opening_date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  end if;
  v_min_cash := coalesce(
    nullif(btrim(coalesce(p ->> 'min_cash', '')), '')::numeric,
    50000000
  );

  v_b2b_delay_days := coalesce(
    nullif(btrim(coalesce(p ->> 'b2b_delay_days', '')), '')::int,
    30
  );
  if v_b2b_delay_days < 0 or v_b2b_delay_days > 90 then
    raise exception 'invalid_b2b_delay_days' using errcode = '22023';
  end if;

  v_other_delay_days := coalesce(
    nullif(btrim(coalesce(p ->> 'other_delay_days', '')), '')::int,
    0
  );
  if v_other_delay_days < 0 or v_other_delay_days > 90 then
    raise exception 'invalid_other_delay_days' using errcode = '22023';
  end if;

  v_payroll_monthly_override :=
    nullif(btrim(coalesce(p ->> 'payroll_monthly_override', '')), '')::numeric;
  if v_payroll_monthly_override is not null and v_payroll_monthly_override < 0 then
    raise exception 'invalid_payroll_monthly_override' using errcode = '22023';
  end if;

  if p ? 'payroll_days' and p -> 'payroll_days' <> 'null'::jsonb then
    if jsonb_typeof(p -> 'payroll_days') <> 'array' then
      raise exception 'invalid_payroll_days' using errcode = '22023';
    end if;
    select coalesce(array_agg(day_text::int), '{}'::int[])
    into v_payroll_days
    from jsonb_array_elements_text(p -> 'payroll_days') as t(day_text);
  end if;

  if v_payroll_days is null
     or cardinality(v_payroll_days) < 1
     or cardinality(v_payroll_days) > 4
     or exists (
       select 1
       from unnest(v_payroll_days) as d(day)
       where d.day is null or d.day < 1 or d.day > 28
     ) then
    raise exception 'invalid_payroll_days' using errcode = '22023';
  end if;

  v_pending_max_age_days := coalesce(
    nullif(btrim(coalesce(p ->> 'pending_max_age_days', '')), '')::int,
    30
  );
  if v_pending_max_age_days < 0 or v_pending_max_age_days > 365 then
    raise exception 'invalid_pending_max_age_days' using errcode = '22023';
  end if;

  insert into public.finance_cash_settings (
    id,
    opening_cash,
    opening_date,
    min_cash,
    b2b_delay_days,
    other_delay_days,
    payroll_monthly_override,
    payroll_days,
    pending_max_age_days,
    updated_by,
    updated_at
  ) values (
    true,
    v_opening_cash,
    v_opening_date,
    v_min_cash,
    v_b2b_delay_days,
    v_other_delay_days,
    v_payroll_monthly_override,
    v_payroll_days,
    v_pending_max_age_days,
    auth.uid(),
    now()
  )
  on conflict (id) do update
  set opening_cash = excluded.opening_cash,
      opening_date = excluded.opening_date,
      min_cash = excluded.min_cash,
      b2b_delay_days = excluded.b2b_delay_days,
      other_delay_days = excluded.other_delay_days,
      payroll_monthly_override = excluded.payroll_monthly_override,
      payroll_days = excluded.payroll_days,
      pending_max_age_days = excluded.pending_max_age_days,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.finance_cash_save_settings(jsonb) from public, anon;
grant execute on function public.finance_cash_save_settings(jsonb)
  to authenticated, service_role;

-- ===========================================================================
-- 3. Save / soft-delete one expected item
-- ===========================================================================

create or replace function public.finance_cash_save_item(
  p_id uuid default null,
  p_label text default null,
  p_direction text default null,
  p_amount numeric default null,
  p_due_date date default null,
  p_repeat text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
  v_label text;
  v_direction text;
  v_amount numeric;
  v_repeat text;
begin
  if not public.finance_bank_can_edit(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  v_label := btrim(coalesce(p_label, ''));
  if char_length(v_label) < 1 or char_length(v_label) > 120 then
    raise exception 'invalid_label' using errcode = '22023';
  end if;

  v_direction := lower(btrim(coalesce(p_direction, '')));
  if v_direction not in ('in', 'out') then
    raise exception 'invalid_direction' using errcode = '22023';
  end if;

  v_amount := round(p_amount);
  if p_amount is null or p_amount <= 0 or v_amount <= 0
     or v_amount >= 1000000000000000 then
    raise exception 'invalid_amount' using errcode = '22023';
  end if;

  if p_due_date is null then
    raise exception 'invalid_due_date' using errcode = '22023';
  end if;

  v_repeat := lower(btrim(coalesce(p_repeat, 'none')));
  if v_repeat not in ('none', 'monthly') then
    raise exception 'invalid_repeat' using errcode = '22023';
  end if;

  if p_id is null then
    insert into public.finance_cash_items (
      label,
      direction,
      amount,
      due_date,
      repeat,
      created_by
    ) values (
      v_label,
      v_direction,
      v_amount,
      p_due_date,
      v_repeat,
      auth.uid()
    )
    returning id into v_id;
  else
    update public.finance_cash_items
    set label = v_label,
        direction = v_direction,
        amount = v_amount,
        due_date = p_due_date,
        repeat = v_repeat
    where id = p_id
      and deleted_at is null
    returning id into v_id;

    if v_id is null then
      raise exception 'item_not_found' using errcode = 'P0002';
    end if;
  end if;

  return jsonb_build_object('ok', true, 'id', v_id);
end;
$$;

revoke all on function public.finance_cash_save_item(uuid, text, text, numeric, date, text)
  from public, anon;
grant execute on function public.finance_cash_save_item(uuid, text, text, numeric, date, text)
  to authenticated, service_role;

create or replace function public.finance_cash_delete_item(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.finance_bank_can_edit(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  update public.finance_cash_items
  set deleted_at = now()
  where id = p_id
    and deleted_at is null;

  if not found then
    raise exception 'item_not_found' using errcode = 'P0002';
  end if;

  return jsonb_build_object('ok', true, 'id', p_id);
end;
$$;

revoke all on function public.finance_cash_delete_item(uuid) from public, anon;
grant execute on function public.finance_cash_delete_item(uuid)
  to authenticated, service_role;

-- ===========================================================================
-- 4. One read model for the pure TypeScript forecast
-- ===========================================================================

create or replace function public.finance_cash_forecast_inputs()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_today date;
  v_settings jsonb;
  v_items jsonb;
  v_bank_balance jsonb;
  v_sales_daily jsonb;
  v_payments_weekly jsonb;
  v_payroll_monthly jsonb;
  v_payables jsonb;
  v_old_pending_total numeric;
  v_old_pending_count integer;
  v_pending_cutoff_days integer;
begin
  if not public.finance_can_view(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  v_today := (now() at time zone 'Asia/Ho_Chi_Minh')::date;

  -- The stored pending limit can be larger than the historical window this
  -- read model keeps. Use the larger so a 200-day request is returned when
  -- the editor asked for 365 days, while still retaining a 180-day floor.
  select greatest(
    180,
    coalesce((
      select s.pending_max_age_days
      from public.finance_cash_settings s
      where s.id
    ), 30)
  )
  into v_pending_cutoff_days;

  -- Settings. Defaults are returned when finance has not saved a row yet.
  select jsonb_build_object(
    'opening_cash', s.opening_cash,
    'opening_date', s.opening_date,
    'min_cash', s.min_cash,
    'b2b_delay_days', s.b2b_delay_days,
    'other_delay_days', s.other_delay_days,
    'payroll_monthly_override', s.payroll_monthly_override,
    'payroll_days', to_jsonb(s.payroll_days),
    'pending_max_age_days', s.pending_max_age_days
  )
  into v_settings
  from public.finance_cash_settings s
  where s.id;

  if v_settings is null then
    v_settings := jsonb_build_object(
      'opening_cash', null,
      'opening_date', null,
      'min_cash', 50000000,
      'b2b_delay_days', 30,
      'other_delay_days', 0,
      'payroll_monthly_override', null,
      'payroll_days', jsonb_build_array(5, 20),
      'pending_max_age_days', 30
    );
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', i.id,
        'label', i.label,
        'direction', i.direction,
        'amount', i.amount,
        'due_date', to_char(i.due_date, 'YYYY-MM-DD'),
        'repeat', i.repeat,
        'created_at', i.created_at
      )
      order by i.due_date, i.id
    ),
    '[]'::jsonb
  )
  into v_items
  from public.finance_cash_items i
  where i.deleted_at is null;

  -- Newest statement per bank account, then sum those latest closing balances.
  -- Labelled accounts are authoritative. Unlabelled statements are used only
  -- when no labelled account exists, and then they are grouped by bank_hint so
  -- different banks do not collapse into one fake account. This avoids adding
  -- an older unlabelled import on top of the same account's newer labelled one.
  if exists (
    select 1
    from public.finance_bank_statements
    where closing_balance is not null
  ) then
    with labelled as (
      select distinct on (btrim(s.account_no))
        s.closing_balance as account_amount,
        s.period_to
      from public.finance_bank_statements s
      where nullif(btrim(s.account_no), '') is not null
        and s.closing_balance is not null
      order by
        btrim(s.account_no),
        s.period_to desc nulls last,
        s.imported_at desc,
        s.id
    ),
    unlabelled as (
      select distinct on (coalesce(nullif(btrim(s.bank_hint), ''), 'unlabelled'))
        s.closing_balance as account_amount,
        s.period_to
      from public.finance_bank_statements s
      where nullif(btrim(s.account_no), '') is null
        and s.closing_balance is not null
      order by
        coalesce(nullif(btrim(s.bank_hint), ''), 'unlabelled'),
        s.period_to desc nulls last,
        s.imported_at desc,
        s.id
    ),
    chosen as (
      select account_amount, period_to from labelled
      union all
      select account_amount, period_to from unlabelled
      where not exists (select 1 from labelled)
    )
    select jsonb_build_object(
      'amount', coalesce(sum(b.account_amount), 0),
      'date', case
        when min(b.period_to) is null then null
        else to_char(min(b.period_to), 'YYYY-MM-DD')
      end
    )
    into v_bank_balance
    from chosen b;
  else
    v_bank_balance := null;
  end if;

  -- Approved revenue by Vietnam calendar day and customer segment. The direct
  -- parent/customer ids keep their original precedence; when they are absent
  -- or dangling, the same fallback chain the dealer-receipts read model uses
  -- resolves the raw_payload route id and the normalised customer/route name.
  -- Every resolved customer is then rolled up to its NPP parent group.
  with customer_map as materialized (
    select
      c.id,
      coalesce(c.supplied_by_npp_customer_id, c.id) as paying_id,
      pc.customer_group as paying_group,
      public.finance_bank_norm_text(c.customer_name) as name_norm
    from public.mini_crm_customers c
    join public.mini_crm_customers pc
      on pc.id = coalesce(c.supplied_by_npp_customer_id, c.id)
  ),
  name_map as materialized (
    select
      name_norm,
      count(distinct paying_id) as paying_count,
      (array_agg(distinct paying_id))[1] as paying_id
    from customer_map
    group by name_norm
  ),
  line_raw as (
    select
      l.id,
      l.revenue_date,
      l.customer_id,
      l.parent_customer_id,
      coalesce(
        nullif(btrim(l.raw_payload ->> 'route_customer_id'), ''),
        nullif(btrim(l.raw_payload ->> 'routeCustomerId'), ''),
        nullif(btrim(l.raw_payload ->> 'agency_customer_id'), '')
      ) as route_id_text,
      public.finance_bank_norm_text(coalesce(l.customer_name, '')) as customer_name_norm,
      public.finance_bank_norm_text(
        coalesce(
          nullif(btrim(l.raw_payload ->> 'route_customer_name'), ''),
          nullif(btrim(l.raw_payload ->> 'routeCustomerName'), ''),
          nullif(btrim(l.raw_payload ->> 'agency_customer_name'), ''),
          nullif(btrim(l.raw_payload ->> 'route'), ''),
          ''
        )
      ) as route_name_norm,
      coalesce(l.total_with_vat, l.gross_revenue) as amount
    from public.revenue_ledger_lines l
    join public.revenue_source_documents d on d.id = l.source_document_id
    where d.status in ('controlled', 'trusted')
      and l.approval_status = 'approved'
      and l.revenue_date between v_today - 119 and v_today
  ),
  line_base as (
    select
      r.id,
      r.revenue_date,
      r.customer_id,
      r.parent_customer_id,
      case
        when r.route_id_text
          ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then r.route_id_text::uuid
      end as route_id,
      r.customer_name_norm,
      r.route_name_norm,
      r.amount
    from line_raw r
  ),
  line_map as (
    select
      b.id,
      b.revenue_date,
      b.amount,
      r.paying_id as route_paying,
      cu.paying_id as customer_paying,
      pa.paying_id as parent_paying,
      nr.paying_id as route_name_paying,
      nc.paying_id as customer_name_paying
    from line_base b
    left join customer_map r on r.id = b.route_id
    left join customer_map cu on cu.id = b.customer_id
    left join customer_map pa on pa.id = b.parent_customer_id
    left join name_map nr
      on b.route_name_norm <> ''
     and nr.name_norm = b.route_name_norm
     and nr.paying_count = 1
    left join name_map nc
      on b.customer_name_norm <> ''
     and nc.name_norm = b.customer_name_norm
     and nc.paying_count = 1
  ),
  attributed as (
    select
      id,
      revenue_date,
      amount,
      coalesce(
        parent_paying,
        customer_paying,
        route_paying,
        route_name_paying,
        customer_name_paying
      ) as paying_id
    from line_map
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'date', to_char(d.day, 'YYYY-MM-DD'),
        'segment', d.segment,
        'amount', d.amount
      )
      order by d.day, d.segment
    ),
    '[]'::jsonb
  )
  into v_sales_daily
  from (
    select
      a.revenue_date as day,
      case
        when coalesce(cm.paying_group, '') = 'b2b' then 'b2b'
        else 'other'
      end as segment,
      sum(a.amount) as amount
    from attributed a
    left join customer_map cm on cm.id = a.paying_id
    group by
      a.revenue_date,
      case
        when coalesce(cm.paying_group, '') = 'b2b' then 'b2b'
        else 'other'
      end
  ) d;

  -- Last eight complete Monday-Sunday weeks, including zero weeks.
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'week_start', to_char(w.week_start, 'YYYY-MM-DD'),
        'amount', coalesce(p.amount, 0)
      )
      order by w.week_start
    ),
    '[]'::jsonb
  )
  into v_payments_weekly
  from (
    select (
      date_trunc('week', v_today::timestamp)::date - 7
      - (7 * (8 - g))
    ) as week_start
    from generate_series(1, 8) as g
  ) w
  left join lateral (
    select sum(pay.amount) as amount
    from public.payments pay
    where pay.payment_date >= w.week_start
      and pay.payment_date < w.week_start + 7
  ) p on true;

  -- Last three complete calendar months of payroll, totals only. Payroll is
  -- the same two-source total the finance P&L uses: published payslips, plus
  -- salary payout lines only for payroll periods that have no payslips yet.
  -- The payout month is the salary_payouts.period_name title month, falling
  -- back to the Vietnam paid/completed/created month when the title has no
  -- valid month. Employee codes already present in the month's payslips are
  -- excluded from the payout side so the two sources cannot double count.
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'month', to_char(m.month, 'YYYY-MM'),
        'amount', coalesce(pm.amount, 0) + coalesce(payslip_sum.amount, 0)
      )
      order by m.month
    ),
    '[]'::jsonb
  )
  into v_payroll_monthly
  from (
    select (
      date_trunc('month', v_today::timestamp) - make_interval(months => g)
    )::date as month
    from generate_series(1, 3) as g
  ) m
  left join lateral (
    select sum(payout_month.net_pay) as amount
    from (
      select
        px.net_pay,
        px.employee_code,
        coalesce(
          case
            when (px.m)[2] ~ '^[0-9]{1,2}$'
             and (px.m)[3] ~ '^[0-9]{4}$'
             and (px.m)[2]::integer between 1 and 12
             and (px.m)[3]::integer between 1900 and 2100
            then make_date(
              (px.m)[3]::integer,
              (px.m)[2]::integer,
              1
            )
          end,
          case
            when px.ceo_paid_at is not null or px.completed_at is not null
            then date_trunc(
              'month',
              coalesce(px.ceo_paid_at, px.completed_at)
                at time zone 'Asia/Ho_Chi_Minh'
            )::date
            when px.created_at is not null
            then date_trunc(
              'month',
              px.created_at at time zone 'Asia/Ho_Chi_Minh'
            )::date
          end
        ) as month
      from (
        select
          spl.net_pay,
          spl.employee_code,
          sp.period_name,
          sp.ceo_paid_at,
          sp.completed_at,
          sp.created_at,
          regexp_match(
            replace(normalize(coalesce(sp.period_name, ''), NFC), '_', ' '),
            '\m(T|tháng)[[:space:]]*([0-9]{1,2})[[:space:]]*[/.-][[:space:]]*([0-9]{4})',
            'i'
          ) as m
        from public.salary_payout_lines spl
        join public.salary_payouts sp on sp.id = spl.payout_id
        where sp.status <> 'cancelled'
          and not exists (
            select 1
            from public.payroll_bn_payslips linked
            where linked.period_id = sp.payroll_period_id
          )
      ) px
    ) payout_month
    where payout_month.month = m.month
      and not exists (
        select 1
        from public.payroll_bn_payslips month_ps
        join public.payroll_bn_periods month_pp
          on month_pp.id = month_ps.period_id
        where date_trunc('month', month_pp.date_from)::date = m.month
          and month_ps.employee_code = payout_month.employee_code
      )
  ) pm on true
  left join lateral (
    select sum(month_ps.net_pay) as amount
    from public.payroll_bn_payslips month_ps
    join public.payroll_bn_periods month_pp
      on month_pp.id = month_ps.period_id
    where date_trunc('month', month_pp.date_from)::date = m.month
  ) payslip_sum on true;

  -- Unpaid approved requests and recent pending requests. Old pending requests
  -- are only counted in the summary, never returned per row.
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', b.id,
        'request_number', b.request_number,
        'supplier_name', b.supplier_name,
        'status', b.status,
        'remaining', b.remaining,
        'created_date', to_char(b.created_date, 'YYYY-MM-DD'),
        'due_date', to_char(b.due_date, 'YYYY-MM-DD')
      )
      order by b.due_date, b.id
    ),
    '[]'::jsonb
  )
  into v_payables
  from (
    select
      base.id,
      base.request_number,
      base.supplier_name,
      base.status,
      base.remaining,
      base.created_date,
      base.created_date + base.terms_days as due_date
    from (
      select
        pr.id,
        pr.request_number,
        s.name as supplier_name,
        pr.status,
        coalesce(pr.total_amount, 0)
          - coalesce((
              select sum(pa.amount)
              from public.payment_allocations pa
              where pa.payment_request_id = pr.id
            ), 0) as remaining,
        (pr.created_at at time zone 'Asia/Ho_Chi_Minh')::date as created_date,
        coalesce(s.payment_terms_days, 7) as terms_days
      from public.payment_requests pr
      left join public.suppliers s on s.id = pr.supplier_id
      where pr.status in ('approved', 'pending')
        and coalesce(pr.payment_status::text, 'unpaid') in ('unpaid', 'partial')
    ) base
    where base.remaining > 0
      and (base.status = 'approved' or base.created_date >= v_today - v_pending_cutoff_days)
  ) b;

  select
    count(*)::integer,
    coalesce(sum(base.remaining), 0)
  into v_old_pending_count, v_old_pending_total
  from (
    select
      pr.status,
      coalesce(pr.total_amount, 0)
        - coalesce((
            select sum(pa.amount)
            from public.payment_allocations pa
            where pa.payment_request_id = pr.id
          ), 0) as remaining,
      (pr.created_at at time zone 'Asia/Ho_Chi_Minh')::date as created_date
    from public.payment_requests pr
    where pr.status = 'pending'
      and coalesce(pr.payment_status::text, 'unpaid') in ('unpaid', 'partial')
  ) base
  where base.remaining > 0
    and base.created_date < v_today - v_pending_cutoff_days;

  return jsonb_build_object(
    'today', to_char(v_today, 'YYYY-MM-DD'),
    'settings', v_settings,
    'items', v_items,
    'bank_balance', v_bank_balance,
    'sales_daily', v_sales_daily,
    'payments_weekly', v_payments_weekly,
    'payroll_monthly', v_payroll_monthly,
    'payables', v_payables,
    'old_pending_total', v_old_pending_total,
    'old_pending_count', v_old_pending_count
  );
end;
$$;

revoke all on function public.finance_cash_forecast_inputs() from public, anon;
grant execute on function public.finance_cash_forecast_inputs()
  to authenticated, service_role;
