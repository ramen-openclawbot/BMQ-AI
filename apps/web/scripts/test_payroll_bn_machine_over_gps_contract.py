#!/usr/bin/env python3
"""Static contracts for the Bếp BN attendance source precedence.

Each function is validated against the latest migration that defines it: the
GPS-over-machine migration for the functions whose behaviour changed, and the
machine-over-GPS migration for the unchanged automatic paths. No database is
touched.
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "supabase/migrations"
OLD_MIGRATION = MIGRATIONS / "20261210200000_payroll_bn_machine_over_gps_auto_sync.sql"
NEW_MIGRATIONS = sorted(
    MIGRATIONS.glob("2026121115*_payroll_bn_gps_over_machine.sql")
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


def new_migration() -> Path:
    assert len(NEW_MIGRATIONS) == 1, (
        "Expected exactly one 2026121115*_payroll_bn_gps_over_machine migration, "
        f"found {[p.name for p in NEW_MIGRATIONS]}"
    )
    return NEW_MIGRATIONS[0]


def old_sql() -> str:
    return read(OLD_MIGRATION).lower()


def new_sql() -> str:
    return read(new_migration()).lower()


def assert_contains(text: str, needle: str, label: str) -> None:
    assert needle in text, f"Missing {label}: {needle!r}"


def function_body(text: str, name: str) -> str:
    start = text.index(f"create or replace function public.{name}")
    end = text.index("$$;", start)
    return text[start:end]


def test_machine_import_keeps_usable_gps_rows() -> None:
    s = new_sql()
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
            "(r.check_in is null and r.check_out is null)",
            "blank GPS rows are replaceable",
        ),
        (
            "(r.check_in is null or r.check_out is null)",
            "partial GPS rows are replaceable only against a complete machine row",
        ),
        (
            "nullif(incoming.value->>'check_in', '') is not null",
            "incoming machine check-in must be complete",
        ),
        (
            "nullif(incoming.value->>'check_out', '') is not null",
            "incoming machine check-out must be complete",
        ),
        ("delete from public.payroll_bn_issue_reviews", "replaced days lose reviews"),
        ("row_count = (", "GPS import row_count is recomputed"),
        ("row_count = v_inserted", "machine import history reports saved rows"),
        ("for update", "machine import locks the period row"),
        ("where not exists (", "machine insert is guarded by a surviving row"),
        (
            "from public.payroll_bn_attendance_rows kept",
            "the surviving row may be GPS or machine",
        ),
    ]:
        assert_contains(body, needle, label)

    # A blank GPS row is replaced only when the incoming machine row carries a
    # punch; a blank-for-blank swap must not reset approval.
    delete_block = body[delete_at:insert_at]
    blank_at = delete_block.index("(r.check_in is null and r.check_out is null)")
    blank_branch = delete_block[blank_at : blank_at + 300]
    assert "nullif(incoming.value->>'check_in', '') is not null" in blank_branch
    assert "or nullif(incoming.value->>'check_out', '') is not null" in blank_branch

    # A newer machine row with a punch replaces an older machine row, but only
    # when the punches actually differ.
    for needle, label in [
        (
            "coalesce(i.source, 'machine') <> 'gps'",
            "only machine rows are replaced by a newer machine file",
        ),
        (
            "r.check_in is distinct from nullif(incoming.value->>'check_in', '')::time",
            "identical machine check-in keeps the old row and its reviews",
        ),
        (
            "r.check_out is distinct from nullif(incoming.value->>'check_out', '')::time",
            "identical machine check-out keeps the old row and its reviews",
        ),
        ("cleared_machine_reviews", "replaced machine rows lose reviews"),
        (
            "array_agg(distinct replaced_machine.import_id)",
            "the OUT column import_id is qualified to avoid ambiguity",
        ),
        (
            "v_replaced_machine_imports",
            "affected machine imports are collected for the recount",
        ),
    ]:
        assert_contains(body, needle, label)

    # A machine upload that stores nothing leaves no empty import and does not
    # reset approval.
    zero_at = body.index("if v_inserted = 0 then")
    approval_at = body.index("attendance_approved_at = null")
    assert zero_at < approval_at, (
        "the machine 0-row cleanup must run before the approval reset"
    )
    zero_block = body[zero_at : body.index("end if;", zero_at)]
    assert "delete from public.payroll_bn_attendance_imports" in zero_block
    assert "return query select null::uuid, 0, false" in zero_block
    assert "attendance_approved_at = null" not in zero_block

    # The insert is guarded by any surviving row and never by a DB conflict.
    insert_block = body[insert_at:]
    assert "kept_import.source = 'gps'" not in insert_block, (
        "the guard must cover a surviving machine row too"
    )
    assert "on conflict (period_id, employee_code, work_date) do nothing" not in body, (
        "the machine import must use plain insert semantics guarded by NOT EXISTS"
    )

    # The old machine-wins delete must be gone: a complete machine row is no
    # longer enough on its own to erase a GPS row.
    old_machine_wins = """and (
        (
          nullif(incoming.value->>'check_in', '') is not null
          and nullif(incoming.value->>'check_out', '') is not null
        )
        or r.check_in is null
        or r.check_out is null
      )"""
    assert old_machine_wins not in body, "machine-wins delete must be removed"

    assert (
        "and exists (\n      select 1\n      from public.payroll_bn_attendance_rows kept"
        not in body
    ), "the old partial-machine insert filter must be gone"

    # Existing guards must still run first.
    permission_at = body.index("insufficient_privilege")
    locked_at = body.index("v_period.status = 'locked'")
    assert permission_at < delete_at, "permission guard must run before the delete"
    assert locked_at < delete_at, "locked guard must run before the delete"


def test_no_merge_state_remains() -> None:
    s = new_sql()
    for needle in [
        "with candidates",
        "has_schedule",
        "merged_check",
        "merged_in",
        "merged_out",
        "previous_",
    ]:
        assert needle not in s, f"merge/carry-over state must be gone: {needle!r}"
    for needle in ["coalesce(m.", "merged as ("]:
        assert needle not in s, f"merge statement must be gone: {needle!r}"


def test_internal_function_is_private() -> None:
    s = new_sql()
    body = function_body(s, "payroll_bn_import_gps_rows_internal")

    assert INTERNAL_SIGNATURE in s, "internal GPS import signature changed"
    assert "security definer" in body, "internal import must be security definer"
    assert "set search_path = public" in body, "internal import must set search_path"
    assert "insufficient_privilege" not in body, "permission check belongs to the public RPC"
    assert "_actor" in body, "internal import must accept the acting user"
    assert "for update" in body, "GPS import must lock the period row"
    assert "replaced_blank" not in body, "the old blank-only delete must be gone"
    assert "coalesce(ri.source, 'machine') <> 'gps'" in body, (
        "GPS rows are never deleted by the GPS import"
    )
    assert "and not (" in body, "replaceable machine rows are selected with a not(...) rule"
    assert "delete from public.payroll_bn_issue_reviews" in body, (
        "replaced machine days lose reviews"
    )
    assert "row_count = (" in body, "replaced machine imports are recounted"
    assert "v_replaced_imports" in body, "affected machine imports are collected"
    assert "on conflict (period_id, employee_code, work_date) do nothing" in body, (
        "row insert keeps its conflict safety net"
    )
    assert "jsonb_array_length(v_to_insert) = 0" in body, (
        "an empty GPS pull must return before creating an import"
    )

    zero_at = body.index("if v_inserted = 0 then")
    approval_at = body.index("attendance_approved_at = null")
    assert zero_at < approval_at, (
        "the 0-row cleanup must run before the approval reset"
    )
    zero_block = body[zero_at : body.index("end if;", zero_at)]
    assert "delete from public.payroll_bn_attendance_imports" in zero_block, (
        "a 0-row insert must delete the empty import row"
    )
    assert "'import_id', null" in zero_block, "a 0-row insert returns no import id"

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
    s = old_sql()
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
    s = old_sql()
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
    s = old_sql()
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


def test_gps_builder_applies_gps_wins_rule() -> None:
    s = new_sql()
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

    for needle, label in [
        (
            "join public.payroll_bn_attendance_imports ri",
            "already_in_period reads the existing row source",
        ),
        ("ri.source = 'gps'", "existing GPS rows are never replaceable"),
        (
            "(r.check_in is not null or r.check_out is not null)",
            "any punch on the machine row blocks a blank GPS candidate",
        ),
        (
            "(t.check_in_time is null and t.check_out_time is null)",
            "a blank GPS candidate never replaces machine punches",
        ),
        (
            "(t.check_in_time is null or t.check_out_time is null)",
            "GPS candidate has fewer than two punches",
        ),
        (
            "r.check_in is not null",
            "a complete machine row is only kept against a partial GPS row",
        ),
        (
            "r.check_out is not null",
            "a complete machine row is only kept against a partial GPS row",
        ),
        ("'check_in', t.check_in_time", "GPS check-in is stored as-is"),
        ("'check_out', t.check_out_time", "GPS check-out is stored as-is"),
        (
            "and b.check_out_at > b.check_in_at",
            "an out at or before the in is dropped (no overnight shifts at Bếp BN)",
        ),
    ]:
        assert_contains(builder, needle, label)

    assert "b.check_out_at > b.check_in_at" in builder, (
        "a reversed GPS pair must be dropped"
    )
    for needle in ["merged_check", "previous_", "has_schedule", "with candidates"]:
        assert needle not in builder, f"merge/carry-over state must be gone: {needle!r}"

    assert (
        "or exists (\n                select 1\n"
        "                from public.payroll_bn_attendance_imports ri"
        not in builder
    ), "the old blank-GPS already_in_period clause must be gone"

    # Existing rows written by earlier GPS imports were fixed once by the
    # previous migration, but never in approved or locked periods.
    old = old_sql()
    update_at = old.index("update public.payroll_bn_attendance_rows r")
    update_body = old[update_at : old.index(";", update_at)]
    assert "i.source = 'gps'" in update_body, "only GPS-sourced rows are updated"
    assert "public.payroll_bn_periods p" in update_body, "period state is joined"
    assert "p.status <> 'locked'" in update_body, "locked periods are skipped"
    assert "p.attendance_approved_at is null" in update_body, "approved periods are skipped"
    assert "date_trunc('second'" in update_body, "existing GPS rows truncated to seconds"


def test_public_rpc_signatures_unchanged() -> None:
    new = new_sql()
    old = old_sql()

    for name, signature in [
        ("payroll_bn_import_attendance", MACHINE_SIGNATURE),
        ("payroll_bn_gps_attendance_rows", GPS_ROWS_SIGNATURE),
        ("payroll_bn_import_gps_rows_internal", INTERNAL_SIGNATURE),
    ]:
        assert signature in new, f"{name} signature changed in the new migration"
        assert signature in old, f"{name} did not match the previous definition"

    # Functions whose behaviour did not change must not be redefined.
    for name in [
        "preview_payroll_bn_gps_attendance",
        "payroll_bn_gps_admin_allowed",
        "import_payroll_bn_gps_attendance",
        "payroll_bn_auto_sync_gps_attendance",
        "payroll_bn_sync_gps_attendance_for_period",
        "payroll_bn_set_attendance_approved",
    ]:
        assert f"create or replace function public.{name}" not in new, (
            f"{name} must not be redefined by the new migration"
        )

    assert_contains(
        new,
        "grant execute on function public.payroll_bn_import_attendance(uuid, text, text, jsonb)\n"
        "  to authenticated;",
        "machine import grant",
    )
    assert_contains(
        new,
        "grant execute on function public.payroll_bn_gps_attendance_rows(uuid, date, date)\n"
        "  to service_role;",
        "GPS row builder grant",
    )
    assert_contains(
        old,
        "grant execute on function public.payroll_bn_import_attendance(uuid, text, text, jsonb)\n"
        "  to authenticated;",
        "machine import previous grant",
    )
    assert " to anon" not in new, "nothing may be granted to anon"


def test_approval_rejects_newer_imports() -> None:
    s = old_sql()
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
    assert (
        "create or replace function public.payroll_bn_set_attendance_approved" not in new_sql()
    ), "the guarded approve RPC must not be redefined"


def test_imports_stamp_clock_timestamp() -> None:
    new = new_sql()
    assert new.count("clock_timestamp()") >= 2, (
        "both imports must stamp imported_at (and the salted hash) after the lock"
    )


def test_cron_job_name_and_schedule() -> None:
    s = old_sql()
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
    assert "cron.schedule" not in new_sql(), "the new migration must not change the schedule"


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
        test_machine_import_keeps_usable_gps_rows,
        test_no_merge_state_remains,
        test_internal_function_is_private,
        test_public_gps_import_keeps_signature_and_delegates,
        test_auto_sync_skips_approved_and_locked,
        test_on_open_sync_skips_approved_and_locked,
        test_approval_rejects_newer_imports,
        test_gps_builder_applies_gps_wins_rule,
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
