-- ============================================================================
-- Migration: Bếp BN employee bank accounts (server + data only, no UI)
--
-- One bank account per employee_code, shared by every payroll period. The
-- table is never readable or writable directly by the browser: all access goes
-- through the three SECURITY DEFINER RPCs below.
--
--   (a) list_payroll_bn_employee_bank_accounts()  — owner, payroll edit,
--                                                   salary_cash view/edit
--   (b) upsert_payroll_bn_employee_bank_account() — owner or payroll edit
--   (c) delete_payroll_bn_employee_bank_account() — owner or payroll edit
--
-- This migration has NOT been applied to production. It does not touch the
-- payroll, payslip or attendance tables and it does not add UI.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- (a) payroll_bn_employee_bank_accounts — bank account per employee
-- ---------------------------------------------------------------------------
create table if not exists public.payroll_bn_employee_bank_accounts (
  employee_code text primary key check (btrim(employee_code) <> ''),
  bank_name text not null check (
    char_length(
      btrim(regexp_replace(bank_name, '[[:space:]' || chr(160) || ']+', ' ', 'g'))
    ) between 2 and 80
  ),
  account_number text not null check (account_number ~ '^[0-9]{6,20}$'),
  account_holder text not null check (
    char_length(
      btrim(regexp_replace(account_holder, '[[:space:]' || chr(160) || ']+', ' ', 'g'))
    ) between 2 and 120
  ),
  updated_at timestamptz not null default now(),
  updated_by uuid
);

alter table public.payroll_bn_employee_bank_accounts enable row level security;

-- No policies and no browser table grants on purpose: every read and write
-- goes through the SECURITY DEFINER RPCs below.
revoke all on public.payroll_bn_employee_bank_accounts from public, anon, authenticated;
grant all on public.payroll_bn_employee_bank_accounts to service_role;

comment on table public.payroll_bn_employee_bank_accounts
  is 'Bank account per employee_code, independent of payroll periods. Browser access is RPC-only (list/upsert/delete).';

-- ---------------------------------------------------------------------------
-- (b) list_payroll_bn_employee_bank_accounts — read every saved account
-- ---------------------------------------------------------------------------
create or replace function public.list_payroll_bn_employee_bank_accounts()
returns table(
  employee_code text,
  bank_name text,
  account_number text,
  account_holder text,
  updated_at timestamptz
)
language plpgsql
security definer
stable
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
begin
  if not (
    public.has_role(v_uid, 'owner')
    or public.has_module_permission(v_uid, 'payroll', 'edit')
    or public.has_module_permission(v_uid, 'salary_cash', 'view')
    or public.has_module_permission(v_uid, 'salary_cash', 'edit')
  ) then
    raise exception 'insufficient_privilege: payroll edit or salary_cash view required'
      using errcode = '42501';
  end if;

  return query
  select
    a.employee_code,
    a.bank_name,
    a.account_number,
    a.account_holder,
    a.updated_at
  from public.payroll_bn_employee_bank_accounts a
  order by a.employee_code;
end;
$$;

comment on function public.list_payroll_bn_employee_bank_accounts()
  is 'Owner, payroll edit, or salary_cash view/edit: bank accounts per employee code.';

revoke all on function public.list_payroll_bn_employee_bank_accounts() from public, anon;
grant execute on function public.list_payroll_bn_employee_bank_accounts() to authenticated;

-- ---------------------------------------------------------------------------
-- (c) upsert_payroll_bn_employee_bank_account — create or replace one account
-- ---------------------------------------------------------------------------
create or replace function public.upsert_payroll_bn_employee_bank_account(
  p_employee_code text,
  p_bank_name text,
  p_account_number text,
  p_account_holder text
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_ws text := '[[:space:]' || chr(160) || ']';
  v_employee_code text;
  v_bank_name text;
  v_account_number text;
  v_account_holder text;
  v_old_bank_name text;
  v_old_account_number text;
  v_old_account_holder text;
  v_action text;
begin
  if not (
    public.has_role(v_uid, 'owner')
    or public.has_module_permission(v_uid, 'payroll', 'edit')
  ) then
    raise exception 'insufficient_privilege: payroll edit required'
      using errcode = '42501';
  end if;

  -- Normalise bank text whitespace (including U+00A0); the employee code is
  -- only trimmed so an internal space/NBSP still matches the stored code.
  v_employee_code := btrim(coalesce(p_employee_code, ''));
  v_bank_name := btrim(regexp_replace(coalesce(p_bank_name, ''), v_ws || '+', ' ', 'g'));
  v_account_number := regexp_replace(coalesce(p_account_number, ''), '[[:space:]' || chr(160) || '.-]', '', 'g');
  v_account_holder := upper(btrim(regexp_replace(coalesce(p_account_holder, ''), v_ws || '+', ' ', 'g')));

  if v_employee_code = '' then
    raise exception 'employee_code_required' using errcode = '22023';
  end if;

  if char_length(v_bank_name) not between 2 and 80 then
    raise exception 'invalid_bank_account: bank_name' using errcode = '22023';
  end if;

  if v_account_number !~ '^[0-9]{6,20}$' then
    raise exception 'invalid_bank_account' using errcode = '22023';
  end if;

  if char_length(v_account_holder) not between 2 and 120 then
    raise exception 'invalid_bank_account: account_holder' using errcode = '22023';
  end if;

  -- Serialize edits of the same employee so the audit row always sees the
  -- actual previous value, including two concurrent first-time inserts.
  perform pg_advisory_xact_lock(hashtext('payroll_bn_bank_account'), hashtext(v_employee_code));

  -- Keep enough of the previous values to show a change without logging the
  -- full account number in the audit trail.
  select a.bank_name, a.account_number, a.account_holder
    into v_old_bank_name, v_old_account_number, v_old_account_holder
  from public.payroll_bn_employee_bank_accounts a
  where a.employee_code = v_employee_code;

  insert into public.payroll_bn_employee_bank_accounts(
    employee_code,
    bank_name,
    account_number,
    account_holder,
    updated_at,
    updated_by
  )
  values (
    v_employee_code,
    v_bank_name,
    v_account_number,
    v_account_holder,
    now(),
    auth.uid()
  )
  on conflict (employee_code) do update
    set bank_name = excluded.bank_name,
        account_number = excluded.account_number,
        account_holder = excluded.account_holder,
        updated_at = now(),
        updated_by = auth.uid();

  v_action := case
    when v_old_account_number is null then 'created'
    else 'updated'
  end;

  insert into public.audit_logs (actor_id, action, target_id, metadata)
  values (
    v_uid,
    'payroll_bn_employee_bank_account_' || v_action,
    null,
    jsonb_build_object(
      'employee_code', v_employee_code,
      'bank_name', v_bank_name,
      'account_holder', v_account_holder,
      'account_number_last4', right(v_account_number, 4),
      'previous_bank_name', v_old_bank_name,
      'previous_account_holder', v_old_account_holder,
      'previous_account_number_last4', right(v_old_account_number, 4),
      'account_number_changed',
        v_old_account_number is not null
        and v_old_account_number is distinct from v_account_number,
      'changed_at', now()
    )
  );
end;
$$;

comment on function public.upsert_payroll_bn_employee_bank_account(text, text, text, text)
  is 'Owner or payroll edit: normalise whitespace, strip separators from the account number, uppercase the holder, upsert by employee_code and append an audit_logs row (masked account number).';

revoke all on function public.upsert_payroll_bn_employee_bank_account(text, text, text, text) from public, anon;
grant execute on function public.upsert_payroll_bn_employee_bank_account(text, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- (d) delete_payroll_bn_employee_bank_account — remove one account
-- ---------------------------------------------------------------------------
create or replace function public.delete_payroll_bn_employee_bank_account(
  p_employee_code text
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_employee_code text;
  v_bank_name text;
  v_account_number text;
  v_account_holder text;
begin
  if not (
    public.has_role(v_uid, 'owner')
    or public.has_module_permission(v_uid, 'payroll', 'edit')
  ) then
    raise exception 'insufficient_privilege: payroll edit required'
      using errcode = '42501';
  end if;

  v_employee_code := btrim(coalesce(p_employee_code, ''));

  if v_employee_code = '' then
    raise exception 'employee_code_required' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('payroll_bn_bank_account'), hashtext(v_employee_code));

  delete from public.payroll_bn_employee_bank_accounts
  where employee_code = v_employee_code
  returning bank_name, account_number, account_holder
  into v_bank_name, v_account_number, v_account_holder;

  if found then
    insert into public.audit_logs (actor_id, action, target_id, metadata)
    values (
      v_uid,
      'payroll_bn_employee_bank_account_deleted',
      null,
      jsonb_build_object(
        'employee_code', v_employee_code,
        'bank_name', v_bank_name,
        'account_holder', v_account_holder,
        'account_number_last4', right(v_account_number, 4),
        'changed_at', now()
      )
    );
  end if;
end;
$$;

comment on function public.delete_payroll_bn_employee_bank_account(text)
  is 'Owner or payroll edit: delete the bank account of one employee_code.';

revoke all on function public.delete_payroll_bn_employee_bank_account(text) from public, anon;
grant execute on function public.delete_payroll_bn_employee_bank_account(text) to authenticated;
