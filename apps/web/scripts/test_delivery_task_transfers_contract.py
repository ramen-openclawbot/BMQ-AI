#!/usr/bin/env python3
"""Static contracts for delivery handovers (chuyển đơn giao hàng)."""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "supabase/migrations"
NEW_MIGRATION = MIGRATIONS / "20261205090000_delivery_task_transfers.sql"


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
    assert_contains(source, "Applied to production 2026-12-04 after a rollback-only smoke on live data.", "not-applied header")
    assert not re.search(r"^\s*(begin|commit|rollback)\s*;", source, re.IGNORECASE | re.MULTILINE), (
        "migration must be body-only"
    )
    assert source.count("create table if not exists public.delivery_task_transfers") == 1


def test_transfer_table_is_private_to_service_role() -> None:
    sql = compact(read(NEW_MIGRATION))
    for needle, label in [
        ("create table if not exists public.delivery_task_transfers (", "transfer table"),
        ("id uuid primary key default gen_random_uuid()", "uuid primary key"),
        ("delivery_date date not null", "delivery_date"),
        ("from_employee_code text not null", "from code"),
        ("to_employee_code text not null", "to code"),
        ("constraint delivery_task_transfers_to_not_from_check check (to_employee_code <> from_employee_code)",
         "to != from"),
        ("destination_customer_ids uuid[] not null", "destination id array"),
        ("constraint delivery_task_transfers_destinations_check check (cardinality(destination_customer_ids) >= 1)",
         "non-empty destinations"),
        ("status text not null default 'pending'", "status default"),
        ("constraint delivery_task_transfers_status_check check (status in "
         "('pending', 'accepted', 'declined', 'cancelled', 'expired'))", "status values"),
        ("note text", "note column"),
        ("constraint delivery_task_transfers_note_check check (note is null or length(note) <= 300)",
         "note length"),
        ("moved_points integer", "moved points column"),
        ("moved_quantity numeric", "moved quantity column"),
        ("moved_units numeric", "moved units column"),
        ("moved_destination_customer_ids uuid[]", "moved destination ids column"),
        ("constraint delivery_task_transfers_moved_subset_check "
         "check (moved_destination_customer_ids is null or "
         "moved_destination_customer_ids <@ destination_customer_ids)",
         "moved destinations are a requested subset"),
        ("constraint delivery_task_transfers_moved_points_check "
         "check (moved_points is null or moved_points >= 0)", "moved points check"),
        ("constraint delivery_task_transfers_moved_units_check "
         "check (moved_units is null or moved_units >= 0)", "moved units check"),
        ("create unique index if not exists delivery_task_transfers_one_pending_idx "
         "on public.delivery_task_transfers(delivery_date, from_employee_code) where status = 'pending'",
         "one pending request per date/sender"),
        ("create index if not exists delivery_task_transfers_recipient_idx "
         "on public.delivery_task_transfers(to_employee_code, status)", "recipient index"),
        ("alter table public.delivery_task_transfers enable row level security", "RLS"),
        ("revoke all on table public.delivery_task_transfers from public, anon, authenticated",
         "table revoke"),
        ("grant all on table public.delivery_task_transfers to service_role", "table service_role grant"),
    ]:
        assert_contains(sql, needle, label)

    assert_not_contains(sql, "create policy", "browser policy")
    assert_not_contains(sql, "grant all on table public.delivery_task_transfers to anon", "anon table grant")
    assert_not_contains(
        sql,
        "grant all on table public.delivery_task_transfers to authenticated",
        "authenticated table grant",
    )


def test_display_name_uses_latest_registered_employee_name() -> None:
    source = read(NEW_MIGRATION)
    body = compact(function_body(source, "delivery_employee_display_name"))
    for needle, label in [
        ("returns text", "text return"),
        ("language sql stable security definer set search_path = public", "stable security definer"),
        ("select nullif(btrim(e.employee_name), '')", "employee_name source"),
        ("from public.payroll_bn_period_employees e", "catalogue table"),
        ("join public.payroll_bn_periods p on p.id = e.period_id", "period join"),
        ("where e.employee_code = btrim(coalesce(p_code, ''))", "code match"),
        ("order by p.date_from desc, p.created_at desc, e.created_at desc", "latest ordering"),
        ("btrim(coalesce(p_code, ''))", "code fallback"),
    ]:
        assert_contains(body, needle, label)

    assert_contains(
        compact(source),
        "revoke all on function public.delivery_employee_display_name(text) from public, anon, authenticated",
        "display name revoke",
    )


def test_driver_rpcs_are_service_role_only() -> None:
    source = compact(read(NEW_MIGRATION))
    for signature in (
        "request_delivery_transfer(text, text, date, text)",
        "respond_delivery_transfer(uuid, text, boolean)",
        "cancel_delivery_transfer(uuid, text)",
        "list_my_delivery_transfers(text)",
    ):
        assert_contains(
            source,
            f"revoke all on function public.{signature} from public, anon, authenticated",
            f"{signature} revoke",
        )
        assert_contains(
            source,
            f"grant execute on function public.{signature} to service_role",
            f"{signature} service_role grant",
        )
        assert_not_contains(
            source,
            f"grant execute on function public.{signature} to authenticated",
            f"{signature} authenticated grant",
        )


def test_request_collects_only_the_senders_pending_points() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "request_delivery_transfer"))
    for needle, label in [
        ("if not public.payroll_bn_is_delivery_employee(v_from) "
         "or not public.payroll_bn_is_delivery_employee(v_to)", "both delivery employees"),
        ("raise exception 'delivery_transfer_employee_invalid'", "invalid employee error"),
        ("if v_to = v_from", "same employee check"),
        ("raise exception 'delivery_transfer_same_employee'", "same employee error"),
        ("from public.delivery_driver_settings s where s.employee_code = v_to and s.active = true",
         "active recipient setting"),
        ("raise exception 'delivery_transfer_recipient_unavailable'", "inactive recipient error"),
        ("if p_date is null or p_date not in (v_today, v_today + 1)", "today/tomorrow gate"),
        ("raise exception 'delivery_transfer_date_invalid'", "invalid date error"),
        ("length(v_note) > 300", "note length validation"),
        ("raise exception 'delivery_transfer_note_too_long'", "long note error"),
        ("if p_date = v_today + 1 then perform public.generate_delivery_tasks(p_date)", "tomorrow generation"),
        ("t.delivery_date = p_date and t.employee_code = v_from and t.status = 'pending' "
         "and t.reopened_at is null", "pending non-reopened collection"),
        ("raise exception 'delivery_transfer_nothing_pending'", "nothing pending error"),
        ("raise exception 'delivery_transfer_pending_exists'", "duplicate pending error"),
        ("exception when unique_violation then raise exception 'delivery_transfer_pending_exists'",
         "unique violation mapping"),
        ("begin insert into public.delivery_task_transfers(", "guarded transfer insert"),
        ("'from_name', public.delivery_employee_display_name(v_from)", "from name"),
        ("'to_name', public.delivery_employee_display_name(v_to)", "to name"),
        ("'points', v_points", "points"),
        ("'quantity', v_quantity", "quantity"),
        ("'units_moved', v_units", "units moved"),
    ]:
        assert_contains(body, needle, label)


def test_respond_checks_pending_status_and_recipient() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "respond_delivery_transfer"))
    for needle, label in [
        ("for update;", "row lock"),
        ("if v_transfer.status <> 'pending' then raise exception 'delivery_transfer_not_pending'",
         "pending status check"),
        ("if v_transfer.to_employee_code <> v_code then "
         "raise exception 'delivery_transfer_not_recipient'", "recipient check"),
        ("if v_transfer.delivery_date < v_today", "past date check"),
        ("set status = 'expired'", "expired status"),
        ("raise exception 'delivery_transfer_expired'", "expired error"),
        ("if p_accept and ( not public.payroll_bn_is_delivery_employee(v_transfer.to_employee_code)",
         "accept recipient delivery recheck"),
        ("from public.delivery_driver_settings s where s.employee_code = v_transfer.to_employee_code "
         "and s.active = true", "accept recipient active recheck"),
        ("raise exception 'delivery_transfer_recipient_unavailable'", "inactive accept error"),
        ("set status = 'declined', responded_at = now()", "decline status"),
        ("'points', cardinality(v_transfer.destination_customer_ids), "
         "'quantity', v_summary_quantity, 'units', v_summary_units", "decline summary"),
        ("set status = 'accepted', responded_at = now()", "accept status"),
        ("pg_advisory_xact_lock( hashtextextended('delivery_tasks:' "
         "|| v_transfer.delivery_date::text, 0) )", "per-date advisory lock"),
        ("with moved as ( update public.delivery_tasks t set employee_code = "
         "v_transfer.to_employee_code", "moved rows CTE"),
        ("returning t.destination_customer_id, t.quantity, t.units",
         "moved rows return destination ids"),
        ("array_agg(destination_customer_id order by destination_customer_id)",
         "moved destination ids captured"),
        ("moved_points = v_moved, moved_quantity = v_moved_quantity, "
         "moved_units = v_moved_units, moved_destination_customer_ids = v_moved_ids",
         "moved counts and ids stored"),
        ("'points', v_moved, 'quantity', v_moved_quantity, 'units', v_moved_units",
         "accept transfer summary"),
        ("where t.delivery_date = v_transfer.delivery_date", "same date only"),
        ("and t.destination_customer_id = any(v_transfer.destination_customer_ids)", "same destinations"),
        ("and t.employee_code = v_transfer.from_employee_code", "still sender's task"),
        ("and t.status = 'pending'", "pending only"),
        ("and t.reopened_at is null", "reopened protection"),
        ("'moved_points', v_moved", "moved points"),
    ]:
        assert_contains(body, needle, label)


def test_cancel_is_requester_only_while_pending() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "cancel_delivery_transfer"))
    for needle, label in [
        ("for update;", "row lock"),
        ("if v_transfer.status <> 'pending' then raise exception 'delivery_transfer_not_pending'",
         "pending check"),
        ("if v_transfer.from_employee_code <> v_code then "
         "raise exception 'delivery_transfer_not_requester'", "requester check"),
        ("'points', cardinality(v_transfer.destination_customer_ids), "
         "'quantity', v_summary_quantity, 'units', v_summary_units", "cancel summary"),
        ("set status = 'cancelled', responded_at = now()", "cancel status"),
    ]:
        assert_contains(body, needle, label)


def test_list_my_expires_stale_requests_and_lists_drivers() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "list_my_delivery_transfers"))
    for needle, label in [
        ("update public.delivery_task_transfers set status = 'expired'", "stale expiry"),
        ("where status = 'pending' and delivery_date < v_today", "past-date scope"),
        ("'incoming', v_incoming", "incoming"),
        ("'outgoing', v_outgoing", "outgoing"),
        ("'drivers', v_drivers", "drivers"),
        ("'from_name', public.delivery_employee_display_name(tr.from_employee_code)", "incoming from name"),
        ("'to_name', public.delivery_employee_display_name(tr.to_employee_code)", "outgoing to name"),
        ("'tasks', summary.tasks", "task summary"),
        ("'moved_points', case when tr.status = 'accepted' then coalesce(tr.moved_points",
         "outgoing moved points"),
        ("'quantity', case when tr.status = 'accepted' then tr.moved_quantity "
         "else summary.quantity end", "outgoing moved/current quantity"),
        ("'units', case when tr.status = 'accepted' then tr.moved_units "
         "else summary.units end", "outgoing moved/current units"),
        ("s.active = true", "active settings"),
        ("s.employee_code <> v_code", "exclude self"),
        ("s.employee_code not ilike 'test%'", "exclude TEST codes"),
        ("public.payroll_bn_is_delivery_employee(s.employee_code)", "delivery employee check"),
        ("'today_pending_points'", "today pending count"),
        ("'tomorrow_pending_points'", "tomorrow pending count"),
    ]:
        assert_contains(body, needle, label)


def test_management_list_requires_delivery_view() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "list_delivery_transfers"))
    for needle, label in [
        ("if not public.delivery_can_view(v_uid)", "payroll.view guard"),
        ("raise exception 'insufficient_privilege: payroll view required'", "permission error"),
        ("if p_from is null or p_to is null or p_to < p_from", "date range guard"),
        ("'from_name', public.delivery_employee_display_name(tr.from_employee_code)", "from name"),
        ("'to_name', public.delivery_employee_display_name(tr.to_employee_code)", "to name"),
        ("'delivery_date', tr.delivery_date", "date"),
        ("'status', case when tr.status = 'pending' and tr.delivery_date < v_today "
         "then 'expired' else tr.status end", "past pending reported expired"),
        ("'requested_points', cardinality(tr.destination_customer_ids)", "requested points"),
        ("'points', case when tr.status = 'accepted' then coalesce(tr.moved_points",
         "management points use moved count"),
        ("'moved_points', case when tr.status = 'accepted' then coalesce(tr.moved_points",
         "management moved points"),
        ("'quantity', case when tr.status = 'accepted' then tr.moved_quantity",
         "management moved quantity"),
        ("'units', case when tr.status = 'accepted' then tr.moved_units",
         "management moved units"),
        ("'requested_at', tr.requested_at", "requested time"),
        ("'responded_at', tr.responded_at", "responded time"),
    ]:
        assert_contains(body, needle, label)

    source = compact(read(NEW_MIGRATION))
    assert_contains(
        source,
        "grant execute on function public.list_delivery_transfers(date, date) "
        "to authenticated, service_role",
        "management list grant",
    )


def test_generate_keeps_protections_and_adds_transfer_override() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "generate_delivery_tasks"))
    for needle, label in [
        ("excluded_destinations as (", "excluded destination set"),
        ("from public.delivery_destination_assignments a where a.delivery_excluded = true",
         "excluded flag"),
        ("where not exists ( select 1 from excluded_destinations x", "excluded filter"),
        ("where delivery_tasks.status in ('pending', 'cancelled')", "pending/cancelled refresh"),
        ("and delivery_tasks.reopened_at is null", "reopened protection"),
        ("pg_advisory_xact_lock(hashtextextended('delivery_tasks:' || p_date::text, 0))",
         "per-date advisory lock"),
        ("set changed_after_completion = true", "completion audit"),
        ("and t.status = 'completed'", "completed scope"),
        ("set status = 'cancelled'", "pending cancellation"),
        ("and t.status = 'pending'", "cancel pending only"),
        ("not exists ( select 1 from _delivery_generated g", "cancel points without source"),
        ("from public.delivery_task_transfers tr where tr.delivery_date = p_date "
         "and tr.status = 'accepted'", "accepted transfers of the date"),
        ("order by tr.responded_at nulls last, tr.requested_at, tr.id", "chained order"),
        ("coalesce(tr.moved_destination_customer_ids, tr.destination_customer_ids) "
         "as destination_customer_ids, tr.responded_at",
         "moved ids drive the override"),
        ("update _delivery_generated g set employee_code = v_transfer.to_employee_code",
         "transfer driver override"),
        ("where g.destination_customer_id = any(v_transfer.destination_customer_ids)",
         "override by date/destination"),
        ("from public.delivery_extra_stops e where e.delivery_date = p_date "
         "and e.destination_customer_id = g.destination_customer_id "
         "and e.cancelled_at is null and e.created_at > v_transfer.responded_at",
         "later one-off stop wins"),
    ]:
        assert_contains(body, needle, label)

    # The override must no longer be limited to the sender still being the
    # generated driver: a later standing-assignment change must not steal it.
    override = body[body.index("update _delivery_generated g"):]
    override = override[: override.index("end loop")]
    assert_not_contains(
        override,
        "g.employee_code = v_transfer.from_employee_code",
        "sender-only override condition",
    )


def test_both_upserts_skip_tasks_covered_by_an_accepted_transfer() -> None:
    source = read(NEW_MIGRATION)
    for name in ("upsert_delivery_assignment_v2", "upsert_delivery_assignment"):
        body = compact(function_body(source, name))
        for needle, label in [
            ("and not exists ( select 1 from public.delivery_task_transfers tr", "transfer exclusion"),
            ("where tr.status = 'accepted'", "accepted only"),
            ("and tr.delivery_date = t.delivery_date", "same task date"),
            ("and t.destination_customer_id = any( coalesce(tr.moved_destination_customer_ids, "
             "tr.destination_customer_ids) )", "only actually moved destinations"),
            ("pg_advisory_xact_lock(hashtextextended('delivery_tasks:' || v_today::text, 0))",
             "today advisory lock"),
            ("pg_advisory_xact_lock(hashtextextended('delivery_tasks:' || (v_today + 1)::text, 0))",
             "tomorrow advisory lock"),
        ]:
            assert_contains(body, needle, f"{name} {label}")

        # The existing assignment update is still there.
        assert_contains(
            body,
            "update public.delivery_tasks t set employee_code = v_employee_code",
            f"{name} assignment push preserved",
        )


def test_owner_exclusion_takes_the_same_per_date_lock_order() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "set_delivery_destination_excluded"))
    today_lock = "pg_advisory_xact_lock(hashtextextended('delivery_tasks:' || v_today::text, 0))"
    tomorrow_lock = "pg_advisory_xact_lock(hashtextextended('delivery_tasks:' || (v_today + 1)::text, 0))"
    for needle, label in [
        (today_lock, "today advisory lock"),
        (tomorrow_lock, "tomorrow advisory lock"),
    ]:
        assert_contains(body, needle, label)

    assert body.index(today_lock) < body.index(tomorrow_lock), "locks must be in date order"
    assert body.index(tomorrow_lock) < body.index(
        "update public.delivery_tasks set status = 'cancelled'"
    ), "locks must precede the task cancellation"


def main() -> None:
    tests = sorted(
        (name, value)
        for name, value in globals().items()
        if name.startswith("test_") and callable(value)
    )
    for name, test in tests:
        test()
        print(f"PASS: {name}")
    print(f"PASS: {len(tests)} delivery-transfer contracts")


if __name__ == "__main__":
    main()
