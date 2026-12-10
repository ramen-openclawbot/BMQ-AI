-- ============================================================================
-- Finance: bank-statement reconciliation (server-side)
--
-- Adds the storage tables for imported bank statements and their lines, then
-- three write RPCs and one read RPC:
--   * finance_bank_import_statement(p_meta, p_lines) stores one parsed file,
--     deduplicates by SHA-256 and by global line fingerprint, and runs the
--     automatic matcher;
--   * finance_bank_auto_match(p_from, p_to) matches debit lines one-to-one
--     against bank-transfer payments, salary payout lines and cash-fund topups;
--   * finance_bank_set_match(...) is the manual match / unmatch / ignore / note
--     escape hatch;
--   * finance_bank_reconciliation(p_from, p_to) is the read model used by the
--     UI (summary + exception lists + credits + recent matches).
--
-- Source business tables are read-only here. This migration never inserts,
-- updates or deletes a payment, payment request, salary payout line or cash
-- fund topup. Direct table access is also read-only through RLS and grants;
-- every writer is a SECURITY DEFINER RPC.
-- ============================================================================

-- ===========================================================================
-- 1. Tables
-- ===========================================================================

create table if not exists public.finance_bank_statements (
  id uuid primary key default gen_random_uuid(),
  account_no text,
  bank_hint text,
  file_name text not null,
  file_sha256 text not null unique,
  period_from date,
  period_to date,
  opening_balance numeric,
  closing_balance numeric,
  line_count int not null default 0,
  inserted_count int not null default 0,
  duplicate_count int not null default 0,
  imported_by uuid,
  imported_at timestamptz not null default now()
);

create table if not exists public.finance_bank_statement_lines (
  id uuid primary key default gen_random_uuid(),
  statement_id uuid not null references public.finance_bank_statements(id) on delete cascade,
  account_no text not null default '',
  line_no int not null,
  txn_date date not null,
  direction text not null,
  amount numeric(15, 0) not null,
  description text not null default '',
  reference text,
  counterparty text,
  balance numeric,
  fingerprint text not null,
  match_status text not null default 'unmatched',
  manually_unmatched boolean not null default false,
  match_kind text,
  match_ref_id uuid,
  match_confidence numeric,
  match_reason text,
  matched_by uuid,
  matched_at timestamptz,
  note text,
  created_at timestamptz default now(),
  constraint finance_bank_statement_lines_direction_check
    check (direction in ('debit', 'credit')),
  constraint finance_bank_statement_lines_amount_check check (amount > 0),
  constraint finance_bank_statement_lines_match_status_check
    check (match_status in ('unmatched', 'matched', 'ignored', 'ambiguous')),
  constraint finance_bank_statement_lines_match_kind_check
    check (
      match_kind is null
      or match_kind in ('payment', 'salary_payout_line', 'cash_fund_topup', 'manual_note')
    )
);

create index if not exists idx_finance_bank_statement_lines_txn_date
  on public.finance_bank_statement_lines (txn_date);

create index if not exists idx_finance_bank_statement_lines_status_date
  on public.finance_bank_statement_lines (match_status, txn_date);

create index if not exists idx_finance_bank_statement_lines_kind_ref
  on public.finance_bank_statement_lines (match_kind, match_ref_id);

-- Fingerprints are scoped by account: the same transaction shape on two bank
-- accounts must both survive, while overlapping exports of one account still
-- deduplicate. Missing labels use the empty account scope.
create unique index if not exists uq_finance_bank_statement_lines_account_fingerprint
  on public.finance_bank_statement_lines (account_no, fingerprint);

-- One source record can only ever be matched by one statement line. Manual
-- notes are excluded because they do not point at a source record.
create unique index if not exists uq_finance_bank_statement_lines_match_ref
  on public.finance_bank_statement_lines (match_kind, match_ref_id)
  where match_status = 'matched' and match_kind <> 'manual_note';

alter table public.finance_bank_statements enable row level security;
alter table public.finance_bank_statement_lines enable row level security;

drop policy if exists finance_bank_statements_select on public.finance_bank_statements;
create policy finance_bank_statements_select
  on public.finance_bank_statements
  for select
  to authenticated
  using (public.finance_can_view(auth.uid()));

drop policy if exists finance_bank_statement_lines_select on public.finance_bank_statement_lines;
create policy finance_bank_statement_lines_select
  on public.finance_bank_statement_lines
  for select
  to authenticated
  using (public.finance_can_view(auth.uid()));

revoke all on public.finance_bank_statements from public, anon, authenticated;
revoke all on public.finance_bank_statement_lines from public, anon, authenticated;
grant select on public.finance_bank_statements to authenticated;
grant select on public.finance_bank_statement_lines to authenticated;
grant all on public.finance_bank_statements to service_role;
grant all on public.finance_bank_statement_lines to service_role;

-- ===========================================================================
-- 2. Private helpers
-- ===========================================================================

-- Mirror of the finance editor gate: owners and finance_cost editors may
-- import and match; service_role (automation/smoke) is always allowed.
create or replace function public.finance_bank_can_edit(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(auth.role(), '') = 'service_role'
      or (
        p_user is not null
        and (
          public.has_role(p_user, 'owner')
          or public.has_module_permission(p_user, 'finance_cost', 'edit')
        )
      );
$$;

revoke all on function public.finance_bank_can_edit(uuid) from public, anon, authenticated;

-- Lightweight Vietnamese/ASCII normalizer used only for fuzzy source-record
-- hints. translate() keeps it independent of the unaccent extension.
create or replace function public.finance_bank_norm_text(p_text text)
returns text
language sql
immutable
security definer
set search_path = public, pg_temp
as $$
  select btrim(
    regexp_replace(
      lower(
        translate(
          coalesce(p_text, ''),
          'àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ',
          'aaaaaaaaaaaaaaaaadeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyy'
        )
      ),
      '[^a-z0-9]+',
      ' ',
      'g'
    )
  );
$$;

revoke all on function public.finance_bank_norm_text(text) from public, anon, authenticated;

-- ===========================================================================
-- 3. Import RPC
-- ===========================================================================

create or replace function public.finance_bank_import_statement(p_meta jsonb, p_lines jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_sha text;
  v_file_name text;
  v_account_no text;
  v_existing_id uuid;
  v_statement_id uuid;
  v_total integer;
  v_inserted integer := 0;
  v_duplicates integer := 0;
  v_row_count integer := 0;
  v_min_date date;
  v_max_date date;
  v_element jsonb;
  v_line_no integer;
  v_txn_date date;
  v_direction text;
  v_amount numeric;
  v_description text;
  v_reference text;
  v_counterparty text;
  v_balance numeric;
  v_fingerprint text;
  v_auto jsonb;
begin
  if not public.finance_bank_can_edit(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  -- Serialize imports so the SHA-256 and fingerprint checks cannot race.
  perform pg_advisory_xact_lock(hashtext('finance_bank_import'));

  if p_meta is null or jsonb_typeof(p_meta) <> 'object' then
    raise exception 'invalid_meta' using errcode = '22023';
  end if;

  v_sha := lower(btrim(coalesce(p_meta ->> 'file_sha256', '')));
  if v_sha !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_file_sha256' using errcode = '22023';
  end if;

  v_file_name := btrim(coalesce(p_meta ->> 'file_name', ''));
  if v_file_name = '' or length(v_file_name) > 500 then
    raise exception 'invalid_file_name' using errcode = '22023';
  end if;

  v_account_no := nullif(
    btrim(coalesce(p_meta ->> 'account_no', p_meta ->> 'accountNo', '')),
    ''
  );

  if p_lines is null
     or jsonb_typeof(p_lines) <> 'array'
     or jsonb_array_length(p_lines) < 1
     or jsonb_array_length(p_lines) > 5000 then
    raise exception 'invalid_lines' using errcode = '22023';
  end if;

  v_total := jsonb_array_length(p_lines);

  select id into v_existing_id
  from public.finance_bank_statements
  where file_sha256 = v_sha;

  if v_existing_id is not null then
    return jsonb_build_object(
      'ok', true,
      'duplicate_file', true,
      'statement_id', v_existing_id,
      'inserted', 0,
      'duplicates', v_total,
      'matched', 0,
      'ambiguous', 0,
      'unmatched', 0
    );
  end if;

  -- First pass: server-side validation and period detection.
  for v_element in select value from jsonb_array_elements(p_lines) loop
    if jsonb_typeof(v_element) <> 'object' then
      raise exception 'invalid_line' using errcode = '22023';
    end if;

    v_line_no := nullif(v_element ->> 'lineNo', '')::integer;
    if v_line_no is null or v_line_no < 1 then
      raise exception 'invalid_line_no' using errcode = '22023';
    end if;

    if coalesce(v_element ->> 'txnDate', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      raise exception 'invalid_txn_date' using errcode = '22023';
    end if;
    begin
      v_txn_date := (v_element ->> 'txnDate')::date;
    exception when others then
      raise exception 'invalid_txn_date' using errcode = '22023';
    end;

    v_direction := lower(coalesce(v_element ->> 'direction', ''));
    if v_direction not in ('debit', 'credit') then
      raise exception 'invalid_direction' using errcode = '22023';
    end if;

    v_amount := (v_element ->> 'amount')::numeric;
    if v_amount is null
       or v_amount <= 0
       or v_amount >= 10000000000000
       or v_amount <> trunc(v_amount) then
      raise exception 'invalid_amount' using errcode = '22023';
    end if;

    v_description := coalesce(v_element ->> 'description', '');
    if length(v_description) > 1000 then
      raise exception 'description_too_long' using errcode = '22023';
    end if;

    v_reference := nullif(btrim(coalesce(v_element ->> 'reference', '')), '');
    v_counterparty := nullif(btrim(coalesce(v_element ->> 'counterparty', '')), '');

    if nullif(btrim(coalesce(v_element ->> 'balance', '')), '') is not null then
      begin
        v_balance := (v_element ->> 'balance')::numeric;
      exception when others then
        raise exception 'invalid_balance' using errcode = '22023';
      end;
    else
      v_balance := null;
    end if;

    v_fingerprint := btrim(coalesce(v_element ->> 'fingerprint', ''));
    if v_fingerprint = '' or length(v_fingerprint) > 300 then
      raise exception 'invalid_fingerprint' using errcode = '22023';
    end if;

    v_min_date := least(coalesce(v_min_date, v_txn_date), v_txn_date);
    v_max_date := greatest(coalesce(v_max_date, v_txn_date), v_txn_date);
  end loop;

  insert into public.finance_bank_statements (
    account_no,
    bank_hint,
    file_name,
    file_sha256,
    period_from,
    period_to,
    opening_balance,
    closing_balance,
    line_count,
    inserted_count,
    duplicate_count,
    imported_by
  ) values (
    v_account_no,
    nullif(btrim(coalesce(p_meta ->> 'bank_hint', p_meta ->> 'bankHint', '')), ''),
    v_file_name,
    v_sha,
    coalesce(
      nullif(btrim(coalesce(p_meta ->> 'period_from', '')), '')::date,
      v_min_date
    ),
    coalesce(
      nullif(btrim(coalesce(p_meta ->> 'period_to', '')), '')::date,
      v_max_date
    ),
    nullif(btrim(coalesce(p_meta ->> 'opening_balance', '')), '')::numeric,
    nullif(btrim(coalesce(p_meta ->> 'closing_balance', '')), '')::numeric,
    v_total,
    0,
    0,
    auth.uid()
  )
  returning id into v_statement_id;

  -- Second pass: insert. A conflicting fingerprint belongs to an overlapping
  -- earlier file for the same account and is skipped rather than duplicated.
  for v_element in select value from jsonb_array_elements(p_lines) loop
    insert into public.finance_bank_statement_lines (
      statement_id,
      account_no,
      line_no,
      txn_date,
      direction,
      amount,
      description,
      reference,
      counterparty,
      balance,
      fingerprint
    ) values (
      v_statement_id,
      coalesce(v_account_no, ''),
      (v_element ->> 'lineNo')::integer,
      (v_element ->> 'txnDate')::date,
      lower(v_element ->> 'direction'),
      (v_element ->> 'amount')::numeric,
      coalesce(v_element ->> 'description', ''),
      nullif(btrim(coalesce(v_element ->> 'reference', '')), ''),
      nullif(btrim(coalesce(v_element ->> 'counterparty', '')), ''),
      nullif(btrim(coalesce(v_element ->> 'balance', '')), '')::numeric,
      btrim(v_element ->> 'fingerprint')
    )
    on conflict (account_no, fingerprint) do nothing;

    get diagnostics v_row_count = row_count;
    v_inserted := v_inserted + v_row_count;
  end loop;

  v_duplicates := v_total - v_inserted;

  update public.finance_bank_statements
  set inserted_count = v_inserted,
      duplicate_count = v_duplicates
  where id = v_statement_id;

  v_auto := public.finance_bank_auto_match(v_min_date - 7, v_max_date + 7);

  return jsonb_build_object(
    'ok', true,
    'duplicate_file', false,
    'statement_id', v_statement_id,
    'inserted', v_inserted,
    'duplicates', v_duplicates,
    'matched', coalesce((v_auto ->> 'matched')::integer, 0),
    'ambiguous', coalesce((v_auto ->> 'ambiguous')::integer, 0),
    'unmatched', coalesce((v_auto ->> 'unmatched')::integer, 0)
  );
end;
$$;

revoke all on function public.finance_bank_import_statement(jsonb, jsonb) from public, anon;
grant execute on function public.finance_bank_import_statement(jsonb, jsonb)
  to authenticated, service_role;

-- ===========================================================================
-- 4. Automatic one-to-one matcher
-- ===========================================================================
-- Salary payout date note: salary_payout_lines has no transfer date of its
-- own. The CEO transfer is recorded on salary_payouts.ceo_paid_at, so this
-- matcher uses the Vietnam calendar date of
-- coalesce(ceo_paid_at, matched_at, created_at).

create or replace function public.finance_bank_auto_match(p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_line record;
  v_candidates jsonb;
  v_best numeric;
  v_tie_count integer;
  v_top jsonb;
  v_kind text;
  v_ref_id uuid;
  v_reason text;
  v_ambiguity_reason text;
  v_pass integer := 0;
  v_changed boolean;
  v_processed integer;
  v_matched integer;
  v_ambiguous integer;
  v_unmatched integer;
  v_matched_amount numeric;
begin
  if not public.finance_bank_can_edit(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'invalid_range' using errcode = '22023';
  end if;

  -- Serialize with imports and manual match/unmatch so a candidate snapshot
  -- cannot overwrite a user decision made concurrently.
  perform pg_advisory_xact_lock(hashtext('finance_bank_import'));

  -- Resolve ties by re-running until no line changes. Matching a source
  -- record removes it from later candidate sets, so an earlier ambiguous line
  -- can become the only remaining claimant. Lines that a user manually
  -- unmatched are excluded so a later overlapping import cannot undo the
  -- correction.
  loop
    v_pass := v_pass + 1;
    if v_pass > 10000 then
      raise exception 'auto_match_did_not_converge' using errcode = '54000';
    end if;

    v_changed := false;

    for v_line in
      select *
      from public.finance_bank_statement_lines
      where direction = 'debit'
        and match_status in ('unmatched', 'ambiguous')
        and manually_unmatched = false
        and txn_date between p_from and p_to
      order by txn_date, line_no, id
    loop
      select jsonb_agg(
        jsonb_build_object(
          'kind', c.kind,
          'ref_id', c.ref_id,
          'score', c.score,
          'reason', c.reason
        )
        order by c.score desc, c.kind, c.ref_id
      )
      into v_candidates
      from (
        -- (a) bank-transfer payments
        select
          'payment'::text as kind,
          p.id as ref_id,
          calc.score,
          calc.reason
        from public.payments p
        left join public.suppliers s on s.id = p.supplier_id
        cross join lateral (
          select
            regexp_replace(coalesce(p.reference_number, ''), '[^0-9]', '', 'g') as ref_digits,
            lower(regexp_replace(coalesce(p.reference_number, ''), '[^A-Za-z0-9]', '', 'g')) as ref_alnum,
            lower(regexp_replace(
              coalesce(v_line.reference, '') || coalesce(v_line.description, ''),
              '[^A-Za-z0-9]', '', 'g'
            )) as line_alnum,
            regexp_replace(
              coalesce(v_line.reference, '') || ' ' || coalesce(v_line.description, ''),
              '[^0-9]',
              '',
              'g'
            ) as line_digits,
            public.finance_bank_norm_text(coalesce(s.name, '')) as supplier_name_norm,
            public.finance_bank_norm_text(coalesce(s.bank_account_name, '')) as supplier_bank_norm,
            public.finance_bank_norm_text(
              coalesce(v_line.description, '') || ' ' || coalesce(v_line.counterparty, '')
            ) as line_norm
        ) n
        cross join lateral (
          select
            (case
               when ((length(n.ref_digits) >= 6 and position(n.ref_digits in n.line_digits) > 0)
                 or (length(n.ref_alnum) >= 8 and position(n.ref_alnum in n.line_alnum) > 0))
               then 1.0
               else 0.8
             end)
            + (case
                 when (length(n.supplier_name_norm) >= 3
                       and position(n.supplier_name_norm in n.line_norm) > 0)
                   or (length(n.supplier_bank_norm) >= 3
                       and position(n.supplier_bank_norm in n.line_norm) > 0)
                 then 0.1
                 else 0.0
               end) as score,
            'amount+date'
            || (case
                  when ((length(n.ref_digits) >= 6 and position(n.ref_digits in n.line_digits) > 0)
                 or (length(n.ref_alnum) >= 8 and position(n.ref_alnum in n.line_alnum) > 0))
                  then '+reference'
                  else ''
                end)
            || (case
                  when (length(n.supplier_name_norm) >= 3
                        and position(n.supplier_name_norm in n.line_norm) > 0)
                    or (length(n.supplier_bank_norm) >= 3
                        and position(n.supplier_bank_norm in n.line_norm) > 0)
                  then '+supplier'
                  else ''
                end) as reason
        ) calc
        where p.payment_method = 'bank_transfer'
          and p.amount = v_line.amount
          and p.payment_date between v_line.txn_date - 3 and v_line.txn_date + 1
          and not exists (
            select 1
            from public.finance_bank_statement_lines l2
            where l2.match_status = 'matched'
              and l2.match_kind = 'payment'
              and l2.match_ref_id = p.id
              and l2.id <> v_line.id
          )

        union all

        -- (b) salary payout lines, dated by the CEO transfer / receipt match
        select
          'salary_payout_line'::text as kind,
          l.id as ref_id,
          calc.score,
          calc.reason
        from public.salary_payout_lines l
        join public.salary_payouts sp on sp.id = l.payout_id
        cross join lateral (
          select
            public.finance_bank_norm_text(coalesce(l.receipt_reference, '')) as ref_norm,
            public.finance_bank_norm_text(coalesce(v_line.description, '')) as line_norm,
            public.finance_bank_norm_text(coalesce(l.employee_name, '')) as name_norm,
            public.finance_bank_norm_text(
              coalesce(v_line.description, '') || ' ' || coalesce(v_line.counterparty, '')
            ) as full_norm
        ) r
        cross join lateral (
          select
            (0.8
              + (case when length(r.ref_norm) >= 3 and position(r.ref_norm in r.line_norm) > 0
                      then 0.1 else 0.0 end)
              + (case when length(r.name_norm) >= 3 and position(r.name_norm in r.full_norm) > 0
                      then 0.1 else 0.0 end)
              + (case when r.full_norm ~ '(^| )(luong|salary|payroll)( |$)'
                      then 0.05 else 0.0 end)) as score,
            'amount+date'
            || (case when length(r.ref_norm) >= 3 and position(r.ref_norm in r.line_norm) > 0
                     then '+receipt_reference' else '' end)
            || (case when length(r.name_norm) >= 3 and position(r.name_norm in r.full_norm) > 0
                     then '+name' else '' end)
            || (case when r.full_norm ~ '(^| )(luong|salary|payroll)( |$)'
                     then '+keyword' else '' end) as reason
        ) calc
        where coalesce(l.receipt_amount, l.net_pay) = v_line.amount
          and (
            coalesce(sp.ceo_paid_at, l.matched_at, sp.created_at)
              at time zone 'Asia/Ho_Chi_Minh'
          )::date between v_line.txn_date - 3 and v_line.txn_date + 1
          and not exists (
            select 1
            from public.finance_bank_statement_lines l2
            where l2.match_status = 'matched'
              and l2.match_kind = 'salary_payout_line'
              and l2.match_ref_id = l.id
              and l2.id <> v_line.id
          )

        union all

        -- (c) cash-fund topups
        select
          'cash_fund_topup'::text as kind,
          t.id as ref_id,
          (0.75 + (case when kw.hit then 0.1 else 0.0 end))::numeric as score,
          ('amount+date+cash_topup' || (case when kw.hit then '+keyword' else '' end))::text as reason
        from public.cash_fund_topups t
        cross join lateral (
          select public.finance_bank_norm_text(
                   coalesce(v_line.description, '') || ' ' || coalesce(v_line.counterparty, '')
                 ) ~ '(^| )(rut tien|rut tm|tien mat|atm|cash|nop quy)( |$)' as hit
        ) kw
        where t.amount = v_line.amount
          and t.topup_date between v_line.txn_date - 2 and v_line.txn_date + 2
          and not exists (
            select 1
            from public.finance_bank_statement_lines l2
            where l2.match_status = 'matched'
              and l2.match_kind = 'cash_fund_topup'
              and l2.match_ref_id = t.id
              and l2.id <> v_line.id
          )
      ) c;

      if v_candidates is null or jsonb_array_length(v_candidates) = 0 then
        if v_line.match_status <> 'unmatched' then
          update public.finance_bank_statement_lines
          set match_status = 'unmatched',
              match_kind = null,
              match_ref_id = null,
              match_confidence = null,
              match_reason = null,
              matched_by = null,
              matched_at = null
          where id = v_line.id;

          v_changed := true;
        end if;
      else
        v_best := (v_candidates -> 0 ->> 'score')::numeric;

        select count(*)
        into v_tie_count
        from jsonb_array_elements(v_candidates) as t(elem)
        where (t.elem ->> 'score')::numeric = v_best;

        if v_tie_count = 1 then
          v_top := v_candidates -> 0;
          v_kind := v_top ->> 'kind';
          v_ref_id := (v_top ->> 'ref_id')::uuid;
          v_reason := v_top ->> 'reason';

          -- A record (payment, salary line or cash top-up) matched on amount+date
          -- alone is too weak to confirm silently; leave it for a human instead of guessing.
          if v_reason !~ '\+(reference|supplier|receipt_reference|name|keyword)' then
            v_ambiguity_reason :=
              'needs review: amount+date only (no reference, name or keyword match)';

            if v_line.match_status <> 'ambiguous'
               or v_line.match_reason is distinct from v_ambiguity_reason
               or v_line.match_confidence is distinct from v_best then
              update public.finance_bank_statement_lines
              set match_status = 'ambiguous',
                  match_kind = null,
                  match_ref_id = null,
                  match_confidence = v_best,
                  match_reason = v_ambiguity_reason,
                  matched_by = null,
                  matched_at = null
              where id = v_line.id;

              v_changed := true;
            end if;
          else
            update public.finance_bank_statement_lines
            set match_status = 'matched',
                match_kind = v_kind,
                match_ref_id = v_ref_id,
                match_confidence = v_best,
                match_reason = v_reason,
                matched_by = auth.uid(),
                matched_at = now()
            where id = v_line.id;

            v_changed := true;
          end if;
        else
          select 'ambiguous: ' || string_agg(
                   format('%s:%s', t.ord, t.elem ->> 'kind'),
                   ', '
                   order by t.ord
                 )
          into v_ambiguity_reason
          from jsonb_array_elements(v_candidates) with ordinality as t(elem, ord)
          where (t.elem ->> 'score')::numeric = v_best;

          if v_line.match_status <> 'ambiguous'
             or v_line.match_reason is distinct from v_ambiguity_reason
             or v_line.match_confidence is distinct from v_best then
            update public.finance_bank_statement_lines
            set match_status = 'ambiguous',
                match_kind = null,
                match_ref_id = null,
                match_confidence = v_best,
                match_reason = v_ambiguity_reason,
                matched_by = null,
                matched_at = null
            where id = v_line.id;

            v_changed := true;
          end if;
        end if;
      end if;
    end loop;

    exit when not v_changed;
  end loop;

  -- Return the final status of every debit line in the requested window.
  select
    (count(*))::integer,
    (count(*) filter (where match_status = 'matched'))::integer,
    coalesce(sum(amount) filter (where match_status = 'matched'), 0),
    (count(*) filter (where match_status = 'ambiguous'))::integer,
    (count(*) filter (where match_status = 'unmatched'))::integer
  into
    v_processed,
    v_matched,
    v_matched_amount,
    v_ambiguous,
    v_unmatched
  from public.finance_bank_statement_lines
  where direction = 'debit'
    and txn_date between p_from and p_to;

  return jsonb_build_object(
    'ok', true,
    'processed', v_processed,
    'matched', v_matched,
    'ambiguous', v_ambiguous,
    'unmatched', v_unmatched,
    'matched_amount', v_matched_amount
  );
end;
$$;

revoke all on function public.finance_bank_auto_match(date, date) from public, anon;
grant execute on function public.finance_bank_auto_match(date, date)
  to authenticated, service_role;

-- ===========================================================================
-- 5. Reconciliation read RPC
-- ===========================================================================

create or replace function public.finance_bank_reconciliation(p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_statements jsonb;
  v_unmatched jsonb;
  v_payments jsonb;
  v_double jsonb;
  v_credits jsonb;
  v_matched jsonb;
  v_coverage_from date;
  v_coverage_to date;
  v_debit_total numeric;
  v_credit_total numeric;
  v_debit_count integer;
  v_credit_count integer;
  v_matched_count integer;
  v_matched_amount numeric;
  v_unmatched_count integer;
  v_unmatched_amount numeric;
  v_ambiguous_count integer;
  v_ignored_count integer;
begin
  if not public.finance_can_view(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'invalid_range' using errcode = '22023';
  end if;

  if (p_to - p_from + 1) > 370 then
    raise exception 'range_too_large' using errcode = '22023';
  end if;

  select
    coalesce(sum(amount) filter (where direction = 'debit'), 0),
    coalesce(sum(amount) filter (where direction = 'credit'), 0),
    (count(*) filter (where direction = 'debit'))::integer,
    (count(*) filter (where direction = 'credit'))::integer,
    (count(*) filter (where match_status = 'matched'))::integer,
    coalesce(sum(amount) filter (where match_status = 'matched'), 0),
    (count(*) filter (where match_status = 'unmatched' and direction = 'debit'))::integer,
    coalesce(sum(amount) filter (where match_status = 'unmatched' and direction = 'debit'), 0),
    (count(*) filter (where match_status = 'ambiguous' and direction = 'debit'))::integer,
    (count(*) filter (where match_status = 'ignored'))::integer,
    min(txn_date),
    max(txn_date)
  into
    v_debit_total,
    v_credit_total,
    v_debit_count,
    v_credit_count,
    v_matched_count,
    v_matched_amount,
    v_unmatched_count,
    v_unmatched_amount,
    v_ambiguous_count,
    v_ignored_count,
    v_coverage_from,
    v_coverage_to
  from public.finance_bank_statement_lines
  where txn_date between p_from and p_to;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', s.id,
        'file_name', s.file_name,
        'account_no', s.account_no,
        'period_from', s.period_from,
        'period_to', s.period_to,
        'opening_balance', s.opening_balance,
        'closing_balance', s.closing_balance,
        'imported_at', s.imported_at
      )
      order by s.imported_at desc, s.id
    ),
    '[]'::jsonb
  )
  into v_statements
  from public.finance_bank_statements s
  where (s.period_from is null or s.period_from <= p_to)
    and (s.period_to is null or s.period_to >= p_from);

  select coalesce(jsonb_agg(q.row_json order by q.txn_date, q.line_no, q.id), '[]'::jsonb)
  into v_unmatched
  from (
    select
      jsonb_build_object(
        'id', l.id,
        'statement_id', l.statement_id,
        'line_no', l.line_no,
        'txn_date', l.txn_date,
        'amount', l.amount,
        'description', l.description,
        'reference', l.reference,
        'counterparty', l.counterparty,
        'balance', l.balance,
        'match_status', l.match_status,
        'match_reason', l.match_reason,
        'manually_unmatched', l.manually_unmatched
      ) as row_json,
      l.txn_date,
      l.line_no,
      l.id
    from public.finance_bank_statement_lines l
    where l.direction = 'debit'
      and l.match_status in ('unmatched', 'ambiguous')
      and l.txn_date between p_from and p_to
    order by l.txn_date, l.line_no, l.id
    limit 500
  ) q;

  select coalesce(jsonb_agg(q.row_json order by q.payment_date desc, q.id), '[]'::jsonb)
  into v_payments
  from (
    select
      jsonb_build_object(
        'id', p.id,
        'payment_number', p.payment_number,
        'payment_date', p.payment_date,
        'amount', p.amount,
        'supplier_name', s.name,
        'reference_number', p.reference_number,
        'payment_request_numbers', coalesce(alloc.request_numbers, '[]'::jsonb)
      ) as row_json,
      p.payment_date,
      p.id
    from public.payments p
    left join public.suppliers s on s.id = p.supplier_id
    left join lateral (
      select jsonb_agg(pr.request_number order by pr.request_number) as request_numbers
      from public.payment_allocations pa
      join public.payment_requests pr on pr.id = pa.payment_request_id
      where pa.payment_id = p.id
    ) alloc on true
    where p.payment_method = 'bank_transfer'
      and v_coverage_from is not null
      and v_coverage_to is not null
      and p.payment_date between v_coverage_from and v_coverage_to
      and not exists (
        select 1
        from public.finance_bank_statement_lines l
        where l.match_status = 'matched'
          and l.match_kind = 'payment'
          and l.match_ref_id = p.id
      )
  ) q;

  with candidate_lines as (
    select
      l.id,
      l.txn_date,
      l.amount,
      l.description,
      l.counterparty,
      public.finance_bank_norm_text(
        coalesce(
          nullif(btrim(l.counterparty), ''),
          left(coalesce(l.description, ''), 80)
        )
      ) as group_key
    from public.finance_bank_statement_lines l
    where l.direction = 'debit'
      and l.amount >= 200000
      and l.txn_date between p_from and p_to
  ),
  line_groups as (
    select
      amount,
      group_key,
      count(*) as line_count,
      min(txn_date) as first_date,
      max(txn_date) as last_date,
      jsonb_agg(
        jsonb_build_object(
          'line_id', id,
          'txn_date', txn_date,
          'amount', amount,
          'description', description,
          'counterparty', counterparty
        )
        order by txn_date, id
      ) as lines
    from candidate_lines
    where group_key <> ''
    group by amount, group_key
    having count(*) >= 2
       and (max(txn_date) - min(txn_date)) <= 7
  ),
  request_groups as (
    select
      pa.payment_request_id,
      max(pr.request_number) as request_number,
      count(distinct p.id) as payment_count,
      coalesce(sum(pa.amount), 0) as total_paid,
      max(pr.total_amount) as request_total,
      count(distinct p.amount) as distinct_payment_amounts,
      jsonb_agg(distinct jsonb_build_object(
        'payment_id', p.id,
        'payment_number', p.payment_number,
        'line_id', l.id,
        'txn_date', l.txn_date,
        'amount', l.amount
      )) as lines
    from public.finance_bank_statement_lines l
    join public.payments p
      on p.id = l.match_ref_id
     and l.match_kind = 'payment'
     and l.match_status = 'matched'
    join public.payment_allocations pa on pa.payment_id = p.id
    left join public.payment_requests pr on pr.id = pa.payment_request_id
    where l.txn_date between p_from and p_to
    group by pa.payment_request_id
    having count(distinct p.id) >= 2
       and (
         (
           max(pr.total_amount) is not null
           and coalesce(sum(pa.amount), 0) > max(pr.total_amount)
         )
         or (
           count(distinct p.amount) = 1
           and (max(l.txn_date) - min(l.txn_date)) <= 7
         )
       )
  )
  select coalesce(jsonb_agg(g.group_json order by g.sort_key, g.group_json::text), '[]'::jsonb)
  into v_double
  from (
    select
      jsonb_build_object(
        'kind', 'same_amount_counterparty',
        'amount', amount,
        'group_key', group_key,
        'count', line_count,
        'first_date', first_date,
        'last_date', last_date,
        'lines', lines
      ) as group_json,
      first_date as sort_key
    from line_groups

    union all

    select
      jsonb_build_object(
        'kind', 'same_payment_request',
        'payment_request_id', payment_request_id,
        'payment_request_number', request_number,
        'count', payment_count,
        'total_paid', total_paid,
        'request_total', request_total,
        'lines', lines
      ) as group_json,
      current_date as sort_key
    from request_groups
  ) g;

  select coalesce(jsonb_agg(q.row_json order by q.txn_date desc, q.line_no desc, q.id), '[]'::jsonb)
  into v_credits
  from (
    select
      jsonb_build_object(
        'id', l.id,
        'txn_date', l.txn_date,
        'amount', l.amount,
        'description', l.description,
        'counterparty', l.counterparty,
        'reference', l.reference
      ) as row_json,
      l.txn_date,
      l.line_no,
      l.id
    from public.finance_bank_statement_lines l
    where l.direction = 'credit'
      and l.txn_date between p_from and p_to
    order by l.txn_date desc, l.line_no desc, l.id
    limit 500
  ) q;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', m.id,
        'txn_date', m.txn_date,
        'amount', m.amount,
        'description', m.description,
        'counterparty', m.counterparty,
        'match_kind', m.match_kind,
        'ref_number', m.ref_number,
        'match_confidence', m.match_confidence,
        'match_reason', m.match_reason,
        'match_status', m.match_status,
        'matched_at', m.matched_at,
        'note', m.note,
        'manually_unmatched', m.manually_unmatched
      )
      order by m.matched_at desc nulls last, m.txn_date desc, m.line_no desc
    ),
    '[]'::jsonb
  )
  into v_matched
  from (
    select
      l.*,
      case l.match_kind
        when 'payment' then p.payment_number
        when 'salary_payout_line' then spl.employee_name
        when 'cash_fund_topup' then to_char(cft.topup_date, 'YYYY-MM-DD')
        when 'manual_note' then l.note
        else null
      end as ref_number
    from public.finance_bank_statement_lines l
    left join public.payments p
      on l.match_kind = 'payment' and p.id = l.match_ref_id
    left join public.salary_payout_lines spl
      on l.match_kind = 'salary_payout_line' and spl.id = l.match_ref_id
    left join public.cash_fund_topups cft
      on l.match_kind = 'cash_fund_topup' and cft.id = l.match_ref_id
    where l.match_status in ('matched', 'ignored')
      and l.txn_date between p_from and p_to
    order by l.matched_at desc nulls last, l.txn_date desc, l.line_no desc
    limit 500
  ) m;

  return jsonb_build_object(
    'summary', jsonb_build_object(
      'from', p_from,
      'to', p_to,
      'statements', v_statements,
      'debit_total', v_debit_total,
      'credit_total', v_credit_total,
      'debit_count', v_debit_count,
      'credit_count', v_credit_count,
      'credits_truncated', (v_credit_count > 500),
      'matched_count', v_matched_count,
      'matched_amount', v_matched_amount,
      'matched_truncated', (v_matched_count > 500),
      'unmatched_count', v_unmatched_count,
      'unmatched_truncated', (v_unmatched_count + v_ambiguous_count > 500),
      'unmatched_amount', v_unmatched_amount,
      'ambiguous_count', v_ambiguous_count,
      'ignored_count', v_ignored_count,
      'coverage_from', v_coverage_from,
      'coverage_to', v_coverage_to
    ),
    'unmatched_debits', v_unmatched,
    'app_payments_not_in_bank', v_payments,
    'suspected_double_payments', v_double,
    'credits', v_credits,
    'matched', v_matched
  );
end;
$$;

revoke all on function public.finance_bank_reconciliation(date, date) from public, anon;
grant execute on function public.finance_bank_reconciliation(date, date)
  to authenticated, service_role;

-- ===========================================================================
-- 6. Manual match / unmatch / ignore / note RPC
-- ===========================================================================

create or replace function public.finance_bank_set_match(
  p_line_id uuid,
  p_action text,
  p_kind text default null,
  p_ref_id uuid default null,
  p_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_line public.finance_bank_statement_lines%rowtype;
  v_action text;
  v_kind text;
  v_note text;
  v_amount numeric;
begin
  if not public.finance_bank_can_edit(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  -- The same transaction-level lock as import/auto-match keeps a manual
  -- decision from being overwritten by a concurrent candidate scan.
  perform pg_advisory_xact_lock(hashtext('finance_bank_import'));

  select *
  into v_line
  from public.finance_bank_statement_lines
  where id = p_line_id
  for update;

  if not found then
    raise exception 'line_not_found' using errcode = 'P0002';
  end if;

  v_action := lower(coalesce(p_action, ''));
  v_kind := nullif(lower(btrim(coalesce(p_kind, ''))), '');
  v_note := nullif(btrim(coalesce(p_note, '')), '');

  -- Outgoing source records (payments, salary payouts, cash topups) can only
  -- reconcile debit lines. Credits may still be unmatch'ed to undo legacy data.
  if v_action in ('match', 'ignore', 'note') and v_line.direction <> 'debit' then
    raise exception 'action_requires_debit_line' using errcode = '22023';
  end if;

  if v_action = 'unmatch' then
    update public.finance_bank_statement_lines
    set match_status = 'unmatched',
        -- Only a correction of an actual match should be sticky. Un-ignoring a
        -- line must leave it eligible for future automatic matching.
        manually_unmatched = (v_line.match_status = 'matched'),
        match_kind = null,
        match_ref_id = null,
        match_confidence = null,
        match_reason = null,
        matched_by = null,
        matched_at = null,
        note = null
    where id = p_line_id;

    return jsonb_build_object('ok', true, 'action', 'unmatch', 'line_id', p_line_id);
  end if;

  if v_action = 'ignore' then
    if v_note is null then
      raise exception 'note_required_for_ignore' using errcode = '22023';
    end if;

    update public.finance_bank_statement_lines
    set match_status = 'ignored',
        manually_unmatched = false,
        match_kind = null,
        match_ref_id = null,
        match_confidence = null,
        match_reason = 'ignored: ' || v_note,
        matched_by = auth.uid(),
        matched_at = now(),
        note = v_note
    where id = p_line_id;

    return jsonb_build_object('ok', true, 'action', 'ignore', 'line_id', p_line_id);
  end if;

  if v_action = 'note' then
    if v_note is null then
      raise exception 'note_required_for_note' using errcode = '22023';
    end if;

    update public.finance_bank_statement_lines
    set match_status = 'matched',
        manually_unmatched = false,
        match_kind = 'manual_note',
        match_ref_id = null,
        match_confidence = 1.0,
        match_reason = v_note,
        matched_by = auth.uid(),
        matched_at = now(),
        note = v_note
    where id = p_line_id;

    return jsonb_build_object('ok', true, 'action', 'note', 'line_id', p_line_id);
  end if;

  if v_action = 'match' then
    if v_kind is null
       or v_kind not in ('payment', 'salary_payout_line', 'cash_fund_topup') then
      raise exception 'invalid_match_kind' using errcode = '22023';
    end if;

    if p_ref_id is null then
      raise exception 'match_ref_required' using errcode = '22023';
    end if;

    if v_kind = 'payment' then
      select amount into v_amount from public.payments where id = p_ref_id;
    elsif v_kind = 'salary_payout_line' then
      select coalesce(receipt_amount, net_pay)
      into v_amount
      from public.salary_payout_lines
      where id = p_ref_id;
    else
      select amount into v_amount from public.cash_fund_topups where id = p_ref_id;
    end if;

    if not found then
      raise exception 'match_reference_not_found' using errcode = 'P0002';
    end if;

    if v_amount is distinct from v_line.amount and v_note is null then
      raise exception 'match_amount_mismatch' using errcode = '22023';
    end if;

    if exists (
      select 1
      from public.finance_bank_statement_lines l
      where l.match_status = 'matched'
        and l.match_kind = v_kind
        and l.match_ref_id = p_ref_id
        and l.id <> p_line_id
    ) then
      raise exception 'match_reference_already_matched' using errcode = '23505';
    end if;

    update public.finance_bank_statement_lines
    set match_status = 'matched',
        manually_unmatched = false,
        match_kind = v_kind,
        match_ref_id = p_ref_id,
        match_confidence = 1.0,
        match_reason = coalesce(v_note, 'manual match'),
        matched_by = auth.uid(),
        matched_at = now(),
        note = v_note
    where id = p_line_id;

    return jsonb_build_object(
      'ok', true,
      'action', 'match',
      'line_id', p_line_id,
      'match_kind', v_kind,
      'match_ref_id', p_ref_id
    );
  end if;

  raise exception 'invalid_action' using errcode = '22023';
end;
$$;

revoke all on function public.finance_bank_set_match(uuid, text, text, uuid, text)
  from public, anon;
grant execute on function public.finance_bank_set_match(uuid, text, text, uuid, text)
  to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- Candidate records for one bank debit, so a reviewer can pick instead of
-- searching. Same amount, within 10 days, not already matched elsewhere.
-- ----------------------------------------------------------------------------
create or replace function public.finance_bank_line_candidates(p_line_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_line public.finance_bank_statement_lines%rowtype;
begin
  if not public.finance_can_view(auth.uid()) then
    raise exception 'insufficient_privilege' using errcode = '42501';
  end if;

  select * into v_line from public.finance_bank_statement_lines where id = p_line_id;
  if not found or v_line.direction <> 'debit' then
    return '[]'::jsonb;
  end if;

  return coalesce((
    select jsonb_agg(to_jsonb(c) order by c.day_gap, c.kind, c.ref_id)
    from (
      select x.*, abs(x.record_date - v_line.txn_date) as day_gap
      from (
        select 'payment'::text as kind, p.id as ref_id, p.payment_number::text as label,
               s.name::text as party, p.payment_date as record_date, p.amount
        from public.payments p
        left join public.suppliers s on s.id = p.supplier_id
        where p.payment_method = 'bank_transfer' and p.amount = v_line.amount
        union all
        select 'salary_payout_line', l.id, 'Salary ' || l.employee_code, l.employee_name,
               (coalesce(sp.ceo_paid_at, l.matched_at, sp.created_at)
                  at time zone 'Asia/Ho_Chi_Minh')::date,
               coalesce(l.receipt_amount, l.net_pay)
        from public.salary_payout_lines l
        join public.salary_payouts sp on sp.id = l.payout_id
        where coalesce(l.receipt_amount, l.net_pay) = v_line.amount
        union all
        select 'cash_fund_topup', t.id, 'Cash fund top-up', t.notes, t.topup_date, t.amount
        from public.cash_fund_topups t
        where t.amount = v_line.amount
      ) x
      where x.record_date between v_line.txn_date - 10 and v_line.txn_date + 10
        and not exists (
          select 1 from public.finance_bank_statement_lines m
          where m.match_status = 'matched' and m.match_kind = x.kind and m.match_ref_id = x.ref_id
        )
      order by abs(x.record_date - v_line.txn_date)
      limit 20
    ) c
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.finance_bank_line_candidates(uuid) from public, anon;
grant execute on function public.finance_bank_line_candidates(uuid) to authenticated, service_role;
