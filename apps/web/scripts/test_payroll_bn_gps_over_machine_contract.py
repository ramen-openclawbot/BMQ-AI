#!/usr/bin/env python3
"""Static contracts for Bếp BN GPS-over-machine attendance precedence.

Validates the server-side migration only (no database): a complete GPS day wins
over the machine file, a one-punch GPS row never erases a complete machine day,
a blank GPS row never erases a machine row with a punch, and a newer machine row
with a punch replaces an older machine row. There is no punch merging.
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "supabase/migrations"
OLD_MIGRATION = MIGRATIONS / "20261210200000_payroll_bn_machine_over_gps_auto_sync.sql"
NEW_MIGRATIONS = sorted(
    MIGRATIONS.glob("2026121115*_payroll_bn_gps_over_machine.sql")
)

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

INTERNAL_SIGNATURE = """create or replace function public.payroll_bn_import_gps_rows_internal(
  _period_id uuid,
  _from date,
  _to date,
  _actor uuid
)
returns jsonb"""

CHANGED_FUNCTIONS = {
    "payroll_bn_import_attendance",
    "payroll_bn_gps_attendance_rows",
    "payroll_bn_import_gps_rows_internal",
}


def read(path: Path) -> str:
    assert path.exists(), f"Missing expected file: {path.relative_to(ROOT)}"
    return path.read_text(encoding="utf-8")


def new_migration() -> Path:
    assert len(NEW_MIGRATIONS) == 1, (
        "Expected exactly one 2026121115*_payroll_bn_gps_over_machine migration, "
        f"found {[p.name for p in NEW_MIGRATIONS]}"
    )
    return NEW_MIGRATIONS[0]


def new_sql() -> str:
    return read(new_migration()).lower()


def old_sql() -> str:
    return read(OLD_MIGRATION).lower()


def assert_contains(text: str, needle: str, label: str) -> None:
    assert needle in text, f"Missing {label}: {needle!r}"


def function_body(text: str, name: str) -> str:
    start = text.index(f"create or replace function public.{name}")
    end = text.index("$$;", start)
    return text[start:end]


def function_header(text: str, name: str) -> str:
    start = text.index(f"create or replace function public.{name}")
    end = text.index("as $$", start)
    return text[start:end].strip()


def statement(text: str, phrase: str) -> str:
    start = text.index(phrase)
    end = text.index(";", start) + 1
    return text[start:end]


def test_only_changed_functions_are_redefined() -> None:
    s = new_sql()
    defined = {
        part.split("(", 1)[0].strip().rsplit(" ", 1)[-1]
        for part in s.split("create or replace function public.")[1:]
    }
    assert defined == CHANGED_FUNCTIONS, (
        f"unexpected functions redefined: {sorted(defined ^ CHANGED_FUNCTIONS)}"
    )
    for name in [
        "import_payroll_bn_gps_attendance",
        "payroll_bn_auto_sync_gps_attendance",
        "payroll_bn_sync_gps_attendance_for_period",
        "payroll_bn_set_attendance_approved",
    ]:
        assert f"create or replace function public.{name}" not in s
    assert "cron.schedule" not in s, "the 05:10 job schedule must stay untouched"


def test_no_merge_state_remains() -> None:
    s = new_sql()
    for needle in [
        "with candidates",
        "has_schedule",
        "merged_check",
        "merged_in",
        "merged_out",
        "merged as (",
        "previous_",
        "coalesce(m.",
    ]:
        assert needle not in s, f"merge/carry-over state must be gone: {needle!r}"


def test_machine_import_gps_delete_conditions() -> None:
    body = function_body(new_sql(), "payroll_bn_import_attendance")

    for needle, label in [
        ("i.source = 'gps'", "GPS-only source filter"),
        (
            "(r.check_in is null and r.check_out is null)",
            "a blank GPS row is replaceable",
        ),
        (
            "(r.check_in is null or r.check_out is null)",
            "a one-punch GPS row is replaceable only against a complete machine row",
        ),
        (
            "nullif(incoming.value->>'check_in', '') is not null",
            "complete incoming machine check-in",
        ),
        (
            "nullif(incoming.value->>'check_out', '') is not null",
            "complete incoming machine check-out",
        ),
        ("delete from public.payroll_bn_issue_reviews", "replaced days lose reviews"),
        ("row_count = (", "affected GPS imports are recounted"),
        ("row_count = v_inserted", "machine import stores its real inserted count"),
    ]:
        assert_contains(body, needle, label)

    delete_at = body.index("delete from public.payroll_bn_attendance_rows")
    insert_at = body.index("insert into public.payroll_bn_attendance_rows(")
    delete_block = body[delete_at:insert_at]
    assert "i.source = 'gps'" in delete_block
    assert "r.check_in is null and r.check_out is null" in delete_block
    assert "r.check_in is null or r.check_out is null" in delete_block

    old_machine_wins = """and (
        (
          nullif(incoming.value->>'check_in', '') is not null
          and nullif(incoming.value->>'check_out', '') is not null
        )
        or r.check_in is null
        or r.check_out is null
      )"""
    assert old_machine_wins not in body, (
        "the machine-wins delete (complete machine row erases GPS) must be gone"
    )


def test_machine_import_replaces_older_machine_rows() -> None:
    body = function_body(new_sql(), "payroll_bn_import_attendance")
    start = body.index("with replaced_machine as (")
    end = body.index(
        "select coalesce(array_agg(distinct replaced_machine.import_id)", start
    )
    block = body[start:end]

    for needle, label in [
        (
            "coalesce(i.source, 'machine') <> 'gps'",
            "only machine rows are replaced by a newer machine file",
        ),
        (
            "nullif(incoming.value->>'check_in', '') is not null",
            "incoming machine check-in counts as a punch",
        ),
        (
            "nullif(incoming.value->>'check_out', '') is not null",
            "incoming machine check-out counts as a punch",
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
    ]:
        assert_contains(block, needle, label)

    assert "array_agg(distinct replaced_machine.import_id)" in body, (
        "the OUT column import_id must be qualified to avoid ambiguity"
    )
    assert "v_replaced_machine_imports" in body, (
        "affected machine imports are collected"
    )
    assert "where i.id = any(v_replaced_machine_imports)" in body, (
        "the replaced machine imports are recounted"
    )


def test_machine_import_zero_row_cleanup() -> None:
    body = function_body(new_sql(), "payroll_bn_import_attendance")

    zero_at = body.index("if v_inserted = 0 then")
    approval_at = body.index("attendance_approved_at = null")
    assert zero_at < approval_at, (
        "the machine 0-row cleanup must run before the approval reset"
    )
    zero_block = body[zero_at : body.index("end if;", zero_at)]
    assert "delete from public.payroll_bn_attendance_imports" in zero_block, (
        "a 0-row machine upload must delete the empty import row"
    )
    assert "return query select null::uuid, 0, false" in zero_block, (
        "a 0-row machine upload returns no import id and no inserted rows"
    )
    assert "attendance_approved_at = null" not in zero_block, (
        "a 0-row machine upload must not reset approval"
    )


def test_machine_insert_guarded_by_any_surviving_row() -> None:
    body = function_body(new_sql(), "payroll_bn_import_attendance")
    insert_at = body.index("insert into public.payroll_bn_attendance_rows(")
    insert_block = body[insert_at:]

    assert "where not exists (" in insert_block, (
        "the machine insert must be guarded by a surviving row"
    )
    assert "from public.payroll_bn_attendance_rows kept" in insert_block, (
        "the guard must cover any surviving row (GPS or machine)"
    )
    assert "kept_import.source = 'gps'" not in insert_block, (
        "the guard must not be GPS-only"
    )
    assert "on conflict (period_id, employee_code, work_date) do nothing" not in body, (
        "the machine import must use plain insert semantics guarded by NOT EXISTS"
    )
    assert "row_count = v_inserted" in body, (
        "skipped machine rows are not stored in the import history"
    )


def test_builder_already_in_period_rule() -> None:
    body = function_body(new_sql(), "payroll_bn_gps_attendance_rows")

    for needle, label in [
        ("join public.payroll_bn_attendance_imports ri", "existing row source"),
        ("ri.source = 'gps'", "an existing GPS row is authoritative"),
        (
            "(r.check_in is not null or r.check_out is not null)",
            "any punch on a machine row blocks a blank GPS candidate",
        ),
        (
            "(t.check_in_time is null and t.check_out_time is null)",
            "a blank GPS candidate is detected",
        ),
        (
            "r.check_in is not null",
            "a complete machine row blocks a partial GPS candidate",
        ),
        (
            "r.check_out is not null",
            "a complete machine row blocks a partial GPS candidate",
        ),
        (
            "(t.check_in_time is null or t.check_out_time is null)",
            "the GPS candidate has fewer than two punches",
        ),
        (
            "date_trunc('second'",
            "times stay truncated to whole seconds",
        ),
    ]:
        assert_contains(body, needle, label)

    already_at = body.index("'already_in_period', exists (")
    already_block = body[already_at : body.index("order by t.employee_code", already_at)]
    for needle, label in [
        ("ri.source = 'gps'", "existing GPS rows are kept"),
        (
            "(r.check_in is not null or r.check_out is not null)",
            "any machine punch blocks a blank GPS candidate",
        ),
        (
            "(t.check_in_time is null and t.check_out_time is null)",
            "blank GPS candidate detection",
        ),
        (
            "(t.check_in_time is null or t.check_out_time is null)",
            "complete machine rows are kept against a partial GPS candidate",
        ),
    ]:
        assert needle in already_block, (
            f"already_in_period is missing the keep rule for {label}"
        )

    assert "or exists (" not in already_block, (
        "the old blank-GPS clause must be gone"
    )
    for needle in ["merged_check", "previous_", "has_schedule"]:
        assert needle not in body, f"merge/carry-over state must be gone: {needle!r}"


def test_builder_drops_reversed_gps_pair() -> None:
    body = function_body(new_sql(), "payroll_bn_gps_attendance_rows")

    for needle, label in [
        (
            "and b.check_out_at > b.check_in_at",
            "an out at or before the in is dropped (no overnight shifts at Bếp BN)",
        ),
        ("'check_in', t.check_in_time", "GPS check-in is stored as-is"),
        ("'check_out', t.check_out_time", "GPS check-out is stored as-is"),
        ("machine_row.machine_shift", "machine shift is available without a schedule"),
        ("machine_row.machine_late", "machine late is available without a schedule"),
        ("machine_row.machine_early", "machine early is available without a schedule"),
        (
            "date_trunc('second'",
            "times stay truncated to whole seconds",
        ),
    ]:
        assert_contains(body, needle, label)

    assert "b.check_out_at > b.check_in_at" in body, (
        "a reversed GPS pair must be dropped"
    )
    assert "when b.check_in_at is null then null" in body, (
        "check_out is null when there is no check_in"
    )


def test_builder_carries_machine_metadata_without_schedule() -> None:
    body = function_body(new_sql(), "payroll_bn_gps_attendance_rows")

    for needle, label in [
        ("machine_row on true", "machine metadata source"),
        (
            "coalesce(ri.source, 'machine') <> 'gps'",
            "only machine rows are used for metadata",
        ),
        (
            "when sched.start_time is null then machine_row.machine_shift",
            "machine shift is carried only without a schedule",
        ),
        (
            "when sched.start_time is null then machine_row.machine_late",
            "machine late is carried only without a schedule",
        ),
        (
            "when sched.start_time is null then machine_row.machine_early",
            "machine early is carried only without a schedule",
        ),
    ]:
        assert_contains(body, needle, label)

    internal = function_body(new_sql(), "payroll_bn_import_gps_rows_internal")
    for needle, label in [
        (
            "case when value->>'shift' in ('hc', 'v') then value->>'shift' else null end",
            "the carried machine shift is stored on the GPS row",
        ),
        (
            "value->>'early_minutes'",
            "the carried machine early minutes are stored on the GPS row",
        ),
        (
            "greatest(0, (value->>'early_minutes')::numeric)::integer",
            "carried early minutes are clamped",
        ),
    ]:
        assert_contains(internal, needle, label)


def test_internal_import_deletes_only_machine_rows() -> None:
    body = function_body(new_sql(), "payroll_bn_import_gps_rows_internal")

    for needle, label in [
        ("coalesce(ri.source, 'machine') <> 'gps'", "GPS rows are never deleted"),
        ("and not (", "replaceable rows use the inverse of the keep rule"),
        (
            "(r.check_in is not null or r.check_out is not null)",
            "machine punches survive a blank GPS candidate",
        ),
        (
            "r.check_in is not null",
            "a complete machine row survives a one-punch GPS row",
        ),
        (
            "r.check_out is not null",
            "a complete machine row survives a one-punch GPS row",
        ),
        (
            "nullif(g.value->>'check_in', '') is null",
            "GPS candidate punch completeness",
        ),
        (
            "nullif(g.value->>'check_out', '') is null",
            "GPS candidate punch completeness",
        ),
        (
            "r.check_in is distinct from nullif(g.value->>'check_in', '')::time",
            "identical GPS/machine check-in keeps the row and its reviews",
        ),
        (
            "r.check_out is distinct from nullif(g.value->>'check_out', '')::time",
            "identical GPS/machine check-out keeps the row and its reviews",
        ),
        ("delete from public.payroll_bn_issue_reviews", "replaced days lose reviews"),
        ("row_count = (", "affected machine imports are recounted"),
        ("v_replaced_imports", "affected machine import ids are collected"),
        ("on conflict (period_id, employee_code, work_date) do nothing", "row safety net"),
    ]:
        assert_contains(body, needle, label)

    import_insert_at = body.index("insert into public.payroll_bn_attendance_imports(")
    delete_at = body.index("delete from public.payroll_bn_attendance_rows")
    row_insert_at = body.index("insert into public.payroll_bn_attendance_rows(")
    assert import_insert_at < delete_at < row_insert_at, (
        "delete must run only after the new import row exists and before the GPS rows"
    )
    assert "replaced_blank" not in body, "the old blank-only delete must be gone"


def test_internal_import_early_return_and_zero_row_cleanup() -> None:
    body = function_body(new_sql(), "payroll_bn_import_gps_rows_internal")

    early_at = body.index("if jsonb_array_length(v_to_insert) = 0 then")
    import_at = body.index("insert into public.payroll_bn_attendance_imports(")
    assert early_at < import_at, (
        "an empty GPS pull must return before creating an import row"
    )
    early_block = body[early_at : body.index("end if;", early_at)]
    assert "'import_id', null" in early_block
    assert "attendance_approved_at = null" not in early_block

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
    assert "attendance_approved_at = null" not in zero_block


def test_internal_import_salts_conflicting_hash() -> None:
    body = function_body(new_sql(), "payroll_bn_import_gps_rows_internal")

    for needle, label in [
        ("if exists (", "existing canonical hash check"),
        ("sha256 = v_sha256", "same-period hash lookup"),
        ("clock_timestamp()::text", "hash salt"),
        ("v_sha256 := encode(", "salted hash assignment"),
        ("on conflict (period_id, sha256) do nothing", "import safety net"),
        ("'already_imported', true", "dedupe result"),
    ]:
        assert_contains(body, needle, label)

    canonical_at = body.index("v_sha256 := encode(")
    salt_at = body.index("if exists (", canonical_at)
    insert_at = body.index("insert into public.payroll_bn_attendance_imports(")
    assert canonical_at < salt_at < insert_at, (
        "the hash must be salted before the import insert"
    )


def test_locks_clock_and_approval_reset_preserved() -> None:
    for name in (
        "payroll_bn_import_attendance",
        "payroll_bn_import_gps_rows_internal",
    ):
        body = function_body(new_sql(), name)
        for needle, label in [
            ("for update", "period row lock"),
            ("clock_timestamp()", "imported_at stamped after the lock"),
            ("attendance_approved_at = null", "new import clears approval"),
            ("attendance_approved_by = null", "new import clears approver"),
        ]:
            assert_contains(body, needle, f"{name}: {label}")

    machine_body = function_body(new_sql(), "payroll_bn_import_attendance")
    assert "v_period.status = 'locked'" in machine_body, "locked period rejected"
    internal_body = function_body(new_sql(), "payroll_bn_import_gps_rows_internal")
    assert "v_period.status = 'locked'" in internal_body, "locked period rejected"


def test_signatures_and_grants_are_unchanged() -> None:
    new = new_sql()
    old = old_sql()

    for signature in [MACHINE_SIGNATURE, GPS_ROWS_SIGNATURE, INTERNAL_SIGNATURE]:
        assert signature in new, f"signature changed: {signature!r}"
        assert signature in old, f"signature does not match the live definition: {signature!r}"

    for name in CHANGED_FUNCTIONS:
        assert function_header(new, name) == function_header(old, name), (
            f"{name} header (signature/security/search_path) changed"
        )

    for phrase in [
        "revoke all on function public.payroll_bn_import_attendance(uuid, text, text, jsonb)",
        "grant execute on function public.payroll_bn_import_attendance(uuid, text, text, jsonb)",
        "revoke all on function public.payroll_bn_gps_attendance_rows(uuid, date, date)",
        "grant execute on function public.payroll_bn_gps_attendance_rows(uuid, date, date)",
        "revoke all on function public.payroll_bn_import_gps_rows_internal(uuid, date, date, uuid)",
    ]:
        assert statement(new, phrase) == statement(old, phrase), (
            f"grant/revoke changed: {phrase!r}"
        )

    assert "grant execute on function public.payroll_bn_import_gps_rows_internal" not in new
    assert " to anon" not in new, "nothing may be granted to anon"
    assert "grant execute on function public.payroll_bn_gps_attendance_rows(uuid, date, date)\n" \
        "  to authenticated" not in new, "builder stays service_role only"


def main() -> None:
    tests = [
        test_only_changed_functions_are_redefined,
        test_no_merge_state_remains,
        test_machine_import_gps_delete_conditions,
        test_machine_import_replaces_older_machine_rows,
        test_machine_import_zero_row_cleanup,
        test_machine_insert_guarded_by_any_surviving_row,
        test_builder_already_in_period_rule,
        test_builder_drops_reversed_gps_pair,
        test_builder_carries_machine_metadata_without_schedule,
        test_internal_import_deletes_only_machine_rows,
        test_internal_import_early_return_and_zero_row_cleanup,
        test_internal_import_salts_conflicting_hash,
        test_locks_clock_and_approval_reset_preserved,
        test_signatures_and_grants_are_unchanged,
    ]
    for test in tests:
        test()
    print(f"OK: {len(tests)} payroll_bn GPS-over-machine contracts passed")


if __name__ == "__main__":
    main()
