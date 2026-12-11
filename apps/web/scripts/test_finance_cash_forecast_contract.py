#!/usr/bin/env python3
"""Static contract checks for the Finance cash forecast slice.

No database, network, or Supabase connection is used. The checks guard the two
finance-owned tables, RLS/grants, SECURITY DEFINER RPCs, the edit gate, the
read-model contract and the read-only contract towards source business tables.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "supabase" / "migrations" / "20261211180000_finance_cash_forecast.sql"
HOOK = ROOT / "src" / "hooks" / "useFinance.ts"
TYPES = ROOT / "src" / "lib" / "finance" / "types.ts"

SETTINGS_TABLE = "public.finance_cash_settings"
ITEMS_TABLE = "public.finance_cash_items"

EDIT_RPCS = (
    "finance_cash_save_settings",
    "finance_cash_save_item",
    "finance_cash_delete_item",
)


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def assert_true(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def function_block(sql: str, name: str) -> tuple[str, str]:
    """Return (header, body) for a create-or-replace function using $$ quotes."""
    marker = f"function public.{name}("
    start = sql.find(marker)
    assert_true(start >= 0, f"missing function public.{name}")
    end = sql.find("$$;", start)
    assert_true(end >= 0, f"missing $$ terminator for public.{name}")
    block = sql[start:end]
    body_start = block.find("as $$")
    assert_true(body_start >= 0, f"missing AS $$ for public.{name}")
    return block[:body_start], block[body_start + len("as $$"):]


def main() -> None:
    assert_true(MIGRATION.exists(), f"missing migration {MIGRATION.name}")
    sql = read(MIGRATION)
    lower = sql.lower()

    # --- tables -------------------------------------------------------------
    assert_true(
        "create table if not exists public.finance_cash_settings" in lower,
        "migration must create finance_cash_settings",
    )
    assert_true(
        "create table if not exists public.finance_cash_items" in lower,
        "migration must create finance_cash_items",
    )

    for column in (
        "id boolean primary key default true check (id)",
        "opening_cash numeric",
        "opening_date date",
        "min_cash numeric not null default 50000000",
        "b2b_delay_days int not null default 30",
        "other_delay_days int not null default 0",
        "payroll_monthly_override numeric",
        "payroll_days int[] not null default '{5,20}'",
        "pending_max_age_days int not null default 30",
        "updated_by uuid",
        "updated_at timestamptz not null default now()",
    ):
        assert_true(column in lower, f"finance_cash_settings missing {column}")

    for column in (
        "id uuid primary key default gen_random_uuid()",
        "label text not null",
        "direction text not null",
        "amount numeric(15, 0) not null check (amount > 0)",
        "due_date date not null",
        "repeat text not null default 'none'",
        "created_by uuid",
        "created_at timestamptz not null default now()",
        "deleted_at timestamptz",
    ):
        assert_true(column in lower, f"finance_cash_items missing {column}")

    for value in (
        "('in', 'out')",
        "('none', 'monthly')",
        "b2b_delay_days >= 0 and b2b_delay_days <= 90",
        "other_delay_days >= 0 and other_delay_days <= 90",
        "pending_max_age_days >= 0 and pending_max_age_days <= 365",
        "cardinality(payroll_days) between 1 and 4",
    ):
        assert_true(value in lower, f"missing constraint {value}")

    # --- RLS, policies and grants ------------------------------------------
    for table in (SETTINGS_TABLE, ITEMS_TABLE):
        assert_true(
            f"alter table {table} enable row level security" in lower,
            f"{table} must enable RLS",
        )
        assert_true(
            f"revoke all on {table} from public, anon, authenticated" in lower,
            f"{table} must revoke direct client access",
        )
        assert_true(
            f"grant select on {table} to authenticated" in lower,
            f"{table} must be selectable by authenticated",
        )
        assert_true(
            f"grant all on {table} to service_role" in lower,
            f"{table} must be writable by service_role",
        )
        policies = re.findall(
            rf"create policy[^;]*?\bon {re.escape(table)}\b[^;]*?;",
            lower,
            re.S,
        )
        assert_true(bool(policies), f"{table} must have a select policy")
        for policy in policies:
            assert_true("for select" in policy, f"{table} policy must be SELECT-only")
            assert_true(
                "public.finance_can_view_self()" in policy,
                f"{table} select policy must use finance_can_view_self()",
            )
        forbidden = re.search(
            rf"on {re.escape(table)}\b[^;]*?\bfor (insert|update|delete|all)\b",
            lower,
            re.S,
        )
        assert_true(
            forbidden is None,
            f"{table} must not define insert/update/delete/all policies",
        )

    # --- every function: SECURITY DEFINER + pinned search_path -------------
    function_names = re.findall(r"create or replace function public\.([a-z0-9_]+)\s*\(", lower)
    assert_true(len(function_names) == len(set(function_names)), "duplicate function definitions")
    assert_true(
        set(function_names)
        == {
            "finance_cash_save_settings",
            "finance_cash_save_item",
            "finance_cash_delete_item",
            "finance_cash_forecast_inputs",
        },
        "unexpected function set",
    )
    for name in function_names:
        header, _ = function_block(sql, name)
        assert_true(
            "security definer" in header.lower(),
            f"public.{name} must be SECURITY DEFINER",
        )
        assert_true(
            "set search_path = public, pg_temp" in header.lower(),
            f"public.{name} must pin search_path",
        )

    # --- edit RPCs ----------------------------------------------------------
    for name in EDIT_RPCS:
        header, body = function_block(sql, name)
        assert_true(
            "public.finance_bank_can_edit(auth.uid())" in body,
            f"public.{name} must require finance_bank_can_edit",
        )
        assert_true(
            "insufficient_privilege" in body,
            f"public.{name} must raise insufficient_privilege",
        )
        grant = re.search(
            rf"grant execute on function public\.{re.escape(name)}\([^;]*?\)\s*"
            r"to authenticated, service_role",
            lower,
            re.S,
        )
        assert_true(grant is not None, f"public.{name} must be granted to authenticated and service_role")
        revoke = re.search(
            rf"revoke all on function public\.{re.escape(name)}\([^;]*?\)\s*"
            r"from public, anon",
            lower,
            re.S,
        )
        assert_true(revoke is not None, f"public.{name} must revoke public/anon access")

    settings_header, settings_body = function_block(sql, "finance_cash_save_settings")
    assert_true("p jsonb" in settings_header.lower(), "save_settings must take p jsonb")
    for marker in (
        "insert into public.finance_cash_settings",
        "on conflict (id) do update",
        "v_payroll_days",
        "auth.uid()",
        "now() at time zone 'asia/ho_chi_minh'",
    ):
        assert_true(marker.lower() in settings_body.lower(), f"save_settings missing {marker}")

    item_header, item_body = function_block(sql, "finance_cash_save_item")
    assert_true("p_id uuid default null" in item_header.lower(), "save_item must default p_id")
    for parameter in (
        "p_label text",
        "p_direction text",
        "p_amount numeric",
        "p_due_date date",
        "p_repeat text",
    ):
        assert_true(parameter in item_header.lower(), f"save_item missing {parameter}")
    for marker in (
        "insert into public.finance_cash_items",
        "update public.finance_cash_items",
        "deleted_at is null",
        "item_not_found",
    ):
        assert_true(marker in item_body.lower(), f"save_item missing {marker}")

    delete_header, delete_body = function_block(sql, "finance_cash_delete_item")
    assert_true("p_id uuid" in delete_header.lower(), "delete_item must take p_id")
    assert_true("set deleted_at = now()" in delete_body.lower(), "delete_item must be a soft delete")
    assert_true("item_not_found" in delete_body, "delete_item must report a missing item")

    # --- read RPC -----------------------------------------------------------
    inputs_header, inputs_body = function_block(sql, "finance_cash_forecast_inputs")
    assert_true("stable" in inputs_header.lower(), "forecast inputs must be stable")
    assert_true(
        "public.finance_can_view(auth.uid())" in inputs_body,
        "forecast inputs must require finance_can_view",
    )
    for key in (
        "'today'",
        "'settings'",
        "'items'",
        "'bank_balance'",
        "'sales_daily'",
        "'payments_weekly'",
        "'payroll_monthly'",
        "'payables'",
        "'old_pending_total'",
        "'old_pending_count'",
    ):
        assert_true(key in inputs_body.lower(), f"forecast inputs missing {key}")

    for default in (
        "'min_cash', 50000000",
        "'b2b_delay_days', 30",
        "'other_delay_days', 0",
        "'payroll_days', jsonb_build_array(5, 20)",
        "'pending_max_age_days', 30",
    ):
        assert_true(default in inputs_body, f"forecast settings default missing {default}")

    lowered_body = inputs_body.lower()
    for marker in (
        "at time zone 'asia/ho_chi_minh'",
        "approval_status = 'approved'",
        "revenue_date between v_today - 119 and v_today",
        "coalesce(l.total_with_vat",
        "coalesce(cm.paying_group, '') = 'b2b'",
        "coalesce(c.supplied_by_npp_customer_id, c.id)",
        "name_map",
        "route_customer_id",
        "generate_series(1, 8)",
        "generate_series(1, 3)",
        "sp.period_name",
        "sum(payout_month.net_pay)",
        "payroll_bn_payslips",
        "spl.employee_code",
        "pr.status in ('approved', 'pending')",
        "greatest(",
        "v_pending_cutoff_days",
        "base.created_date >= v_today - v_pending_cutoff_days",
        "base.created_date < v_today - v_pending_cutoff_days",
        "coalesce(s.payment_terms_days, 7)",
        "distinct on (btrim(s.account_no))",
        "bank_hint",
        "s.closing_balance is not null",
        "sp.created_at",
        "px.created_at",
        "(base.status = 'approved' or base.created_date >= v_today - v_pending_cutoff_days)",
    ):
        assert_true(marker in lowered_body, f"forecast inputs missing {marker}")

    # employee_code is allowed internally to de-duplicate payouts against
    # payslips, but it must never become a payroll_monthly JSON key.
    assert_true(
        "'employee_name'" not in lowered_body and "'employee_code'" not in lowered_body,
        "payroll_monthly must never expose per-employee fields",
    )

    # --- source business tables stay read-only -----------------------------
    source_tables = (
        "revenue_ledger_lines",
        "payment_requests",
        "payments",
        "salary_payouts",
        "salary_payout_lines",
    )
    for table in source_tables:
        write = re.search(
            rf"\b(insert\s+into|update|delete\s+from)\s+public\.{table}\b",
            lower,
        )
        assert_true(
            write is None,
            f"migration must not write source table public.{table} "
            f"(found {write.group(0) if write else ''})",
        )

    # --- client hooks -------------------------------------------------------
    hook = read(HOOK)
    for name in (
        "useCashForecastInputs",
        "useSaveCashSettings",
        "useSaveCashItem",
        "useDeleteCashItem",
    ):
        assert_true(name in hook, f"useFinance.ts missing {name}")
    assert_true(
        hook.count("client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] })") >= 3,
        "cash forecast mutations must invalidate the finance query key",
    )
    for rpc_name in (
        "finance_cash_forecast_inputs",
        "finance_cash_save_settings",
        "finance_cash_save_item",
        "finance_cash_delete_item",
    ):
        assert_true(rpc_name in hook, f"useFinance.ts missing rpc {rpc_name}")

    # --- client types -------------------------------------------------------
    types = read(TYPES)
    for name in (
        "FinanceCashSettings",
        "FinanceCashItem",
        "FinanceCashForecastInputs",
        "FinanceCashForecastResult",
        "FinanceCashForecastWeek",
        "FinanceCashPayable",
        "openingBalanceStale",
        "oldPendingCount",
        "oldPendingTotal",
    ):
        assert_true(name in types, f"types.ts missing {name}")

    smoke = read(ROOT / "scripts" / "smoke_finance_cash_forecast.sql")
    assert_true(
        "ON_ERROR_STOP=1" in smoke,
        "smoke instructions must stop on the first error",
    )
    assert_true(
        "Do NOT pipe the migration" in smoke,
        "smoke instructions must not autocommit the migration before begin",
    )

    print("finance cash forecast contract: OK")


if __name__ == "__main__":
    main()
