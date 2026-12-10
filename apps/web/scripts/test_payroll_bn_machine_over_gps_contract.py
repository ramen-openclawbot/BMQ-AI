#!/usr/bin/env python3
"""Static contracts for machine-over-GPS + automatic GPS attendance fill.

Checks the new migration, the client RPC wrapper and its node tests without
touching a database.
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = (
    ROOT
    / "supabase/migrations/20261210200000_payroll_bn_machine_over_gps_auto_sync.sql"
)
DB_CLIENT = ROOT / "src/lib/payroll-bn/db-client.ts"
DB_CLIENT_TEST = ROOT / "src/lib/payroll-bn/db-client.test.ts"
HOOK = ROOT / "src/hooks/useBepBnData.ts"

MACHINE_SIGNATURE = """create or replace function public.payroll_bn_import_attendance(
  _period_id uuid,
  _file_name text,
  _sha256 text,
  _rows jsonb
)
returns table(import_id uuid, inserted_rows integer, already_imported boolean)"""

GPS_ROWS_SIGNATURE = """create or replace function public.payroll_bn_gps_attendance_rows(
  _period_id uuid,
  _from date,
  _to date
)
returns jsonb"""

GPS_IMPORT_SIGNATURE = """create or replace function public.import_payroll_bn_gps_attendance(
  _period_id uuid,
  _from date,
  _to date
)
returns jsonb"""

INTERNAL_SIGNATURE = """create or replace function public.payroll_bn_import_gps_rows_internal(
  _period_id uuid,
  _from date,
  _to date,
  _actor uuid
)
returns jsonb"""


def read(path: Path) -> str:
    assert path.exists(), f"Missing expected file: {path.relative_to(ROOT)}"
    return path.read_text(encoding="utf-8")


def sql() -> str:
    return read(MIGRATION).lower()


def assert_contains(text: str, needle: str, label: str) -> None:
    assert needle in text, f"Missing {label}: {needle!r}"


def function_body(text: str, name: str) -> str:
    start = text.index(f"create or replace function public.{name}")
    end = text.index("$$;", start)
    return text[start:end]


def test_machine_import_replaces_gps_rows() -> None:
    s = sql()
    body = function_body(s, "payroll_bn_import_attendance")

    assert MACHINE_SIGNATURE in s, "payroll_bn_import_attendance signature changed"
    assert "security definer" in body, "machine import must stay security definer"
    assert "set search_path = public" in body, "machine import must keep search_path"

    delete_at = body.index("delete from public.payroll_bn_attendance_rows")
    insert_at = body.index("insert into public.payroll_bn_attendance_rows(")
    assert delete_at < insert_at, "GPS rows must be deleted before the machine rows are inserted"

    for needle, label in [
        ("i.source = 'gps'", "GPS-only source filter"),
        ("r.period_id = _period_id", "same period"),
        ("r.employee_code = incoming.value->>'employee_code'", "same employee"),
        ("r.work_date = (incoming.value->>'work_date')::date", "same work date"),
        (
            "nullif(incoming.value->>'check_in', '') is not null",
            "machine check-in must be usable",
        ),
        (
            "nullif(incoming.value->>'check_out', '') is not null",
            "machine check-out must be usable",
        ),
        ("delete from public.payroll_bn_issue_reviews", "stale reviews are cleared"),
        ("row_count = (", "GPS import row_count is recomputed"),
        ("row_count = v_inserted", "machine import history reports saved rows"),
        ("for update", "machine import locks the period row"),
        ("where not (", "blank/partial rows are filtered from the insert"),
        ("or nullif(value->>'check_out', '') is null", "partial machine rows are skipped"),
        ("kept_import.source = 'gps'", "insert skips only when a GPS row survives"),
    ]:
        assert_contains(body, needle, label)

    assert_contains(body, "or r.check_in is null\n        or r.check_out is null", "partial machine row replaces only an incomplete GPS row")
    assert_contains(body, "or nullif(incoming.value->>'check_out', '') is not null\n      )", "machine row must carry a punch")

    # Existing guards must still run first.
    permission_at = body.index("insufficient_privilege")
    locked_at = body.index("v_period.status = 'locked'")
    assert permission_at < delete_at, "permission guard must run before the delete"
    assert locked_at < delete_at, "locked guard must run before the delete"


def test_internal_function_is_private() -> None:
    s = sql()
    body = function_body(s, "payroll_bn_import_gps_rows_internal")

    assert INTERNAL_SIGNATURE in s, "internal GPS import signature changed"
    assert "security definer" in body, "internal import must be security definer"
    assert "set search_path = public" in body, "internal import must set search_path"
    assert "insufficient_privilege" not in body, "permission check belongs to the public RPC"
    assert "_actor" in body, "internal import must accept the acting user"
    assert "for update" in body, "GPS import must lock the period row"
    assert "replaced_blank" in body, "blank machine rows are replaceable by GPS"
    assert "r.check_in is null" in body and "r.check_out is null" in body, (
        "only rows with both punches empty are replaced"
    )
    assert "coalesce(ri.source, 'machine') <> 'gps'" in body, (
        "blank GPS rows are not rewritten"
    )

    assert_contains(
        s,
        "revoke all on function public.payroll_bn_import_gps_rows_internal(uuid, date, date, uuid)\n"
        "  from public, anon, authenticated;",
        "internal import revoke",
    )
    assert (
        "grant execute on function public.payroll_bn_import_gps_rows_internal" not in s
    ), "internal import must not be granted to anyone"


def test_public_gps_import_keeps_signature_and_delegates() -> None:
    s = sql()
    body = function_body(s, "import_payroll_bn_gps_attendance")

    assert GPS_IMPORT_SIGNATURE in s, "public GPS import signature changed"
    assert "security definer" in body, "public GPS import must stay security definer"
    assert "set search_path = public" in body, "public GPS import must keep search_path"
    assert_contains(body, "payroll_bn_gps_admin_allowed(v_uid)", "permission check")
    assert_contains(
        body,
        "return public.payroll_bn_import_gps_rows_internal(_period_id, _from, _to, v_uid);",
        "delegation to the internal function",
    )
    assert_contains(
        s,
        "grant execute on function public.import_payroll_bn_gps_attendance(uuid, date, date)\n"
        "  to authenticated, service_role;",
        "public GPS import grant",
    )


def test_auto_sync_skips_approved_and_locked() -> None:
    s = sql()
    body = function_body(s, "payroll_bn_auto_sync_gps_attendance")

    assert "security definer" in body, "auto-sync must be security definer"
    assert "set search_path = public" in body, "auto-sync must set search_path"
    assert_contains(body, "attendance_approved_at is null", "approved periods skipped")
    assert_contains(body, "status <> 'locked'", "locked periods skipped")
    assert_contains(body, "date_from <= v_yesterday", "only periods with ended days")
    assert_contains(body, "least(v_period.date_to, v_yesterday)", "range ends yesterday")
    assert_contains(body, "'period_code'", "period code in result")
    assert_contains(body, "'inserted_rows'", "inserted rows in result")
    assert_contains(body, "for update", "period row is locked before the sync")
    assert_contains(
        body,
        "v_period.status = 'locked' or v_period.attendance_approved_at is not null",
        "approval/lock re-checked under the row lock",
    )
    assert_contains(body, "exception when others then", "per-period error isolation")
    assert_contains(body, "raise warning", "failed period is logged")
    assert_contains(body, "'error'", "failed period is recorded")

    assert_contains(
        s,
        "revoke all on function public.payroll_bn_auto_sync_gps_attendance()\n"
        "  from public, anon, authenticated;",
        "auto-sync revoke",
    )
    assert (
        "grant execute on function public.payroll_bn_auto_sync_gps_attendance" not in s
    ), "auto-sync is cron-only and must not be granted"


def test_on_open_sync_skips_approved_and_locked() -> None:
    s = sql()
    body = function_body(s, "payroll_bn_sync_gps_attendance_for_period")

    assert "security definer" in body, "on-open sync must be security definer"
    assert "set search_path = public" in body, "on-open sync must set search_path"
    assert_contains(body, "attendance_approved_at is not null", "approved check")
    assert_contains(body, "jsonb_build_object('skipped', 'approved')", "approved skip result")
    assert_contains(body, "v_period.status = 'locked'", "locked check")
    assert_contains(body, "jsonb_build_object('skipped', 'locked')", "locked skip result")
    assert_contains(body, "payroll_bn_gps_admin_allowed(v_uid)", "permission check")
    assert_contains(body, "for update", "period row is locked before the sync")
    assert_contains(body, "v_period.date_from", "range starts at period start")
    assert_contains(body, "least(v_period.date_to, v_yesterday)", "range ends yesterday")
    assert_contains(body, "v_period.date_from > v_yesterday", "no-finished-day guard")
    assert_contains(body, "'skipped', 'no_finished_days'", "no-finished-day result")

    permission_at = body.index("payroll_bn_gps_admin_allowed(v_uid)")
    approved_at = body.index("attendance_approved_at is not null")
    assert permission_at < approved_at, "permission must be checked before approval state"

    signature = """create or replace function public.payroll_bn_sync_gps_attendance_for_period(_period_id uuid)
returns jsonb"""
    assert signature in s, "on-open sync signature changed"
    assert_contains(
        s,
        "grant execute on function public.payroll_bn_sync_gps_attendance_for_period(uuid)\n"
        "  to authenticated;",
        "on-open sync grant",
    )
    assert (
        "grant execute on function public.payroll_bn_sync_gps_attendance_for_period(uuid)\n"
        "  to authenticated, service_role;" not in s
    ), "on-open sync must be granted to authenticated only"


def test_gps_times_are_truncated_to_seconds() -> None:
    s = sql()
    builder = function_body(s, "payroll_bn_gps_attendance_rows")

    assert GPS_ROWS_SIGNATURE in s, "GPS row builder signature changed"
    assert_contains(
        builder,
        "else (date_trunc('second', b.check_in_at at time zone 'asia/ho_chi_minh'))::time",
        "check-in truncated to seconds",
    )
    assert_contains(
        builder,
        "then (date_trunc('second', b.check_out_at at time zone 'asia/ho_chi_minh'))::time",
        "check-out truncated to seconds",
    )
    assert_contains(
        builder,
        "or exists (\n                select 1\n"
        "                from public.payroll_bn_attendance_imports ri\n"
        "                where ri.id = r.import_id\n"
        "                  and ri.source = 'gps'\n"
        "              )",
        "blank GPS rows still count as already present",
    )

    # Existing rows written by earlier GPS imports are fixed once, but never
    # in approved or locked periods.
    update_at = s.index("update public.payroll_bn_attendance_rows r")
    update_body = s[update_at : s.index(";", update_at)]
    assert "i.source = 'gps'" in update_body, "only GPS-sourced rows are updated"
    assert "public.payroll_bn_periods p" in update_body, "period state is joined"
    assert "p.status <> 'locked'" in update_body, "locked periods are skipped"
    assert "p.attendance_approved_at is null" in update_body, "approved periods are skipped"
    assert "date_trunc('second'" in update_body, "existing GPS rows truncated to seconds"


def test_public_rpc_signatures_unchanged() -> None:
    s = sql()

    # These two are read-only helpers redefined unchanged elsewhere; the new
    # migration must not touch them.
    assert "create or replace function public.preview_payroll_bn_gps_attendance" not in s, (
        "preview_payroll_bn_gps_attendance must not be redefined"
    )
    assert "create or replace function public.payroll_bn_gps_admin_allowed" not in s, (
        "payroll_bn_gps_admin_allowed must not be redefined"
    )

    assert_contains(
        s,
        "grant execute on function public.payroll_bn_import_attendance(uuid, text, text, jsonb)\n"
        "  to authenticated;",
        "machine import grant",
    )
    assert_contains(
        s,
        "grant execute on function public.payroll_bn_gps_attendance_rows(uuid, date, date)\n"
        "  to service_role;",
        "GPS row builder grant",
    )
    assert " to anon" not in s, "nothing may be granted to anon"


def test_approval_rejects_newer_imports() -> None:
    s = sql()
    signature = """create or replace function public.payroll_bn_set_attendance_approved(
  _period_id uuid,
  _approved boolean,
  _known_imported_at timestamptz
)
returns void"""
    assert signature in s, "guarded approve overload missing"

    body = function_body(s, "payroll_bn_set_attendance_approved")
    for needle, label in [
        ("for update", "period row lock"),
        ("_known_imported_at is null", "unknown marker is strict"),
        ("i.imported_at > _known_imported_at", "newer import comparison"),
        ("payroll_bn_attendance_data_changed", "stale-data error"),
        ("errcode = '40001'", "stale-data sqlstate"),
    ]:
        assert_contains(body, needle, label)

    assert_contains(
        s,
        "grant execute on function public.payroll_bn_set_attendance_approved(uuid, boolean, timestamptz)\n"
        "  to authenticated;",
        "guarded approve grant",
    )
    # The existing two-argument RPC keeps its signature.
    assert (
        "create or replace function public.payroll_bn_set_attendance_approved(\n"
        "  _period_id uuid,\n"
        "  _approved boolean\n"
        ")\n"
        "returns void" not in s
    ), "the existing two-argument approve RPC must not be redefined"


def test_imports_stamp_clock_timestamp() -> None:
    s = sql()
    assert s.count("clock_timestamp()") >= 2, "both imports must stamp imported_at after the lock"


def test_cron_job_name_and_schedule() -> None:
    s = sql()
    assert_contains(s, "'payroll-bn-gps-auto-sync'", "cron job name")
    assert_contains(s, "'10 22 * * *'", "cron schedule (05:10 ICT)")
    assert_contains(
        s,
        "$job$select public.payroll_bn_auto_sync_gps_attendance();$job$",
        "cron command",
    )
    assert_contains(s, "where jobname = 'payroll-bn-gps-auto-sync'", "unschedule by name")
    assert_contains(s, "perform cron.unschedule(existing_job_id);", "unschedule call")
    assert_contains(s, "extname = 'pg_cron'", "pg_cron guard")


def test_client_wrapper_and_node_tests() -> None:
    client = read(DB_CLIENT)
    for needle, label in [
        ("export async function syncGpsAttendanceForPeriod", "client wrapper"),
        ('client.rpc("payroll_bn_sync_gps_attendance_for_period"', "RPC name"),
        ("_period_id: periodId", "period argument"),
        ("toRowCount(firstRow(data)?.inserted_rows)", "inserted rows result"),
        ("_known_imported_at", "guarded approve marker"),
        ("payroll_bn_attendance_data_changed", "stale approval error message"),
    ]:
        assert_contains(client, needle, label)

    test_file = read(DB_CLIENT_TEST)
    for needle, label in [
        ("syncGpsAttendanceForPeriod", "node test import/usage"),
        ("payroll_bn_sync_gps_attendance_for_period", "node test RPC name"),
        ("_period_id", "node test RPC argument"),
        ("_known_imported_at", "node test approve marker"),
    ]:
        assert_contains(test_file, needle, label)

    hook = read(HOOK)
    for needle, label in [
        ("syncGpsAttendanceForPeriod", "hook auto-sync call"),
        ("gpsSyncedPeriodsRef", "once-per-period guard"),
        ("gpsSyncPendingRef", "pending-sync guard"),
        ("const syncedPeriodId = periodId", "captured synced period"),
        ('canEditModule("payroll")', "edit permission"),
        ('periodData.period.status !== "draft"', "draft check"),
        ("periodData.attendanceApprovedAt !== null", "unapproved check"),
        ("queryClient.invalidateQueries", "reload after inserts"),
        ("queryKey: periodQueryKey(syncedPeriodId)", "reload the synced period"),
        ("SCHEDULE_SUMMARY_QUERY_KEY", "schedule summary key"),
        ("payroll-bn-schedule-summary", "schedule summary key value"),
        ("latestKnownImportAt", "client-loaded import marker"),
        ("knownImportedAt", "approve marker argument"),
        ("console.warn", "non-blocking warning"),
    ]:
        assert_contains(hook, needle, label)
    assert hook.count("gpsSyncPendingRef.current.has") >= 2, (
        "approve and lock must both be blocked while the sync is pending"
    )
    assert "refetchPeriodData" not in hook, (
        "the observer refetch reloads the wrong period after a switch"
    )


def main() -> None:
    tests = [
        test_machine_import_replaces_gps_rows,
        test_internal_function_is_private,
        test_public_gps_import_keeps_signature_and_delegates,
        test_auto_sync_skips_approved_and_locked,
        test_on_open_sync_skips_approved_and_locked,
        test_approval_rejects_newer_imports,
        test_gps_times_are_truncated_to_seconds,
        test_public_rpc_signatures_unchanged,
        test_imports_stamp_clock_timestamp,
        test_cron_job_name_and_schedule,
        test_client_wrapper_and_node_tests,
    ]
    for test in tests:
        test()
    print(f"OK: {len(tests)} payroll_bn machine-over-GPS contracts passed")


if __name__ == "__main__":
    main()
