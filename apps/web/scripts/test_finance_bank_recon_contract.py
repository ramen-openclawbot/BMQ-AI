#!/usr/bin/env python3
"""Static contract checks for the Finance bank-statement reconciliation slice.

No database, network, or Supabase connection is used. The checks guard the
tables, RLS/grants, SECURITY DEFINER RPCs, deduplication, one-to-one matching,
range caps and the read-only contract towards source business tables.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "supabase" / "migrations" / "20261210100000_finance_bank_reconciliation.sql"
HOOK = ROOT / "src" / "hooks" / "useFinance.ts"

STATEMENTS_TABLE = "public.finance_bank_statements"
LINES_TABLE = "public.finance_bank_statement_lines"

EDIT_RPCS = (
    "finance_bank_import_statement",
    "finance_bank_auto_match",
    "finance_bank_set_match",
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
        "create table if not exists public.finance_bank_statements" in lower,
        "migration must create finance_bank_statements",
    )
    assert_true(
        "create table if not exists public.finance_bank_statement_lines" in lower,
        "migration must create finance_bank_statement_lines",
    )
    for column in (
        "file_sha256 text not null unique",
        "line_count int not null default 0",
        "inserted_count int not null default 0",
        "duplicate_count int not null default 0",
    ):
        assert_true(column in lower, f"finance_bank_statements missing {column}")
    for column in (
        "direction text not null",
        "amount numeric(15, 0) not null",
        "account_no text not null default ''",
        "fingerprint text not null",
        "match_status text not null default 'unmatched'",
        "manually_unmatched boolean not null default false",
        "match_kind text",
        "match_ref_id uuid",
        "note text",
    ):
        assert_true(column in lower, f"finance_bank_statement_lines missing {column}")
    for value in (
        "('debit', 'credit')",
        "('unmatched', 'matched', 'ignored', 'ambiguous')",
        "('payment', 'salary_payout_line', 'cash_fund_topup', 'manual_note')",
    ):
        assert_true(value in lower, f"missing check constraint value list {value}")

    # --- indexes ------------------------------------------------------------
    assert_true(
        "fingerprint text not null unique" not in lower,
        "fingerprint uniqueness must be scoped by account, not global",
    )
    for index in (
        "idx_finance_bank_statement_lines_txn_date",
        "idx_finance_bank_statement_lines_status_date",
        "idx_finance_bank_statement_lines_kind_ref",
        "uq_finance_bank_statement_lines_account_fingerprint",
    ):
        assert_true(index in lower, f"missing index {index}")
    account_fingerprint = re.search(
        r"create unique index[^;]*?on public\.finance_bank_statement_lines\s*"
        r"\(account_no, fingerprint\)",
        lower,
        re.S,
    )
    assert_true(
        account_fingerprint is not None,
        "missing unique index (account_no, fingerprint)",
    )
    partial = re.search(
        r"create unique index[^;]*?on public\.finance_bank_statement_lines\s*"
        r"\(match_kind, match_ref_id\)[^;]*?where match_status = 'matched'"
        r"\s+and match_kind <> 'manual_note'",
        lower,
        re.S,
    )
    assert_true(partial is not None, "missing partial unique match index (match_kind, match_ref_id)")

    # --- RLS, policies and grants ------------------------------------------
    for table in (STATEMENTS_TABLE, LINES_TABLE):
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
                "public.finance_can_view(auth.uid())" in policy,
                f"{table} select policy must use finance_can_view(auth.uid())",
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

    # --- private helpers ----------------------------------------------------
    edit_header, edit_body = function_block(sql, "finance_bank_can_edit")
    assert_true("security definer" in edit_header.lower(), "finance_bank_can_edit must be SECURITY DEFINER")
    assert_true(
        "set search_path = public, pg_temp" in edit_header.lower(),
        "finance_bank_can_edit must pin search_path",
    )
    for predicate in (
        "auth.role()",
        "service_role",
        "public.has_role(p_user, 'owner')",
        "public.has_module_permission(p_user, 'finance_cost', 'edit')",
    ):
        assert_true(predicate in edit_body, f"finance_bank_can_edit missing {predicate}")
    assert_true(
        "revoke all on function public.finance_bank_can_edit(uuid) from public, anon, authenticated" in lower,
        "finance_bank_can_edit must be private",
    )

    norm_header, _ = function_block(sql, "finance_bank_norm_text")
    assert_true("security definer" in norm_header.lower(), "finance_bank_norm_text must be SECURITY DEFINER")
    assert_true(
        "set search_path = public, pg_temp" in norm_header.lower(),
        "finance_bank_norm_text must pin search_path",
    )
    assert_true(
        "translate(" in read(MIGRATION).lower(),
        "the normalizer must use translate() instead of unaccent",
    )
    assert_true(
        "unaccent(" not in lower,
        "the migration must not call the unaccent extension function",
    )
    assert_true(
        "create extension" not in lower,
        "the migration must not install extensions",
    )

    # --- every function: SECURITY DEFINER + pinned search_path -------------
    function_names = re.findall(r"create or replace function public\.([a-z0-9_]+)\s*\(", lower)
    assert_true(len(function_names) == len(set(function_names)), "duplicate function definitions")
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

    import_header, import_body = function_block(sql, "finance_bank_import_statement")
    assert_true("p_meta jsonb" in import_header.lower(), "import must take p_meta jsonb")
    assert_true("p_lines jsonb" in import_header.lower(), "import must take p_lines jsonb")
    assert_true(
        "pg_advisory_xact_lock(hashtext('finance_bank_import'))" in import_body.lower(),
        "import must serialize with the advisory lock",
    )
    assert_true("> 5000" in import_body, "import must cap the line payload at 5000")
    assert_true(
        "file_sha256" in import_body and "duplicate_file" in import_body,
        "import must detect duplicate files by SHA-256",
    )
    assert_true(
        "on conflict (account_no, fingerprint) do nothing" in import_body.lower(),
        "import must deduplicate lines by account and fingerprint",
    )
    assert_true(
        "v_account_no" in import_body,
        "import must put lines into the statement's account scope",
    )
    assert_true(
        "finance_bank_auto_match(v_min_date - 7, v_max_date + 7)" in import_body,
        "import must auto-match min date - 7 .. max date + 7",
    )

    auto_header, auto_body = function_block(sql, "finance_bank_auto_match")
    assert_true("p_from date" in auto_header.lower(), "auto match must take p_from")
    assert_true("p_to date" in auto_header.lower(), "auto match must take p_to")
    for marker in (
        "direction = 'debit'",
        "match_status in ('unmatched', 'ambiguous')",
        "manually_unmatched = false",
        "payment_method = 'bank_transfer'",
        "salary_payout_lines",
        "cash_fund_topups",
        "at time zone 'asia/ho_chi_minh'",
        "match_status = 'ambiguous'",
        "'amount+date'",
        "needs review: amount+date only",
        "exit when not v_changed",
        "v_changed := true",
        "pg_advisory_xact_lock(hashtext('finance_bank_import'))",
    ):
        assert_true(marker in auto_body.lower(), f"auto match missing {marker}")

    # --- reconciliation read RPC -------------------------------------------
    recon_header, recon_body = function_block(sql, "finance_bank_reconciliation")
    assert_true("p_from date" in recon_header.lower(), "reconciliation must take p_from")
    assert_true("p_to date" in recon_header.lower(), "reconciliation must take p_to")
    assert_true(
        "public.finance_can_view(auth.uid())" in recon_body,
        "reconciliation must require finance_can_view",
    )
    assert_true("> 370" in recon_body, "reconciliation must cap the range at 370 days")
    for key in (
        "'unmatched_debits'",
        "'app_payments_not_in_bank'",
        "'suspected_double_payments'",
        "'credits'",
        "'matched'",
        "'coverage_from'",
        "'coverage_to'",
        "'matched_truncated'",
        "'unmatched_truncated'",
        "'credits_truncated'",
    ):
        assert_true(key in recon_body.lower(), f"reconciliation missing {key}")
    assert_true(
        recon_body.lower().count("limit 500") >= 3,
        "matched, unmatched-debit and credit lists must all be capped",
    )
    assert_true(
        "match_status = 'unmatched' and direction = 'debit'" in recon_body.lower(),
        "unmatched summary counts must be debit-only",
    )
    assert_true(
        "match_status = 'ambiguous' and direction = 'debit'" in recon_body.lower(),
        "ambiguous summary counts must be debit-only",
    )
    for marker in (
        "total_paid",
        "request_total",
        "count(distinct p.amount) = 1",
        "max(pr.total_amount) is not null",
        "> max(pr.total_amount)",
    ):
        assert_true(marker in recon_body.lower(), f"double-payment guard missing {marker}")

    # --- manual match RPC ---------------------------------------------------
    set_header, set_body = function_block(sql, "finance_bank_set_match")
    assert_true("p_line_id uuid" in set_header.lower(), "set_match must take p_line_id")
    for action in ("'unmatch'", "'ignore'", "'note'", "'match'"):
        assert_true(action in set_body, f"set_match missing action {action}")
    assert_true("note_required_for_ignore" in set_body, "ignore must require a note")
    assert_true("manual_note" in set_body, "note action must use match_kind manual_note")
    assert_true("match_reference_already_matched" in set_body, "match must guard duplicate refs")
    assert_true("matched_by = auth.uid()" in set_body, "set_match must record matched_by")
    assert_true(
        "action_requires_debit_line" in set_body,
        "match/ignore/note must reject credit lines",
    )
    assert_true(
        "manually_unmatched = (v_line.match_status = 'matched')" in set_body,
        "manual unmatch must only be sticky when correcting a real match",
    )
    assert_true(
        "pg_advisory_xact_lock(hashtext('finance_bank_import'))" in set_body,
        "set_match must take the shared reconciliation lock",
    )

    # --- source business tables stay read-only -----------------------------
    source_tables = (
        "payments",
        "payment_requests",
        "salary_payout_lines",
        "cash_fund_topups",
    )
    for table in source_tables:
        write = re.search(
            rf"\b(insert\s+into|update|delete\s+from)\s+public\.{table}\b",
            lower,
        )
        assert_true(
            write is None,
            f"migration must not write source table public.{table} (found {write.group(0) if write else ''})",
        )

    # --- client import safety ------------------------------------------------
    hook = read(HOOK).lower()
    assert_true(
        "bank_import_chunk_size = 5000" in hook,
        "the import hook must chunk at the RPC's 5000-line limit",
    )
    assert_true("splitintochunks" in hook, "the import hook must split large files into chunks")
    assert_true("sha256hex" in hook, "chunked imports need deterministic derived SHA-256 keys")
    assert_true(
        "onsettled" in hook,
        "chunked imports must invalidate the cache even when a later chunk fails",
    )

    print("finance bank recon contract: OK")


if __name__ == "__main__":
    main()
