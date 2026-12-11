#!/usr/bin/env python3
"""Static contracts for Bếp BN employee bank accounts (server + data source)."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "supabase/migrations/20261211220000_payroll_bn_employee_bank_accounts.sql"
DB_CLIENT = ROOT / "src/lib/payroll-bn/db-client.ts"
DB_TEST = ROOT / "src/lib/payroll-bn/db-client.test.ts"
TYPES = ROOT / "src/components/payroll/bep-bn/types.ts"
HOOK = ROOT / "src/hooks/useBepBnData.ts"

TABLE = "public.payroll_bn_employee_bank_accounts"
LIST_FN = "list_payroll_bn_employee_bank_accounts"
UPSERT_FN = "upsert_payroll_bn_employee_bank_account"
DELETE_FN = "delete_payroll_bn_employee_bank_account"
INVALID_MESSAGE = (
    "Thông tin tài khoản ngân hàng không hợp lệ (số tài khoản 6–20 chữ số)."
)
INVALID_BANK_NAME_MESSAGE = "Tên ngân hàng phải từ 2 đến 80 ký tự."
INVALID_ACCOUNT_HOLDER_MESSAGE = "Tên chủ tài khoản phải từ 2 đến 120 ký tự."
WS_RUN = "'[[:space:]' || chr(160) || ']+'"


def read(path: Path) -> str:
    assert path.exists(), f"Missing expected file: {path.relative_to(ROOT)}"
    return path.read_text(encoding="utf-8")


def sql() -> str:
    return read(MIGRATION).lower()


def assert_contains(text: str, needle: str, label: str) -> None:
    assert needle in text, f"Missing {label}: {needle!r}"


def function_block(text: str, name: str) -> str:
    start = text.index(f"create or replace function public.{name}")
    end = text.index("\n$$;", start)
    return text[start:end]


def compact(text: str) -> str:
    return " ".join(text.split())


def test_table_columns_checks_and_rls() -> None:
    s = sql()
    body = compact(s)
    for needle, label in [
        (f"create table if not exists {TABLE}", "bank account table"),
        ("employee_code text primary key", "employee code primary key"),
        (
            f"char_length( btrim(regexp_replace(bank_name, {WS_RUN}, ' ', 'g')) ) "
            "between 2 and 80",
            "bank name whitespace-normalised check",
        ),
        (
            "account_number text not null check (account_number ~ '^[0-9]{6,20}$')",
            "account number check",
        ),
        (
            f"char_length( btrim(regexp_replace(account_holder, {WS_RUN}, ' ', 'g')) ) "
            "between 2 and 120",
            "account holder whitespace-normalised check",
        ),
        ("updated_at timestamptz not null default now()", "updated timestamp"),
        ("updated_by uuid", "updated_by audit column"),
        (f"alter table {TABLE} enable row level security", "RLS enabled"),
    ]:
        assert_contains(body, needle, label)

    assert "create policy" not in s, "table access must stay RPC-only (no direct policies)"


def test_table_has_no_browser_grants() -> None:
    s = sql()
    assert_contains(
        s,
        f"revoke all on {TABLE} from public, anon, authenticated;",
        "browser table revoke",
    )

    table_grants = [
        line.strip()
        for line in s.splitlines()
        if line.strip().startswith("grant ") and f" on {TABLE} " in line
    ]
    assert table_grants == [f"grant all on {TABLE} to service_role;"], (
        f"authenticated/anon must get no table grant, got {table_grants}"
    )
    assert "to anon" not in s, "anon must receive no grant at all"


def test_rpc_signatures_are_definer_with_safe_search_path() -> None:
    s = sql()
    signatures = [
        (LIST_FN, f"create or replace function public.{LIST_FN}()"),
        (
            UPSERT_FN,
            f"create or replace function public.{UPSERT_FN}("
            " p_employee_code text, p_bank_name text, p_account_number text, p_account_holder text )",
        ),
        (
            DELETE_FN,
            f"create or replace function public.{DELETE_FN}( p_employee_code text )",
        ),
    ]
    for name, signature in signatures:
        body = compact(function_block(s, name))
        assert signature in body, f"Missing {name} signature: {signature!r}"
        for needle, label in [
            ("language plpgsql", "plpgsql"),
            ("security definer", "security definer"),
            ("set search_path = public, pg_temp", "safe search_path"),
        ]:
            assert_contains(body, needle, f"{name} {label}")

    list_body = compact(function_block(s, LIST_FN))
    assert_contains(
        list_body,
        "returns table( employee_code text, bank_name text, account_number text, "
        "account_holder text, updated_at timestamptz )",
        "list return columns",
    )
    assert_contains(compact(function_block(s, UPSERT_FN)), "returns void", "upsert return type")
    assert_contains(compact(function_block(s, DELETE_FN)), "returns void", "delete return type")


def test_list_rpc_permissions() -> None:
    body = compact(function_block(sql(), LIST_FN))
    for needle, label in [
        ("public.has_role(v_uid, 'owner')", "owner access"),
        ("public.has_module_permission(v_uid, 'payroll', 'edit')", "payroll edit access"),
        ("public.has_module_permission(v_uid, 'salary_cash', 'view')", "salary_cash view access"),
        ("public.has_module_permission(v_uid, 'salary_cash', 'edit')", "salary_cash edit access"),
        (
            "raise exception 'insufficient_privilege: payroll edit or salary_cash view required' "
            "using errcode = '42501'",
            "list privilege error",
        ),
        (f"from {TABLE} a", "table read"),
        ("order by a.employee_code", "stable list order"),
    ]:
        assert_contains(body, needle, label)


def test_upsert_rpc_permissions_and_normalisation() -> None:
    body = compact(function_block(sql(), UPSERT_FN))
    for needle, label in [
        ("public.has_role(v_uid, 'owner')", "owner access"),
        ("public.has_module_permission(v_uid, 'payroll', 'edit')", "payroll edit access"),
        (
            "raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501'",
            "upsert privilege error",
        ),
        (
            "raise exception 'employee_code_required' using errcode = '22023'",
            "blank employee code error",
        ),
        (
            "raise exception 'invalid_bank_account: bank_name' using errcode = '22023'",
            "bank name error",
        ),
        (
            "raise exception 'invalid_bank_account' using errcode = '22023'",
            "account number error",
        ),
        (
            "raise exception 'invalid_bank_account: account_holder' using errcode = '22023'",
            "account holder error",
        ),
        ("v_ws text := '[[:space:]' || chr(160) || ']'", "whitespace character class"),
        (
            "v_employee_code := btrim(coalesce(p_employee_code, ''))",
            "employee code trim only (internal whitespace preserved)",
        ),
        (
            "v_bank_name := btrim(regexp_replace(coalesce(p_bank_name, ''), v_ws || '+', ' ', 'g'))",
            "bank name whitespace collapse + trim",
        ),
        (
            "v_account_number := regexp_replace(coalesce(p_account_number, ''), '[[:space:]' || chr(160) || '.-]', '', 'g')",
            "account number whitespace/separator strip in one character class",
        ),
        (
            "v_account_holder := upper(btrim(regexp_replace(coalesce(p_account_holder, ''), v_ws || '+', ' ', 'g')))",
            "holder uppercase + whitespace collapse + trim",
        ),
        ("v_account_number !~ '^[0-9]{6,20}$'", "account number validation after strip"),
        ("char_length(v_bank_name) not between 2 and 80", "bank name length validation"),
        ("char_length(v_account_holder) not between 2 and 120", "holder length validation"),
        ("perform pg_advisory_xact_lock(hashtext('payroll_bn_bank_account'), hashtext(v_employee_code))", "per-employee advisory lock"),
        (f"insert into {TABLE}(", "insert row"),
        ("on conflict (employee_code) do update", "upsert conflict target"),
        ("updated_at = now()", "updated timestamp refresh"),
        ("updated_by = auth.uid()", "updated_by actor"),
        ("select a.bank_name, a.account_number, a.account_holder", "previous values read"),
        ("v_action := case when v_old_account_number is null then 'created' else 'updated' end", "audit action"),
        ("insert into public.audit_logs (actor_id, action, target_id, metadata)", "upsert audit row"),
        ("'payroll_bn_employee_bank_account_' || v_action", "upsert audit action name"),
        ("'account_number_last4', right(v_account_number, 4)", "masked new account number"),
        (
            "'previous_account_number_last4', right(v_old_account_number, 4)",
            "masked previous account number",
        ),
        ("v_old_account_number is distinct from v_account_number", "account number change flag"),
    ]:
        assert_contains(body, needle, label)

    assert "v_ws || '[.-]'" not in body, "separators must be in the same character class"
    assert "v_employee_code := btrim(regexp_replace" not in body, (
        "employee code must not collapse internal whitespace"
    )
    assert body.index("perform pg_advisory_xact_lock(hashtext('payroll_bn_bank_account'), hashtext(v_employee_code))") < body.index(
        "select a.bank_name, a.account_number, a.account_holder"
    ), "advisory lock must precede the previous-value read"
    assert "salary_cash" not in body, "payroll edit RPC must not accept salary_cash roles"


def test_delete_rpc_permissions_and_audit() -> None:
    body = compact(function_block(sql(), DELETE_FN))
    for needle, label in [
        ("public.has_role(v_uid, 'owner')", "owner access"),
        ("public.has_module_permission(v_uid, 'payroll', 'edit')", "payroll edit access"),
        (
            "raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501'",
            "delete privilege error",
        ),
        (
            "v_employee_code := btrim(coalesce(p_employee_code, ''))",
            "employee code trim only (internal whitespace preserved)",
        ),
        ("perform pg_advisory_xact_lock(hashtext('payroll_bn_bank_account'), hashtext(v_employee_code))", "per-employee advisory lock"),
        (f"delete from {TABLE}", "table delete"),
        ("where employee_code = v_employee_code", "delete by employee code"),
        (
            "returning bank_name, account_number, account_holder into v_bank_name, "
            "v_account_number, v_account_holder",
            "delete returns the row actually removed",
        ),
        ("if found then", "only audit an existing row"),
        ("insert into public.audit_logs (actor_id, action, target_id, metadata)", "delete audit row"),
        ("'payroll_bn_employee_bank_account_deleted'", "delete audit action name"),
        ("'account_number_last4', right(v_account_number, 4)", "masked deleted account number"),
    ]:
        assert_contains(body, needle, label)

    assert "v_employee_code := btrim(regexp_replace" not in body, (
        "employee code must not collapse internal whitespace"
    )
    assert body.index("perform pg_advisory_xact_lock(hashtext('payroll_bn_bank_account'), hashtext(v_employee_code))") < body.index(
        f"delete from {TABLE}"
    ), "advisory lock must precede the delete"
    assert "salary_cash" not in body, "payroll edit RPC must not accept salary_cash roles"


def test_function_grants_are_authenticated_only() -> None:
    s = sql()
    revokes = [
        f"revoke all on function public.{LIST_FN}() from public, anon;",
        (
            f"revoke all on function public.{UPSERT_FN}("
            "text, text, text, text) from public, anon;"
        ),
        f"revoke all on function public.{DELETE_FN}(text) from public, anon;",
    ]
    grants = [
        f"grant execute on function public.{LIST_FN}() to authenticated;",
        (
            f"grant execute on function public.{UPSERT_FN}("
            "text, text, text, text) to authenticated;"
        ),
        f"grant execute on function public.{DELETE_FN}(text) to authenticated;",
    ]
    for needle in revokes:
        assert_contains(s, needle, "function revoke")
    for needle in grants:
        assert_contains(s, needle, "function grant")

    execute_grants = [
        line.strip() for line in s.splitlines() if line.strip().startswith("grant execute")
    ]
    assert len(execute_grants) == 3, f"expected exactly three execute grants, got {execute_grants}"
    assert all(line.endswith(" to authenticated;") for line in execute_grants), (
        "execute must be granted to authenticated only"
    )
    assert "to anon" not in s, "anon must receive no grant at all"


def test_db_client_exposes_bank_account_rpcs() -> None:
    client = read(DB_CLIENT)
    for needle, label in [
        ("export interface BepBnEmployeeBankAccount", "bank account type"),
        ("employeeCode: string;", "camelCase employee code"),
        ("bankName: string;", "camelCase bank name"),
        ("accountNumber: string;", "camelCase account number"),
        ("accountHolder: string;", "camelCase account holder"),
        ("updatedAt: string;", "camelCase updated timestamp"),
        ("export interface BepBnEmployeeBankAccountInput", "bank account input type"),
        ("export async function fetchEmployeeBankAccounts", "fetch function"),
        ("export async function upsertEmployeeBankAccount", "upsert function"),
        ("export async function deleteEmployeeBankAccount", "delete function"),
        (f'client.rpc("{LIST_FN}")', "list RPC name"),
        (f'client.rpc("{UPSERT_FN}", {{', "upsert RPC name"),
        ("p_employee_code: employeeCode", "upsert employee arg"),
        ("p_bank_name: input.bankName", "upsert bank arg"),
        ("p_account_number: input.accountNumber", "upsert account arg"),
        ("p_account_holder: input.accountHolder", "upsert holder arg"),
        (f'client.rpc("{DELETE_FN}", {{', "delete RPC name"),
        ("p_employee_code: code", "delete employee arg"),
        ("function invalidBankAccountMessage", "field-aware bank error mapper"),
        (INVALID_MESSAGE, "Vietnamese bank account message"),
        (INVALID_BANK_NAME_MESSAGE, "Vietnamese bank name message"),
        (INVALID_ACCOUNT_HOLDER_MESSAGE, "Vietnamese account holder message"),
    ]:
        assert_contains(client, needle, label)


def test_data_source_exposes_bank_accounts() -> None:
    types = read(TYPES)
    for needle, label in [
        ("BepBnEmployeeBankAccount", "exported bank account type"),
        ("bankAccounts: BepBnEmployeeBankAccount[]", "source bank account array"),
        ("bankAccountsLoading: boolean;", "source bank account loading"),
        ("bankAccountsError: string | null;", "source bank account error"),
        ("upsertBankAccount: (input: {", "source upsert"),
        ("deleteBankAccount: (employeeCode: string) => Promise<void>", "source delete"),
    ]:
        assert_contains(types, needle, label)

    hook = read(HOOK)
    for needle, label in [
        ("fetchEmployeeBankAccounts", "hook lists bank accounts"),
        ("upsertEmployeeBankAccount", "hook upserts bank accounts"),
        ("deleteEmployeeBankAccount", "hook deletes bank accounts"),
        ('["payroll-bn", "bank-accounts"]', "dedicated query key"),
        ("invalidateBankAccounts", "dedicated cache invalidation"),
        ("const canListBankAccounts =", "permission gate"),
        ('isOwner ||', "owner gate"),
        ('canEditModule("payroll")', "payroll edit gate"),
        ('canAccessModule("salary_cash")', "salary_cash view gate"),
        ('canEditModule("salary_cash")', "salary_cash edit gate"),
        ("enabled: canListBankAccounts", "gated query"),
        ("bankAccounts: canListBankAccounts ? bankAccountsQuery.data ?? [] : []", "source array"),
        ("bankAccountsLoading: canListBankAccounts && bankAccountsQuery.isLoading", "source loading"),
        (
            "bankAccountsError: canListBankAccounts && bankAccountsQuery.error ? errorMessage(bankAccountsQuery.error) : null",
            "source error",
        ),
        (
            "upsertBankAccount: (input) => upsertBankAccountMutation.mutateAsync(input)",
            "source upsert wiring",
        ),
        (
            "deleteBankAccount: (employeeCode) => deleteBankAccountMutation.mutateAsync(employeeCode)",
            "source delete wiring",
        ),
    ]:
        assert_contains(hook, needle, label)

    tests = read(DB_TEST)
    for needle, label in [
        ("fetchEmployeeBankAccounts calls the list RPC and maps rows", "list test"),
        (
            "upsertEmployeeBankAccount sends the employee code and account fields to the RPC",
            "upsert test",
        ),
        (
            "upsertEmployeeBankAccount maps invalid_bank_account to the Vietnamese message",
            "upsert error test",
        ),
        (
            "upsertEmployeeBankAccount points at an invalid bank name or holder",
            "field-specific error test",
        ),
        ("deleteEmployeeBankAccount sends the employee code to the delete RPC", "delete test"),
        ("describeDbError maps invalid bank account input", "error mapping test"),
        (LIST_FN, "list RPC name in test"),
        (UPSERT_FN, "upsert RPC name in test"),
        (DELETE_FN, "delete RPC name in test"),
        (INVALID_MESSAGE, "Vietnamese bank account message in test"),
        (INVALID_BANK_NAME_MESSAGE, "Vietnamese bank name message in test"),
        (INVALID_ACCOUNT_HOLDER_MESSAGE, "Vietnamese account holder message in test"),
    ]:
        assert_contains(tests, needle, label)


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_"):
            fn()
            print(f"PASS {name}")
