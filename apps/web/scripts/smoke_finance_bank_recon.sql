-- ============================================================================
-- Rollback-only smoke test for the finance bank reconciliation migration.
--
-- Apply nothing here: this script assumes
-- 20261210100000_finance_bank_reconciliation.sql was already executed earlier
-- in the same transaction (for example by concatenating the migration and this
-- file before psql). It opens its own transaction, builds rollback-only
-- fixtures, exercises the RPCs and always rolls back.
--
-- Run from apps/web:
--   cat supabase/migrations/20261210100000_finance_bank_reconciliation.sql \
--       scripts/smoke_finance_bank_recon.sql | psql "$DATABASE_URL"
-- The migration and this smoke share one transaction when the operator wraps
-- both in begin/rollback; the script below starts with begin and ends with
-- rollback and never commits.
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
  v_pay1 record;
  v_pay2 record;
  v_meta jsonb;
  v_lines jsonb;
  v_result jsonb;
  v_recon jsonb;
  v_statement_id uuid;
  v_duplicate_fingerprint text;
  v_unknown1_fingerprint text;
  v_unknown2_fingerprint text;
  v_unknown1_id uuid;
  v_unknown2_id uuid;
  v_unknown1_amount numeric;
  v_unknown2_amount numeric;
  v_overlap_amount numeric;
  v_smoke_date date;
  v_unmatch_line_id uuid;
  v_status text;
  v_manual_flag boolean;
  v_count bigint;
  v_rls boolean;
  v_ignore_blocked boolean := false;
begin
  -- Two real, recent bank-transfer payments with distinct amounts and a
  -- reference containing at least three digits so the reference score is 1.0.
  select p.id, p.amount, p.payment_date, btrim(p.reference_number) as reference_number
  into v_pay1
  from public.payments p
  where p.payment_method = 'bank_transfer'
    and p.payment_date between current_date - 120 and current_date
    and p.reference_number ~ '[0-9]{6,}'
    and p.amount = trunc(p.amount)
    and not exists (
      select 1
      from public.finance_bank_statement_lines l
      where l.match_status = 'matched'
        and l.match_kind = 'payment'
        and l.match_ref_id = p.id
    )
    and not exists (
      select 1
      from public.finance_bank_statement_lines l
      where l.direction = 'debit'
        and l.match_status in ('unmatched', 'ambiguous')
        and l.amount = p.amount
        and l.txn_date between p.payment_date - 1 and p.payment_date + 3
    )
  order by p.payment_date desc, p.id
  limit 1;

  if not found then
    raise exception 'SMOKE_RESULT FAIL no_recent_bank_transfer_payment';
  end if;

  select p.id, p.amount, p.payment_date, btrim(p.reference_number) as reference_number
  into v_pay2
  from public.payments p
  where p.payment_method = 'bank_transfer'
    and p.payment_date between current_date - 120 and current_date
    and p.reference_number ~ '[0-9]{6,}'
    and p.amount = trunc(p.amount)
    and not exists (
      select 1
      from public.finance_bank_statement_lines l
      where l.match_status = 'matched'
        and l.match_kind = 'payment'
        and l.match_ref_id = p.id
    )
    and not exists (
      select 1
      from public.finance_bank_statement_lines l
      where l.direction = 'debit'
        and l.match_status in ('unmatched', 'ambiguous')
        and l.amount = p.amount
        and l.txn_date between p.payment_date - 1 and p.payment_date + 3
    )
    and p.id <> v_pay1.id
    and p.amount <> v_pay1.amount
  order by p.payment_date desc, p.id
  limit 1;

  if not found then
    raise exception 'SMOKE_RESULT FAIL no_second_recent_bank_transfer_payment';
  end if;

  -- Keep the synthetic unknown/credit rows inside the import's match window.
  v_smoke_date := greatest(v_pay1.payment_date, v_pay2.payment_date);

  -- Unknown debit amounts that cannot collide with the two real payments.
  v_unknown1_amount := 987654321;
  while v_unknown1_amount = v_pay1.amount or v_unknown1_amount = v_pay2.amount loop
    v_unknown1_amount := v_unknown1_amount - 1;
  end loop;
  v_unknown2_amount := 123456789;
  while v_unknown2_amount = v_pay1.amount
     or v_unknown2_amount = v_pay2.amount
     or v_unknown2_amount = v_unknown1_amount loop
    v_unknown2_amount := v_unknown2_amount - 1;
  end loop;

  v_duplicate_fingerprint :=
    'SMOKE-ACC|' || to_char(v_pay1.payment_date, 'YYYY-MM-DD')
    || '|debit|' || v_pay1.amount::bigint::text || '|smoke-pay-1';
  v_unknown1_fingerprint :=
    'SMOKE-ACC|' || to_char(v_smoke_date, 'YYYY-MM-DD')
    || '|debit|' || v_unknown1_amount::text || '|smoke-unknown-1';
  v_unknown2_fingerprint :=
    'SMOKE-ACC|' || to_char(v_smoke_date, 'YYYY-MM-DD')
    || '|debit|' || v_unknown2_amount::text || '|smoke-unknown-2';

  v_meta := jsonb_build_object(
    'file_name', 'smoke_finance_bank_recon.csv',
    'file_sha256', repeat('a', 64),
    'account_no', 'SMOKE-ACC',
    'bank_hint', 'smoke',
    'period_from', least(v_pay1.payment_date, v_pay2.payment_date),
    'period_to', greatest(v_pay1.payment_date, v_pay2.payment_date),
    'opening_balance', 0,
    'closing_balance', 0
  );

  -- 6 supplied lines: 2 real payments, 1 duplicate fingerprint, 2 unknown
  -- debits and 1 credit.
  v_lines := jsonb_build_array(
    jsonb_build_object(
      'lineNo', 1,
      'txnDate', to_char(v_pay1.payment_date, 'YYYY-MM-DD'),
      'direction', 'debit',
      'amount', v_pay1.amount,
      'description', 'SMOKE thanh toan ' || v_pay1.reference_number,
      'reference', v_pay1.reference_number,
      'counterparty', null,
      'balance', null,
      'fingerprint', v_duplicate_fingerprint
    ),
    jsonb_build_object(
      'lineNo', 2,
      'txnDate', to_char(v_pay2.payment_date, 'YYYY-MM-DD'),
      'direction', 'debit',
      'amount', v_pay2.amount,
      'description', 'SMOKE thanh toan ' || v_pay2.reference_number,
      'reference', v_pay2.reference_number,
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-ACC|' || to_char(v_pay2.payment_date, 'YYYY-MM-DD')
        || '|debit|' || v_pay2.amount::bigint::text || '|smoke-pay-2'
    ),
    jsonb_build_object(
      'lineNo', 3,
      'txnDate', to_char(v_pay1.payment_date, 'YYYY-MM-DD'),
      'direction', 'debit',
      'amount', v_pay1.amount,
      'description', 'SMOKE thanh toan ' || v_pay1.reference_number,
      'reference', v_pay1.reference_number,
      'counterparty', null,
      'balance', null,
      'fingerprint', v_duplicate_fingerprint
    ),
    jsonb_build_object(
      'lineNo', 4,
      'txnDate', to_char(v_smoke_date, 'YYYY-MM-DD'),
      'direction', 'debit',
      'amount', v_unknown1_amount,
      'description', 'SMOKE unknown debit one',
      'reference', 'SMOKE-UNKNOWN-1',
      'counterparty', null,
      'balance', null,
      'fingerprint', v_unknown1_fingerprint
    ),
    jsonb_build_object(
      'lineNo', 5,
      'txnDate', to_char(v_smoke_date, 'YYYY-MM-DD'),
      'direction', 'credit',
      'amount', 500000,
      'description', 'SMOKE customer credit',
      'reference', 'SMOKE-CREDIT-1',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-ACC|' || to_char(v_smoke_date, 'YYYY-MM-DD')
        || '|credit|500000|smoke-credit-1'
    ),
    jsonb_build_object(
      'lineNo', 6,
      'txnDate', to_char(v_smoke_date, 'YYYY-MM-DD'),
      'direction', 'debit',
      'amount', v_unknown2_amount,
      'description', 'SMOKE unknown debit two',
      'reference', 'SMOKE-UNKNOWN-2',
      'counterparty', null,
      'balance', null,
      'fingerprint', v_unknown2_fingerprint
    )
  );

  v_result := public.finance_bank_import_statement(v_meta, v_lines);

  if not (v_result ->> 'ok')::boolean then
    raise exception 'SMOKE_RESULT FAIL import_not_ok';
  end if;
  if (v_result ->> 'duplicate_file')::boolean then
    raise exception 'SMOKE_RESULT FAIL first_import_marked_duplicate';
  end if;
  if (v_result ->> 'inserted')::integer <> 5 then
    raise exception 'SMOKE_RESULT FAIL inserted_expected_5_got_%', (v_result ->> 'inserted');
  end if;
  if (v_result ->> 'duplicates')::integer <> 1 then
    raise exception 'SMOKE_RESULT FAIL duplicates_expected_1_got_%', (v_result ->> 'duplicates');
  end if;

  v_statement_id := (v_result ->> 'statement_id')::uuid;

  -- Duplicate fingerprint was skipped, not inserted twice.
  select count(*)
  into v_count
  from public.finance_bank_statement_lines
  where statement_id = v_statement_id
    and fingerprint = v_duplicate_fingerprint;
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL duplicate_fingerprint_count_%', v_count;
  end if;

  -- Exactly two debit lines matched to the selected real payments, kind payment.
  select count(*)
  into v_count
  from public.finance_bank_statement_lines
  where statement_id = v_statement_id
    and match_status = 'matched'
    and match_kind = 'payment'
    and match_ref_id in (v_pay1.id, v_pay2.id);
  if v_count <> 2 then
    raise exception 'SMOKE_RESULT FAIL payment_matches_expected_2_got_%', v_count;
  end if;

  select id into v_unknown1_id
  from public.finance_bank_statement_lines
  where statement_id = v_statement_id
    and fingerprint = v_unknown1_fingerprint;
  select id into v_unknown2_id
  from public.finance_bank_statement_lines
  where statement_id = v_statement_id
    and fingerprint = v_unknown2_fingerprint;

  if v_unknown1_id is null or v_unknown2_id is null then
    raise exception 'SMOKE_RESULT FAIL unknown_lines_missing';
  end if;

  select count(*)
  into v_count
  from public.finance_bank_statement_lines
  where id in (v_unknown1_id, v_unknown2_id)
    and match_status = 'unmatched';
  if v_count <> 2 then
    raise exception 'SMOKE_RESULT FAIL unknown_debits_not_unmatched_%', v_count;
  end if;

  -- Re-importing the same SHA-256 must not create a second statement.
  v_result := public.finance_bank_import_statement(v_meta, v_lines);
  if not (v_result ->> 'duplicate_file')::boolean then
    raise exception 'SMOKE_RESULT FAIL reimport_not_duplicate_file';
  end if;
  if (v_result ->> 'statement_id')::uuid <> v_statement_id then
    raise exception 'SMOKE_RESULT FAIL reimport_statement_id_changed';
  end if;

  -- A manual unmatch must survive a later overlapping import: the auto-matcher
  -- excludes lines that the user deliberately unmatched.
  select id into v_unmatch_line_id
  from public.finance_bank_statement_lines
  where statement_id = v_statement_id
    and match_status = 'matched'
    and match_kind = 'payment'
    and match_ref_id = v_pay2.id
  limit 1;

  if v_unmatch_line_id is null then
    raise exception 'SMOKE_RESULT FAIL payment_line_to_unmatch_missing';
  end if;

  v_result := public.finance_bank_set_match(v_unmatch_line_id, 'unmatch');
  if not (v_result ->> 'ok')::boolean then
    raise exception 'SMOKE_RESULT FAIL manual_unmatch_failed';
  end if;

  select match_status, manually_unmatched
  into v_status, v_manual_flag
  from public.finance_bank_statement_lines
  where id = v_unmatch_line_id;

  if v_status <> 'unmatched' or v_manual_flag is not true then
    raise exception 'SMOKE_RESULT FAIL manual_unmatch_not_recorded';
  end if;

  -- Import a second overlapping file with a different SHA-256 so the matcher
  -- runs again. The deliberately unmatched payment line must stay untouched.
  v_overlap_amount := v_unknown2_amount - 1;
  while v_overlap_amount = v_pay1.amount
     or v_overlap_amount = v_pay2.amount
     or v_overlap_amount = v_unknown1_amount
     or v_overlap_amount = v_unknown2_amount loop
    v_overlap_amount := v_overlap_amount - 1;
  end loop;

  v_meta := jsonb_build_object(
    'file_name', 'smoke_finance_bank_recon_overlap.csv',
    'file_sha256', repeat('b', 64),
    'account_no', 'SMOKE-ACC',
    'bank_hint', 'smoke',
    'period_from', v_smoke_date,
    'period_to', v_smoke_date,
    'opening_balance', 0,
    'closing_balance', 0
  );

  v_lines := jsonb_build_array(
    jsonb_build_object(
      'lineNo', 1,
      'txnDate', to_char(v_smoke_date, 'YYYY-MM-DD'),
      'direction', 'debit',
      'amount', v_overlap_amount,
      'description', 'SMOKE overlapping unknown debit',
      'reference', 'SMOKE-OVERLAP-1',
      'counterparty', null,
      'balance', null,
      'fingerprint', 'SMOKE-ACC|' || to_char(v_smoke_date, 'YYYY-MM-DD')
        || '|debit|' || v_overlap_amount::text || '|smoke-overlap'
    )
  );

  v_result := public.finance_bank_import_statement(v_meta, v_lines);
  if (v_result ->> 'inserted')::integer <> 1 then
    raise exception 'SMOKE_RESULT FAIL overlap_import_inserted_%', (v_result ->> 'inserted');
  end if;

  select match_status, manually_unmatched
  into v_status, v_manual_flag
  from public.finance_bank_statement_lines
  where id = v_unmatch_line_id;

  if v_status <> 'unmatched' or v_manual_flag is not true then
    raise exception 'SMOKE_RESULT FAIL auto_match_undid_manual_unmatch';
  end if;

  if exists (
    select 1
    from public.finance_bank_statement_lines
    where match_status = 'matched'
      and match_kind = 'payment'
      and match_ref_id = v_pay2.id
  ) then
    raise exception 'SMOKE_RESULT FAIL manual_unmatch_rematched_payment';
  end if;

  -- The reconciliation read model exposes the unknown debit as an exception.
  v_recon := public.finance_bank_reconciliation(
    least(v_pay1.payment_date, v_pay2.payment_date) - 7,
    greatest(v_pay1.payment_date, v_pay2.payment_date) + 7
  );

  if not exists (
    select 1
    from jsonb_array_elements(v_recon -> 'unmatched_debits') as t(elem)
    where (t.elem ->> 'id')::uuid = v_unknown1_id
  ) then
    raise exception 'SMOKE_RESULT FAIL unknown_debit_not_in_reconciliation';
  end if;

  -- Ignore without a note must be rejected.
  begin
    perform public.finance_bank_set_match(v_unknown1_id, 'ignore');
  exception when others then
    if position('note' in lower(sqlerrm)) = 0 then
      raise;
    end if;
    v_ignore_blocked := true;
  end;
  if not v_ignore_blocked then
    raise exception 'SMOKE_RESULT FAIL ignore_without_note_allowed';
  end if;

  -- Ignore with a note succeeds and leaves the unmatched exception list.
  v_result := public.finance_bank_set_match(
    v_unknown1_id,
    'ignore',
    null,
    null,
    'SMOKE bank fee'
  );
  if not (v_result ->> 'ok')::boolean then
    raise exception 'SMOKE_RESULT FAIL ignore_with_note_failed';
  end if;

  select count(*)
  into v_count
  from public.finance_bank_statement_lines
  where id = v_unknown1_id
    and match_status = 'ignored';
  if v_count <> 1 then
    raise exception 'SMOKE_RESULT FAIL ignore_status_not_saved';
  end if;

  -- The manually unmatched payment line offers its payment as a candidate.
  v_result := public.finance_bank_line_candidates(v_unmatch_line_id);
  if not exists (
    select 1 from jsonb_array_elements(v_result) as t(elem)
    where (t.elem ->> 'ref_id')::uuid = v_pay2.id and t.elem ->> 'kind' = 'payment'
  ) then
    raise exception 'SMOKE_RESULT FAIL candidate_payment_missing';
  end if;
  if has_function_privilege('anon', 'public.finance_bank_line_candidates(uuid)', 'EXECUTE') then
    raise exception 'SMOKE_RESULT FAIL anon_can_list_candidates';
  end if;

  -- Ignored lines stay visible so they can be reopened.
  v_recon := public.finance_bank_reconciliation(v_smoke_date - 7, v_smoke_date + 7);
  if not exists (
    select 1 from jsonb_array_elements(v_recon -> 'matched') as t(elem)
    where (t.elem ->> 'id')::uuid = v_unknown1_id and t.elem ->> 'match_status' = 'ignored'
  ) then
    raise exception 'SMOKE_RESULT FAIL ignored_line_not_listed';
  end if;

  -- anon must never execute the RPCs, and RLS must be enabled on both tables.
  if has_function_privilege(
    'anon', 'public.finance_bank_import_statement(jsonb,jsonb)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_import';
  end if;
  if has_function_privilege(
    'anon', 'public.finance_bank_auto_match(date,date)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_auto_match';
  end if;
  if has_function_privilege(
    'anon', 'public.finance_bank_reconciliation(date,date)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_read_reconciliation';
  end if;
  if has_function_privilege(
    'anon', 'public.finance_bank_set_match(uuid,text,text,uuid,text)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL anon_can_set_match';
  end if;
  if has_function_privilege(
    'authenticated', 'public.finance_bank_can_edit(uuid)', 'EXECUTE'
  ) then
    raise exception 'SMOKE_RESULT FAIL authenticated_can_call_private_editor_helper';
  end if;

  select relrowsecurity into v_rls
  from pg_class
  where oid = 'public.finance_bank_statements'::regclass;
  if v_rls is not true then
    raise exception 'SMOKE_RESULT FAIL statements_rls_disabled';
  end if;

  select relrowsecurity into v_rls
  from pg_class
  where oid = 'public.finance_bank_statement_lines'::regclass;
  if v_rls is not true then
    raise exception 'SMOKE_RESULT FAIL lines_rls_disabled';
  end if;

  raise notice 'SMOKE PASS';
end;
$$;

rollback;
