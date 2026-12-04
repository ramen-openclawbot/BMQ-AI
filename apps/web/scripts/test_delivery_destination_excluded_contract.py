#!/usr/bin/env python3
"""Static contracts for delivery-excluded destinations ("Không giao hàng")."""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "supabase/migrations"
NEW_MIGRATION = MIGRATIONS / "20261204150000_delivery_destination_excluded.sql"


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


def test_new_migration_is_one_unapplied_body_only_file() -> None:
    source = read(NEW_MIGRATION)
    assert_contains(source, "This migration has NOT been applied to production.", "not-applied header")
    assert not re.search(r"^\s*(begin|commit|rollback)\s*;", source, re.IGNORECASE | re.MULTILINE), (
        "migration must be body-only"
    )
    assert_contains(source, "alter table public.delivery_destination_assignments", "assignment extension")


def test_delivery_excluded_column_has_default_false_and_comment() -> None:
    sql = compact(read(NEW_MIGRATION))
    for needle, label in [
        ("add column if not exists delivery_excluded boolean not null default false", "delivery_excluded column"),
        ("comment on column public.delivery_destination_assignments.delivery_excluded is", "column comment"),
    ]:
        assert_contains(sql, needle, label)


def test_generate_filters_excluded_destinations_from_every_source() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "generate_delivery_tasks"))
    for needle, label in [
        ("excluded_destinations as (", "excluded destination set"),
        ("from public.delivery_destination_assignments a where a.delivery_excluded = true", "excluded flag source"),
        ("source_destinations as (", "source union CTE"),
        ("select destination_customer_id from destinations", "dealer-order source"),
        ("union select destination_customer_id from standing_assignments", "standing source"),
        ("union select destination_customer_id from extra_stops", "extra-stop source"),
        ("where not exists ( select 1 from excluded_destinations x", "excluded filter"),
        ("where x.destination_customer_id = s.destination_customer_id", "excluded filter match"),
    ]:
        assert_contains(body, needle, label)

    # The source filter is inside source_destinations, so every union branch
    # (dealer-order, standing weekday and one-off stop) is filtered.
    source = body[body.index("source_destinations as ("):]
    source = source[: source.index(") select")]
    for branch in (
        "select destination_customer_id from destinations",
        "select destination_customer_id from standing_assignments",
        "select destination_customer_id from extra_stops",
    ):
        assert_contains(source, branch, f"{branch} inside source_destinations")
    assert_contains(source, "where not exists", "excluded filter inside source_destinations")


def test_generate_keeps_reopen_and_pending_cancellation_protections() -> None:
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

    upsert = body[body.index("on conflict (delivery_date, destination_customer_id) do update"):]
    upsert = upsert[: upsert.index("update public.delivery_tasks t")]
    assert_contains(upsert, "where delivery_tasks.status in ('pending', 'cancelled')", "upsert guard")
    assert_not_contains(upsert, "status = 'completed'", "completed rewrite through upsert")


def test_completed_no_source_flag_only_suppressed_while_orders_match() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "generate_delivery_tasks"))
    marker = "coalesce(cardinality(t.order_ids), 0) > 0"
    marker_at = body.index(marker)
    start = body.rindex("with order_lines as (", 0, marker_at)
    next_update = body.find("update public.delivery_tasks t", marker_at)
    segment = body[start:next_update]
    for needle, label in [
        ("and t.status = 'completed'", "completed-only scope"),
        ("not exists ( select 1 from _delivery_generated g", "no-source guard"),
        ("with order_lines as (", "real order lines CTE"),
        ("current_items as (", "current order items CTE"),
        ("current_orders as (", "current order aggregate CTE"),
        ("from public.dealer_orders o", "real dealer orders"),
        ("and o.status <> 'cancelled'", "only live orders"),
        ("current_orders c join current_items ci", "join current order state"),
        ("c.order_ids is not distinct from t.order_ids", "order ids comparison"),
        ("c.quantity is not distinct from t.quantity", "quantity comparison"),
        ("ci.items is not distinct from t.items", "items comparison"),
        (
            "not exists ( select 1 from public.delivery_destination_assignments x "
            "where x.destination_customer_id = t.destination_customer_id and x.delivery_excluded )",
            "excluded destination guard",
        ),
        ("or not exists ( select 1 from current_orders c", "real order change still flags"),
    ]:
        assert_contains(segment, needle, label)


def test_set_rpc_rejects_reopened_and_locked_pending_points() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "set_delivery_destination_excluded"))
    for needle, label in [
        ("delivery_destination_reopened_task", "reopened pending rejection"),
        ("delivery_destination_locked_pending", "locked pending rejection"),
        ("from public.delivery_tasks t where t.destination_customer_id = p_customer_id "
         "and t.status = 'pending' and t.reopened_at is not null", "reopened lookup"),
        ("join public.payroll_bn_periods p on t.delivery_date between p.date_from and p.date_to",
         "locked period join"),
        ("and t.status = 'pending' and p.status = 'locked'", "locked pending lookup"),
        ("raise exception 'khách còn điểm giao đang mở lại; xử lý xong trước khi đánh dấu không giao hàng "
         "(delivery_destination_reopened_task)' using errcode = '22023'", "reopened error"),
        ("raise exception 'không thể đánh dấu: còn điểm giao chưa xử lý trong kỳ lương đã khoá "
         "(delivery_destination_locked_pending)' using errcode = '55006'", "locked error"),
    ]:
        assert_contains(body, needle, label)

    # Once reopened/locked rows are rejected, every remaining pending point can
    # be cancelled safely (including yesterday's 06:00 window and future dates).
    cancel = body[body.index(
        "update public.delivery_tasks set status = 'cancelled' "
        "where destination_customer_id = p_customer_id and status = 'pending'"
    ):]
    cancel = cancel[: cancel.index("update public.delivery_extra_stops")]
    assert_not_contains(cancel, "reopened_at", "reopened guard in exclusion cancel")
    assert_not_contains(cancel, "delivery_date", "date-limited exclusion cancel")
    assert_not_contains(cancel, "p.status = 'locked'", "locked mutation in exclusion cancel")


def test_set_rpc_is_gated_validated_and_regenerates_today_tomorrow() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "set_delivery_destination_excluded"))
    for needle, label in [
        ("if not public.delivery_can_edit(v_uid)", "payroll.edit guard"),
        ("raise exception 'insufficient_privilege: payroll edit required' using errcode = '42501'", "permission error"),
        ("from public.mini_crm_customers c where c.id = p_customer_id", "customer existence check"),
        ("raise exception 'delivery_destination_not_found' using errcode = 'p0002'", "missing customer error"),
        ("if p_excluded is null", "null flag check"),
        ("raise exception 'delivery_excluded_required' using errcode = '22023'", "null flag error"),
        ("insert into public.delivery_destination_assignments(", "assignment upsert"),
        ("employee_code, units, sort_order, active, delivery_excluded", "insert columns"),
        ("null, 0, 0, true, p_excluded", "neutral insert values"),
        ("on conflict (destination_customer_id) do update", "upsert conflict target"),
        ("perform public.generate_delivery_tasks(v_today)", "today regeneration"),
        ("perform public.generate_delivery_tasks(v_today + 1)", "tomorrow regeneration"),
        ("'cancelled_pending_today_tomorrow', v_cancelled", "cancelled count"),
        ("'cancelled_extra_stops', v_cancelled_stops", "cancelled stop count"),
        ("v_pending_ids uuid[] := '{}'::uuid[]", "pending id array"),
        ("select coalesce(array_agg(t.id), '{}'::uuid[]) into v_pending_ids",
         "pending tasks captured before marking"),
        ("update public.delivery_tasks set status = 'cancelled' "
         "where destination_customer_id = p_customer_id and status = 'pending'",
         "all remaining pending points cancelled"),
        ("update public.delivery_extra_stops set cancelled_at = now(), cancelled_by = v_uid",
         "one-off stop cancellation"),
        ("and delivery_date >= v_today", "future one-off stops only"),
        ("get diagnostics v_cancelled_stops = row_count", "cancelled stop count capture"),
        ("where id = any(v_pending_ids)", "count only pre-call pending tasks"),
    ]:
        assert_contains(body, needle, label)

    assert_not_contains(
        body,
        "where destination_customer_id = p_customer_id and delivery_date in (v_today, v_today + 1) and status = 'cancelled'",
        "broad cancelled count",
    )

    # The UPDATE branch must only touch the flag and audit fields: a driver,
    # units, weekdays or active flag stored elsewhere must survive.
    update = body[body.index("on conflict (destination_customer_id) do update"):]
    update = update[: update.index("returning * into v_row")]
    assert_contains(update, "set delivery_excluded = excluded.delivery_excluded", "flag update")
    assert_contains(update, "updated_at = now()", "timestamp update")
    assert_contains(update, "updated_by = v_uid", "actor update")
    for untouched in ("employee_code", "units", "sort_order", "weekdays", "active"):
        assert_not_contains(update, f"{untouched} =", f"update touching {untouched}")


def test_reopen_rejects_excluded_destination() -> None:
    source = read(NEW_MIGRATION)
    body = compact(function_body(source, "reopen_delivery_task"))
    for needle, label in [
        ("if not public.has_role(v_uid, 'owner')", "owner-only guard preserved"),
        ("delivery_reopen_owner_only", "owner-only error preserved"),
        ("from public.delivery_destination_assignments a "
         "where a.destination_customer_id = v_existing.destination_customer_id "
         "and a.delivery_excluded = true", "reopen exclusion lookup"),
        ("raise exception 'khách đã được đánh dấu không giao hàng, không thể mở lại điểm giao "
         "(delivery_destination_excluded)' using errcode = '22023'", "reopen exclusion error"),
        ("payroll_bn_period_locked", "locked-month guard preserved"),
        ("'driver_note', v_existing.driver_note", "driver note kept in reopen evidence"),
        ("driver_note = null", "driver note cleared on reopen"),
    ]:
        assert_contains(body, needle, label)

    signature = "reopen_delivery_task(uuid, text)"
    compact_source = compact(source)
    assert_contains(
        compact_source,
        f"revoke all on function public.{signature} from public, anon, authenticated",
        "reopen revoke",
    )
    assert_contains(
        compact_source,
        f"grant execute on function public.{signature} to authenticated, service_role",
        "reopen grant",
    )


def test_assignment_upserts_reject_excluded_destination() -> None:
    source = read(NEW_MIGRATION)
    compact_source = compact(source)
    for name in ("upsert_delivery_assignment_v2", "upsert_delivery_assignment"):
        body = compact(function_body(source, name))
        assert_contains(body, "if exists (", "exclusion lookup")
        assert_contains(
            body,
            "from public.delivery_destination_assignments a where a.destination_customer_id = p_customer_id "
            "and a.delivery_excluded = true",
            f"{name} excluded lookup",
        )
        assert_contains(
            body,
            "raise exception 'khách đã được đánh dấu không giao hàng (delivery_destination_excluded)' using errcode = '22023'",
            f"{name} excluded error",
        )

    for signature in (
        "upsert_delivery_assignment_v2(uuid, text, numeric, integer, text, smallint[])",
        "upsert_delivery_assignment(uuid, text, numeric, integer, text)",
    ):
        assert_contains(
            compact_source,
            f"revoke all on function public.{signature} from public, anon, authenticated",
            f"{signature} revoke",
        )
        assert_contains(
            compact_source,
            f"grant execute on function public.{signature} to authenticated, service_role",
            f"{signature} grant",
        )


def test_add_extra_stop_rejects_excluded_destination() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "add_delivery_extra_stop"))
    start = body.index("if not exists ( select 1 from public.mini_crm_customers c")
    # The exclusion check must come after the active-customer check.
    assert body.index("delivery_destination_excluded") > start, "exclusion check after customer check"
    for needle, label in [
        ("from public.delivery_destination_assignments a", "assignment lookup"),
        ("where a.destination_customer_id = p_customer_id", "destination match"),
        ("and a.delivery_excluded = true", "excluded flag"),
        (
            "raise exception 'khách đã được đánh dấu không giao hàng (delivery_destination_excluded)' "
            "using errcode = '22023'",
            "excluded error",
        ),
        ("p_date in (v_today, v_today + 1)", "existing today/tomorrow generation"),
        ("perform public.generate_delivery_tasks(p_date)", "existing immediate generation"),
    ]:
        assert_contains(body, needle, label)


def test_search_keeps_fold_vi_and_both_listings_return_the_flag() -> None:
    source = read(NEW_MIGRATION)

    list_body = compact(function_body(source, "list_delivery_assignments"))
    for needle, label in [
        ("'delivery_excluded', coalesce(a.delivery_excluded, false)", "list delivery_excluded"),
        ("'weekdays', a.weekdays", "list weekdays preserved"),
    ]:
        assert_contains(list_body, needle, label)

    search_body = compact(function_body(source, "search_delivery_destinations"))
    for needle, label in [
        ("public.delivery_fold_vi(v_query)", "query accent fold"),
        ("public.delivery_fold_vi(c.customer_name) like v_pattern", "name accent fold"),
        ("public.delivery_fold_vi(coalesce(c.address, '')) like v_pattern", "address accent fold"),
        ("'delivery_excluded', s.delivery_excluded", "search delivery_excluded"),
        ("coalesce(a.delivery_excluded, false) as delivery_excluded", "search coalesce"),
        ("'weekdays', s.weekdays", "search weekdays preserved"),
    ]:
        assert_contains(search_body, needle, label)


def test_new_function_is_revoked_from_public_anon_and_granted_narrowly() -> None:
    source = compact(read(NEW_MIGRATION))
    signature = "set_delivery_destination_excluded(uuid, boolean)"
    assert_contains(
        source,
        f"revoke all on function public.{signature} from public, anon, authenticated",
        "set RPC revoke",
    )
    assert_contains(
        source,
        f"grant execute on function public.{signature} to authenticated, service_role",
        "set RPC grant",
    )
    assert_not_contains(
        source,
        "grant execute on function public.set_delivery_destination_excluded(uuid, boolean) to anon",
        "anon grant",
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
    print(f"PASS: {len(tests)} delivery-excluded destination contracts")


if __name__ == "__main__":
    main()
