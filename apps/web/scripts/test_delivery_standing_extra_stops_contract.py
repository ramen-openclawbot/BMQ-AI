#!/usr/bin/env python3
"""Static contracts for standing weekday points and one-off delivery stops."""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "supabase/migrations"
NEW_MIGRATION = MIGRATIONS / "20261202150000_delivery_standing_and_extra_stops.sql"


def read(path: Path) -> str:
    assert path.exists(), f"Missing expected file: {path.relative_to(ROOT)}"
    return path.read_text(encoding="utf-8")


def compact(sql: str) -> str:
    return re.sub(r"\s+", " ", sql).lower()


def function_body(sql: str, name: str) -> str:
    marker = f"create or replace function public.{name}("
    start = sql.lower().index(marker)
    end = sql.index("$$;", start)
    return sql[start:end]


def assert_contains(text: str, needle: str, label: str) -> None:
    assert needle in text, f"Missing {label}: {needle!r}"


def assert_not_contains(text: str, needle: str, label: str) -> None:
    assert needle not in text, f"Unexpected {label}: {needle!r}"


def test_new_migration_is_one_unapplied_additive_file() -> None:
    source = read(NEW_MIGRATION)
    assert_contains(source, "This migration has NOT been applied to production.", "not-applied header")
    assert not re.search(r"^\s*(begin|commit|rollback)\s*;", source, re.IGNORECASE | re.MULTILINE), (
        "migration must be body-only"
    )
    assert_contains(source, "alter table public.delivery_destination_assignments", "assignment extension")
    assert_contains(source, "create table if not exists public.delivery_extra_stops", "extra stop table")


def test_weekdays_column_has_the_iso_check() -> None:
    sql = compact(read(NEW_MIGRATION))
    for needle, label in [
        ("add column if not exists weekdays smallint[]", "weekdays smallint[] column"),
        ("delivery_destination_assignments_weekdays_check", "weekdays check constraint"),
        ("weekdays is null or ( cardinality(weekdays) between 1 and 7 and weekdays <@ array[1, 2, 3, 4, 5, 6, 7]::smallint[] )", "ISO weekday containment"),
    ]:
        assert_contains(sql, needle, label)


def test_extra_stop_table_shape_unique_active_index_and_delivery_employee_guard() -> None:
    sql = compact(read(NEW_MIGRATION))
    for needle, label in [
        ("delivery_date date not null", "delivery date"),
        ("destination_customer_id uuid not null references public.mini_crm_customers(id)", "destination FK"),
        ("employee_code text not null", "employee code"),
        ("units numeric not null default 0", "units default"),
        ("check (units >= 0)", "non-negative units"),
        ("delivery_extra_stops_units_step_check", "quarter-unit step constraint"),
        ("check ((units * 4) = trunc(units * 4))", "quarter-unit step"),
        ("check (note is null or length(note) <= 300)", "note length"),
        ("created_by uuid", "creator audit"),
        ("cancelled_at timestamptz", "cancel audit"),
        ("cancelled_by uuid", "cancel actor audit"),
        ("create unique index if not exists delivery_extra_stops_active_unique", "partial unique index"),
        ("where cancelled_at is null", "active-only unique index"),
        ("public.payroll_bn_is_delivery_employee(new.employee_code)", "delivery employee guard"),
        ("before insert or update of employee_code on public.delivery_extra_stops", "guard trigger"),
    ]:
        assert_contains(sql, needle, label)


def test_extra_stop_table_is_rpc_only_with_rls() -> None:
    sql = compact(read(NEW_MIGRATION))
    assert_contains(sql, "alter table public.delivery_extra_stops enable row level security", "RLS enabled")
    assert_contains(
        sql,
        "revoke all on table public.delivery_extra_stops from public, anon, authenticated",
        "browser table revoke",
    )
    assert_contains(sql, "grant all on table public.delivery_extra_stops to service_role", "service-role table grant")
    assert_not_contains(sql, "create policy delivery_extra_stops", "browser policy on extra stops")
    assert not re.search(
        r"grant\s+[^;]*on table public\.delivery_extra_stops\s+to\s+[^;]*(anon|authenticated)",
        sql,
    ), "extra stops must not be granted to anon/authenticated"


def test_generate_source_union_and_non_order_defaults() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "generate_delivery_tasks"))
    for needle, label in [
        ("standing_assignments as (", "standing source CTE"),
        ("from public.delivery_destination_assignments a", "assignment source"),
        ("join public.mini_crm_customers c on c.id = a.destination_customer_id", "standing active customer join"),
        ("and c.is_active = true", "active customer filter"),
        ("a.weekdays is not null", "only weekday assignments"),
        ("extract(isodow from p_date)::smallint = any(a.weekdays)", "ISO weekday match"),
        ("extra_stops as (", "extra stop source CTE"),
        ("join public.mini_crm_customers c on c.id = e.destination_customer_id", "extra stop active customer join"),
        ("e.delivery_date = p_date", "extra stop date"),
        ("e.cancelled_at is null", "active extra stops only"),
        ("source_destinations as (", "source union CTE"),
        ("union select destination_customer_id from extra_stops", "extra stops in source union"),
        ("coalesce(x.employee_code, a.employee_code)", "extra overrides assignment driver"),
        ("coalesce(x.units, a.units, 0)", "extra overrides assignment units"),
        ("coalesce(d.order_ids, '{}'::uuid[])", "empty order ids for non-order rows"),
        ("coalesce(d.quantity, 0)", "zero quantity for non-order rows"),
        ("coalesce(i.items, '[]'::jsonb)", "empty items for non-order rows"),
        ("concat_ws( ' · ', n.dealer_note", "extra note appended to order note"),
        ("'giao cố định'", "standing dealer note"),
        ("'giao thêm'", "extra stop dealer note"),
    ]:
        assert_contains(body, needle, label)


def test_generate_keeps_completed_reopen_and_pending_cancellation_protections() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "generate_delivery_tasks"))
    for needle, label in [
        ("where delivery_tasks.status in ('pending', 'cancelled')", "pending/cancelled refresh only"),
        ("and delivery_tasks.reopened_at is null", "reopened protection in upsert"),
        ("set changed_after_completion = true", "completion audit flag"),
        ("and t.status = 'completed'", "completed audit scope"),
        ("set status = 'cancelled'", "pending cancellation"),
        ("and t.status = 'pending'", "cancel only pending"),
        ("and t.reopened_at is null", "reopened protection in cancellation"),
        ("not exists ( select 1 from _delivery_generated g", "cancel points without a source row"),
    ]:
        assert_contains(body, needle, label)

    # Completed rows are never part of the upsert's update target.
    upsert = body[body.index("on conflict (delivery_date, destination_customer_id) do update"):]
    upsert = upsert[: upsert.index("update public.delivery_tasks t")]
    assert_contains(upsert, "where delivery_tasks.status in ('pending', 'cancelled')", "upsert guard")
    assert_not_contains(upsert, "status = 'completed'", "completed rewrite through upsert")


def test_new_rpcs_are_permission_gated() -> None:
    source = read(NEW_MIGRATION)
    expectations = [
        ("generate_delivery_tasks", "if not public.delivery_can_edit(v_uid)"),
        ("upsert_delivery_assignment_v2", "if not public.delivery_can_edit(v_uid)"),
        ("add_delivery_extra_stop", "if not public.delivery_can_edit(v_uid)"),
        ("cancel_delivery_extra_stop", "if not public.delivery_can_edit(v_uid)"),
        ("list_delivery_extra_stops", "if not public.delivery_can_edit(v_uid)"),
        ("list_delivery_assignments", "if not public.delivery_can_view(v_uid)"),
        ("search_delivery_destinations", "if not public.delivery_can_view(v_uid)"),
    ]
    for name, guard in expectations:
        assert_contains(compact(function_body(source, name)), guard, f"{name} permission guard")


def test_extra_stop_rpcs_enforce_window_duplicate_and_immediate_generation() -> None:
    add_body = compact(function_body(read(NEW_MIGRATION), "add_delivery_extra_stop"))
    for needle, label in [
        ("p_date < v_today", "past date rejection"),
        ("p_date > v_today + 14", "14-day window"),
        ("delivery_extra_stop_date_invalid", "date error code"),
        ("delivery_extra_stop_exists", "duplicate error code"),
        ("delivery_extra_stop_customer_inactive", "inactive customer error"),
        ("delivery_destination_not_found", "missing customer error"),
        ("delivery_extra_stop_task_completed", "completed task error"),
        ("from public.mini_crm_customers c", "customer active lookup"),
        ("and c.is_active = true", "active customer requirement"),
        ("p_date in (v_today, v_today + 1)", "today/tomorrow window"),
        ("perform public.generate_delivery_tasks(p_date)", "immediate generation"),
    ]:
        assert_contains(add_body, needle, label)

    cancel_body = compact(function_body(read(NEW_MIGRATION), "cancel_delivery_extra_stop"))
    for needle, label in [
        ("cancelled_at = now()", "cancel timestamp"),
        ("cancelled_by = v_uid", "cancel actor"),
        ("v_row.delivery_date in (v_today, v_today + 1)", "cancel regeneration window"),
        ("perform public.generate_delivery_tasks(v_row.delivery_date)", "cancel regeneration"),
    ]:
        assert_contains(cancel_body, needle, label)

    list_body = compact(function_body(read(NEW_MIGRATION), "list_delivery_extra_stops"))
    for needle, label in [
        ("destination_name", "destination name"),
        ("driver_name", "driver name"),
        ("task_status", "task status"),
        ("from public.delivery_extra_stops e", "extra stop source"),
        ("left join public.delivery_tasks t", "task join"),
    ]:
        assert_contains(list_body, needle, label)


def test_assignment_v2_keeps_old_rpc_and_validates_weekdays() -> None:
    source = read(NEW_MIGRATION)
    compact_source = compact(source)
    assert_contains(
        compact_source,
        "the legacy 5-argument upsert keeps its signature/validation and gains the same stop guard",
        "old upsert compatibility",
    )
    assert_contains(source, "create or replace function public.upsert_delivery_assignment(", "old upsert redefined")
    assert_contains(source, "create or replace function public.upsert_delivery_assignment_v2(", "v2 upsert added")

    old_body = compact(function_body(source, "upsert_delivery_assignment"))
    for needle, label in [
        ("delivery_employee_not_in_catalogue", "old employee validation"),
        ("delivery_units_invalid", "old units validation"),
        ("delivery_sort_order_invalid", "old sort validation"),
        ("and t.delivery_date >= v_today", "old pending propagation"),
        ("and t.status = 'pending'", "old pending scope"),
        ("and not exists ( select 1 from public.delivery_extra_stops e", "old extra stop protection"),
        ("e.delivery_date = t.delivery_date", "old extra stop date protection"),
    ]:
        assert_contains(old_body, needle, label)

    body = compact(function_body(source, "upsert_delivery_assignment_v2"))
    for needle, label in [
        ("p_weekdays smallint[]", "weekdays parameter"),
        ("cardinality(p_weekdays) < 1 or cardinality(p_weekdays) > 7", "weekday cardinality"),
        ("w is null or w < 1 or w > 7", "weekday element range"),
        ("delivery_weekdays_invalid", "weekday error"),
        ("delivery_employee_required_for_weekdays", "driver required for standing weekdays"),
        ("weekdays = excluded.weekdays", "weekdays persistence"),
        ("and t.delivery_date >= v_today", "pending task propagation"),
        ("and t.status = 'pending'", "pending only propagation"),
        ("and not exists ( select 1 from public.delivery_extra_stops e", "extra stop task protection"),
        ("e.delivery_date = t.delivery_date", "extra stop date protection"),
        ("e.destination_customer_id = p_customer_id", "extra stop destination protection"),
        ("perform public.generate_delivery_tasks(v_today)", "today regeneration"),
        ("perform public.generate_delivery_tasks(v_today + 1)", "tomorrow regeneration"),
        ("select count(*) into v_tasks from public.delivery_tasks", "post-regeneration count"),
        ("deactivation is not supported here", "deactivation documented"),
    ]:
        assert_contains(body, needle, label)


def test_assignment_list_includes_all_assigned_rows_and_weekdays() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "list_delivery_assignments"))
    for needle, label in [
        ("recent_destinations as (", "recent order destinations"),
        ("assigned_destinations as (", "all assignment destinations"),
        ("from public.delivery_destination_assignments a", "assignment source"),
        ("select destination_customer_id from recent_destinations", "recent source"),
        ("union select destination_customer_id from assigned_destinations", "assigned source union"),
        ("'weekdays', a.weekdays", "weekdays returned"),
    ]:
        assert_contains(body, needle, label)


def test_search_requires_two_characters_and_uses_case_insensitive_contains() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "search_delivery_destinations"))
    for needle, label in [
        ("if length(v_query) < 2", "minimum query length"),
        ("delivery_search_query_too_short", "short query error"),
        ("v_pattern := '%' || replace(", "escaped LIKE pattern"),
        ("replace(v_query, e'\\\\', e'\\\\\\\\')", "backslash escaping"),
        ("'%', e'\\\\%'", "percent escaping"),
        ("'_', e'\\\\_'", "underscore escaping"),
        ("c.customer_name ilike v_pattern", "case-insensitive name match"),
        ("coalesce(c.address, '') ilike v_pattern", "case-insensitive address match"),
        ("where c.is_active = true", "active customers only"),
        ("limit v_limit", "bounded result"),
        ("'employee_code', s.employee_code", "current driver"),
        ("'weekdays', s.weekdays", "current weekdays"),
        ("'active', s.active", "current assignment active flag"),
    ]:
        assert_contains(body, needle, label)


def test_new_functions_are_revoked_from_public_anon_and_granted_narrowly() -> None:
    source = compact(read(NEW_MIGRATION))
    signatures = [
        "upsert_delivery_assignment_v2(uuid, text, numeric, integer, text, smallint[])",
        "add_delivery_extra_stop(date, uuid, text, numeric, text)",
        "cancel_delivery_extra_stop(uuid)",
        "list_delivery_extra_stops(date, date)",
        "search_delivery_destinations(text, integer)",
    ]
    for signature in signatures:
        assert_contains(
            source,
            f"revoke all on function public.{signature} from public, anon, authenticated",
            f"{signature} revoke",
        )
        assert_contains(
            source,
            f"grant execute on function public.{signature} to authenticated, service_role",
            f"{signature} grant",
        )


def main() -> None:
    tests = sorted(
        (name, value)
        for name, value in globals().items()
        if name.startswith("test_") and callable(value)
    )
    for name, test in tests:
        test()
        print(f"PASS: {name}")
    print(f"PASS: {len(tests)} standing/extra-stop delivery contracts")


if __name__ == "__main__":
    main()
