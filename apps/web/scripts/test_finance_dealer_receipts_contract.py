#!/usr/bin/env python3
"""Static contract checks for the Finance dealer receipts slice.

No database, network, or Supabase connection is used. The checks guard the
tables, RLS/grants, SECURITY DEFINER RPCs, auto-assignment evidence rules,
cash idempotency, opening balances, the statement cutoff and the read-only
contract towards the revenue / CRM / bank-statement source tables.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "supabase" / "migrations" / "20261211090000_finance_dealer_receipts.sql"
HOOK = ROOT / "src" / "hooks" / "useFinance.ts"
HELPER = ROOT / "src" / "lib" / "finance" / "dealer-receipts.ts"
SMOKE = ROOT / "scripts" / "smoke_finance_dealer_receipts.sql"

PAYER_KEYS_TABLE = "public.finance_dealer_payer_keys"
RECEIPTS_TABLE = "public.finance_dealer_receipts"
OPENINGS_TABLE = "public.finance_dealer_openings"

EDIT_RPCS = (
    "finance_dealer_auto_assign",
    "finance_dealer_assign_credit",
    "finance_dealer_record_cash",
    "finance_dealer_void_cash",
    "finance_dealer_set_opening",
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

    # --- tables and columns ------------------------------------------------
    for table in (PAYER_KEYS_TABLE, RECEIPTS_TABLE, OPENINGS_TABLE):
        assert_true(
            f"create table if not exists {table}" in lower,
            f"migration must create {table}",
        )

    for column in (
        "id uuid primary key default gen_random_uuid()",
        "key_norm text not null unique",
        "customer_id uuid references public.mini_crm_customers(id)",
        "created_by uuid",
        "created_at timestamptz not null default now()",
    ):
        assert_true(column in lower, f"{PAYER_KEYS_TABLE} missing {column}")
    assert_true(
        "check (length(key_norm) >= 6)" in lower,
        "payer keys must require at least six normalised characters",
    )

    for column in (
        "source text not null default 'bank'",
        "line_id uuid unique references public.finance_bank_statement_lines(id) on delete cascade",
        "status text not null default 'assigned'",
        "amount numeric(15, 0) not null",
        "received_date date not null",
        "match_reason text",
        "auto boolean not null default false",
        "idempotency_key text unique",
        "updated_at timestamptz not null default now()",
    ):
        assert_true(column in lower, f"{RECEIPTS_TABLE} missing {column}")
    for value in (
        "source in ('bank', 'cash')",
        "status in ('assigned', 'not_dealer', 'void')",
        "amount > 0",
        "source <> 'bank' or line_id is not null",
        "source <> 'cash' or (customer_id is not null and line_id is null)",
        "status <> 'assigned' or customer_id is not null",
    ):
        assert_true(value in lower, f"{RECEIPTS_TABLE} missing check {value}")

    for column in (
        "customer_id uuid primary key references public.mini_crm_customers(id) on delete restrict",
        "start_date date not null",
        "opening_balance_vnd numeric(15, 0) not null default 0",
        "updated_by uuid",
        "updated_at timestamptz not null default now()",
    ):
        assert_true(column in lower, f"{OPENINGS_TABLE} missing {column}")

    assert_true(
        "customer_id uuid references public.mini_crm_customers(id) on delete restrict" in lower,
        "dealer receipts must block CRM customer deletion",
    )
    assert_true(
        "customer_id uuid primary key references public.mini_crm_customers(id) on delete restrict" in lower,
        "dealer openings must block CRM customer deletion",
    )

    # --- RLS, policies and grants -----------------------------------------
    for table in (PAYER_KEYS_TABLE, RECEIPTS_TABLE, OPENINGS_TABLE):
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
    function_names = re.findall(
        r"create or replace function public\.([a-z0-9_]+)\s*\(", lower, re.S
    )
    assert_true(len(function_names) == len(set(function_names)), "duplicate function definitions")
    assert_true(len(function_names) >= 10, "expected the helper and RPC functions")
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
        _, body = function_block(sql, name)
        assert_true(
            "public.finance_bank_can_edit(auth.uid())" in body,
            f"public.{name} must require finance_bank_can_edit",
        )
        assert_true(
            "insufficient_privilege" in body,
            f"public.{name} must raise insufficient_privilege",
        )
        assert_true(
            "pg_advisory_xact_lock(hashtext('finance_dealer_receipts'))" in body,
            f"public.{name} must take the dealer-receipts advisory lock",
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

    distinctive_header, distinctive_body = function_block(
        sql, "finance_dealer_key_is_distinctive"
    )
    assert_true("count(*) >= 2" in distinctive_body, "server key guard must require two distinctive words")
    assert_true("count(*) filter" in distinctive_body, "server key guard must require a non-product word")
    assert_true("cong" in distinctive_body and "tnhh" in distinctive_body, "company boilerplate must be rejected")
    assert_true("banh" in distinctive_body and "thanh" in distinctive_body, "product words must be rejected")
    assert_true("'don'" in distinctive_body and "'mua'" in distinctive_body, "memo words must be boilerplate")
    assert_true(
        "finance_bank_statements" in distinctive_body
        and "finance_bank_statement_lines" in distinctive_body
        and "0{3,}" in distinctive_body,
        "numeric keys must exclude own accounts, dates and amounts",
    )

    preview_header, preview_body = function_block(sql, "finance_dealer_key_preview")
    assert_true("p_key text" in preview_header, "key preview must take p_key")
    assert_true("p_customer_id uuid" in preview_header, "key preview must take p_customer_id")
    assert_true("p_line_id uuid" in preview_header, "key preview must take p_line_id")
    assert_true(
        "public.finance_bank_can_edit(auth.uid())" in preview_body,
        "key preview must require finance_bank_can_edit",
    )
    assert_true("insufficient_privilege" in preview_body, "key preview must raise insufficient_privilege")
    assert_true("matching_lines" in preview_body, "key preview must return matching_lines")
    assert_true(
        "finance_dealer_key_is_distinctive" in preview_body,
        "key preview must reject generic wording",
    )
    for marker in (
        "k2.key_norm <> v_key",
        "v_key_moves",
        "v_move_owner",
        "finance_dealer_paying_customer(k2.customer_id)",
        "kpc.customer_group",
        "finance_dealer_paying_customer(r.customer_id)",
        "match_reason = 'saved:' || v_key",
        "status <> 'void'",
        "l.id <> p_line_id",
    ):
        assert_true(marker in preview_body, f"key preview missing {marker}")
    preview_grant = re.search(
        r"grant execute on function public\.finance_dealer_key_preview\(text, uuid, uuid\)\s*"
        r"to authenticated, service_role",
        lower,
        re.S,
    )
    assert_true(preview_grant is not None, "key preview must be granted to authenticated and service_role")

    # --- attribution order and VAT mirror ----------------------------------
    _, attr_body = function_block(sql, "finance_dealer_line_paying_customer")
    for marker in (
        "route_customer_id",
        "v_line.customer_id",
        "v_line.parent_customer_id",
        "route_customer_name",
        "v_line.customer_name",
        "public.finance_dealer_paying_customer",
    ):
        assert_true(marker in attr_body, f"revenue attribution missing {marker}")
    assert_true(
        "approval_status <> 'approved'" in attr_body,
        "attribution must accept approved revenue lines only",
    )
    assert_true(
        "nullif(btrim(v_raw ->> 'route_customer_id'), '')" in attr_body,
        "empty raw_payload route ids must not win coalesce",
    )
    assert_true(
        "nullif(btrim(v_raw ->> 'route_customer_name'), '')" in attr_body,
        "empty raw_payload route names must not win coalesce",
    )

    _, paying_body = function_block(sql, "finance_dealer_paying_customer")
    assert_true(
        "coalesce(c.supplied_by_npp_customer_id, c.id)" in paying_body,
        "a child agency must roll up to its NPP",
    )
    _, norm_body = function_block(sql, "finance_bank_norm_text")
    assert_true(
        "translate(" in norm_body and "lower(" in norm_body,
        "the normalizer must lowercase before the accent map",
    )
    assert_true(
        "\\0300" in norm_body and "\\036F" in norm_body,
        "the normalizer must strip decomposed combining marks",
    )

    # --- auto-assign rules --------------------------------------------------
    _, auto_body = function_block(sql, "finance_dealer_auto_assign")
    for marker in (
        "direction = 'credit'",
        "not exists (",
        "public.finance_dealer_receipts",
        "public.finance_dealer_payer_keys",
        "'saved:' ||",
        "dealer_customer_contacts",
        "coalesce(dcc.is_test, false) = false",
        "regexp_split_to_table",
        "length(d.run) >= 9",
        "right(d.run, 9)",
        "'phone'",
        "position(' ' || k.key_norm || ' ' in ' ' || v_text || ' ')",
        "finance_dealer_key_is_distinctive(k.key_norm)",
        "finance_dealer_paying_customer(k.customer_id)",
        "public.finance_dealer_paying_customer(k.customer_id) is null",
    ):
        assert_true(marker in auto_body, f"auto-assign missing {marker}")
    assert_true(
        "v_match_customer is null then 'not_dealer'" in auto_body,
        "a saved key with no customer must become not_dealer",
    )
    assert_true(
        "v_match_dealers > 1" in auto_body,
        "two different remembered dealers must leave the line alone",
    )
    # Dealer names are deliberately absent from the auto-assign body.
    assert_true(
        "customer_name" not in auto_body,
        "dealer name matching must never auto-assign",
    )

    # --- manual assign / remember key / undo --------------------------------
    _, assign_body = function_block(sql, "finance_dealer_assign_credit")
    for action in ("'assign'", "'not_dealer'", "'undo'"):
        assert_true(action in assign_body, f"assign_credit missing action {action}")
    for marker in (
        "line_not_credit",
        "on conflict (line_id) do update",
        "length(v_key) < 6",
        "remember_key_not_in_line",
        "remember_key_not_distinctive",
        "position(' ' || v_key || ' ' in ' ' || v_line_text || ' ')",
        "on conflict (key_norm) do update",
        "'saved:' || v_key",
        "manual:saved:",
        "v_receipt.match_reason like 'saved:%'",
        "v_key_customer_paying is not distinct from v_receipt_paying",
        "v_previous_key",
        "v_previous_paying",
        "v_contradicts",
        "v_customer_id is distinct from v_previous_paying",
        "v_key_owner",
        "v_key_move_count",
        "moved_lines",
        "finance_dealer_paying_customer(k2.customer_id)",
        "v_cleared_siblings",
        "delete from public.finance_dealer_receipts",
        "delete from public.finance_dealer_payer_keys",
        "'voided_siblings'",
        "status = 'void'",
    ):
        assert_true(marker in assign_body, f"assign_credit missing {marker}")
    assert_true(
        "v_key <> v_previous_key" not in assign_body,
        "a different key for the same dealer must not be a contradiction",
    )

    # --- cash and opening ---------------------------------------------------
    _, cash_body = function_block(sql, "finance_dealer_record_cash")
    for marker in (
        "idempotency_key_required",
        "where idempotency_key = v_key",
        "'duplicate', true",
        "at time zone 'Asia/Ho_Chi_Minh'",
        "received_date_in_future",
        "idempotency_key_conflict",
        "v_receipt.customer_id is distinct from v_paying",
        "v_receipt.amount is distinct from p_amount",
        "'cash'",
        "'assigned'",
    ):
        assert_true(marker in cash_body, f"record_cash missing {marker}")

    _, void_body = function_block(sql, "finance_dealer_void_cash")
    for marker in ("reason_required", "only_cash_receipts", "receipt_already_void", "status = 'void'", "match_reason = 'void:cash'"):
        assert_true(marker in void_body, f"void_cash missing {marker}")

    _, opening_body = function_block(sql, "finance_dealer_set_opening")
    for marker in (
        "on conflict (customer_id) do update",
        "opening_balance_vnd = excluded.opening_balance_vnd",
        "finance_dealer_paying_customer",
        "delete from public.finance_dealer_openings",
        "customer_id <> v_paying",
        "opening_before_statement",
    ):
        assert_true(marker in opening_body, f"set_opening missing {marker}")

    # --- receivables read model --------------------------------------------
    _, read_body = function_block(sql, "finance_dealer_receivables")
    for marker in (
        "public.finance_can_view(auth.uid())",
        "least(p_as_of, v_statement_through)",
        "v_statement_accounts",
        "statement_accounts",
        "finance_bank_statements",
        "credit_accounts",
        "join credit_accounts ca",
        "statement_coverage",
        "group by s.account_no",
        "min(a.through)",
        "select '', max(c.through)",
        "not ne.has_named",
        "v_effective_as_of",
        "coalesce(ds.amount, 0)",
        "coalesce(dr.amount, 0)",
        "'has_opening'",
        "'without_opening'",
        "'unattributed_sales'",
        "'to_assign'",
        "'to_assign_truncated'",
        "limit 300",
        "limit 200",
        "'recent_receipts'",
        "'dealers'",
        "customer_map",
        "customer_map as materialized",
        "attributed as materialized",
        "dealer_customers",
        "name_map",
        "line_map",
        "attributed",
        "dealer_picker",
        "opening_map",
        "sum(o.opening_balance_vnd)",
        "min(o.start_date)",
        "deducted_sales",
        "deducted_received",
        "direct_customer_id",
        "o.start_date > v_effective_as_of",
        "(o.start_date is not null) as has_opening",
        "or b.opening_pending",
        "pending_start_date",
        "opening_pending",
        "opening_pending_amount",
        "opening_pending_start_date",
        "join customer_map cm on cm.id = r.customer_id",
        "join customer_map rcm",
        "regexp_replace",
        "dai ly cap",
        "'name'::text",
        "'amount'::text",
        "abs(sd.amount - c.amount) <= 1",
        "c.txn_date - 7",
        "txn_date <= p_as_of",
        "v_attr_through := p_as_of",
    ):
        assert_true(marker in read_body, f"receivables missing {marker}")
    assert_true(
        read_body.count("txn_date <= p_as_of") >= 3,
        "unassigned credits must be listed through p_as_of, not the balance cutoff",
    )
    assert_true(
        "r.received_date <= v_effective_as_of" in read_body,
        "cash and bank receipts must use the same balance cutoff as sales",
    )
    assert_true(
        "r.received_date between b.eff_start and v_effective_as_of" in read_body,
        "received money must use the same start/effective window as sales",
    )
    assert_true(
        "where r.received_date <= p_as_of" in read_body,
        "the recent receipt list must include cash after the last statement",
    )
    assert_true(
        "'cash_after_statement'" in read_body,
        "cash after the statement cutoff must be surfaced as a flag",
    )
    assert_true(
        "status = 'assigned'" in read_body,
        "only assigned receipts count as received",
    )
    assert_true(
        "nullif(btrim(l.raw_payload ->> 'route_customer_name'), '')" in read_body,
        "empty raw_payload route names must not win coalesce in the read model",
    )
    assert_true(
        "public.finance_dealer_line_paying_customer" not in read_body,
        "the read model must attribute set-based, not per revenue line",
    )
    assert_true(
        "public.finance_dealer_line_is_dealer_scope" not in read_body,
        "the read model must compute dealer scope set-based",
    )
    assert_true(
        "public.finance_dealer_name_stem" not in read_body,
        "the read model must reuse precomputed normalised names",
    )
    assert_true(
        "customer_group in ('banhmi_agency', 'b2b')" in read_body,
        "the dealer universe must be banhmi_agency/b2b",
    )

    # --- source business tables stay read-only -----------------------------
    source_tables = (
        "revenue_ledger_lines",
        "mini_crm_customers",
        "dealer_customer_contacts",
        "finance_bank_statement_lines",
    )
    for table in source_tables:
        write = re.search(
            rf"\b(insert\s+into|update|delete\s+from)\s+public\.{re.escape(table)}\b",
            lower,
        )
        assert_true(
            write is None,
            f"migration must not write source table public.{table} "
            f"(found {write.group(0) if write else ''})",
        )

    # --- hooks and pure helper ---------------------------------------------
    hook = read(HOOK).lower()
    for name in (
        "usedealerreceivables",
        "usedealerassigncredit",
        "usedealerrecordcash",
        "usedealervoidcash",
        "usedealersetopening",
        "usedealerautoassign",
        "usedealerkeypreview",
    ):
        assert_true(name in hook, f"useFinance missing {name}")
    assert_true(
        hook.count("finance_dealer_auto_assign") >= 2,
        "bank import and the explicit hook must both call finance_dealer_auto_assign",
    )
    assert_true(
        "assignmentwarning" in hook
        and "console.warn" in hook
        and "assignment_warning" in hook,
        "auto-assign failures must be logged and returned as a warning",
    )
    assert_true(
        "rundealerautoassign" in hook
        and "await rundealerautoassign();" in hook,
        "partial chunk imports must auto-assign the committed range before rethrowing",
    )
    assert_true(
        "[finance_query_key]" in hook,
        "dealer mutations must invalidate the finance query key",
    )

    smoke = read(SMOKE)
    assert_true(
        "echo 'begin;'" in smoke and "psql -v ON_ERROR_STOP=1" in smoke,
        "the smoke header must wrap migration + smoke in one explicit transaction",
    )
    for marker in (
        "generic_key_allowed",
        "real_name_key_rejected",
        "same_dealer_key_change_lost_old_key",
        "moved_key_left_auto_on_old_dealer",
        "child_opening_survived_parent_save",
        "pending_opening_not_flagged",
        "statement_accounts_missing_second",
        "dealer_policy_not_using_view_self",
        "payment_history_fk_not_restrict",
        "statement_accounts_missing_debit_only",
        "debit_only_cutoff_",
        "after_cutoff_credit_missing_from_to_assign",
        "merged_opening_start_or_amount",
        "zero_opening_start_not_earliest",
        "reparent_key_deleted",
        "reparent_sibling_deleted",
        "opening_before_statement_allowed",
        "pending_only_has_opening",
        "memo_key_allowed",
        "numeric_key_allowed_",
        "no_credit_account_froze_cutoff",
        "non_dealer_key_auto_assigned",
        "non_dealer_key_line_not_in_to_assign",
    ):
        assert_true(marker in smoke, f"smoke missing assertion {marker}")

    helper = read(HELPER).lower()
    assert_true("no runtime imports" in helper or "export function suggestpayerkey" in helper, "missing payer-key helper")
    assert_true("counterparty" in helper, "suggestPayerKey must consider the counterparty")
    assert_true("mbvcb" in helper, "suggestPayerKey must understand MBVCB content")
    assert_true("product_words" in helper, "suggestPayerKey must reject product-only wording")
    assert_true("distinctive" in helper, "suggestPayerKey must require distinctive words")
    assert_true("never returned" in helper or "return null" in helper, "suggestPayerKey must be able to return null")

    print("finance dealer receipts contract: OK")


if __name__ == "__main__":
    main()
