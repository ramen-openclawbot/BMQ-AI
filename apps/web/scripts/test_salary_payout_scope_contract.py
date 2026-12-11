#!/usr/bin/env python3
"""Static contract checks for the salary-payout scope slice.

No database, network or Supabase connection is used. The checks guard the
scope column/backfill, the (period, scope) uniqueness, the immutable group
helper, every scope-filtered payslip read, the default q7, the unchanged grants
and the non-visual client wiring.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "supabase" / "migrations"
HOOK = ROOT / "src" / "hooks" / "useSalaryPayout.ts"

SCOPE_MIGRATIONS = sorted(MIGRATIONS.glob("2026121121*_salary_payout_scope.sql"))
MIGRATION = SCOPE_MIGRATIONS[0] if SCOPE_MIGRATIONS else MIGRATIONS / "20261211210000_salary_payout_scope.sql"

SCOPE_GROUPS = {
    "q7": ("Bếp bánh", "Kho BN"),
    "tan_tao": ("Bếp Tân Tạo", "Giao hàng"),
}


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def assert_true(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def function_block(sql: str, name: str) -> tuple[str, str]:
    """Return (header, body) for a create-or-replace function using $$ quotes."""
    marker = f"create or replace function public.{name}("
    start = sql.find(marker)
    assert_true(start >= 0, f"missing function public.{name}")
    end = sql.find("$$;", start)
    assert_true(end >= 0, f"missing $$ terminator for public.{name}")
    block = sql[start:end]
    body_start = block.find("as $$")
    assert_true(body_start >= 0, f"missing AS $$ for public.{name}")
    return block[:body_start], block[body_start + len("as $$"):]


def plain(sql: str) -> str:
    """Lowercase and collapse whitespace so assertions survive formatting."""
    return re.sub(r"\s+", " ", sql.lower())


def main() -> None:
    assert_true(MIGRATION.exists(), f"missing migration {MIGRATION.name}")
    assert_true(len(SCOPE_MIGRATIONS) == 1, "expected exactly one 2026121121*_salary_payout_scope.sql migration")

    sql = read(MIGRATION)
    lower = sql.lower()
    flat = plain(sql)
    hook = read(HOOK)

    # --- 1. scope column, backfill and per-(period, scope) uniqueness -------
    assert_true(
        "add column if not exists scope text" in flat,
        "salary_payouts must gain a scope text column",
    )
    assert_true(
        "alter column scope set default 'q7'" in flat,
        "scope must default to q7",
    )
    assert_true(
        "alter column scope set not null" in flat,
        "scope must be not null",
    )
    assert_true(
        "check (scope in ('q7', 'tan_tao'))" in flat,
        "scope must be checked to q7|tan_tao",
    )
    assert_true(
        re.search(
            r"update public\.salary_payouts set scope = 'q7' where scope is null",
            flat,
        )
        is not None,
        "existing payouts must be backfilled as q7",
    )
    assert_true(
        re.search(
            r"create unique index if not exists uq_salary_payouts_period_scope_live "
            r"on public\.salary_payouts \(payroll_period_id, scope\) "
            r"where status <> 'cancelled'",
            flat,
        )
        is not None,
        "live uniqueness must be (payroll_period_id, scope), keeping cancelled re-creatable",
    )
    assert_true(
        "drop constraint if exists salary_payouts_scope_check" in flat,
        "scope check must be idempotent",
    )

    # --- 2. immutable helper with the two exact group mappings --------------
    helper_header, helper_body = function_block(sql, "salary_payout_scope_groups")
    assert_true("p_scope text" in helper_header.lower(), "helper must take p_scope text")
    assert_true("returns text[]" in helper_header.lower(), "helper must return text[]")
    assert_true("immutable" in helper_header.lower(), "helper must be immutable")
    assert_true(
        "set search_path = public, pg_temp" in helper_header.lower(),
        "helper must pin search_path",
    )
    for scope, groups in SCOPE_GROUPS.items():
        pattern = r"array\['" + re.escape(groups[0]) + r"', '" + re.escape(groups[1]) + r"'\]::text\[\]"
        assert_true(
            re.search(pattern, helper_body) is not None,
            f"helper must map {scope} to {groups}",
        )
    assert_true("'q7'" in helper_body, "helper must handle q7")
    assert_true("'tan_tao'" in helper_body, "helper must handle tan_tao")
    assert_true(
        "raise exception 'invalid_scope' using errcode = '22023'" in helper_body,
        "helper must raise invalid_scope (22023) for anything else",
    )

    # --- 3. list_salary_payout_periods: new flags, same grants --------------
    assert_true(
        "drop function if exists public.list_salary_payout_periods();" in flat,
        "list_salary_payout_periods must be dropped because its return type changes",
    )
    periods_header, periods_body = function_block(sql, "list_salary_payout_periods")
    assert_true("has_q7 boolean" in periods_header.lower(), "periods must expose has_q7 boolean")
    assert_true("has_tan_tao boolean" in periods_header.lower(), "periods must expose has_tan_tao boolean")
    for scope in ("q7", "tan_tao"):
        assert_true(
            f"public.salary_payout_scope_groups('{scope}')" in periods_body,
            f"periods must compute has_{scope} from its scope groups",
        )
    assert_true("p.net_pay > 0" in periods_body, "has_* must only count published payslips with net_pay > 0")
    assert_true("insufficient_privilege" in periods_body, "periods must keep its permission check")
    assert_true(
        "revoke all on function public.list_salary_payout_periods() from public, anon;" in flat,
        "periods must keep its public/anon revoke",
    )
    assert_true(
        "grant execute on function public.list_salary_payout_periods() to authenticated, service_role;" in flat,
        "periods must keep its authenticated/service_role grant",
    )

    # --- 4. list_salary_payout_period_lines: 2-arg version, default q7 ------
    assert_true(
        "drop function if exists public.list_salary_payout_period_lines(uuid);" in flat,
        "the old 1-argument list_salary_payout_period_lines must be dropped",
    )
    lines_header, lines_body = function_block(sql, "list_salary_payout_period_lines")
    assert_true(
        "p_scope text default 'q7'" in lines_header.lower(),
        "list lines must take p_scope text default q7",
    )
    for marker in ("security definer", "set search_path = public, pg_temp", "insufficient_privilege"):
        assert_true(marker in lines_header.lower() or marker in lines_body.lower(), f"list lines missing {marker}")
    assert_true(
        "and p.group_name = any(public.salary_payout_scope_groups(p_scope))" in lines_body,
        "list lines must filter payslips by the requested scope groups",
    )
    assert_true(
        "join public.salary_payout_lines l on l.payout_id = sp.id" in lines_body
        and "l.employee_code = p.employee_code" in lines_body
        and "join public.salary_payout_exclusions e on e.payout_id = sp.id" in lines_body
        and "e.employee_code = p.employee_code" in lines_body
        and "sp.status <> 'cancelled'" in lines_body,
        "list lines must omit employees already paid or excluded in a live payout of the period",
    )
    assert_true(
        "revoke all on function public.list_salary_payout_period_lines(uuid, text) from public, anon;" in flat,
        "list lines must keep its public/anon revoke",
    )
    assert_true(
        "grant execute on function public.list_salary_payout_period_lines(uuid, text) to authenticated, service_role;" in flat,
        "list lines must keep its authenticated/service_role grant",
    )

    # --- 5. create_salary_payout: scope filter on every payslip read --------
    assert_true(
        "drop function if exists public.create_salary_payout(uuid, text);" in flat,
        "the old 2-argument create_salary_payout must be dropped",
    )
    assert_true(
        "drop function if exists public.create_salary_payout(uuid, text, jsonb);" in flat,
        "the old 3-argument create_salary_payout must be dropped",
    )
    create_header, create_body = function_block(sql, "create_salary_payout")
    assert_true(
        "p_scope text default 'q7'" in create_header.lower(),
        "create_salary_payout must take p_scope text default q7",
    )
    for marker in (
        "security definer",
        "set search_path = public, pg_temp",
        "insufficient_privilege",
        "period_id_required",
        "idempotency_key_required",
        "period_not_found",
        "no_published_payslips",
        "payout_already_exists",
        "invalid_exclusions",
        "reason_required",
        "unknown_employee_code",
        "no_employees_left",
    ):
        assert_true(marker in create_header.lower() or marker in create_body.lower(), f"create missing {marker}")

    assert_true(
        "v_groups := public.salary_payout_scope_groups(p_scope)" in create_body,
        "create must resolve the requested scope groups",
    )
    assert_true(
        "pg_advisory_xact_lock(hashtext('salary_payout_period'), hashtext(p_period_id::text))" in create_body,
        "create must serialize all scopes of one period before the counted/inserted lines",
    )
    assert_true(
        create_body.count("join public.salary_payout_lines l on l.payout_id = sp.id") >= 2
        and create_body.count("l.employee_code = p.employee_code") >= 2
        and create_body.count("join public.salary_payout_exclusions e on e.payout_id = sp.id") >= 2
        and create_body.count("e.employee_code = p.employee_code") >= 2,
        "create must skip already-paid AND previously-excluded employees in both count/sum and line insert",
    )
    assert_true(
        "employee_already_paid" not in create_body,
        "create must skip already-handled employees instead of raising employee_already_paid",
    )
    assert_true(
        re.search(
            r"where sp\.payroll_period_id = p_period_id\s+and sp\.scope = v_scope\s+and sp\.status <> 'cancelled'",
            create_body,
        )
        is not None,
        "duplicate check must be per (period, scope), excluding cancelled payouts",
    )

    # Every payroll_bn_payslips read in create must carry the scope group filter.
    reads = create_body.split("public.payroll_bn_payslips")
    assert_true(len(reads) - 1 == 5, f"expected 5 payslip reads in create_salary_payout, found {len(reads) - 1}")
    for index, segment in enumerate(reads[1:], start=1):
        statement = segment.split(";", 1)[0]
        assert_true(
            "p.group_name = any(v_groups)" in statement,
            f"payslip read #{index} in create_salary_payout is missing the scope group filter",
        )

    assert_true(
        re.search(r"insert into public\.salary_payouts \([^)]*\bscope\b", create_body)
        is not None,
        "create must store the scope on the payout row",
    )
    assert_true(
        re.search(r"v_scope,\s*v_actor", create_body) is not None,
        "create must insert v_scope into salary_payouts",
    )
    assert_true(
        "'scope', v_scope" in create_body,
        "create result must expose the stored scope",
    )

    # --- 6. scope label in every notification body that names the period ----
    builder_header, builder_body = function_block(sql, "build_finance_zalo_salary_payout_message")
    assert_true("'Kỳ lương: ' || v_sp.period_name" in builder_body, "builder must keep naming the period")
    for label in ("Bếp Q7", "Bếp Tân Tạo"):
        assert_true(label in builder_body, f"builder must include the scope label {label}")
    assert_true(
        "revoke all on function public.build_finance_zalo_salary_payout_message(uuid, text) from public, anon, authenticated;" in flat,
        "builder grants must stay unchanged (no client execute)",
    )
    for label in ("Bếp Q7", "Bếp Tân Tạo"):
        assert_true(label in create_body, f"create fallback notification must include {label}")

    # --- 6b. get_salary_payout exposes scope/source for UI labels ----------
    get_header, get_body = function_block(sql, "get_salary_payout")
    assert_true("p_id uuid" in get_header.lower(), "get_salary_payout must keep its p_id signature")
    assert_true("security definer" in get_header.lower(), "get_salary_payout must stay SECURITY DEFINER")
    assert_true(
        "set search_path = public, pg_temp" in get_header.lower(),
        "get_salary_payout must keep its pinned search_path",
    )
    for marker in (
        "'scope', v_sp.scope",
        "'source', v_sp.source",
        "'pay_method', v_sp.pay_method",
        "'ceo_evidence', coalesce(v_ceo_evidence, '[]'::jsonb)",
        "'exclusions', coalesce(v_exclusions, '[]'::jsonb)",
    ):
        assert_true(marker in get_body, f"get_salary_payout must keep/add {marker}")
    assert_true(
        "revoke all on function public.get_salary_payout(uuid) from public, anon;" in flat,
        "get_salary_payout must keep its public/anon revoke",
    )
    assert_true(
        "grant execute on function public.get_salary_payout(uuid) to authenticated, service_role;" in flat,
        "get_salary_payout must keep its authenticated/service_role grant",
    )

    # --- 7. grants unchanged and nothing granted to anon --------------------
    assert_true(
        "revoke all on function public.create_salary_payout(uuid, text, jsonb, text) from public, anon;" in flat,
        "create must keep its public/anon revoke",
    )
    assert_true(
        "grant execute on function public.create_salary_payout(uuid, text, jsonb, text) to authenticated, service_role;" in flat,
        "create must keep its authenticated/service_role grant",
    )
    assert_true(
        "revoke all on function public.salary_payout_scope_groups(text) from public, anon;" in flat,
        "helper must not be executable by anon",
    )
    assert_true(
        "grant execute on function public.salary_payout_scope_groups(text) to authenticated, service_role;" in flat,
        "helper must be executable by authenticated/service_role",
    )
    for grant_statement in re.findall(r"grant [^;]*;", lower):
        assert_true(
            " anon" not in grant_statement,
            f"nothing may be granted to anon: {grant_statement.strip()}",
        )

    # --- 8. non-visual client wiring ---------------------------------------
    for marker in (
        "export type SalaryPayoutScope",
        "has_q7: boolean",
        "has_tan_tao: boolean",
        "p_scope: scope",
        "buildSalaryPayoutCreateKey(periodId, scope)",
        '"period-lines", periodId, scope',
        'listSalaryPayoutPeriodLines(periodId, scope)',
        '.eq("scope", scope)',
        "scope?: SalaryPayoutScope",
    ):
        assert_true(marker in hook, f"hook is missing {marker}")
    assert_true(
        "employee_already_paid" not in hook,
        "the raw employee_already_paid code must not reach the client",
    )


if __name__ == "__main__":
    main()
    print("salary payout scope contract: OK")
