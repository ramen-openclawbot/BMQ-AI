-- ============================================================================
-- Finance: dealer receipts and receivables (server-side)
--
-- Adds three storage tables and the RPCs the Finance UI needs to reconcile
-- money received from dealers:
--   * finance_dealer_payer_keys remembers one confirmed payer phrase / phone
--     so later bank credits can be assigned automatically;
--   * finance_dealer_receipts stores one receipt per bank credit line or one
--     manual cash receipt;
--   * finance_dealer_openings stores a per-dealer opening balance.
--
-- Write RPCs:
--   * finance_dealer_auto_assign(p_from, p_to)
--   * finance_dealer_assign_credit(p_line_id, p_action, p_customer_id,
--     p_remember_key)
--   * finance_dealer_record_cash(...)
--   * finance_dealer_void_cash(...)
--   * finance_dealer_set_opening(...)
--
-- Read RPC:
--   * finance_dealer_receivables(p_as_of)
--
-- Revenue attribution mirrors apps/web/src/pages/NppDebtManagement.tsx:
-- route customer id in raw_payload, then customer_id, then parent_customer_id,
-- then a normalised name match on the route customer name / customer_name.
-- A child agency rolls up to its NPP through
-- coalesce(supplied_by_npp_customer_id, id), so each revenue line counts for
-- at most one paying dealer.
--
-- Sales amount mirrors revenueLineVat(line).totalWithVat: the stored
-- total_with_vat wins, otherwise gross_revenue + the stored vat_amount, then
-- the derived VAT math, and a VAT-inclusive payload adds no extra VAT.
--
-- Only approved revenue lines count. The migration never inserts, updates or
-- deletes revenue_ledger_lines, mini_crm_customers, dealer_customer_contacts
-- or finance_bank_statement_lines. Direct table access on the new tables is
-- read-only through RLS/grants; every writer is a SECURITY DEFINER RPC.
-- ============================================================================

-- ===========================================================================
-- 1. Tables
-- ===========================================================================

create table if not exists public.finance_dealer_payer_keys (
  id uuid primary key default gen_random_uuid(),
  key_norm text not null unique,
  customer_id uuid references public.mini_crm_customers(id) on delete cascade,
  created_by uuid,
  created_at timestamptz not null default now(),
  constraint finance_dealer_payer_keys_key_norm_check check (length(key_norm) >= 6)
);

comment on table public.finance_dealer_payer_keys is
  'Confirmed payer phrase / phone remembered by Finance. customer_id null means the payer is not a dealer.';

create table if not exists public.finance_dealer_receipts (
  id uuid primary key default gen_random_uuid(),
  source text not null default 'bank',
  line_id uuid unique references public.finance_bank_statement_lines(id) on delete cascade,
  customer_id uuid references public.mini_crm_customers(id) on delete restrict,
  status text not null default 'assigned',
  amount numeric(15, 0) not null,
  received_date date not null,
  match_reason text,
  auto boolean not null default false,
  note text,
  idempotency_key text unique,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint finance_dealer_receipts_source_check
    check (source in ('bank', 'cash')),
  constraint finance_dealer_receipts_status_check
    check (status in ('assigned', 'not_dealer', 'void')),
  constraint finance_dealer_receipts_amount_check check (amount > 0),
  constraint finance_dealer_receipts_bank_line_check
    check (source <> 'bank' or line_id is not null),
  constraint finance_dealer_receipts_cash_line_check
    check (source <> 'cash' or (customer_id is not null and line_id is null)),
  constraint finance_dealer_receipts_assigned_customer_check
    check (status <> 'assigned' or customer_id is not null)
);

comment on table public.finance_dealer_receipts is
  'Money received: one row per bank credit line (assigned/not_dealer/void) or one manual cash receipt.';
comment on column public.finance_dealer_receipts.line_id is
  'Bank statement line this receipt belongs to; null for a manual cash receipt.';

create index if not exists idx_finance_dealer_receipts_customer_date
  on public.finance_dealer_receipts (customer_id, received_date);
create index if not exists idx_finance_dealer_receipts_status_date
  on public.finance_dealer_receipts (status, received_date);
create index if not exists idx_finance_dealer_receipts_source_date
  on public.finance_dealer_receipts (source, received_date);

create table if not exists public.finance_dealer_openings (
  customer_id uuid primary key references public.mini_crm_customers(id) on delete restrict,
  start_date date not null,
  opening_balance_vnd numeric(15, 0) not null default 0,
  note text,
  updated_by uuid,
  updated_at timestamptz not null default now()
);

comment on table public.finance_dealer_openings is
  'Per paying dealer opening balance. A negative amount means the dealer prepaid.';

alter table public.finance_dealer_payer_keys enable row level security;
alter table public.finance_dealer_receipts enable row level security;
alter table public.finance_dealer_openings enable row level security;

drop policy if exists finance_dealer_payer_keys_select on public.finance_dealer_payer_keys;
create policy finance_dealer_payer_keys_select
  on public.finance_dealer_payer_keys
  for select
  to authenticated
  using (public.finance_can_view_self());

drop policy if exists finance_dealer_receipts_select on public.finance_dealer_receipts;
create policy finance_dealer_receipts_select
  on public.finance_dealer_receipts
  for select
  to authenticated
  using (public.finance_can_view_self());

drop policy if exists finance_dealer_openings_select on public.finance_dealer_openings;
create policy finance_dealer_openings_select
  on public.finance_dealer_openings
  for select
  to authenticated
  using (public.finance_can_view_self());

revoke all on public.finance_dealer_payer_keys from public, anon, authenticated;
revoke all on public.finance_dealer_receipts from public, anon, authenticated;
revoke all on public.finance_dealer_openings from public, anon, authenticated;

grant select on public.finance_dealer_payer_keys to authenticated;
grant select on public.finance_dealer_receipts to authenticated;
grant select on public.finance_dealer_openings to authenticated;

grant all on public.finance_dealer_payer_keys to service_role;
grant all on public.finance_dealer_receipts to service_role;
grant all on public.finance_dealer_openings to service_role;

-- ===========================================================================
-- 2. Private helpers
-- ===========================================================================

-- Redefine the shared normalizer so uppercase Vietnamese letters, including
-- Đ/đ, are lowercased before the accent map runs. Decomposed (NFD) bank text
-- is also stripped of combining marks. The existing bank-reconciliation
-- migration's version only translated lowercase accents, so "Đại lý" became
-- "ai ly" and dealer prefixes were never recognised.
create or replace function public.finance_bank_norm_text(p_text text)
returns text
language sql
immutable
security definer
set search_path = public, pg_temp
as $$
  select btrim(
    regexp_replace(
      translate(
        lower(
          regexp_replace(
            coalesce(p_text, ''),
            U&'[\0300-\036F]+',
            '',
            'g'
          )
        ),
        'àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ',
        'aaaaaaaaaaaaaaaaadeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyy'
      ),
      '[^a-z0-9]+',
      ' ',
      'g'
    )
  );
$$;

revoke all on function public.finance_bank_norm_text(text)
  from public, anon, authenticated;

-- Child agencies roll up to their NPP. This is exactly the "paying dealer"
-- identity used by every receipt and by the receivables read model.
create or replace function public.finance_dealer_paying_customer(p_customer_id uuid)
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(c.supplied_by_npp_customer_id, c.id)
  from public.mini_crm_customers c
  where c.id = p_customer_id;
$$;

revoke all on function public.finance_dealer_paying_customer(uuid)
  from public, anon, authenticated;

-- raw_payload identifiers are sometimes missing, blank or hand-typed. Only a
-- real UUID may be cast, otherwise the candidate is skipped.
create or replace function public.finance_dealer_try_uuid(p_text text)
returns uuid
language plpgsql
immutable
security definer
set search_path = public, pg_temp
as $$
begin
  if p_text is null or btrim(p_text) = '' then
    return null;
  end if;
  if btrim(p_text) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return null;
  end if;
  return btrim(p_text)::uuid;
exception when others then
  return null;
end;
$$;

revoke all on function public.finance_dealer_try_uuid(text)
  from public, anon, authenticated;

-- Resolve one revenue_ledger_lines row to its paying dealer.
-- Order mirrors NppDebtManagement.tsx: route id, customer_id,
-- parent_customer_id, route name, ledger customer_name. A candidate only
-- counts when it is a dealer-group customer; an ambiguous normalised name
-- match is left unattributed instead of being guessed.
create or replace function public.finance_dealer_line_paying_customer(p_line_id uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_line public.revenue_ledger_lines%rowtype;
  v_raw jsonb;
  v_candidate uuid;
  v_paying uuid;
  v_name_norm text;
  v_match_count integer;
  v_match_paying uuid;
begin
  select *
  into v_line
  from public.revenue_ledger_lines
  where id = p_line_id;

  if not found or v_line.approval_status <> 'approved' then
    return null;
  end if;

  v_raw := case when jsonb_typeof(v_line.raw_payload) = 'object'
                then v_line.raw_payload
                else '{}'::jsonb end;

  -- 1. route customer id in the raw payload
  v_candidate := public.finance_dealer_try_uuid(
    coalesce(
      nullif(btrim(v_raw ->> 'route_customer_id'), ''),
      nullif(btrim(v_raw ->> 'routeCustomerId'), ''),
      nullif(btrim(v_raw ->> 'agency_customer_id'), '')
    )
  );
  if v_candidate is not null
     and exists (
       select 1
       from public.mini_crm_customers c
       where c.id = v_candidate
         and c.customer_group in ('banhmi_agency', 'b2b')
     ) then
    v_paying := public.finance_dealer_paying_customer(v_candidate);
    if v_paying is not null
       and exists (
         select 1
         from public.mini_crm_customers pc
         where pc.id = v_paying
           and pc.customer_group in ('banhmi_agency', 'b2b')
       ) then
      return v_paying;
    end if;
  end if;

  -- 2. customer_id
  v_candidate := v_line.customer_id;
  if v_candidate is not null
     and exists (
       select 1
       from public.mini_crm_customers c
       where c.id = v_candidate
         and c.customer_group in ('banhmi_agency', 'b2b')
     ) then
    v_paying := public.finance_dealer_paying_customer(v_candidate);
    if v_paying is not null
       and exists (
         select 1
         from public.mini_crm_customers pc
         where pc.id = v_paying
           and pc.customer_group in ('banhmi_agency', 'b2b')
       ) then
      return v_paying;
    end if;
  end if;

  -- 3. parent_customer_id
  v_candidate := v_line.parent_customer_id;
  if v_candidate is not null
     and exists (
       select 1
       from public.mini_crm_customers c
       where c.id = v_candidate
         and c.customer_group in ('banhmi_agency', 'b2b')
     ) then
    v_paying := public.finance_dealer_paying_customer(v_candidate);
    if v_paying is not null
       and exists (
         select 1
         from public.mini_crm_customers pc
         where pc.id = v_paying
           and pc.customer_group in ('banhmi_agency', 'b2b')
       ) then
      return v_paying;
    end if;
  end if;

  -- 4. normalised route customer name
  v_name_norm := public.finance_bank_norm_text(
    coalesce(
      nullif(btrim(v_raw ->> 'route_customer_name'), ''),
      nullif(btrim(v_raw ->> 'routeCustomerName'), ''),
      nullif(btrim(v_raw ->> 'agency_customer_name'), ''),
      nullif(btrim(v_raw ->> 'route'), ''),
      ''
    )
  );
  if v_name_norm <> '' then
    select count(*), (array_agg(q.paying))[1]
    into v_match_count, v_match_paying
    from (
      select distinct public.finance_dealer_paying_customer(c.id) as paying
      from public.mini_crm_customers c
      where c.customer_group in ('banhmi_agency', 'b2b')
        and public.finance_bank_norm_text(c.customer_name) = v_name_norm
        and exists (
          select 1
          from public.mini_crm_customers pc
          where pc.id = public.finance_dealer_paying_customer(c.id)
            and pc.customer_group in ('banhmi_agency', 'b2b')
        )
    ) q
    where q.paying is not null;

    if v_match_count = 1 then
      return v_match_paying;
    end if;
  end if;

  -- 5. normalised ledger customer_name
  v_name_norm := public.finance_bank_norm_text(coalesce(v_line.customer_name, ''));
  if v_name_norm <> '' then
    select count(*), (array_agg(q.paying))[1]
    into v_match_count, v_match_paying
    from (
      select distinct public.finance_dealer_paying_customer(c.id) as paying
      from public.mini_crm_customers c
      where c.customer_group in ('banhmi_agency', 'b2b')
        and public.finance_bank_norm_text(c.customer_name) = v_name_norm
        and exists (
          select 1
          from public.mini_crm_customers pc
          where pc.id = public.finance_dealer_paying_customer(c.id)
            and pc.customer_group in ('banhmi_agency', 'b2b')
        )
    ) q
    where q.paying is not null;

    if v_match_count = 1 then
      return v_match_paying;
    end if;
  end if;

  return null;
end;
$$;

revoke all on function public.finance_dealer_line_paying_customer(uuid)
  from public, anon, authenticated;

-- True when the line references a banhmi_agency/b2b customer by id or by
-- normalised name, or when its name carries an explicit dealer marker but the
-- CRM has no matching row. Used only to decide whether an unattributed sale
-- belongs to the dealer universe.
create or replace function public.finance_dealer_line_is_dealer_scope(p_line_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_line public.revenue_ledger_lines%rowtype;
  v_raw jsonb;
  v_id uuid;
  v_norm text;
begin
  select *
  into v_line
  from public.revenue_ledger_lines
  where id = p_line_id;

  if not found or v_line.approval_status <> 'approved' then
    return false;
  end if;

  v_raw := case when jsonb_typeof(v_line.raw_payload) = 'object'
                then v_line.raw_payload
                else '{}'::jsonb end;

  foreach v_id in array array[
    public.finance_dealer_try_uuid(
      coalesce(
        nullif(btrim(v_raw ->> 'route_customer_id'), ''),
        nullif(btrim(v_raw ->> 'routeCustomerId'), ''),
        nullif(btrim(v_raw ->> 'agency_customer_id'), '')
      )
    ),
    v_line.customer_id,
    v_line.parent_customer_id
  ] loop
    if v_id is not null
       and exists (
         select 1
         from public.mini_crm_customers c
         where c.id = v_id
           and c.customer_group in ('banhmi_agency', 'b2b')
       ) then
      return true;
    end if;
  end loop;

  v_norm := public.finance_bank_norm_text(
    coalesce(
      nullif(btrim(v_raw ->> 'route_customer_name'), ''),
      nullif(btrim(v_raw ->> 'routeCustomerName'), ''),
      nullif(btrim(v_raw ->> 'agency_customer_name'), ''),
      nullif(btrim(v_raw ->> 'route'), ''),
      ''
    )
  );
  if v_norm <> '' then
    if exists (
      select 1
      from public.mini_crm_customers c
      where c.customer_group in ('banhmi_agency', 'b2b')
        and public.finance_bank_norm_text(c.customer_name) = v_norm
    ) then
      return true;
    end if;
    if v_norm ~ '(^| )(dai ly|npp|cap 1|cap 2)( |$)' then
      return true;
    end if;
  end if;

  v_norm := public.finance_bank_norm_text(coalesce(v_line.customer_name, ''));
  if v_norm <> '' then
    if exists (
      select 1
      from public.mini_crm_customers c
      where c.customer_group in ('banhmi_agency', 'b2b')
        and public.finance_bank_norm_text(c.customer_name) = v_norm
    ) then
      return true;
    end if;
    if v_norm ~ '(^| )(dai ly|npp|cap 1|cap 2)( |$)' then
      return true;
    end if;
  end if;

  return false;
end;
$$;

revoke all on function public.finance_dealer_line_is_dealer_scope(uuid)
  from public, anon, authenticated;

-- Strip the generic dealer prefixes so a suggestion matches the distinctive
-- part of the name only ("dai ly cap 1 anh thanh" -> "anh thanh").
create or replace function public.finance_dealer_name_stem(p_name text)
returns text
language sql
immutable
security definer
set search_path = public, pg_temp
as $$
  select btrim(
    regexp_replace(
      public.finance_bank_norm_text(p_name),
      '^(dai ly cap [0-9]+|dai ly cap|dai ly|npp|cap [0-9]+) ',
      ''
    )
  );
$$;

revoke all on function public.finance_dealer_name_stem(text)
  from public, anon, authenticated;

-- A remembered phrase needs at least two non-boilerplate words and at least
-- one non-product word (or be a stable numeric phone/account). This mirrors
-- the UI helper and stops "cong ty tnhh" / "banh mi" from becoming keys.
create or replace function public.finance_dealer_key_is_distinctive(p_key text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with norm as (
    select public.finance_bank_norm_text(p_key) as value
  ),
  digits as (
    select regexp_replace((select value from norm), '[^0-9]', '', 'g') as value
  ),
  words as (
    -- Transfer wording is removed as whole phrases, so names that lose their
    -- accents (Thanh, Dung, Toan, Chi, Tu, Tai) still count as name words.
    select unnest(string_to_array(btrim(regexp_replace(
      ' ' || (select value from norm) || ' ',
      ' (thanh toan|noi dung|chi nhanh|tai khoan|chuyen tien|chuyen khoan|don hang|tien hang|ngan hang)(?= )',
      '',
      'g'
    )), ' ')) as word
  )
  select case
    when (select value from norm) ~ '^[0-9 ]+$' then (
      select
        length(d.value) between 6 and 20
        and (
          d.value ~ '^(0[35789][0-9]{8}|84[35789][0-9]{8})$'
          or (
            d.value !~ '^(19|20)[0-9]{2}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])$'
            and d.value !~ '^(0[1-9]|[12][0-9]|3[01])(0[1-9]|1[0-2])(19|20)[0-9]{2}$'
            and d.value !~ '^[0-9]{2}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])$'
            and d.value !~ '^[0-9]{4,9}0{3,}$'
          )
        )
        and not exists (
          select 1
          from public.finance_bank_statements s
          where regexp_replace(coalesce(s.account_no, ''), '[^0-9]', '', 'g') = d.value
        )
        and not exists (
          select 1
          from public.finance_bank_statement_lines l
          where regexp_replace(coalesce(l.account_no, ''), '[^0-9]', '', 'g') = d.value
        )
      from digits d
    )
    else (
      select count(*) >= 2
         and count(*) filter (
           where w.word not in (
             'banh','mi','banhmi','bread','com','ga','nuong','ngot','kem',
             'tra','ca','phe','sua','duong','bot','nhan','trung','thit',
             'heo','bo','chay','man','hop','goi','thanh'
           )
         ) >= 1
      from words w
      where w.word <> ''
        and w.word !~ '^[0-9]+$'
        and w.word not in (
          'gd','ck','ft','txn','ref','trace','seq','id','so','tien','phi',
          'giao','dich','chuyen','khoan','hang','transfer','payment',
          'bank','fee','vnd','nd','noi','content','thang','ngay',
          'don','mua','hom','nay',
          'mbvcb','vcb','tcb','acb','bidv','ctg','tpb','vpb','stb','hdb',
          'shb','eib','ocb','msb','lpb','cong','ty','tnhh','mtv','cp','co',
          'phan','ngan','ibft','den','toi','nhanh','tm','dv'
        )
    )
  end;
$$;

revoke all on function public.finance_dealer_key_is_distinctive(text)
  from public, anon, authenticated;

-- ===========================================================================
-- 3. Automatic assignment
-- ===========================================================================

create or replace function public.finance_dealer_auto_assign(p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_line public.finance_bank_statement_lines%rowtype;
  v_text text;
  v_match_dealers integer;
  v_match_key text;
  v_match_customer uuid;
  v_phone_dealers integer;
  v_phone_customer uuid;
  v_status text;
  v_processed integer := 0;
  v_assigned integer := 0;
  v_not_dealer integer := 0;
  v_skipped integer := 0;
  v_saved integer := 0;
  v_phone integer := 0;
begin
  if not public.finance_bank_can_edit(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'invalid_range' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('finance_dealer_receipts'));

  -- A line with any existing receipt row is not touched again: void rows in
  -- particular are a user decision and must never be auto-assigned again.
  for v_line in
    select *
    from public.finance_bank_statement_lines l
    where l.direction = 'credit'
      and l.txn_date between p_from and p_to
      and not exists (
        select 1
        from public.finance_dealer_receipts r
        where r.line_id = l.id
      )
    order by l.txn_date, l.line_no, l.id
  loop
    v_processed := v_processed + 1;
    v_text := public.finance_bank_norm_text(
      coalesce(v_line.description, '') || ' ' || coalesce(v_line.counterparty, '')
    );

    -- (a) a confirmed payer key. Two different remembered dealers matching
    -- one line is ambiguous, so the line is left for a human.
    select
      count(distinct coalesce(
        public.finance_dealer_paying_customer(k.customer_id)::text, 'none'
      )),
      (array_agg(k.key_norm order by length(k.key_norm) desc, k.key_norm))[1],
      (array_agg(
        public.finance_dealer_paying_customer(k.customer_id)
        order by length(k.key_norm) desc, k.key_norm
      ))[1]
    into v_match_dealers, v_match_key, v_match_customer
    from public.finance_dealer_payer_keys k
    where position(' ' || k.key_norm || ' ' in ' ' || v_text || ' ') > 0
      and public.finance_dealer_key_is_distinctive(k.key_norm)
      and (
        public.finance_dealer_paying_customer(k.customer_id) is null
        or exists (
          select 1
          from public.mini_crm_customers pc
          where pc.id = public.finance_dealer_paying_customer(k.customer_id)
            and pc.customer_group in ('banhmi_agency', 'b2b')
        )
      );

    if v_match_dealers > 1 then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    if v_match_dealers = 1 then
      v_status := case when v_match_customer is null then 'not_dealer' else 'assigned' end;

      insert into public.finance_dealer_receipts (
        source,
        line_id,
        customer_id,
        status,
        amount,
        received_date,
        match_reason,
        auto,
        created_by
      ) values (
        'bank',
        v_line.id,
        v_match_customer,
        v_status,
        v_line.amount,
        v_line.txn_date,
        'saved:' || v_match_key,
        true,
        auth.uid()
      )
      on conflict (line_id) do nothing;

      v_saved := v_saved + 1;
      if v_status = 'assigned' then
        v_assigned := v_assigned + 1;
      else
        v_not_dealer := v_not_dealer + 1;
      end if;
      continue;
    end if;

    -- (b) an active, non-test dealer phone. Only digit runs of at least 9
    -- digits are compared, by their last 9 digits, so two different numbers
    -- separated by words are never glued into a phone.
    select count(distinct q.paying_id), (array_agg(q.paying_id))[1]
    into v_phone_dealers, v_phone_customer
    from (
      select distinct public.finance_dealer_paying_customer(dcc.customer_id) as paying_id
      from public.dealer_customer_contacts dcc
      join public.mini_crm_customers c on c.id = dcc.customer_id
      where dcc.is_active is true
        and coalesce(dcc.is_test, false) = false
        and c.customer_group in ('banhmi_agency', 'b2b')
        and length(regexp_replace(dcc.phone_normalized, '[^0-9]', '', 'g')) >= 9
        and exists (
          select 1
          from public.mini_crm_customers pc
          where pc.id = public.finance_dealer_paying_customer(dcc.customer_id)
            and pc.customer_group in ('banhmi_agency', 'b2b')
        )
        and exists (
          select 1
          from regexp_split_to_table(
            coalesce(v_line.description, '') || ' ' || coalesce(v_line.counterparty, ''),
            '[^0-9]+'
          ) as d(run)
          where length(d.run) >= 9
            and right(d.run, 9)
                = right(regexp_replace(dcc.phone_normalized, '[^0-9]', '', 'g'), 9)
        )
    ) q
    where q.paying_id is not null;

    if v_phone_dealers = 1 and v_phone_customer is not null then
      insert into public.finance_dealer_receipts (
        source,
        line_id,
        customer_id,
        status,
        amount,
        received_date,
        match_reason,
        auto,
        created_by
      ) values (
        'bank',
        v_line.id,
        v_phone_customer,
        'assigned',
        v_line.amount,
        v_line.txn_date,
        'phone',
        true,
        auth.uid()
      )
      on conflict (line_id) do nothing;

      v_phone := v_phone + 1;
      v_assigned := v_assigned + 1;
    else
      -- No remembered key and no unambiguous phone: dealer name matches are
      -- suggestions only and never auto-assign.
      v_skipped := v_skipped + 1;
    end if;
  end loop;

  return jsonb_build_object(
    'ok', true,
    'from', p_from,
    'to', p_to,
    'processed', v_processed,
    'assigned', v_assigned,
    'not_dealer', v_not_dealer,
    'skipped', v_skipped,
    'saved', v_saved,
    'phone', v_phone
  );
end;
$$;

revoke all on function public.finance_dealer_auto_assign(date, date)
  from public, anon;
grant execute on function public.finance_dealer_auto_assign(date, date)
  to authenticated, service_role;

-- Preview how many currently unassigned credit lines a remembered key would
-- touch for a target dealer. The UI can show this before the confirm/backfill.
create or replace function public.finance_dealer_key_preview(
  p_key text,
  p_customer_id uuid default null,
  p_line_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_key text;
  v_paying uuid;
  v_key_owner uuid;
  v_key_owner_paying uuid;
  v_move_owner uuid;
  v_key_moves boolean := false;
  v_count integer;
  v_sample jsonb;
begin
  if not public.finance_bank_can_edit(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  v_key := nullif(public.finance_bank_norm_text(p_key), '');
  if v_key is null or length(v_key) < 6 then
    raise exception 'remember_key_too_short' using errcode = '22023';
  end if;
  if not public.finance_dealer_key_is_distinctive(v_key) then
    raise exception 'remember_key_not_distinctive' using errcode = '22023';
  end if;

  v_paying := null;
  if p_customer_id is not null then
    v_paying := public.finance_dealer_paying_customer(p_customer_id);
    if v_paying is null
       or not exists (
         select 1
         from public.mini_crm_customers pc
         where pc.id = v_paying
           and pc.customer_group in ('banhmi_agency', 'b2b')
       ) then
      raise exception 'not_a_dealer' using errcode = '22023';
    end if;
  end if;

  -- If this key currently belongs to another dealer, assign will remove that
  -- dealer's auto rows and backfill them here. The preview must count those
  -- rows too, not just currently unassigned lines.
  v_move_owner := null;
  select k.customer_id, public.finance_dealer_paying_customer(k.customer_id)
  into v_key_owner, v_key_owner_paying
  from public.finance_dealer_payer_keys k
  where k.key_norm = v_key;

  if found and v_key_owner_paying is distinct from v_paying then
    v_key_moves := true;
    v_move_owner := v_key_owner_paying;
  end if;

  select count(*)
  into v_count
  from public.finance_bank_statement_lines l
  cross join lateral (
    select public.finance_bank_norm_text(
      coalesce(l.description, '') || ' ' || coalesce(l.counterparty, '')
    ) as text_norm
  ) n
  where l.direction = 'credit'
    and (p_line_id is null or l.id <> p_line_id)
    and position(' ' || v_key || ' ' in ' ' || n.text_norm || ' ') > 0
    and (
      not exists (
        select 1
        from public.finance_dealer_receipts r
        where r.line_id = l.id
      )
      or (
        v_key_moves
        and exists (
          select 1
          from public.finance_dealer_receipts r
          where r.line_id = l.id
            and r.source = 'bank'
            and r.auto is true
            and r.status <> 'void'
            and r.match_reason = 'saved:' || v_key
            and public.finance_dealer_paying_customer(r.customer_id)
                is not distinct from v_move_owner
        )
      )
    )
    and not exists (
      select 1
      from public.finance_dealer_payer_keys k2
      where k2.key_norm <> v_key
        and public.finance_dealer_paying_customer(k2.customer_id)
            is distinct from v_paying
        and (
          public.finance_dealer_paying_customer(k2.customer_id) is null
          or exists (
            select 1
            from public.mini_crm_customers kpc
            where kpc.id = public.finance_dealer_paying_customer(k2.customer_id)
              and kpc.customer_group in ('banhmi_agency', 'b2b')
          )
        )
        and public.finance_dealer_key_is_distinctive(k2.key_norm)
        and position(' ' || k2.key_norm || ' ' in ' ' || n.text_norm || ' ') > 0
    );

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'line_id', q.id,
        'txn_date', q.txn_date,
        'amount', q.amount,
        'description', q.description,
        'counterparty', q.counterparty
      )
      order by q.txn_date desc, q.line_no desc, q.id
    ),
    '[]'::jsonb
  )
  into v_sample
  from (
    select l.id, l.txn_date, l.line_no, l.amount, l.description, l.counterparty
    from public.finance_bank_statement_lines l
    cross join lateral (
      select public.finance_bank_norm_text(
        coalesce(l.description, '') || ' ' || coalesce(l.counterparty, '')
      ) as text_norm
    ) n
    where l.direction = 'credit'
      and (p_line_id is null or l.id <> p_line_id)
      and position(' ' || v_key || ' ' in ' ' || n.text_norm || ' ') > 0
      and (
        not exists (
          select 1
          from public.finance_dealer_receipts r
          where r.line_id = l.id
        )
        or (
          v_key_moves
          and exists (
            select 1
            from public.finance_dealer_receipts r
            where r.line_id = l.id
              and r.source = 'bank'
              and r.auto is true
              and r.status <> 'void'
              and r.match_reason = 'saved:' || v_key
              and public.finance_dealer_paying_customer(r.customer_id)
                  is not distinct from v_move_owner
          )
        )
      )
      and not exists (
        select 1
        from public.finance_dealer_payer_keys k2
        where k2.key_norm <> v_key
          and public.finance_dealer_paying_customer(k2.customer_id)
              is distinct from v_paying
          and (
            public.finance_dealer_paying_customer(k2.customer_id) is null
            or exists (
              select 1
              from public.mini_crm_customers kpc
              where kpc.id = public.finance_dealer_paying_customer(k2.customer_id)
                and kpc.customer_group in ('banhmi_agency', 'b2b')
            )
          )
          and public.finance_dealer_key_is_distinctive(k2.key_norm)
          and position(' ' || k2.key_norm || ' ' in ' ' || n.text_norm || ' ') > 0
      )
    order by l.txn_date desc, l.line_no desc, l.id
    limit 10
  ) q;

  return jsonb_build_object(
    'ok', true,
    'key', v_key,
    'matching_lines', v_count,
    'sample_lines', v_sample
  );
end;
$$;

revoke all on function public.finance_dealer_key_preview(text, uuid, uuid)
  from public, anon;
grant execute on function public.finance_dealer_key_preview(text, uuid, uuid)
  to authenticated, service_role;

-- ===========================================================================
-- 4. Manual assign / not-dealer / undo
-- ===========================================================================

create or replace function public.finance_dealer_assign_credit(
  p_line_id uuid,
  p_action text,
  p_customer_id uuid default null,
  p_remember_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_line public.finance_bank_statement_lines%rowtype;
  v_receipt public.finance_dealer_receipts%rowtype;
  v_action text;
  v_customer_id uuid;
  v_paying uuid;
  v_key text;
  v_line_text text;
  v_status text;
  v_forgotten_key text;
  v_receipt_paying uuid;
  v_key_customer uuid;
  v_key_customer_paying uuid;
  v_key_owner uuid;
  v_key_owner_paying uuid;
  v_previous_id uuid;
  v_previous_customer uuid;
  v_previous_paying uuid;
  v_previous_reason text;
  v_previous_key text;
  v_previous_found boolean := false;
  v_contradicts boolean := false;
  v_reason text;
  v_sibling_count integer := 0;
  v_cleared_siblings integer := 0;
  v_moved_count integer := 0;
  v_key_move_count integer := 0;
  v_matching_count integer := 0;
  v_auto_count integer := 0;
  v_other record;
begin
  if not public.finance_bank_can_edit(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtext('finance_dealer_receipts'));

  v_action := lower(btrim(coalesce(p_action, '')));
  if v_action not in ('assign', 'not_dealer', 'undo') then
    raise exception 'invalid_action' using errcode = '22023';
  end if;

  select *
  into v_line
  from public.finance_bank_statement_lines
  where id = p_line_id
  for update;

  if not found then
    raise exception 'line_not_found' using errcode = 'P0002';
  end if;

  if v_action in ('assign', 'not_dealer') and v_line.direction <> 'credit' then
    raise exception 'line_not_credit' using errcode = '22023';
  end if;

  if v_action = 'undo' then
    select *
    into v_receipt
    from public.finance_dealer_receipts
    where line_id = p_line_id
    for update;

    if not found then
      raise exception 'receipt_not_found' using errcode = 'P0002';
    end if;

    -- A remembered key is stored on the receipt. Undo must forget it and
    -- remove the sibling credits that the same key backfilled, otherwise a
    -- later import would repeat the wrong assignment.
    v_forgotten_key := null;
    if v_receipt.match_reason like 'saved:%' then
      v_forgotten_key := nullif(btrim(substr(v_receipt.match_reason, 7)), '');
    elsif v_receipt.match_reason like 'manual:saved:%' then
      v_forgotten_key := nullif(btrim(substr(v_receipt.match_reason, 14)), '');
    end if;

    update public.finance_dealer_receipts
    set status = 'void',
        match_reason = 'void',
        updated_at = now()
    where id = v_receipt.id
    returning * into v_receipt;

    if v_forgotten_key is not null and length(v_forgotten_key) >= 6 then
      -- Only forget the key while it still belongs to this receipt's dealer.
      -- Compare resolved paying IDs because a child may now sit under an NPP.
      v_receipt_paying := public.finance_dealer_paying_customer(v_receipt.customer_id);
      select k.customer_id, public.finance_dealer_paying_customer(k.customer_id)
      into v_key_customer, v_key_customer_paying
      from public.finance_dealer_payer_keys k
      where k.key_norm = v_forgotten_key;

      if not found then
        -- The key is already gone; clear any stale auto rows it left behind.
        delete from public.finance_dealer_receipts
        where source = 'bank'
          and auto is true
          and match_reason = 'saved:' || v_forgotten_key
          and public.finance_dealer_paying_customer(customer_id)
              is not distinct from v_receipt_paying
          and id <> v_receipt.id;
        get diagnostics v_sibling_count = row_count;
      elsif v_key_customer_paying is not distinct from v_receipt_paying then
        -- Remove the sibling rows created by this key instead of leaving them
        -- as void:key rows. A later confirmation with the same key must be
        -- able to pick those credits up again.
        delete from public.finance_dealer_receipts
        where source = 'bank'
          and auto is true
          and match_reason = 'saved:' || v_forgotten_key
          and public.finance_dealer_paying_customer(customer_id)
              is not distinct from v_receipt_paying
          and id <> v_receipt.id;
        get diagnostics v_sibling_count = row_count;

        delete from public.finance_dealer_payer_keys
        where key_norm = v_forgotten_key;
      end if;
    end if;

    return to_jsonb(v_receipt) || jsonb_build_object(
      'ok', true,
      'action', v_action,
      'auto_assigned', 0,
      'forgotten_key', v_forgotten_key,
      'voided_siblings', v_sibling_count
    );
  end if;

  -- Remember what the line currently points at before overwriting the row.
  select id, customer_id, match_reason
  into v_previous_id, v_previous_customer, v_previous_reason
  from public.finance_dealer_receipts
  where line_id = p_line_id
  for update;

  v_previous_found := found;
  v_previous_key := null;
  if v_previous_found then
    if v_previous_reason like 'saved:%' then
      v_previous_key := nullif(btrim(substr(v_previous_reason, 7)), '');
    elsif v_previous_reason like 'manual:saved:%' then
      v_previous_key := nullif(btrim(substr(v_previous_reason, 14)), '');
    end if;
  end if;
  v_previous_paying := public.finance_dealer_paying_customer(v_previous_customer);

  v_line_text := public.finance_bank_norm_text(
    coalesce(v_line.description, '') || ' ' || coalesce(v_line.counterparty, '')
  );
  v_key := nullif(public.finance_bank_norm_text(p_remember_key), '');

  if v_key is not null then
    if length(v_key) < 6 then
      raise exception 'remember_key_too_short' using errcode = '22023';
    end if;
    if not public.finance_dealer_key_is_distinctive(v_key) then
      raise exception 'remember_key_not_distinctive' using errcode = '22023';
    end if;
    if position(' ' || v_key || ' ' in ' ' || v_line_text || ' ') = 0 then
      raise exception 'remember_key_not_in_line' using errcode = '22023';
    end if;
  end if;

  if v_action = 'assign' then
    if p_customer_id is null then
      raise exception 'customer_required' using errcode = '22023';
    end if;

    select c.id into v_customer_id
    from public.mini_crm_customers c
    where c.id = p_customer_id;

    if not found then
      raise exception 'customer_not_found' using errcode = 'P0002';
    end if;

    v_paying := public.finance_dealer_paying_customer(p_customer_id);
    if v_paying is null
       or not exists (
         select 1
         from public.mini_crm_customers pc
         where pc.id = v_paying
           and pc.customer_group in ('banhmi_agency', 'b2b')
       ) then
      raise exception 'not_a_dealer' using errcode = '22023';
    end if;

    v_customer_id := v_paying;
    v_status := 'assigned';
  else
    v_customer_id := null;
    v_status := 'not_dealer';
  end if;

  -- A manual correction that contradicts the line's remembered key must not
  -- leave that key (or the receipts it backfilled) pointing at the old
  -- dealer. Removing the old auto rows lets a later confirmation pick them
  -- up again.
  -- Only a dealer/not-dealer change contradicts the line's stored key.
  -- Saving another key for the same dealer must not remove the old key or its
  -- receipts.
  v_contradicts := (v_previous_key is not null)
    and (v_customer_id is distinct from v_previous_paying);

  if v_contradicts then
    select k.customer_id, public.finance_dealer_paying_customer(k.customer_id)
    into v_key_customer, v_key_customer_paying
    from public.finance_dealer_payer_keys k
    where k.key_norm = v_previous_key;

    if not found then
      -- Key already gone: clear stale auto rows without touching a key that
      -- may belong to another dealer.
      delete from public.finance_dealer_receipts
      where source = 'bank'
        and auto is true
        and match_reason = 'saved:' || v_previous_key
        and public.finance_dealer_paying_customer(customer_id)
            is not distinct from v_previous_paying
        and id <> v_previous_id;
      get diagnostics v_cleared_siblings = row_count;
    elsif v_key_customer_paying is not distinct from v_previous_paying then
      delete from public.finance_dealer_receipts
      where source = 'bank'
        and auto is true
        and match_reason = 'saved:' || v_previous_key
        and public.finance_dealer_paying_customer(customer_id)
            is not distinct from v_previous_paying
        and id <> v_previous_id;
      get diagnostics v_cleared_siblings = row_count;

      delete from public.finance_dealer_payer_keys
      where key_norm = v_previous_key;
    end if;
  end if;

  -- When the same key is re-pointed, count the auto rows cleared above as
  -- moved; a different old key is merely corrected, not moved.
  if v_key is not null and v_previous_key is not distinct from v_key then
    v_moved_count := v_cleared_siblings;
  end if;

  if v_key is not null then
    v_reason := 'manual:saved:' || v_key;
  elsif v_previous_key is not null
        and v_customer_id is not distinct from v_previous_paying then
    -- Same dealer: keep the key association so a later undo can still find it.
    v_reason := 'manual:saved:' || v_previous_key;
  elsif v_action = 'assign' then
    v_reason := 'manual';
  else
    v_reason := 'manual:not_dealer';
  end if;

  insert into public.finance_dealer_receipts (
    source,
    line_id,
    customer_id,
    status,
    amount,
    received_date,
    match_reason,
    auto,
    created_by
  ) values (
    'bank',
    v_line.id,
    v_customer_id,
    v_status,
    v_line.amount,
    v_line.txn_date,
    v_reason,
    false,
    auth.uid()
  )
  on conflict (line_id) do update
  set source = 'bank',
      customer_id = excluded.customer_id,
      status = excluded.status,
      amount = excluded.amount,
      received_date = excluded.received_date,
      match_reason = excluded.match_reason,
      auto = false,
      updated_at = now()
  returning * into v_receipt;

  if v_key is not null then
    -- A key may already belong to another dealer even when this line never
    -- used it. Move its automatic bank receipts to the new owner before the
    -- key owner changes. Manual and void rows stay untouched.
    select k.customer_id, public.finance_dealer_paying_customer(k.customer_id)
    into v_key_owner, v_key_owner_paying
    from public.finance_dealer_payer_keys k
    where k.key_norm = v_key;

    if found and v_key_owner_paying is distinct from v_customer_id then
      delete from public.finance_dealer_receipts
      where source = 'bank'
        and auto is true
        and status <> 'void'
        and match_reason = 'saved:' || v_key
        and public.finance_dealer_paying_customer(customer_id)
            is not distinct from v_key_owner_paying
        and line_id <> p_line_id;
      get diagnostics v_key_move_count = row_count;
      v_moved_count := v_moved_count + v_key_move_count;
    end if;

    insert into public.finance_dealer_payer_keys (key_norm, customer_id, created_by)
    values (v_key, v_customer_id, auth.uid())
    on conflict (key_norm) do update
    set customer_id = excluded.customer_id,
        created_by = excluded.created_by;

    -- Count before backfilling so the caller can show how many credits the
    -- remembered content will touch. A line that also matches another saved
    -- key for a different dealer is left for a human, exactly like
    -- finance_dealer_auto_assign.
    select count(*)
    into v_matching_count
    from public.finance_bank_statement_lines l
    cross join lateral (
      select public.finance_bank_norm_text(
        coalesce(l.description, '') || ' ' || coalesce(l.counterparty, '')
      ) as text_norm
    ) n
    where l.direction = 'credit'
      and l.id <> p_line_id
      and not exists (
        select 1
        from public.finance_dealer_receipts r
        where r.line_id = l.id
      )
      and position(' ' || v_key || ' ' in ' ' || n.text_norm || ' ') > 0
      and not exists (
        select 1
        from public.finance_dealer_payer_keys k2
        where public.finance_dealer_paying_customer(k2.customer_id)
                is distinct from v_customer_id
          and (
            public.finance_dealer_paying_customer(k2.customer_id) is null
            or exists (
              select 1
              from public.mini_crm_customers kpc
              where kpc.id = public.finance_dealer_paying_customer(k2.customer_id)
                and kpc.customer_group in ('banhmi_agency', 'b2b')
            )
          )
          and public.finance_dealer_key_is_distinctive(k2.key_norm)
          and position(' ' || k2.key_norm || ' ' in ' ' || n.text_norm || ' ') > 0
      );

    for v_other in
      select l.id, l.amount, l.txn_date
      from public.finance_bank_statement_lines l
      cross join lateral (
        select public.finance_bank_norm_text(
          coalesce(l.description, '') || ' ' || coalesce(l.counterparty, '')
        ) as text_norm
      ) n
      where l.direction = 'credit'
        and l.id <> p_line_id
        and not exists (
          select 1
          from public.finance_dealer_receipts r
          where r.line_id = l.id
        )
        and position(' ' || v_key || ' ' in ' ' || n.text_norm || ' ') > 0
        and not exists (
          select 1
          from public.finance_dealer_payer_keys k2
          where public.finance_dealer_paying_customer(k2.customer_id)
                  is distinct from v_customer_id
            and (
              public.finance_dealer_paying_customer(k2.customer_id) is null
              or exists (
                select 1
                from public.mini_crm_customers kpc
                where kpc.id = public.finance_dealer_paying_customer(k2.customer_id)
                  and kpc.customer_group in ('banhmi_agency', 'b2b')
              )
            )
            and public.finance_dealer_key_is_distinctive(k2.key_norm)
            and position(' ' || k2.key_norm || ' ' in ' ' || n.text_norm || ' ') > 0
        )
      order by l.txn_date, l.line_no, l.id
    loop
      insert into public.finance_dealer_receipts (
        source,
        line_id,
        customer_id,
        status,
        amount,
        received_date,
        match_reason,
        auto,
        created_by
      ) values (
        'bank',
        v_other.id,
        v_customer_id,
        case when v_customer_id is null then 'not_dealer' else 'assigned' end,
        v_other.amount,
        v_other.txn_date,
        'saved:' || v_key,
        true,
        auth.uid()
      )
      on conflict (line_id) do nothing;

      v_auto_count := v_auto_count + 1;
    end loop;
  end if;

  return to_jsonb(v_receipt) || jsonb_build_object(
    'ok', true,
    'action', v_action,
    'auto_assigned', v_auto_count,
    'matching_lines', v_matching_count,
    'cleared_siblings', v_cleared_siblings,
    'moved_lines', v_moved_count
  );
end;
$$;

revoke all on function public.finance_dealer_assign_credit(uuid, text, uuid, text)
  from public, anon;
grant execute on function public.finance_dealer_assign_credit(uuid, text, uuid, text)
  to authenticated, service_role;

-- ===========================================================================
-- 5. Manual cash receipts
-- ===========================================================================

create or replace function public.finance_dealer_record_cash(
  p_customer_id uuid,
  p_date date,
  p_amount numeric,
  p_note text,
  p_idempotency_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_receipt public.finance_dealer_receipts%rowtype;
  v_key text;
  v_paying uuid;
  v_today date;
begin
  if not public.finance_bank_can_edit(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtext('finance_dealer_receipts'));

  v_key := nullif(btrim(coalesce(p_idempotency_key, '')), '');
  if v_key is null then
    raise exception 'idempotency_key_required' using errcode = '22023';
  end if;
  if length(v_key) > 200 then
    raise exception 'idempotency_key_too_long' using errcode = '22023';
  end if;

  -- Resolve the paying dealer before the idempotency check so a retry with a
  -- different dealer is rejected instead of silently returning another row.
  if p_customer_id is null then
    raise exception 'customer_required' using errcode = '22023';
  end if;

  select c.id into v_paying
  from public.mini_crm_customers c
  where c.id = p_customer_id;

  if not found then
    raise exception 'customer_not_found' using errcode = 'P0002';
  end if;

  v_paying := public.finance_dealer_paying_customer(p_customer_id);
  if v_paying is null
     or not exists (
       select 1
       from public.mini_crm_customers pc
       where pc.id = v_paying
         and pc.customer_group in ('banhmi_agency', 'b2b')
     ) then
    raise exception 'not_a_dealer' using errcode = '22023';
  end if;

  -- A retry with the same key returns the existing row only when it is the
  -- same still-active cash receipt. A voided row or a different dealer /
  -- amount / date is a conflict, so the UI must use a new key after a void or
  -- correction.
  select *
  into v_receipt
  from public.finance_dealer_receipts
  where idempotency_key = v_key;

  if found then
    if v_receipt.status <> 'assigned'
       or v_receipt.source <> 'cash'
       or v_receipt.customer_id is distinct from v_paying
       or v_receipt.amount is distinct from p_amount
       or v_receipt.received_date is distinct from p_date then
      raise exception 'idempotency_key_conflict' using errcode = '22023';
    end if;

    return to_jsonb(v_receipt) || jsonb_build_object('ok', true, 'duplicate', true);
  end if;

  v_today := (now() at time zone 'Asia/Ho_Chi_Minh')::date;

  if p_date is null then
    raise exception 'invalid_received_date' using errcode = '22023';
  end if;
  if p_date > v_today then
    raise exception 'received_date_in_future' using errcode = '22023';
  end if;

  if p_amount is null
     or p_amount <= 0
     or p_amount <> trunc(p_amount)
     or p_amount >= 10000000000000 then
    raise exception 'invalid_amount' using errcode = '22023';
  end if;

  insert into public.finance_dealer_receipts (
    source,
    line_id,
    customer_id,
    status,
    amount,
    received_date,
    match_reason,
    auto,
    note,
    idempotency_key,
    created_by
  ) values (
    'cash',
    null,
    v_paying,
    'assigned',
    p_amount,
    p_date,
    'cash',
    false,
    nullif(btrim(coalesce(p_note, '')), ''),
    v_key,
    auth.uid()
  )
  returning * into v_receipt;

  return to_jsonb(v_receipt) || jsonb_build_object('ok', true, 'duplicate', false);
end;
$$;

revoke all on function public.finance_dealer_record_cash(uuid, date, numeric, text, text)
  from public, anon;
grant execute on function public.finance_dealer_record_cash(uuid, date, numeric, text, text)
  to authenticated, service_role;

create or replace function public.finance_dealer_void_cash(p_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_receipt public.finance_dealer_receipts%rowtype;
  v_reason text;
begin
  if not public.finance_bank_can_edit(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtext('finance_dealer_receipts'));

  select *
  into v_receipt
  from public.finance_dealer_receipts
  where id = p_id
  for update;

  if not found then
    raise exception 'receipt_not_found' using errcode = 'P0002';
  end if;

  if v_receipt.source <> 'cash' then
    raise exception 'only_cash_receipts' using errcode = '22023';
  end if;

  if v_receipt.status = 'void' then
    raise exception 'receipt_already_void' using errcode = '22023';
  end if;

  v_reason := btrim(coalesce(p_reason, ''));
  if v_reason = '' then
    raise exception 'reason_required' using errcode = '22023';
  end if;

  update public.finance_dealer_receipts
  set status = 'void',
      match_reason = 'void:cash',
      note = concat_ws(E'\n', note, 'void: ' || v_reason),
      updated_at = now()
  where id = v_receipt.id
  returning * into v_receipt;

  return to_jsonb(v_receipt) || jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.finance_dealer_void_cash(uuid, text)
  from public, anon;
grant execute on function public.finance_dealer_void_cash(uuid, text)
  to authenticated, service_role;

-- ===========================================================================
-- 6. Opening balances
-- ===========================================================================

create or replace function public.finance_dealer_set_opening(
  p_customer_id uuid,
  p_start_date date,
  p_amount numeric,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_opening public.finance_dealer_openings%rowtype;
  v_paying uuid;
  v_amount numeric;
begin
  if not public.finance_bank_can_edit(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtext('finance_dealer_receipts'));

  if p_customer_id is null then
    raise exception 'customer_required' using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.mini_crm_customers c where c.id = p_customer_id
  ) then
    raise exception 'customer_not_found' using errcode = 'P0002';
  end if;

  v_paying := public.finance_dealer_paying_customer(p_customer_id);
  if v_paying is null
     or not exists (
       select 1
       from public.mini_crm_customers pc
       where pc.id = v_paying
         and pc.customer_group in ('banhmi_agency', 'b2b')
     ) then
    raise exception 'not_a_dealer' using errcode = '22023';
  end if;

  if p_start_date is null then
    raise exception 'invalid_start_date' using errcode = '22023';
  end if;

  v_amount := coalesce(p_amount, 0);
  if v_amount <> trunc(v_amount) or abs(v_amount) >= 10000000000000 then
    raise exception 'invalid_amount' using errcode = '22023';
  end if;

  -- Bank payments before the first uploaded statement can never be netted.
  -- Reject an opening that would count sales in that uncovered period.
  if p_start_date < (
    select min(l.txn_date)
    from public.finance_bank_statement_lines l
  ) then
    raise exception 'opening_before_statement' using errcode = '22023';
  end if;

  -- The stored total must be exactly what the operator entered. Child
  -- agencies roll into this paying dealer, so remove their opening rows
  -- before upserting the parent's row.
  delete from public.finance_dealer_openings o
  where o.customer_id <> v_paying
    and public.finance_dealer_paying_customer(o.customer_id) = v_paying;

  insert into public.finance_dealer_openings (
    customer_id,
    start_date,
    opening_balance_vnd,
    note,
    updated_by,
    updated_at
  ) values (
    v_paying,
    p_start_date,
    v_amount,
    nullif(btrim(coalesce(p_note, '')), ''),
    auth.uid(),
    now()
  )
  on conflict (customer_id) do update
  set start_date = excluded.start_date,
      opening_balance_vnd = excluded.opening_balance_vnd,
      note = excluded.note,
      updated_by = excluded.updated_by,
      updated_at = now()
  returning * into v_opening;

  return to_jsonb(v_opening) || jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.finance_dealer_set_opening(uuid, date, numeric, text)
  from public, anon;
grant execute on function public.finance_dealer_set_opening(uuid, date, numeric, text)
  to authenticated, service_role;

-- ===========================================================================
-- 7. Receivables read model
-- ===========================================================================
-- Statement cutoff: when statements exist, effective_as_of is the earlier of
-- p_as_of and the earliest per-account latest credit date. Revenue after that
-- cutoff is therefore never treated as unpaid.
--
-- Manual cash receipts up to p_as_of still appear in recent_receipts, but
-- balance netting uses effective_as_of for cash and bank receipts alike.
-- Cash dated after the statement cutoff is returned in cash_after_statement
-- (and its count) so Finance can see it without understating the balance.
--
-- unattributed_sales: approved revenue in the default window
-- (statement_from, else month start, through effective_as_of) that resolves to
-- no paying dealer but is in dealer scope. Dealer scope means an explicit
-- route/customer/parent id of a banhmi_agency/b2b customer, a matching
-- normalised name, or a dealer marker word in the name. Lines with no CRM
-- reference and no dealer marker cannot be classified and are not counted.
--
-- to_assign suggestions:
--   * 'name'   - the distinctive dealer-name stem (prefix such as "dai ly",
--                "dai ly cap 1", "npp" stripped) appears as whole words;
--   * 'amount' - a dealer whose total sales on one day in the seven days up to
--                the credit line equal the credit amount.
-- At most three suggestions per line.

create or replace function public.finance_dealer_receivables(p_as_of date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_statement_from date;
  v_statement_through date;
  v_statement_accounts jsonb;
  v_effective_as_of date;
  v_default_start date;
  v_scope_start date;
  v_candidate_from date;
  v_attr_from date;
  v_attr_through date;
  v_receivables jsonb;
  v_totals jsonb;
  v_unattributed numeric;
  v_to_assign jsonb;
  v_to_assign_total integer;
  v_to_assign_truncated boolean;
  v_recent jsonb;
  v_recent_total integer;
  v_recent_truncated boolean;
  v_cash_after_statement numeric;
  v_cash_after_count integer;
  v_dealers jsonb;
begin
  if not public.finance_can_view(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  if p_as_of is null then
    raise exception 'invalid_as_of' using errcode = '22023';
  end if;

  select min(l.txn_date)
  into v_statement_from
  from public.finance_bank_statement_lines l;

  -- Coverage comes from the uploaded statement period, not the last credit
  -- line, so a debit-only statement still advances an account that has ever
  -- received a credit. Accounts that have never received a credit (payroll,
  -- closed, or otherwise non-collection) are ignored. If any named collection
  -- account exists, unnamed statements are ignored; otherwise the overall
  -- latest period_to is used.
  with credit_accounts as (
    select distinct l.account_no
    from public.finance_bank_statement_lines l
    where l.direction = 'credit'
  ),
  statement_coverage as (
    select coalesce(s.account_no, '') as account_no,
           max(coalesce(s.period_to, lmax.max_date)) as through
    from public.finance_bank_statements s
    join credit_accounts ca on ca.account_no = coalesce(s.account_no, '')
    left join lateral (
      select max(l.txn_date) as max_date
      from public.finance_bank_statement_lines l
      where l.statement_id = s.id
    ) lmax on true
    where coalesce(s.period_to, lmax.max_date) is not null
    group by s.account_no
  ),
  named_exists as (
    select exists (
      select 1
      from statement_coverage c
      where nullif(btrim(c.account_no), '') is not null
    ) as has_named
  ),
  accounts as (
    select c.account_no, c.through
    from statement_coverage c
    cross join named_exists ne
    where ne.has_named
      and nullif(btrim(c.account_no), '') is not null
      -- An account not uploaded for 45 days behind the newest one (closed, or
      -- a one-off interest credit) must not freeze every dealer's balance.
      and c.through >= (select max(n.through) from statement_coverage n) - 45

    union all

    select '', max(c.through)
    from statement_coverage c
    cross join named_exists ne
    where not ne.has_named
    having max(c.through) is not null
  )
  select min(a.through),
         coalesce(
           jsonb_agg(
             jsonb_build_object(
               'account_no', coalesce(a.account_no, ''),
               'through', a.through
             )
             order by a.through, a.account_no
           ),
           '[]'::jsonb
         )
  into v_statement_through, v_statement_accounts
  from accounts a;

  -- Sales and cash both stop at the same account-aware cutoff. Cash after it
  -- is surfaced separately instead of reducing the balance without sales.
  v_effective_as_of := case
    when v_statement_through is not null then least(p_as_of, v_statement_through)
    else p_as_of
  end;

  v_default_start := coalesce(v_statement_from, date_trunc('month', p_as_of)::date);
  v_scope_start := least(
    v_default_start,
    coalesce(
      (select min(o.start_date) from public.finance_dealer_openings o),
      v_default_start
    )
  );

  -- Oldest of the 300 newest credit lines. Suggestions need the seven days
  -- before it; the single attribution pass below starts there.
  select min(c.txn_date)
  into v_candidate_from
  from (
    select l.txn_date
    from public.finance_bank_statement_lines l
    where l.direction = 'credit'
      and l.txn_date <= p_as_of
      and not exists (
        select 1
        from public.finance_dealer_receipts r
        where r.line_id = l.id
          and r.status <> 'void'
      )
    order by l.txn_date desc, l.line_no desc, l.id
    limit 300
  ) c;

  v_attr_from := least(
    v_scope_start,
    coalesce(v_candidate_from - 7, v_scope_start)
  );
  v_attr_through := p_as_of;

  select count(*)
  into v_to_assign_total
  from public.finance_bank_statement_lines l
  where l.direction = 'credit'
    and l.txn_date <= p_as_of
    and not exists (
      select 1
      from public.finance_dealer_receipts r
      where r.line_id = l.id
        and r.status <> 'void'
    );

  v_to_assign_truncated := v_to_assign_total > 300;

  -- One set-based attribution pass. Customer names are normalised once in
  -- customer_map; line_map then joins the route / customer / parent ids and
  -- the two name maps instead of calling a per-line plpgsql helper three
  -- times. attributed is reused for balances, suggestions and unattributed
  -- sales.
  with customer_map as materialized (
    select
      c.id,
      c.customer_group,
      c.is_active,
      coalesce(c.supplied_by_npp_customer_id, c.id) as paying_id,
      pc.customer_group as paying_group,
      pc.is_active as paying_active,
      pc.customer_name as paying_name,
      public.finance_bank_norm_text(c.customer_name) as name_norm
    from public.mini_crm_customers c
    join public.mini_crm_customers pc
      on pc.id = coalesce(c.supplied_by_npp_customer_id, c.id)
  ),
  dealer_customers as materialized (
    select *
    from customer_map
    where customer_group in ('banhmi_agency', 'b2b')
      and paying_group in ('banhmi_agency', 'b2b')
  ),
  name_map as materialized (
    select
      name_norm,
      count(distinct paying_id) as paying_count,
      (array_agg(distinct paying_id))[1] as paying_id
    from dealer_customers
    group by name_norm
  ),
  dealer_names as materialized (
    select distinct name_norm
    from dealer_customers
  ),
  line_base as (
    select
      l.id,
      l.revenue_date,
      public.finance_dealer_try_uuid(
        coalesce(
          nullif(btrim(l.raw_payload ->> 'route_customer_id'), ''),
          nullif(btrim(l.raw_payload ->> 'routeCustomerId'), ''),
          nullif(btrim(l.raw_payload ->> 'agency_customer_id'), '')
        )
      ) as route_id,
      l.customer_id,
      l.parent_customer_id,
      public.finance_bank_norm_text(
        coalesce(
          nullif(btrim(l.raw_payload ->> 'route_customer_name'), ''),
          nullif(btrim(l.raw_payload ->> 'routeCustomerName'), ''),
          nullif(btrim(l.raw_payload ->> 'agency_customer_name'), ''),
          nullif(btrim(l.raw_payload ->> 'route'), ''),
          ''
        )
      ) as route_name_norm,
      public.finance_bank_norm_text(coalesce(l.customer_name, '')) as customer_name_norm,
      coalesce(
        l.total_with_vat,
        round(
          coalesce(l.gross_revenue, 0)
          + coalesce(
              l.vat_amount,
              case
                when coalesce(l.raw_payload ->> 'amount_includes_vat', '') = 'true'
                  or coalesce(l.raw_payload ->> 'vat_handling', '') = 'no_extra_multiplier'
                then 0
                else round(coalesce(l.gross_revenue, 0) * coalesce(l.vat_rate, 0) / 100, 2)
              end
            ),
          2
        )
      ) as amount
    from public.revenue_ledger_lines l
    where l.approval_status = 'approved'
      and l.revenue_date between v_attr_from and v_attr_through
  ),
  line_map as (
    select
      b.id,
      b.revenue_date,
      b.amount,
      r.paying_id as route_paying,
      r.id as route_customer_id,
      cu.paying_id as customer_paying,
      cu.id as customer_customer_id,
      pa.paying_id as parent_paying,
      pa.id as parent_customer_id,
      nr.paying_id as route_name_paying,
      nc.paying_id as customer_name_paying,
      (
        r.id is not null
        or cu.id is not null
        or pa.id is not null
        or dr.name_norm is not null
        or dn.name_norm is not null
        or b.route_name_norm ~ '(^| )(dai ly|npp|cap 1|cap 2)( |$)'
        or b.customer_name_norm ~ '(^| )(dai ly|npp|cap 1|cap 2)( |$)'
      ) as dealer_scope
    from line_base b
    left join dealer_customers r on r.id = b.route_id
    left join dealer_customers cu on cu.id = b.customer_id
    left join dealer_customers pa on pa.id = b.parent_customer_id
    left join name_map nr
      on b.route_name_norm <> ''
     and nr.name_norm = b.route_name_norm
     and nr.paying_count = 1
    left join name_map nc
      on b.customer_name_norm <> ''
     and nc.name_norm = b.customer_name_norm
     and nc.paying_count = 1
    left join dealer_names dr
      on b.route_name_norm <> ''
     and dr.name_norm = b.route_name_norm
    left join dealer_names dn
      on b.customer_name_norm <> ''
     and dn.name_norm = b.customer_name_norm
  ),
  attributed as materialized (
    select
      m.id,
      m.revenue_date,
      m.amount,
      coalesce(
        m.route_paying,
        m.customer_paying,
        m.parent_paying,
        m.route_name_paying,
        m.customer_name_paying
      ) as customer_id,
      coalesce(
        m.route_customer_id,
        m.customer_customer_id,
        m.parent_customer_id
      ) as direct_customer_id,
      m.dealer_scope
    from line_map m
  ),
  sales_day as (
    select a.customer_id, a.revenue_date, sum(a.amount) as amount
    from attributed a
    where a.customer_id is not null
      and a.revenue_date between v_scope_start and v_effective_as_of
    group by a.customer_id, a.revenue_date
  ),
  opening_rows as materialized (
    select
      o.customer_id,
      cm.paying_id,
      o.start_date,
      o.opening_balance_vnd
    from public.finance_dealer_openings o
    join customer_map cm on cm.id = o.customer_id
  ),
  opening_map as materialized (
    -- Keep every opening's own customer/start available for the deduction
    -- below. The paying dealer's movements start at the earliest active
    -- opening; a later non-zero opening is presumed to include that
    -- customer's earlier debt, so those movements are removed again.
    select
      o.paying_id as customer_id,
      min(o.start_date) filter (
        where o.start_date <= v_effective_as_of
      ) as start_date,
      sum(o.opening_balance_vnd) filter (
        where o.start_date <= v_effective_as_of
      ) as opening_balance_vnd,
      min(o.start_date) filter (
        where o.start_date > v_effective_as_of
      ) as pending_start_date,
      sum(o.opening_balance_vnd) filter (
        where o.start_date > v_effective_as_of
      ) as pending_amount,
      bool_or(o.start_date > v_effective_as_of) as opening_pending
    from opening_rows o
    group by o.paying_id
  ),
  deducted_sales as materialized (
    select o.paying_id, sum(a.amount) as amount
    from opening_rows o
    join opening_map om on om.customer_id = o.paying_id
    join attributed a on a.direct_customer_id = o.customer_id
      and a.revenue_date >= om.start_date
      and a.revenue_date < o.start_date
    where o.start_date > om.start_date
      and o.start_date <= v_effective_as_of
      and o.opening_balance_vnd <> 0
    group by o.paying_id
  ),
  deducted_received as materialized (
    select o.paying_id, sum(r.amount) as amount
    from opening_rows o
    join opening_map om on om.customer_id = o.paying_id
    join public.finance_dealer_receipts r
      on r.customer_id = o.customer_id
     and r.status = 'assigned'
     and r.source in ('bank', 'cash')
     and r.received_date >= om.start_date
     and r.received_date < o.start_date
    where o.start_date > om.start_date
      and o.start_date <= v_effective_as_of
      and o.opening_balance_vnd <> 0
    group by o.paying_id
  ),
  dealer_ids as (
    select a.customer_id
    from attributed a
    where a.customer_id is not null
      and a.revenue_date between v_scope_start and v_effective_as_of
    union
    select cm.paying_id
    from public.finance_dealer_receipts r
    join customer_map cm on cm.id = r.customer_id
    where r.status = 'assigned'
      and r.source in ('bank', 'cash')
      and r.received_date <= v_effective_as_of
    union
    select o.customer_id
    from opening_map o
  ),
  base as (
    select
      d.customer_id,
      c.customer_name,
      (o.start_date is not null) as has_opening,
      coalesce(o.start_date, v_default_start) as eff_start,
      coalesce(o.opening_balance_vnd, 0) as opening,
      coalesce(o.opening_pending, false) as opening_pending,
      coalesce(o.pending_amount, 0) as opening_pending_amount,
      o.pending_start_date as opening_pending_start_date
    from dealer_ids d
    join public.mini_crm_customers c on c.id = d.customer_id
    left join opening_map o on o.customer_id = d.customer_id
    where c.customer_group in ('banhmi_agency', 'b2b')
  ),
  sales_scoped as (
    select b.customer_id, sum(s.amount) as sales
    from base b
    join sales_day s
      on s.customer_id = b.customer_id
     and s.revenue_date between b.eff_start and v_effective_as_of
    group by b.customer_id
  ),
  received_scoped as (
    select b.customer_id, sum(r.amount) as received,
           max(r.received_date) as last_received_date
    from base b
    join public.finance_dealer_receipts r
      on r.status = 'assigned'
     and r.source in ('bank', 'cash')
     and r.received_date between b.eff_start and v_effective_as_of
    join customer_map rcm
      on rcm.id = r.customer_id
     and rcm.paying_id = b.customer_id
    group by b.customer_id
  ),
  final_receivables as materialized (
    select
      b.customer_id,
      b.customer_name,
      b.eff_start,
      b.opening,
      b.has_opening,
      b.opening_pending,
      b.opening_pending_amount,
      b.opening_pending_start_date,
      coalesce(s.sales, 0) - coalesce(ds.amount, 0) as sales,
      coalesce(r.received, 0) - coalesce(dr.amount, 0) as received,
      b.opening
        + coalesce(s.sales, 0) - coalesce(ds.amount, 0)
        - coalesce(r.received, 0) + coalesce(dr.amount, 0) as balance,
      r.last_received_date
    from base b
    left join sales_scoped s on s.customer_id = b.customer_id
    left join received_scoped r on r.customer_id = b.customer_id
    left join deducted_sales ds on ds.paying_id = b.customer_id
    left join deducted_received dr on dr.paying_id = b.customer_id
    where b.has_opening
       or b.opening_pending
       or coalesce(s.sales, 0) <> 0
       or coalesce(r.received, 0) <> 0
  ),
  dealer_picker as materialized (
    -- A paying dealer's own name and its child agencies' names both point at
    -- the paying dealer. name_norm is already normalised in customer_map.
    select distinct
      dc.paying_id as id,
      dc.paying_name as customer_name,
      btrim(
        regexp_replace(
          dc.name_norm,
          '^(dai ly cap [0-9]+|dai ly cap|dai ly|npp|cap [0-9]+) ',
          ''
        )
      ) as stem
    from dealer_customers dc
    where dc.is_active is not false
      and dc.paying_active is not false
  ),
  candidate as materialized (
    select
      l.id,
      l.txn_date,
      l.line_no,
      l.amount,
      l.description,
      l.counterparty,
      l.reference,
      public.finance_bank_norm_text(
        coalesce(l.description, '') || ' ' || coalesce(l.counterparty, '')
      ) as text_norm
    from public.finance_bank_statement_lines l
    where l.direction = 'credit'
      and l.txn_date <= p_as_of
      and not exists (
        select 1
        from public.finance_dealer_receipts r
        where r.line_id = l.id
          and r.status <> 'void'
      )
    order by l.txn_date desc, l.line_no desc, l.id
    limit 300
  ),
  dealer_sales_day as materialized (
    select a.customer_id, a.revenue_date, sum(a.amount) as amount
    from attributed a
    where a.customer_id is not null
      and a.revenue_date between (select min(c.txn_date) - 7 from candidate c)
                             and (select max(c.txn_date) from candidate c)
    group by a.customer_id, a.revenue_date
  )
  select
    (
      select coalesce(
        jsonb_agg(
          jsonb_build_object(
            'customer_id', q.customer_id,
            'customer_name', q.customer_name,
            'start_date', q.eff_start,
            'opening_balance', q.opening,
            'sales', q.sales,
            'received', q.received,
            'balance', q.balance,
            'has_opening', q.has_opening,
            'opening_pending', q.opening_pending,
            'opening_pending_amount', q.opening_pending_amount,
            'opening_pending_start_date', q.opening_pending_start_date,
            'last_received_date', q.last_received_date
          )
          order by q.balance desc, q.customer_name, q.customer_id
        ),
        '[]'::jsonb
      )
      from final_receivables q
    ),
    (
      select jsonb_build_object(
        'dealer_count', count(*),
        'opening', coalesce(sum(q.opening), 0),
        'sales', coalesce(sum(q.sales), 0),
        'received', coalesce(sum(q.received), 0),
        'balance', coalesce(sum(q.balance), 0),
        'without_opening', count(*) filter (where not q.has_opening)
      )
      from final_receivables q
    ),
    (
      select coalesce(
        jsonb_agg(
          jsonb_build_object(
            'id', c.id,
            'line_id', c.id,
            'txn_date', c.txn_date,
            'amount', c.amount,
            'description', c.description,
            'counterparty', c.counterparty,
            'reference', c.reference,
            'suggestions', sug.suggestions
          )
          order by c.txn_date desc, c.line_no desc, c.id
        ),
        '[]'::jsonb
      )
      from candidate c
      left join lateral (
        select coalesce(
          jsonb_agg(
            jsonb_build_object(
              'customer_id', s.customer_id,
              'customer_name', s.customer_name,
              'reason', s.reason
            )
            order by s.sort_rank, s.customer_name
          ),
          '[]'::jsonb
        ) as suggestions
        from (
          select
            q.customer_id,
            min(q.customer_name) as customer_name,
            (array_agg(q.reason order by q.sort_rank))[1] as reason,
            min(q.sort_rank) as sort_rank
          from (
            select
              d.id as customer_id,
              d.customer_name,
              'name'::text as reason,
              0 as sort_rank
            from dealer_picker d
            where length(d.stem) >= 4
              and strpos(
                ' ' || c.text_norm || ' ',
                ' ' || d.stem || ' '
              ) > 0

            union all

            select
              sd.customer_id,
              mc.customer_name,
              'amount'::text as reason,
              1 as sort_rank
            from dealer_sales_day sd
            join public.mini_crm_customers mc on mc.id = sd.customer_id
            where abs(sd.amount - c.amount) <= 1
              and sd.revenue_date between c.txn_date - 7 and c.txn_date
              and mc.is_active is not false
              and mc.customer_group in ('banhmi_agency', 'b2b')
              and mc.supplied_by_npp_customer_id is null
          ) q
          group by q.customer_id
          order by min(q.sort_rank), min(q.customer_name)
          limit 3
        ) s
      ) sug on true
    ),
    (
      select coalesce(sum(a.amount), 0)
      from attributed a
      where a.revenue_date between v_default_start and v_effective_as_of
        and a.customer_id is null
        and a.dealer_scope
    )
  into v_receivables, v_totals, v_to_assign, v_unattributed;

  -- Cash after the statement cutoff is deliberately not netted against
  -- sales yet (the matching sales are not in the uploaded statement either).
  -- It stays visible in recent_receipts and is surfaced as a flag so Finance
  -- knows to upload the next statement.
  select coalesce(sum(r.amount), 0), count(*)
  into v_cash_after_statement, v_cash_after_count
  from public.finance_dealer_receipts r
  where r.status = 'assigned'
    and r.source = 'cash'
    and r.received_date > v_effective_as_of
    and r.received_date <= p_as_of;

  select count(*)
  into v_recent_total
  from public.finance_dealer_receipts r
  where r.received_date <= p_as_of;

  v_recent_truncated := v_recent_total > 200;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', r.id,
        'line_id', r.line_id,
        'customer_id', coalesce(rc.supplied_by_npp_customer_id, rc.id),
        'customer_name', c.customer_name,
        'source', r.source,
        'status', r.status,
        'amount', r.amount,
        'received_date', r.received_date,
        'match_reason', r.match_reason,
        'reason', r.match_reason,
        'auto', r.auto,
        'note', r.note,
        'created_at', r.created_at
      )
      order by r.received_date desc, r.created_at desc, r.id
    ),
    '[]'::jsonb
  )
  into v_recent
  from (
    select *
    from public.finance_dealer_receipts
    where received_date <= p_as_of
    order by received_date desc, created_at desc, id
    limit 200
  ) r
  left join public.mini_crm_customers rc on rc.id = r.customer_id
  left join public.mini_crm_customers c
    on c.id = coalesce(rc.supplied_by_npp_customer_id, rc.id);

  select coalesce(
    jsonb_agg(
      jsonb_build_object('id', c.id, 'name', c.customer_name)
      order by c.customer_name, c.id
    ),
    '[]'::jsonb
  )
  into v_dealers
  from public.mini_crm_customers c
  where c.is_active is not false
    and c.customer_group in ('banhmi_agency', 'b2b')
    and c.supplied_by_npp_customer_id is null;

  return jsonb_build_object(
    'as_of', p_as_of,
    'effective_as_of', v_effective_as_of,
    'statement_from', v_statement_from,
    'statement_through', v_statement_through,
    'statement_accounts', v_statement_accounts,
    'receivables', v_receivables,
    'totals', v_totals,
    'unattributed_sales', v_unattributed,
    'to_assign', v_to_assign,
    'to_assign_truncated', v_to_assign_truncated,
    'recent_receipts', v_recent,
    'recent_receipts_truncated', v_recent_truncated,
    'cash_after_statement', v_cash_after_statement,
    'cash_after_statement_count', v_cash_after_count,
    'dealers', v_dealers
  );
end;
$$;

revoke all on function public.finance_dealer_receivables(date)
  from public, anon;
grant execute on function public.finance_dealer_receivables(date)
  to authenticated, service_role;
