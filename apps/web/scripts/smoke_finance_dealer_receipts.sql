-- ============================================================================
-- Rollback-only smoke test for the finance dealer receipts migration.
--
-- Apply nothing here: this script assumes
-- 20261211090000_finance_dealer_receipts.sql was applied earlier in the same
-- transaction. It builds rollback-only fixtures from real dealers, exercises
-- the RPCs and always rolls back.
--
-- Run from apps/web with an explicit outer transaction. This is important:
-- the migration has no begin of its own, so a plain cat would autocommit the
-- tables/functions before this script's begin and a failed smoke would leave
-- the migration applied:
--   (echo 'begin;'; \
--    cat supabase/migrations/20261211090000_finance_dealer_receipts.sql \
--        scripts/smoke_finance_dealer_receipts.sql) \
--     | psql -v ON_ERROR_STOP=1 "$DATABASE_URL"
-- The nested begin below is a no-op warning inside the wrapper and keeps this
-- file rollback-only when run on its own against an already-migrated database.
-- ============================================================================
begin;

-- service_role context: the private editor helper accepts this automation role.
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config(
  'request.jwt.claims',
  json_build_object('role', 'service_role')::text,
  true
);
set local role service_role;

do $$
declare
  v_dealer1 record;
  v_dealer2 record;
  v_child record;
  v_contact record;
  v_phone_digits text;
  v_phone_suffix text;
  v_synthetic_phone text;
  v_meta jsonb;
  v_lines jsonb;
  v_result jsonb;
  v_recon jsonb;
  v_recon2 jsonb;
  v_stmt_from date;
  v_stmt_through date;
  v_effective date;
  v_line_phone uuid;
  v_line_name uuid;
  v_line_a uuid;
  v_line_b uuid;
  v_line_debit uuid;
  v_receipt_phone public.finance_dealer_receipts%rowtype;
  v_receipt_b public.finance_dealer_receipts%rowtype;
  v_cash jsonb;
  v_cash2 jsonb;
  v_cash_void jsonb;
  v_open jsonb;
  v_name_row jsonb;
  v_dealer1_before jsonb;
  v_dealer1_after jsonb;
  v_dealer1_cash_row jsonb;
  v_balance_row jsonb;
  v_before_balance numeric;
  v_after_balance numeric;
  v_old_start date;
  v_old_opening numeric;
  v_pending_start date;
  v_merge_row jsonb;
  v_zero_row jsonb;
  v_count bigint;
  v_status text;
  v_rls boolean;
  v_blocked boolean;
  v_statement_date date;
  v_line_key_bad uuid;
  v_line_c uuid;
  v_line_generic uuid;
  v_line_real uuid;
  v_line_move_home uuid;
  v_line_move_auto uuid;
  v_line_move_fresh uuid;
  v_line_after_cutoff uuid;
  v_line_reparent_a uuid;
  v_line_reparent_b uuid;
  v_line_memo uuid;
  v_line_nondealer uuid;
  v_numeric_key text;
  v_non_dealer record;
  v_reparent_child record;
  v_merge_child record;
  v_zero_dealer record;
  v_zero_child record;
  v_first_statement date;
  v_preview_count integer;
  v_assign_count integer;
  v_moved_count integer;
  v_msg text;
  v_before_cash_balance numeric;
  v_after_cash_balance numeric;
  v_before_cash_after numeric;
  v_after_cash_after numeric;
  v_key text := 'smoke payer key alpha';
  v_key_move text := 'smoke move key omega';
  v_key_alt text := 'smoke alt key beta';
  v_key_reparent text := 'smoke reparent key zeta';
  v_key_nondealer text := 'smoke nondealer key eta';
  v_cash_key text := 'smoke-cash-key-alpha';
  v_void_key text := 'smoke-cash-key-beta';
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
begin
  -- Anchor the synthetic account to the earliest real named statement
  -- period_to (or yesterday when none is earlier). The synthetic account then
  -- sets the multi-account cutoff without touching production rows.
  with named_accounts as (
    select s.account_no, max(s.period_to) as through
    from public.finance_bank_statements s
    where nullif(btrim(s.account_no), '') is not null
      and s.period_to is not null
    group by s.account_no
  )
  select min(a.through) into v_statement_date
  from named_accounts a;

  if v_statement_date is null or v_statement_date >= v_today then
    v_statement_date := v_today - 1;
  end if;

  -- Isolate the smoke from production remembered keys so name/phone
  -- expectations are deterministic. The delete is rolled back.
  delete from public.finance_dealer_payer_keys;

  -- -----------------------------------------------------------------------
  -- Real dealers. The first two active direct paying dealers are enough; a
  -- longer name is chosen for the name-suggestion assertion.
  -- -----------------------------------------------------------------------
  select c.id, c.customer_name
  into v_dealer1
  from public.mini_crm_customers c
  where c.is_active is not false
    and c.customer_group in ('banhmi_agency', 'b2b')
    and c.supplied_by_npp_customer_id is null
  order by length(c.customer_name) desc, c.customer_name, c.id
  limit 1;

  if not found then
    raise exception 'SMOKE_RESULT FAIL no_real_paying_dealer';
  end if;

  select ch.id, ch.customer_name
  into v_child
  from public.mini_crm_customers ch
  where ch.supplied_by_npp_customer_id = v_dealer1.id
    and ch.customer_group in ('banhmi_agency', 'b2b')
    and ch.is_active is not false
  order by length(ch.customer_name) desc, ch.customer_name, ch.id
  limit 1;

  if not found then
    insert into public.mini_crm_customers (
      customer_name,
      customer_group,
      product_group,
      is_active,
      is_npp,
      is_tier1,
      supplied_by_npp_customer_id,
      npp_management_fee_vnd
    ) values (
      'SMOKE Child Agency ' || to_char(clock_timestamp(), 'HH24MISSMS'),
      'banhmi_agency',
      'banhmi',
      true,
      false,
      false,
      v_dealer1.id,
      0
    )
    returning id, customer_name into v_child;
  end if;

  -- Normalise the dealer and its child agencies' opening window to zero
  -- before the cash test so unrelated production openings cannot change the
  -- expected 5,000,000 delta.
  delete from public.finance_dealer_openings o
  using public.mini_crm_customers c
  where o.customer_id = c.id
    and coalesce(c.supplied_by_npp_customer_id, c.id) = v_dealer1.id;

  select c.id, c.customer_name
  into v_dealer2
  from public.mini_crm_customers c
  where c.is_active is not false
    and c.customer_group in ('banhmi_agency', 'b2b')
    and c.supplied_by_npp_customer_id is null
    and c.id <> v_dealer1.id
    and c.customer_name <> v_dealer1.customer_name
    and c.customer_name !~ '[0-9]'
    and length(btrim(c.customer_name)) >= 12
    and length(btrim(regexp_replace(
      regexp_replace(
        translate(
          lower(c.customer_name),
          'àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ',
          'aaaaaaaaaaaaaaaaadeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyy'
        ),
        '[^a-z0-9]+',
        ' ',
        'g'
      ),
      '^(dai ly cap [0-9]+|dai ly cap|dai ly|npp|cap [0-9]+) ',
      ''
    ))) >= 4
  order by length(c.customer_name) desc, c.customer_name, c.id
  limit 1;

  if not found then
    raise exception 'SMOKE_RESULT FAIL no_second_distinctive_dealer';
  end if;

  insert into public.mini_crm_customers (
    customer_name, customer_group, product_group, is_active, is_npp,
    is_tier1, supplied_by_npp_customer_id, npp_management_fee_vnd
  ) values (
    'SMOKE Merge Child ' || to_char(clock_timestamp(), 'HH24MISSMS'),
    'banhmi_agency', 'banhmi', true, false, false, v_dealer2.id, 0
  )
  returning id, customer_name into v_merge_child;

  insert into public.mini_crm_customers (
    customer_name, customer_group, product_group, is_active, is_npp,
    is_tier1, supplied_by_npp_customer_id, npp_management_fee_vnd
  ) values (
    'SMOKE Reparent Child ' || to_char(clock_timestamp(), 'HH24MISSMS'),
    'banhmi_agency', 'banhmi', true, false, false, null, 0
  )
  returning id, customer_name into v_reparent_child;

  insert into public.mini_crm_customers (
    customer_name, customer_group, product_group, is_active, is_npp,
    is_tier1, supplied_by_npp_customer_id, npp_management_fee_vnd
  ) values (
    'SMOKE Zero NPP ' || to_char(clock_timestamp(), 'HH24MISSMS'),
    'banhmi_agency', 'banhmi', true, false, false, null, 0
  )
  returning id, customer_name into v_zero_dealer;

  insert into public.mini_crm_customers (
    customer_name, customer_group, product_group, is_active, is_npp,
    is_tier1, supplied_by_npp_customer_id, npp_management_fee_vnd
  ) values (
    'SMOKE Zero Child ' || to_char(clock_timestamp(), 'HH24MISSMS'),
    'banhmi_agency', 'banhmi', true, false, false, v_zero_dealer.id, 0
  )
  returning id, customer_name into v_zero_child;

  select c.id into v_non_dealer
  from public.mini_crm_customers c
  where c.is_active is not false
    and c.customer_group not in ('banhmi_agency', 'b2b')
  order by c.id
  limit 1;

  if not found then
    raise exception 'SMOKE_RESULT FAIL no_non_dealer_customer';
  end if;

  -- A real active, non-test contact is preferred. When the fixture database
  -- has none, create a rollback-only contact for the real dealer1.
  select dcc.phone_normalized, dcc.customer_id
  into v_contact
  from public.dealer_customer_contacts dcc
  join public.mini_crm_customers c on c.id = dcc.customer_id
  join public.mini_crm_customers p
    on p.id = coalesce(c.supplied_by_npp_customer_id, c.id)
  where dcc.is_active is true
    and coalesce(dcc.is_test, false) = false
    and c.customer_group in ('banhmi_agency', 'b2b')
    and p.customer_group in ('banhmi_agency', 'b2b')
    and dcc.phone_normalized ~ '^[0-9]{9,}$'
  order by dcc.id
  limit 1;

  if not found then
    v_synthetic_phone :=
      '849' || lpad(
        ((extract(epoch from clock_timestamp())::bigint * 7919) % 100000000)::text,
        8,
        '0'
      );

    insert into public.dealer_customer_contacts (
      customer_id,
      contact_name,
      phone_raw,
      phone_normalized,
      is_primary,
      is_active
    ) values (
      v_dealer1.id,
      'SMOKE dealer receipt',
      v_synthetic_phone,
      v_synthetic_phone,
      false,
      true
    )
    returning phone_normalized, customer_id into v_contact;
  end if;

  v_phone_digits := regexp_replace(v_contact.phone_normalized, '[^0-9]', '', 'g');
  v_phone_suffix := right(v_phone_digits, 9);

  -- -----------------------------------------------------------------------
  -- Synthetic bank statement: fifteen credits and one debit. Credits never run
  -- the bank auto-matcher; the debit may match a real payment but its
  -- direction stays debit, which is all the assignment guard needs.
  -- -----------------------------------------------------------------------
  v_meta := jsonb_build_object(
    'file_name', 'smoke_finance_dealer_receipts.csv',
    'file_sha256', repeat('d', 64),
    'account_no', 'SMOKE-DEALER',
    'bank_hint', 'smoke',
    'period_from', v_statement_date,
    'period_to', v_statement_date + 1,
    'opening_balance', 0,
    'closing_balance', 0
  );

  v_lines := jsonb_build_array(
    jsonb_build_object(
      'lineNo', 1,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 111111,
      'description', 'SMOKE thu tien ' || v_phone_suffix,
      'reference', 'SMOKE-DEALER-1',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|1|credit|111111'
    ),
    jsonb_build_object(
      'lineNo', 2,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 222222,
      'description', 'SMOKE thu tien ' || v_dealer2.customer_name,
      'reference', 'SMOKE-DEALER-2',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|2|credit|222222'
    ),
    jsonb_build_object(
      'lineNo', 3,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 333333,
      'description', 'SMOKE ' || v_key || ' lan 1',
      'reference', 'SMOKE-DEALER-3',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|3|credit|333333'
    ),
    jsonb_build_object(
      'lineNo', 4,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 444444,
      'description', 'SMOKE ' || v_key || ' lan 2',
      'reference', 'SMOKE-DEALER-4',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|4|credit|444444'
    ),
    jsonb_build_object(
      'lineNo', 5,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'debit',
      'amount', 555555,
      'description', 'SMOKE chi tien',
      'reference', 'SMOKE-DEALER-5',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|5|debit|555555'
    ),
    jsonb_build_object(
      'lineNo', 6,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 666666,
      'description', 'SMOKE ' || replace(v_key, ' ', ''),
      'reference', 'SMOKE-DEALER-6',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|6|credit|666666'
    ),
    jsonb_build_object(
      'lineNo', 7,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 777777,
      'description', 'SMOKE ' || v_key || ' lan 3',
      'reference', 'SMOKE-DEALER-7',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|7|credit|777777'
    ),
    jsonb_build_object(
      'lineNo', 8,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 111112,
      'description', 'Công ty TNHH',
      'reference', 'SMOKE-DEALER-8',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|8|credit|111112'
    ),
    jsonb_build_object(
      'lineNo', 9,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 222223,
      'description', 'Trần Trung Dương',
      'reference', 'SMOKE-DEALER-9',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|9|credit|222223'
    ),
    jsonb_build_object(
      'lineNo', 10,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 333334,
      'description', 'SMOKE ' || v_key_move || ' ' || v_key_alt || ' home',
      'reference', 'SMOKE-DEALER-10',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|10|credit|333334'
    ),
    jsonb_build_object(
      'lineNo', 11,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 333335,
      'description', 'SMOKE ' || v_key_move || ' auto',
      'reference', 'SMOKE-DEALER-11',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|11|credit|333335'
    ),
    jsonb_build_object(
      'lineNo', 12,
      'txnDate', to_char(v_statement_date + 1, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 999999,
      'description', 'SMOKE credit after cutoff',
      'reference', 'SMOKE-DEALER-12',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|12|credit|999999'
    ),
    jsonb_build_object(
      'lineNo', 13,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 555556,
      'description', 'SMOKE ' || v_key_reparent || ' one',
      'reference', 'SMOKE-DEALER-13',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|13|credit|555556'
    ),
    jsonb_build_object(
      'lineNo', 14,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 555557,
      'description', 'SMOKE ' || v_key_reparent || ' two',
      'reference', 'SMOKE-DEALER-14',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|14|credit|555557'
    ),
    jsonb_build_object(
      'lineNo', 15,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 111113,
      'description', 'SMOKE thanh toan don hang 20261210 1000000 19001234567',
      'reference', 'SMOKE-DEALER-15',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|15|credit|111113'
    ),
    jsonb_build_object(
      'lineNo', 16,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 111114,
      'description', 'SMOKE ' || v_key_nondealer,
      'reference', 'SMOKE-DEALER-16',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER|16|credit|111114'
    )
  );

  v_result := public.finance_bank_import_statement(v_meta, v_lines);

  if (v_result ->> 'inserted')::integer <> 16 then
    raise exception 'SMOKE_RESULT FAIL import_inserted_%', (v_result ->> 'inserted');
  end if;

  select id into v_line_phone
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|1|credit|111111';
  select id into v_line_name
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|2|credit|222222';
  select id into v_line_a
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|3|credit|333333';
  select id into v_line_b
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|4|credit|444444';
  select id into v_line_debit
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|5|debit|555555';
  select id into v_line_key_bad
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|6|credit|666666';
  select id into v_line_c
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|7|credit|777777';
  select id into v_line_generic
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|8|credit|111112';
  select id into v_line_real
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|9|credit|222223';
  select id into v_line_move_home
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|10|credit|333334';
  select id into v_line_move_auto
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|11|credit|333335';
  select id into v_line_after_cutoff
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|12|credit|999999';
  select id into v_line_reparent_a
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|13|credit|555556';
  select id into v_line_reparent_b
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|14|credit|555557';
  select id into v_line_memo
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|15|credit|111113';
  select id into v_line_nondealer
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER'
    and fingerprint = 'SMOKE-DEALER|16|credit|111114';

  if v_line_phone is null or v_line_name is null or v_line_a is null
     or v_line_b is null or v_line_debit is null or v_line_key_bad is null
     or v_line_c is null or v_line_generic is null or v_line_real is null
     or v_line_move_home is null or v_line_move_auto is null
     or v_line_after_cutoff is null or v_line_reparent_a is null
     or v_line_reparent_b is null or v_line_memo is null
     or v_line_nondealer is null then
    raise exception 'SMOKE_RESULT FAIL synthetic_lines_missing';
  end if;

  select min(txn_date) into v_first_statement
  from public.finance_bank_statement_lines;

  -- An opening before the first uploaded statement would count un-netable
  -- sales and must be rejected.
  v_blocked := false;
  begin
    perform public.finance_dealer_set_opening(
      v_dealer1.id, v_first_statement - 1, 0, 'SMOKE too early opening'
    );
  exception when others then
    get stacked diagnostics v_msg = message_text;
    if v_msg <> 'opening_before_statement' then
      raise;
    end if;
    v_blocked := true;
  end;
  if not v_blocked then
    raise exception 'SMOKE_RESULT FAIL opening_before_statement_allowed';
  end if;

  -- Second bank account and the debit-only account feed the account-aware
  -- cutoff through their statement period_to.
  v_meta := jsonb_build_object(
    'file_name', 'smoke_finance_dealer_receipts_second.csv',
    'file_sha256', repeat('e', 64),
    'account_no', 'SMOKE-DEALER-2',
    'bank_hint', 'smoke',
    'period_from', v_statement_date,
    'period_to', v_statement_date,
    'opening_balance', 0,
    'closing_balance', 0
  );

  v_lines := jsonb_build_array(
    jsonb_build_object(
      'lineNo', 1,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 333336,
      'description', 'SMOKE fresh account line',
      'reference', 'SMOKE-DEALER-2-1',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER-2|1|credit|333336'
    )
  );

  v_result := public.finance_bank_import_statement(v_meta, v_lines);

  if (v_result ->> 'inserted')::integer <> 1 then
    raise exception 'SMOKE_RESULT FAIL second_import_inserted_%', (v_result ->> 'inserted');
  end if;

  select id into v_line_move_fresh
  from public.finance_bank_statement_lines
  where account_no = 'SMOKE-DEALER-2'
    and fingerprint = 'SMOKE-DEALER-2|1|credit|333336';

  if v_line_move_fresh is null then
    raise exception 'SMOKE_RESULT FAIL second_account_line_missing';
  end if;

  -- Third account has a historical credit and a current debit-only
  -- statement. Its period_to must still count towards the cutoff.
  v_meta := jsonb_build_object(
    'file_name', 'smoke_finance_dealer_receipts_debit_only.csv',
    'file_sha256', repeat('f', 64),
    'account_no', 'SMOKE-DEALER-3',
    'bank_hint', 'smoke',
    'period_from', v_statement_date - 30,
    'period_to', v_statement_date,
    'opening_balance', 0,
    'closing_balance', 0
  );

  v_lines := jsonb_build_array(
    jsonb_build_object(
      'lineNo', 1,
      'txnDate', to_char(v_statement_date, 'YYYY-MM-DD'),
      'direction', 'debit',
      'amount', 444445,
      'description', 'SMOKE debit-only account',
      'reference', 'SMOKE-DEALER-3-1',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER-3|1|debit|444445'
    ),
    jsonb_build_object(
      'lineNo', 2,
      'txnDate', to_char(v_statement_date - 30, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 444443,
      'description', 'SMOKE historical credit on debit-only account',
      'reference', 'SMOKE-DEALER-3-2',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-DEALER-3|2|credit|444443'
    )
  );

  v_result := public.finance_bank_import_statement(v_meta, v_lines);

  if (v_result ->> 'inserted')::integer <> 2 then
    raise exception 'SMOKE_RESULT FAIL debit_only_import_inserted_%',
      (v_result ->> 'inserted');
  end if;

  -- A no-credit numeric account represents a payroll/closed/own account.
  -- It registers for the own-account key guard but must not move the
  -- collection cutoff.
  v_meta := jsonb_build_object(
    'file_name', 'smoke_finance_dealer_receipts_own_account.csv',
    'file_sha256', repeat('a', 64),
    'account_no', '19001234567',
    'bank_hint', 'smoke',
    'period_from', v_statement_date - 5,
    'period_to', v_statement_date - 5,
    'opening_balance', 0,
    'closing_balance', 0
  );

  v_lines := jsonb_build_array(
    jsonb_build_object(
      'lineNo', 1,
      'txnDate', to_char(v_statement_date - 5, 'YYYY-MM-DD'),
      'direction', 'debit',
      'amount', 444446,
      'description', 'SMOKE own account debit',
      'reference', 'SMOKE-OWN-1',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-OWN|1|debit|444446'
    )
  );

  v_result := public.finance_bank_import_statement(v_meta, v_lines);

  if (v_result ->> 'inserted')::integer <> 1 then
    raise exception 'SMOKE_RESULT FAIL own_account_import_inserted_%',
      (v_result ->> 'inserted');
  end if;

  delete from public.finance_dealer_openings o
  using public.mini_crm_customers c
  where o.customer_id = c.id
    and coalesce(c.supplied_by_npp_customer_id, c.id) = v_dealer1.id;

  perform public.finance_dealer_set_opening(
    v_dealer1.id, v_statement_date, 0, 'SMOKE opening window'
  );

  insert into public.finance_dealer_payer_keys (key_norm, customer_id, created_by)
  values (v_key_nondealer, v_non_dealer.id, null)
  on conflict (key_norm) do update
  set customer_id = excluded.customer_id;

  -- Two openings with different starts merge into one paying dealer. Movements
  -- start at the earliest date; a later non-zero opening's customer movements
  -- before its start are deducted because that opening already covers them.
  delete from public.finance_dealer_openings o
  using public.mini_crm_customers c
  where o.customer_id = c.id
    and coalesce(c.supplied_by_npp_customer_id, c.id) = v_dealer2.id;

  insert into public.finance_dealer_openings (
    customer_id, start_date, opening_balance_vnd, note, updated_by, updated_at
  ) values
    (v_dealer2.id, v_statement_date - 10, 0, 'SMOKE merge parent', auth.uid(), now()),
    (v_merge_child.id, v_statement_date, 10000000, 'SMOKE merge child', auth.uid(), now()),
    (v_zero_dealer.id, v_statement_date - 10, 0, 'SMOKE zero parent', auth.uid(), now()),
    (v_zero_child.id, v_statement_date, 0, 'SMOKE zero child', auth.uid(), now());

  -- -----------------------------------------------------------------------
  -- Automatic assignment: phone only. The dealer name is a suggestion.
  -- -----------------------------------------------------------------------
  v_result := public.finance_dealer_auto_assign(v_statement_date, v_today);
  if (v_result ->> 'ok')::boolean is not true then
    raise exception 'SMOKE_RESULT FAIL auto_assign_not_ok';
  end if;

  select * into v_receipt_phone
  from public.finance_dealer_receipts
  where line_id = v_line_phone;

  if not found
     or v_receipt_phone.status <> 'assigned'
     or v_receipt_phone.auto is not true
     or v_receipt_phone.match_reason <> 'phone' then
    raise exception 'SMOKE_RESULT FAIL phone_line_not_auto_assigned';
  end if;

  if v_receipt_phone.customer_id <> coalesce(
       (select c.supplied_by_npp_customer_id
        from public.mini_crm_customers c
        where c.id = v_contact.customer_id),
       v_contact.customer_id
     ) then
    raise exception 'SMOKE_RESULT FAIL phone_line_wrong_dealer';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_name;
  if v_count <> 0 then
    raise exception 'SMOKE_RESULT FAIL name_line_auto_assigned';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_nondealer;
  if v_count <> 0 then
    raise exception 'SMOKE_RESULT FAIL non_dealer_key_auto_assigned';
  end if;

  v_recon := public.finance_dealer_receivables(v_today);

  v_stmt_from := (v_recon ->> 'statement_from')::date;
  v_stmt_through := (v_recon ->> 'statement_through')::date;
  v_effective := (v_recon ->> 'effective_as_of')::date;

  if v_stmt_from is null or v_stmt_through is null then
    raise exception 'SMOKE_RESULT FAIL statement_dates_missing';
  end if;
  if v_effective <> least(v_today, v_stmt_through) then
    raise exception 'SMOKE_RESULT FAIL effective_as_of_not_capped_%', v_effective;
  end if;

  -- Three statement accounts: the debit-only account must contribute its
  -- period_to, and the earliest coverage wins.
  if v_stmt_through <> v_statement_date then
    raise exception 'SMOKE_RESULT FAIL multi_account_cutoff_%', v_stmt_through;
  end if;
  if v_effective <> v_stmt_through then
    raise exception 'SMOKE_RESULT FAIL multi_account_effective_%', v_effective;
  end if;
  if not exists (
    select 1
    from jsonb_array_elements(v_recon -> 'statement_accounts') as a(elem)
    where a.elem ->> 'account_no' = 'SMOKE-DEALER'
      and (a.elem ->> 'through')::date = v_statement_date + 1
  ) then
    raise exception 'SMOKE_RESULT FAIL statement_accounts_missing_first';
  end if;
  if not exists (
    select 1
    from jsonb_array_elements(v_recon -> 'statement_accounts') as a(elem)
    where a.elem ->> 'account_no' = 'SMOKE-DEALER-2'
      and (a.elem ->> 'through')::date = v_statement_date
  ) then
    raise exception 'SMOKE_RESULT FAIL statement_accounts_missing_second';
  end if;
  if not exists (
    select 1
    from jsonb_array_elements(v_recon -> 'statement_accounts') as a(elem)
    where a.elem ->> 'account_no' = 'SMOKE-DEALER-3'
      and (a.elem ->> 'through')::date = v_statement_date
  ) then
    raise exception 'SMOKE_RESULT FAIL statement_accounts_missing_debit_only';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(v_recon -> 'statement_accounts') as a(elem)
    where a.elem ->> 'account_no' = '19001234567'
  ) then
    raise exception 'SMOKE_RESULT FAIL no_credit_account_froze_cutoff';
  end if;

  if not exists (
    select 1
    from jsonb_array_elements(v_recon -> 'to_assign') as t(elem)
    where (t.elem ->> 'line_id')::uuid = v_line_after_cutoff
  ) then
    raise exception 'SMOKE_RESULT FAIL after_cutoff_credit_missing_from_to_assign';
  end if;
  if not exists (
    select 1
    from jsonb_array_elements(v_recon -> 'to_assign') as t(elem)
    where (t.elem ->> 'line_id')::uuid = v_line_nondealer
  ) then
    raise exception 'SMOKE_RESULT FAIL non_dealer_key_line_not_in_to_assign';
  end if;

  select elem into v_merge_row
  from jsonb_array_elements(v_recon -> 'receivables') as t(elem)
  where (t.elem ->> 'customer_id')::uuid = v_dealer2.id;

  if v_merge_row is null
     or (v_merge_row ->> 'start_date')::date <> v_statement_date - 10
     or (v_merge_row ->> 'opening_balance')::numeric <> 10000000 then
    raise exception 'SMOKE_RESULT FAIL merged_opening_start_or_amount';
  end if;

  select elem into v_zero_row
  from jsonb_array_elements(v_recon -> 'receivables') as t(elem)
  where (t.elem ->> 'customer_id')::uuid = v_zero_dealer.id;

  if v_zero_row is null
     or (v_zero_row ->> 'start_date')::date <> v_statement_date - 10
     or (v_zero_row ->> 'opening_balance')::numeric <> 0 then
    raise exception 'SMOKE_RESULT FAIL zero_opening_start_not_earliest';
  end if;

  -- A debit-only account whose statement ends earlier must pull the cutoff
  -- back even though it has no credit line.
  update public.finance_bank_statements
  set period_to = v_statement_date - 1
  where account_no = 'SMOKE-DEALER-3';
  update public.finance_bank_statement_lines
  set txn_date = v_statement_date - 1
  where account_no = 'SMOKE-DEALER-3'
    and direction = 'debit';

  v_recon2 := public.finance_dealer_receivables(v_today);
  if (v_recon2 ->> 'statement_through')::date <> v_statement_date - 1 then
    raise exception 'SMOKE_RESULT FAIL debit_only_cutoff_%',
      v_recon2 ->> 'statement_through';
  end if;

  update public.finance_bank_statements
  set period_to = v_statement_date
  where account_no = 'SMOKE-DEALER-3';
  update public.finance_bank_statement_lines
  set txn_date = v_statement_date
  where account_no = 'SMOKE-DEALER-3'
    and direction = 'debit';

  -- Generic company wording is rejected; a real Vietnamese name is accepted.
  begin
    perform public.finance_dealer_assign_credit(
      v_line_generic, 'assign', v_dealer1.id, 'Công ty TNHH'
    );
    raise exception 'SMOKE_RESULT FAIL generic_key_allowed';
  exception
    when others then
      get stacked diagnostics v_msg = message_text;
      if v_msg <> 'remember_key_not_distinctive' then
        raise;
      end if;
  end;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_generic;
  if v_count <> 0 then
    raise exception 'SMOKE_RESULT FAIL generic_key_wrote_receipt';
  end if;

  v_blocked := false;
  begin
    perform public.finance_dealer_assign_credit(
      v_line_memo, 'assign', v_dealer1.id, 'thanh toan don hang'
    );
  exception when others then
    get stacked diagnostics v_msg = message_text;
    if v_msg <> 'remember_key_not_distinctive' then
      raise;
    end if;
    v_blocked := true;
  end;
  if not v_blocked then
    raise exception 'SMOKE_RESULT FAIL memo_key_allowed';
  end if;

  for v_numeric_key in
    select unnest(array['20261210', '1000000', '19001234567'])
  loop
    v_blocked := false;
    begin
      perform public.finance_dealer_assign_credit(
        v_line_memo, 'assign', v_dealer1.id, v_numeric_key
      );
    exception when others then
      get stacked diagnostics v_msg = message_text;
      if v_msg <> 'remember_key_not_distinctive' then
        raise;
      end if;
      v_blocked := true;
    end;
    if not v_blocked then
      raise exception 'SMOKE_RESULT FAIL numeric_key_allowed_%', v_numeric_key;
    end if;
  end loop;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_memo;
  if v_count <> 0 then
    raise exception 'SMOKE_RESULT FAIL memo_or_numeric_key_wrote_receipt';
  end if;

  v_result := public.finance_dealer_assign_credit(
    v_line_real, 'assign', v_dealer1.id, 'Trần Trung Dương'
  );
  if (v_result ->> 'ok')::boolean is not true then
    raise exception 'SMOKE_RESULT FAIL real_name_key_rejected';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_real
    and status = 'assigned'
    and customer_id = v_dealer1.id
    and match_reason = 'manual:saved:tran trung duong';
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL real_name_key_not_saved';
  end if;

  select elem into v_name_row
  from jsonb_array_elements(v_recon -> 'to_assign') as t(elem)
  where (elem ->> 'line_id')::uuid = v_line_name;

  if v_name_row is null then
    raise exception 'SMOKE_RESULT FAIL name_line_missing_from_to_assign';
  end if;
  if not exists (
    select 1
    from jsonb_array_elements(v_name_row -> 'suggestions') as s(elem)
    where (s.elem ->> 'customer_id')::uuid = v_dealer2.id
      and s.elem ->> 'reason' = 'name'
  ) then
    raise exception 'SMOKE_RESULT FAIL name_suggestion_missing';
  end if;

  -- -----------------------------------------------------------------------
  -- Preview the key, then one confirmation assigns every other credit that
  -- contains it.
  -- -----------------------------------------------------------------------
  v_result := public.finance_dealer_key_preview(
    v_key, v_dealer1.id, v_line_a
  );
  v_preview_count := (v_result ->> 'matching_lines')::integer;
  if v_preview_count < 2 then
    raise exception 'SMOKE_RESULT FAIL key_preview_missing_lines';
  end if;

  v_result := public.finance_dealer_assign_credit(
    v_line_a, 'assign', v_dealer1.id, v_key
  );

  if (v_result ->> 'ok')::boolean is not true
     or (v_result ->> 'auto_assigned')::integer < 2
     or (v_result ->> 'matching_lines')::integer <> v_preview_count then
    raise exception 'SMOKE_RESULT FAIL remember_key_did_not_assign_other_lines';
  end if;

  select * into v_receipt_b
  from public.finance_dealer_receipts
  where line_id = v_line_b;

  if not found
     or v_receipt_b.status <> 'assigned'
     or v_receipt_b.auto is not true
     or v_receipt_b.match_reason <> 'saved:' || v_key
     or v_receipt_b.customer_id <> v_dealer1.id then
    raise exception 'SMOKE_RESULT FAIL second_key_line_not_auto_assigned';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_c
    and status = 'assigned'
    and auto is true
    and customer_id = v_dealer1.id;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL third_key_line_not_auto_assigned';
  end if;

  -- A key must match whole words, not a prefix inside a longer token.
  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_key_bad;
  if v_count <> 0 then
    raise exception 'SMOKE_RESULT FAIL key_matched_inside_longer_word';
  end if;

  -- Undo keeps the row as void, forgets the key and must not touch it again.
  v_result := public.finance_dealer_assign_credit(v_line_b, 'undo');
  if v_result ->> 'status' <> 'void' then
    raise exception 'SMOKE_RESULT FAIL undo_not_void';
  end if;
  if v_result ->> 'forgotten_key' is distinct from v_key then
    raise exception 'SMOKE_RESULT FAIL undo_did_not_forget_key';
  end if;

  select count(*) into v_count
  from public.finance_dealer_payer_keys
  where key_norm = v_key;
  if v_count <> 0 then
    raise exception 'SMOKE_RESULT FAIL undo_left_payer_key';
  end if;

  -- The other backfilled sibling is cleared by undo, so re-confirming the
  -- same key for another dealer can pick it up again.
  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_c;
  if v_count <> 0 then
    raise exception 'SMOKE_RESULT FAIL undo_left_backfilled_sibling';
  end if;

  v_result := public.finance_dealer_auto_assign(v_statement_date, v_today);

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_b;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL undo_created_second_receipt_%', v_count;
  end if;

  select status into v_status
  from public.finance_dealer_receipts
  where line_id = v_line_b;
  if v_status <> 'void' then
    raise exception 'SMOKE_RESULT FAIL undo_line_reauto_assigned';
  end if;

  v_result := public.finance_dealer_assign_credit(
    v_line_a, 'assign', v_dealer2.id, v_key
  );
  if (v_result ->> 'auto_assigned')::integer < 1
     or (v_result ->> 'matching_lines')::integer < 1 then
    raise exception 'SMOKE_RESULT FAIL reclaimed_key_did_not_pick_up_sibling';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_c
    and status = 'assigned'
    and customer_id = v_dealer2.id;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL reclaimed_key_wrong_sibling';
  end if;

  select status into v_status
  from public.finance_dealer_receipts
  where line_id = v_line_b;
  if v_status <> 'void' then
    raise exception 'SMOKE_RESULT FAIL undo_line_became_assigned_again';
  end if;

  -- Correcting a key-derived line to another dealer without a new key must
  -- clear the old key so a later import cannot assign the payer back.
  v_result := public.finance_dealer_assign_credit(
    v_line_c, 'assign', v_dealer1.id, null
  );
  if (v_result ->> 'matching_lines')::integer <> 0 then
    raise exception 'SMOKE_RESULT FAIL keyless_correction_backfilled';
  end if;

  select count(*) into v_count
  from public.finance_dealer_payer_keys
  where key_norm = v_key;
  if v_count <> 0 then
    raise exception 'SMOKE_RESULT FAIL keyless_correction_left_key';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_c
    and status = 'assigned'
    and customer_id = v_dealer1.id
    and match_reason = 'manual';
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL keyless_correction_not_manual';
  end if;

  -- A second key for the SAME dealer must not remove the first key or its
  -- earlier auto receipt.
  v_result := public.finance_dealer_key_preview(
    v_key_move, v_dealer1.id, v_line_move_home
  );
  v_preview_count := (v_result ->> 'matching_lines')::integer;

  v_result := public.finance_dealer_assign_credit(
    v_line_move_home, 'assign', v_dealer1.id, v_key_move
  );
  v_assign_count := (v_result ->> 'matching_lines')::integer;
  if v_assign_count <> v_preview_count then
    raise exception 'SMOKE_RESULT FAIL move_home_preview_%_actual_%',
      v_preview_count, v_assign_count;
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_move_auto
    and status = 'assigned'
    and auto is true
    and match_reason = 'saved:' || v_key_move
    and customer_id = v_dealer1.id;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL move_auto_line_not_backfilled';
  end if;

  v_result := public.finance_dealer_assign_credit(
    v_line_move_home, 'assign', v_dealer1.id, v_key_alt
  );
  if (v_result ->> 'moved_lines')::integer <> 0 then
    raise exception 'SMOKE_RESULT FAIL same_dealer_key_change_moved';
  end if;

  select count(*) into v_count
  from public.finance_dealer_payer_keys
  where key_norm = v_key_move
    and customer_id = v_dealer1.id;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL same_dealer_key_change_lost_old_key';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_move_auto
    and status = 'assigned'
    and auto is true
    and match_reason = 'saved:' || v_key_move
    and customer_id = v_dealer1.id;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL same_dealer_key_change_lost_receipt';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_move_home
    and status = 'assigned'
    and customer_id = v_dealer1.id
    and match_reason = 'manual:saved:' || v_key_alt;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL same_dealer_new_key_not_saved';
  end if;

  -- A key already owned by dealer1 moves to dealer2 on a fresh line. The
  -- preview must count the auto row that will move, and the old auto row must
  -- disappear before it is backfilled to the new owner.
  update public.finance_bank_statement_lines
  set description = 'SMOKE ' || v_key_move || ' fresh'
  where id = v_line_move_fresh;

  v_result := public.finance_dealer_key_preview(
    v_key_move, v_dealer2.id, v_line_move_fresh
  );
  v_preview_count := (v_result ->> 'matching_lines')::integer;
  if v_preview_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL move_preview_count_%', v_preview_count;
  end if;

  v_result := public.finance_dealer_assign_credit(
    v_line_move_fresh, 'assign', v_dealer2.id, v_key_move
  );
  v_assign_count := (v_result ->> 'matching_lines')::integer;
  v_moved_count := (v_result ->> 'moved_lines')::integer;
  if v_assign_count <> v_preview_count then
    raise exception 'SMOKE_RESULT FAIL move_preview_%_actual_%',
      v_preview_count, v_assign_count;
  end if;
  if v_moved_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL move_count_%', v_moved_count;
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where source = 'bank'
    and auto is true
    and status <> 'void'
    and match_reason = 'saved:' || v_key_move
    and customer_id = v_dealer1.id;
  if v_count <> 0 then
    raise exception 'SMOKE_RESULT FAIL moved_key_left_auto_on_old_dealer';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_move_auto
    and status = 'assigned'
    and auto is true
    and match_reason = 'saved:' || v_key_move
    and customer_id = v_dealer2.id;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL moved_key_not_backfilled_to_new_dealer';
  end if;

  select count(*) into v_count
  from public.finance_dealer_payer_keys
  where key_norm = v_key_move
    and customer_id = v_dealer2.id;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL moved_key_owner_not_changed';
  end if;

  -- A key/receipt stored on a child keeps working after the child is placed
  -- under an NPP. Resolved paying IDs make the re-confirmation look like the
  -- same dealer instead of deleting the key and its sibling.
  v_result := public.finance_dealer_assign_credit(
    v_line_reparent_a, 'assign', v_reparent_child.id, v_key_reparent
  );
  if (v_result ->> 'auto_assigned')::integer <> 1 then
    raise exception 'SMOKE_RESULT FAIL reparent_key_not_backfilled';
  end if;

  update public.mini_crm_customers
  set supplied_by_npp_customer_id = v_dealer1.id
  where id = v_reparent_child.id;

  v_result := public.finance_dealer_assign_credit(
    v_line_reparent_a, 'assign', v_reparent_child.id, null
  );
  if (v_result ->> 'moved_lines')::integer <> 0 then
    raise exception 'SMOKE_RESULT FAIL reparent_same_dealer_moved';
  end if;

  select count(*) into v_count
  from public.finance_dealer_payer_keys
  where key_norm = v_key_reparent
    and public.finance_dealer_paying_customer(customer_id) = v_dealer1.id;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL reparent_key_deleted';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_reparent_b
    and status = 'assigned'
    and auto is true
    and match_reason = 'saved:' || v_key_reparent
    and public.finance_dealer_paying_customer(customer_id) = v_dealer1.id;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL reparent_sibling_deleted';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_reparent_a
    and status = 'assigned'
    and match_reason = 'manual:saved:' || v_key_reparent;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL reparent_key_not_preserved_on_line';
  end if;

  -- -----------------------------------------------------------------------
  -- Manual cash: same idempotency key returns the same row, a different
  -- payload conflicts, and cash dated after the last statement still counts.
  -- -----------------------------------------------------------------------
  v_recon := public.finance_dealer_receivables(v_today);
  select elem into v_dealer1_cash_row
  from jsonb_array_elements(v_recon -> 'receivables') as t(elem)
  where (elem ->> 'customer_id')::uuid = v_dealer1.id;
  if v_dealer1_cash_row is null then
    raise exception 'SMOKE_RESULT FAIL dealer1_missing_before_cash';
  end if;
  v_before_cash_balance := (v_dealer1_cash_row ->> 'balance')::numeric;
  v_before_cash_after := coalesce((v_recon ->> 'cash_after_statement')::numeric, 0);

  v_cash := public.finance_dealer_record_cash(
    v_dealer1.id, v_today, 777777, 'SMOKE cash receipt', v_cash_key
  );
  if (v_cash ->> 'ok')::boolean is not true
     or (v_cash ->> 'duplicate')::boolean is not false then
    raise exception 'SMOKE_RESULT FAIL first_cash_receipt';
  end if;

  v_cash2 := public.finance_dealer_record_cash(
    v_dealer1.id, v_today, 777777, 'SMOKE cash receipt', v_cash_key
  );
  if v_cash2 ->> 'id' <> v_cash ->> 'id'
     or (v_cash2 ->> 'duplicate')::boolean is not true then
    raise exception 'SMOKE_RESULT FAIL cash_idempotency';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where idempotency_key = v_cash_key;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL cash_duplicate_rows_%', v_count;
  end if;

  v_blocked := false;
  begin
    perform public.finance_dealer_record_cash(
      v_dealer1.id, v_today, 777778, 'SMOKE cash receipt', v_cash_key
    );
  exception when others then
    if position('conflict' in lower(sqlerrm)) = 0 then
      raise;
    end if;
    v_blocked := true;
  end;
  if not v_blocked then
    raise exception 'SMOKE_RESULT FAIL cash_different_amount_reused_key';
  end if;

  -- The statement ends at the earlier account date. Cash today must not reduce the balance
  -- before the matching sales are in a statement; it is listed as recent
  -- receipt and flagged as cash after the statement cutoff.
  v_recon2 := public.finance_dealer_receivables(v_today);
  select elem into v_dealer1_cash_row
  from jsonb_array_elements(v_recon2 -> 'receivables') as t(elem)
  where (elem ->> 'customer_id')::uuid = v_dealer1.id;
  if v_dealer1_cash_row is null then
    raise exception 'SMOKE_RESULT FAIL dealer1_missing_after_cash';
  end if;
  v_after_cash_balance := (v_dealer1_cash_row ->> 'balance')::numeric;
  v_after_cash_after := coalesce((v_recon2 ->> 'cash_after_statement')::numeric, 0);

  if v_effective < v_today then
    -- Cash is after the statement cutoff: it must not change the balance yet,
    -- but must be flagged as unapplied cash.
    if v_after_cash_balance <> v_before_cash_balance then
      raise exception 'SMOKE_RESULT FAIL post_statement_cash_changed_balance';
    end if;
    if v_after_cash_after - v_before_cash_after <> 777777 then
      raise exception 'SMOKE_RESULT FAIL post_statement_cash_not_flagged_%',
        (v_after_cash_after - v_before_cash_after);
    end if;
  else
    -- A real statement already covers today; cash is inside the same cutoff
    -- as sales and must reduce the balance instead of being flagged.
    if v_before_cash_balance - v_after_cash_balance <> 777777 then
      raise exception 'SMOKE_RESULT FAIL same_cutoff_cash_not_in_balance_%',
        (v_before_cash_balance - v_after_cash_balance);
    end if;
    if v_after_cash_after - v_before_cash_after <> 0 then
      raise exception 'SMOKE_RESULT FAIL same_cutoff_cash_still_flagged_%',
        (v_after_cash_after - v_before_cash_after);
    end if;
  end if;

  if not exists (
    select 1
    from jsonb_array_elements(v_recon2 -> 'recent_receipts') as r(elem)
    where r.elem ->> 'id' = v_cash ->> 'id'
  ) then
    raise exception 'SMOKE_RESULT FAIL post_statement_cash_not_in_recent';
  end if;

  v_cash_void := public.finance_dealer_record_cash(
    v_dealer1.id, v_today, 888888, 'SMOKE cash to void', v_void_key
  );

  v_blocked := false;
  begin
    perform public.finance_dealer_void_cash((v_cash_void ->> 'id')::uuid, '');
  exception when others then
    if position('reason' in lower(sqlerrm)) = 0 then
      raise;
    end if;
    v_blocked := true;
  end;
  if not v_blocked then
    raise exception 'SMOKE_RESULT FAIL void_without_reason_allowed';
  end if;

  v_cash_void := public.finance_dealer_void_cash(
    (v_cash_void ->> 'id')::uuid, 'SMOKE wrong amount'
  );
  if v_cash_void ->> 'status' <> 'void' then
    raise exception 'SMOKE_RESULT FAIL cash_void_failed';
  end if;

  v_blocked := false;
  begin
    perform public.finance_dealer_void_cash(
      (v_cash_void ->> 'id')::uuid, 'SMOKE second void'
    );
  exception when others then
    if position('already' in lower(sqlerrm)) = 0 then
      raise;
    end if;
    v_blocked := true;
  end;
  if not v_blocked then
    raise exception 'SMOKE_RESULT FAIL double_cash_void_allowed';
  end if;

  v_blocked := false;
  begin
    perform public.finance_dealer_record_cash(
      v_dealer1.id, v_today, 888888, 'SMOKE cash to void', v_void_key
    );
  exception when others then
    if position('conflict' in lower(sqlerrm)) = 0 then
      raise;
    end if;
    v_blocked := true;
  end;
  if not v_blocked then
    raise exception 'SMOKE_RESULT FAIL voided_cash_key_reused';
  end if;

  -- -----------------------------------------------------------------------
  -- Opening balance changes the dealer balance by exactly that amount when the
  -- sales/receipt window is unchanged.
  -- -----------------------------------------------------------------------
  v_recon := public.finance_dealer_receivables(v_today);

  select elem into v_dealer1_before
  from jsonb_array_elements(v_recon -> 'receivables') as t(elem)
  where (elem ->> 'customer_id')::uuid = v_dealer1.id;

  if v_dealer1_before is null then
    raise exception 'SMOKE_RESULT FAIL dealer1_missing_before_opening';
  end if;

  v_before_balance := (v_dealer1_before ->> 'balance')::numeric;
  v_old_start := (v_dealer1_before ->> 'start_date')::date;
  v_old_opening := (v_dealer1_before ->> 'opening_balance')::numeric;

  -- A child opening must be removed when the parent opening is saved.
  insert into public.finance_dealer_openings (
    customer_id, start_date, opening_balance_vnd, note, updated_by, updated_at
  ) values (
    v_child.id, v_old_start, 123456, 'SMOKE child opening', auth.uid(), now()
  );

  v_open := public.finance_dealer_set_opening(
    v_dealer1.id, v_old_start, v_old_opening + 5000000, 'SMOKE opening'
  );
  if (v_open ->> 'ok')::boolean is not true then
    raise exception 'SMOKE_RESULT FAIL set_opening_failed';
  end if;

  v_recon2 := public.finance_dealer_receivables(v_today);

  select elem into v_dealer1_after
  from jsonb_array_elements(v_recon2 -> 'receivables') as t(elem)
  where (elem ->> 'customer_id')::uuid = v_dealer1.id;

  if v_dealer1_after is null then
    raise exception 'SMOKE_RESULT FAIL dealer1_missing_after_opening';
  end if;

  v_after_balance := (v_dealer1_after ->> 'balance')::numeric;
  if v_after_balance - v_before_balance <> 5000000 then
    raise exception 'SMOKE_RESULT FAIL opening_delta_%',
      (v_after_balance - v_before_balance);
  end if;
  if (v_dealer1_after ->> 'has_opening')::boolean is not true then
    raise exception 'SMOKE_RESULT FAIL has_opening_not_flagged';
  end if;

  select count(*) into v_count
  from public.finance_dealer_openings
  where customer_id = v_child.id;
  if v_count <> 0 then
    raise exception 'SMOKE_RESULT FAIL child_opening_survived_parent_save';
  end if;

  select count(*) into v_count
  from public.finance_dealer_openings
  where customer_id = v_dealer1.id
    and start_date = v_old_start
    and opening_balance_vnd = v_old_opening + 5000000;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL parent_opening_not_stored_exactly';
  end if;

  -- An opening that starts after the cutoff is reported but not added to the
  -- balance.
  v_pending_start := v_effective + 1;
  v_open := public.finance_dealer_set_opening(
    v_dealer1.id, v_pending_start, 9000000, 'SMOKE pending opening'
  );
  if (v_open ->> 'ok')::boolean is not true then
    raise exception 'SMOKE_RESULT FAIL set_pending_opening_failed';
  end if;

  v_recon2 := public.finance_dealer_receivables(v_today);
  select elem into v_dealer1_after
  from jsonb_array_elements(v_recon2 -> 'receivables') as t(elem)
  where (elem ->> 'customer_id')::uuid = v_dealer1.id;

  if v_dealer1_after is null then
    raise exception 'SMOKE_RESULT FAIL pending_opening_row_missing';
  end if;
  if (v_dealer1_after ->> 'opening_pending')::boolean is not true then
    raise exception 'SMOKE_RESULT FAIL pending_opening_not_flagged';
  end if;
  if (v_dealer1_after ->> 'has_opening')::boolean is true then
    raise exception 'SMOKE_RESULT FAIL pending_only_has_opening';
  end if;
  if (v_dealer1_after ->> 'opening_pending_amount')::numeric <> 9000000 then
    raise exception 'SMOKE_RESULT FAIL pending_opening_amount_%',
      v_dealer1_after ->> 'opening_pending_amount';
  end if;
  if (v_dealer1_after ->> 'opening_pending_start_date')::date <> v_pending_start then
    raise exception 'SMOKE_RESULT FAIL pending_opening_start_%',
      v_dealer1_after ->> 'opening_pending_start_date';
  end if;
  if (v_dealer1_after ->> 'opening_balance')::numeric <> 0 then
    raise exception 'SMOKE_RESULT FAIL pending_opening_counted_%',
      v_dealer1_after ->> 'opening_balance';
  end if;
  if (v_dealer1_after ->> 'balance')::numeric
     <> (v_dealer1_after ->> 'opening_balance')::numeric
        + (v_dealer1_after ->> 'sales')::numeric
        - (v_dealer1_after ->> 'received')::numeric then
    raise exception 'SMOKE_RESULT FAIL pending_opening_balance_equation';
  end if;

  for v_balance_row in
    select elem from jsonb_array_elements(v_recon2 -> 'receivables') as t(elem)
  loop
    if (v_balance_row ->> 'balance')::numeric
       <> (v_balance_row ->> 'opening_balance')::numeric
          + (v_balance_row ->> 'sales')::numeric
          - (v_balance_row ->> 'received')::numeric then
      raise exception 'SMOKE_RESULT FAIL balance_equation_%',
        v_balance_row ->> 'customer_name';
    end if;
  end loop;

  -- -----------------------------------------------------------------------
  -- A debit line can never be assigned.
  -- -----------------------------------------------------------------------
  v_blocked := false;
  begin
    perform public.finance_dealer_assign_credit(
      v_line_debit, 'assign', v_dealer1.id, null
    );
  exception when others then
    if position('credit' in lower(sqlerrm)) = 0 then
      raise;
    end if;
    v_blocked := true;
  end;
  if not v_blocked then
    raise exception 'SMOKE_RESULT FAIL debit_line_assign_allowed';
  end if;

  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_debit;
  if v_count <> 0 then
    raise exception 'SMOKE_RESULT FAIL debit_line_has_receipt';
  end if;

  -- The name-only line stayed a suggestion through every later pass.
  select count(*) into v_count
  from public.finance_dealer_receipts
  where line_id = v_line_name;
  if v_count <> 0 then
    raise exception 'SMOKE_RESULT FAIL name_line_became_assigned';
  end if;

  -- -----------------------------------------------------------------------
  -- Permissions and read-only direct access.
  -- -----------------------------------------------------------------------
  if has_function_privilege(
    'anon', 'public.finance_dealer_auto_assign(date,date)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_auto_assign';
  end if;
  if has_function_privilege(
    'anon', 'public.finance_dealer_assign_credit(uuid,text,uuid,text)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_assign_credit';
  end if;
  if has_function_privilege(
    'anon', 'public.finance_dealer_record_cash(uuid,date,numeric,text,text)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_record_cash';
  end if;
  if has_function_privilege(
    'anon', 'public.finance_dealer_void_cash(uuid,text)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_void_cash';
  end if;
  if has_function_privilege(
    'anon', 'public.finance_dealer_set_opening(uuid,date,numeric,text)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_set_opening';
  end if;
  if has_function_privilege(
    'anon', 'public.finance_dealer_receivables(date)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_read_receivables';
  end if;
  if has_function_privilege(
    'authenticated', 'public.finance_bank_can_edit(uuid)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL authenticated_can_call_private_editor_helper';
  end if;
  if has_function_privilege(
    'authenticated', 'public.finance_dealer_line_paying_customer(uuid)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL authenticated_can_call_private_attribution_helper';
  end if;

  if exists (
    select 1
    from (values
      ('public.finance_dealer_payer_keys'),
      ('public.finance_dealer_receipts'),
      ('public.finance_dealer_openings')
    ) as t(tbl)
    cross join (values ('INSERT'), ('UPDATE'), ('DELETE')) as p(priv)
    where has_table_privilege('authenticated', t.tbl, p.priv)
  ) then
    raise exception 'SMOKE_RESULT FAIL authenticated_can_write_new_tables';
  end if;

  if not has_table_privilege(
    'authenticated', 'public.finance_dealer_receipts', 'SELECT'
  ) then
    raise exception 'SMOKE_RESULT FAIL authenticated_cannot_select_receipts';
  end if;

  if exists (
    select 1
    from pg_constraint
    where contype = 'f'
      and conrelid in (
        'public.finance_dealer_receipts'::regclass,
        'public.finance_dealer_openings'::regclass
      )
      and confrelid = 'public.mini_crm_customers'::regclass
      and confdeltype <> 'r'
  ) then
    raise exception 'SMOKE_RESULT FAIL payment_history_fk_not_restrict';
  end if;

  if not has_function_privilege(
    'authenticated', 'public.finance_can_view_self()', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL authenticated_cannot_call_view_self';
  end if;

  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename in (
        'finance_dealer_payer_keys',
        'finance_dealer_receipts',
        'finance_dealer_openings'
      )
      and position('finance_can_view_self' in qual) > 0
  ) then
    raise exception 'SMOKE_RESULT FAIL dealer_policy_not_using_view_self';
  end if;

  select relrowsecurity into v_rls
  from pg_class
  where oid = 'public.finance_dealer_payer_keys'::regclass;
  if v_rls is not true then
    raise exception 'SMOKE_RESULT FAIL payer_keys_rls_disabled';
  end if;

  select relrowsecurity into v_rls
  from pg_class
  where oid = 'public.finance_dealer_receipts'::regclass;
  if v_rls is not true then
    raise exception 'SMOKE_RESULT FAIL receipts_rls_disabled';
  end if;

  select relrowsecurity into v_rls
  from pg_class
  where oid = 'public.finance_dealer_openings'::regclass;
  if v_rls is not true then
    raise exception 'SMOKE_RESULT FAIL openings_rls_disabled';
  end if;

  raise notice 'SMOKE PASS';
end;
$$;

rollback;
