#!/usr/bin/env python3
"""Static contracts for kiosk dispatch quantity on delivery tasks.

Run from the repository root:

    python3 apps/web/scripts/test_delivery_kiosk_dispatch_quantity_contract.py

The rollback-only SQL dry run is a separate psql file; these checks prove its
shape and the migration's source contract.
"""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "supabase/migrations"
NEW_MIGRATION = MIGRATIONS / "20261204170000_delivery_kiosk_dispatch_quantity.sql"
DRYRUN = ROOT / "supabase/tests/delivery_kiosk_dispatch_quantity_dryrun.sql"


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


def test_new_migration_is_body_only_and_does_not_redefine_generate() -> None:
    source = read(NEW_MIGRATION)
    assert_contains(source, "It is re-runnable.", "re-runnable header")
    assert_contains(
        source,
        "20261204150000_delivery_destination_excluded",
        "reason for not redefining generate_delivery_tasks",
    )
    assert_not_contains(
        compact(source),
        "create or replace function public.generate_delivery_tasks(",
        "generate_delivery_tasks redefinition",
    )
    assert_not_contains(compact(source), "create or replace function public.generate_delivery_tasks", "generate redefinition")
    assert not re.search(
        r"^\s*(begin|commit|rollback)\s*;",
        source,
        re.IGNORECASE | re.MULTILINE,
    ), "migration must not contain its own transaction"


def test_mapping_column_is_nullable_fk_and_owner_approved() -> None:
    sql = compact(read(NEW_MIGRATION))
    for needle, label in [
        (
            "add column if not exists delivery_customer_id uuid references public.mini_crm_customers(id) on delete set null",
            "nullable delivery_customer_id FK",
        ),
        ("create index if not exists kiosk_report_locations_delivery_customer_idx", "mapping index"),
        ("('hcm001-bv', 'e818d953-0cf7-4fcc-bcf4-387ec691019c'::uuid)", "HCM001-BV id"),
        ("('hcm004-bhn', 'e8857da1-1b4d-412f-9547-466b8a59f8a1'::uuid)", "HCM004-BHN id"),
        ("join public.mini_crm_customers c on c.id = m.customer_id", "only-when-customer-exists join"),
        ("k.delivery_customer_id is distinct from m.customer_id", "re-runnable no-op guard"),
    ]:
        assert_contains(sql, needle, label)


def test_helper_overlays_approved_corrections_per_location_and_sums() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "delivery_kiosk_dispatch_values"))
    for needle, label in [
        ("from public.kiosk_report_locations k", "kiosk mapping source"),
        ("where k.delivery_customer_id = p_destination_customer_id", "destination mapping"),
        ("from public.dealer_order_notifications n", "existing notification source"),
        ("n.notification_type = 'warehouse_kiosk_bread_dispatch'", "dispatch notification type"),
        ("n.source_snapshot->>'order_date' = p_delivery_date::text", "snapshot order_date equals delivery date"),
        ("n.notification_type = 'production_bread_order_correction'", "approved correction type"),
        ("n.digest_date = p_delivery_date", "correction date"),
        ("n.group_name = 'bmq - kho tân tạo'", "warehouse correction group"),
        ("n.source_snapshot->>'approved_by_owner' = 'true'", "owner approval"),
        ("n.source_snapshot->>'approval_status' = 'approved'", "approved status"),
        ("jsonb_typeof(n.source_snapshot->'corrected_locations') = 'array'", "corrected_locations array"),
        ("nullif(n.source_snapshot->>'report_id', '')::uuid as report_id", "correction report id"),
        ("nullif(n.source_snapshot->>'report_updated_at', '')::timestamptz", "stable report content time"),
        ("corrections as (", "correction source"),
        ("base as (", "base dispatch source"),
        ("base_locations as (", "base location rows"),
        ("correction_locations as (", "per-report correction location"),
        ("join public.kiosk_daily_reports r on r.id = c.report_id", "report attribution"),
        ("join public.kiosk_report_locations k on k.id = r.location_id", "report location attribution"),
        ("latest_corrections as (", "latest per location"),
        ("select distinct on (location_code)", "one correction per location"),
        ("report_updated_at desc nulls last", "stable correction ordering"),
        ("created_at desc", "correction tie-breaker"),
        ("merged_locations as (", "base plus overlays"),
        ("where not exists (", "remove corrected base location"),
        ("union all", "add corrected locations"),
        ("dispatch_state as (", "dispatch existence"),
        ("exists (select 1 from base) or exists (select 1 from corrections)", "base/correction presence"),
        ("matched_locations as (", "all matching locations"),
        ("sum(coalesce((loc->>'orderquantity')::numeric, 0))", "sum orderQuantity"),
        ("sum(coalesce((loc->>'shortagequantity')::numeric, 0))", "sum shortageQuantity"),
        ("sum(coalesce((loc->>'returnsquantity')::numeric, 0))", "sum returnsQuantity"),
        ("sum(coalesce((loc->>'wastequantity')::numeric, 0))", "sum wasteQuantity"),
        ("ordered + makeup + returned + wasted as total", "four-part physical total"),
        ("'state', 'matched'", "matched state"),
        ("'state', 'empty'", "empty/zero state"),
        ("when p.total > 0 then", "positive total"),
        ("when d.present and m.location_codes is not null then", "dispatch+mapping empty state"),
        ("'sku_code', 'bmq-001'", "BMQ-001 item sku"),
        ("'unit', 'que'", "que unit"),
        ("'đặt '", "note đặt"),
        ("' · bù '", "note bù"),
        ("' · đổi '", "note đổi"),
    ]:
        assert_contains(body, needle, label)

    # The base dispatch key is the snapshot order_date, not the outbox digest.
    assert_not_contains(body, "location_row as (", "single arbitrary location")
    assert_not_contains(body, "chosen as (", "whole-snapshot correction choice")
    assert_not_contains(body, "order by c.priority", "correction priority choice")
    assert_not_contains(body, "c.updated_at desc", "send/retry time ordering")
    assert_not_contains(body, "n.digest_date = p_delivery_date and n.source_snapshot->>'order_date'", "digest/order-date mix")


def test_standing_note_helper_uses_active_extra_stop() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "delivery_kiosk_standing_note"))
    for needle, label in [
        ("from public.delivery_extra_stops e", "extra stop source"),
        ("e.delivery_date = p_delivery_date", "extra stop date"),
        ("e.destination_customer_id = p_destination_customer_id", "extra stop destination"),
        ("e.cancelled_at is null", "active stop only"),
        ("'giao thêm'", "extra stop note"),
        ("'giao cố định'", "standing note"),
        ("coalesce(", "default note"),
    ]:
        assert_contains(body, needle, label)


def test_expected_helper_covers_zero_reset_and_extra_note() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "delivery_kiosk_dispatch_expected"))
    for needle, label in [
        ("public.delivery_kiosk_dispatch_values(", "dispatch values"),
        ("d.value->>'state' = 'empty'", "empty dispatch state"),
        ("'quantity', 0", "zero reset"),
        ("'items', '[]'::jsonb", "empty reset items"),
        ("coalesce(e.note, 'giao cố định')", "reset base note"),
        ("concat_ws(' · ', d.value->>'note', e.note)", "dispatch note plus extra note"),
        ("position('giao thêm' in coalesce(p_base_note, ''))", "extra note extraction"),
    ]:
        assert_contains(body, needle, label)


def test_enrichment_is_pending_nonreopened_orderless_only() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "delivery_tasks_kiosk_dispatch_enrich"))
    for needle, label in [
        ("if new.status = 'pending'", "pending-only enrichment"),
        ("new.reopened_at is null", "reopened protection"),
        ("coalesce(cardinality(new.order_ids), 0) = 0", "empty order_ids guard"),
        ("public.delivery_kiosk_dispatch_expected(", "expected values"),
        ("new.quantity := (v_expected->>'quantity')::numeric", "quantity write/reset"),
        ("new.items := coalesce(v_expected->'items', '[]'::jsonb)", "items write/reset"),
        ("new.dealer_note := v_expected->>'dealer_note'", "note write/reset"),
        ("raise warning", "warning trace"),
        ("delivery_kiosk_dispatch_enrich_failed", "enrich warning marker"),
        ("sqlerrm", "error detail"),
        ("return new;", "trigger returns the row"),
    ]:
        assert_contains(body, needle, label)

    for forbidden, label in [
        ("new.employee_code :=", "driver rewrite"),
        ("new.units :=", "units rewrite"),
        ("new.sort_order :=", "sort order rewrite"),
        ("new.destination_customer_id :=", "destination rewrite"),
        ("new.destination_name :=", "destination name rewrite"),
        ("new.address :=", "address rewrite"),
    ]:
        assert_not_contains(body, forbidden, label)


def test_completed_false_flag_suppression_detects_real_changes() -> None:
    body = compact(function_body(read(NEW_MIGRATION), "delivery_tasks_kiosk_dispatch_enrich"))
    for needle, label in [
        ("elsif tg_op = 'update'", "update-only completed audit"),
        ("new.status = 'completed'", "completed task"),
        ("new.changed_after_completion", "new audit flag"),
        ("not coalesce(old.changed_after_completion, false)", "only an unflagged task is suppressed"),
        ("coalesce(cardinality(old.order_ids), 0) = 0", "kiosk order-less task only"),
        ("from public.dealer_orders o", "dealer order check"),
        ("join public.dealer_order_items i on i.order_id = o.id", "dealer order item check"),
        ("o.is_test = false", "real order only"),
        ("o.status <> 'cancelled'", "not cancelled"),
        ("coalesce(i.route_customer_id, o.customer_id) = old.destination_customer_id", "same destination"),
        ("public.delivery_kiosk_standing_note(", "current extra-stop note"),
        ("public.delivery_kiosk_dispatch_expected(", "current dispatch values"),
        ("old.quantity = (v_expected->>'quantity')::numeric", "quantity still equals the source"),
        ("old.items = coalesce(v_expected->'items', '[]'::jsonb)", "items still equal the source"),
        ("old.dealer_note is not distinct from v_expected->>'dealer_note'", "note still equals the source"),
        ("new.changed_after_completion := old.changed_after_completion", "restore the old flag"),
        ("delivery_kiosk_dispatch_suppress_failed", "suppression warning marker"),
    ]:
        assert_contains(body, needle, label)


def test_refresh_trigger_handles_dispatch_and_approved_correction() -> None:
    source = compact(read(NEW_MIGRATION))
    body = compact(function_body(read(NEW_MIGRATION), "delivery_kiosk_dispatch_refresh_tasks"))
    for needle, label in [
        ("new.notification_type = 'warehouse_kiosk_bread_dispatch'", "dispatch type"),
        ("v_date := nullif(new.source_snapshot->>'order_date', '')::date", "snapshot order_date is the delivery date"),
        ("new.notification_type = 'production_bread_order_correction'", "correction type"),
        ("new.group_name = 'bmq - kho tân tạo'", "warehouse correction group"),
        ("new.source_snapshot->>'approved_by_owner' = 'true'", "correction approval"),
        ("new.source_snapshot->>'approval_status' = 'approved'", "approved correction"),
        ("jsonb_typeof(new.source_snapshot->'corrected_locations') = 'array'", "corrected locations"),
        ("v_date := new.digest_date", "correction date"),
        ("update public.delivery_tasks t", "task refresh"),
        ("set quantity = t.quantity", "touch to re-run the BEFORE trigger"),
        ("t.status = 'pending'", "pending only"),
        ("t.reopened_at is null", "reopened protection"),
        ("coalesce(cardinality(t.order_ids), 0) = 0", "order-less only"),
        ("from public.kiosk_report_locations k", "kiosk-mapped only"),
        ("set changed_after_completion = true", "completed dispatch-change flag"),
        ("t.status = 'completed'", "completed rows"),
        ("not t.changed_after_completion", "unflagged check"),
        ("public.delivery_kiosk_dispatch_expected(", "expected dispatch values"),
        ("(e.expected->>'quantity')::numeric is distinct from t.quantity", "completed quantity comparison"),
        ("coalesce(e.expected->'items', '[]'::jsonb) is distinct from t.items", "completed items comparison"),
        ("(e.expected->>'dealer_note') is distinct from t.dealer_note", "completed note comparison"),
        ("raise warning", "warning trace"),
        ("delivery_kiosk_dispatch_pending_refresh_failed", "pending refresh warning marker"),
        ("delivery_kiosk_dispatch_completed_flag_failed", "completed flag warning marker"),
        ("delivery_kiosk_dispatch_refresh_outer_failed", "outer warning marker"),
        ("sqlerrm", "error detail"),
        ("return new;", "notification row returned"),
    ]:
        assert_contains(body, needle, label)

    # The pending refresh and the completed audit flag must be independently
    # guarded so a lock on one cannot roll back the other.
    assert_contains(body, "begin update public.delivery_tasks t set quantity = t.quantity", "pending block")
    assert_contains(body, "begin with expected_rows as (", "completed block")
    assert body.count("exception when others then") >= 2, "independent refresh exception blocks"

    # The notification itself is only read; refresh must never mutate its body
    # or status.
    assert_not_contains(body, "update public.dealer_order_notifications", "notification mutation")
    assert_not_contains(body, "set message_body", "message body mutation")
    assert_not_contains(body, "set status", "notification status mutation")

    # Trigger timing and table live in the migration, not in the function body.
    assert_contains(
        source,
        "after insert or update of source_snapshot, notification_type on public.dealer_order_notifications",
        "notification trigger timing/table",
    )
    assert_contains(source, "create trigger delivery_kiosk_dispatch_refresh_tasks", "notification trigger")
    assert_contains(source, "create trigger delivery_tasks_kiosk_dispatch_enrich", "task trigger")


def test_migration_has_today_backfill_for_already_queued_dispatches() -> None:
    sql = compact(read(NEW_MIGRATION))
    for needle, label in [
        ("update public.delivery_tasks t set quantity = t.quantity", "backfill touch"),
        ("t.status = 'pending'", "backfill pending"),
        ("t.reopened_at is null", "backfill reopened protection"),
        ("t.delivery_date >= (now() at time zone 'asia/ho_chi_minh')::date", "backfill from today"),
        ("coalesce(cardinality(t.order_ids), 0) = 0", "backfill order-less"),
        ("from public.dealer_order_notifications n", "backfill notification source"),
        ("n.notification_type = 'warehouse_kiosk_bread_dispatch'", "backfill dispatch"),
        ("n.notification_type = 'production_bread_order_correction'", "backfill correction"),
        ("n.digest_date = t.delivery_date", "backfill correction date"),
        ("n.group_name = 'bmq - kho tân tạo'", "backfill correction group"),
    ]:
        assert_contains(sql, needle, label)


def test_new_functions_are_revoked_from_browser_roles() -> None:
    sql = compact(read(NEW_MIGRATION))
    for signature in [
        "delivery_kiosk_dispatch_values(uuid, date)",
        "delivery_kiosk_standing_note(uuid, date)",
        "delivery_kiosk_dispatch_expected(uuid, date, text)",
        "delivery_tasks_kiosk_dispatch_enrich()",
        "delivery_kiosk_dispatch_refresh_tasks()",
    ]:
        assert_contains(
            sql,
            f"revoke all on function public.{signature} from public, anon, authenticated",
            f"{signature} revoke",
        )


def test_dryrun_is_rollback_only_and_self_contained() -> None:
    sql = read(DRYRUN)
    assert re.search(r"^\s*begin\s*;", sql, re.IGNORECASE | re.MULTILINE), "dry run must BEGIN"
    assert re.search(r"^\s*rollback\s*;", sql, re.IGNORECASE | re.MULTILINE), "dry run must ROLLBACK"
    assert not re.search(r"^\s*commit\s*;", sql, re.IGNORECASE | re.MULTILINE), "dry run must not COMMIT"
    assert_contains(
        sql,
        r"\i apps/web/supabase/migrations/20261204170000_delivery_kiosk_dispatch_quantity.sql",
        "migration include",
    )
    assert_contains(sql, "set local lock_timeout = '5s'", "dry-run lock timeout")
    assert_contains(sql, "set local statement_timeout = '180s'", "dry-run statement timeout")
    assert_contains(sql, "PASS: kiosk dispatch quantity dry run", "pass marker")


def test_dryrun_covers_before_after_regeneration_and_completed_flag() -> None:
    sql = compact(read(DRYRUN))
    for needle, label in [
        ("v_date_after", "dispatch-after date"),
        ("v_date_before", "dispatch-before date"),
        ("perform public.generate_delivery_tasks(v_date_after)", "after-date generation"),
        ("perform public.generate_delivery_tasks(v_date_before)", "before-date generation"),
        ("v_notif_after", "after-date dispatch"),
        ("v_notif_before", "before-date dispatch"),
        ("update public.dealer_order_notifications", "snapshot change"),
        ("status = 'completed'", "completed task fixture"),
        ("changed_after_completion", "completed flag assertion"),
        ("v_task.quantity <> 108", "same 108 total both orders"),
        ("v_task.quantity <> 50", "snapshot-change total"),
        ("v_task.quantity <> 30", "approved correction total"),
        ("v_report_before", "before-kiosk report"),
        ("'report_id', v_report_before", "before-kiosk correction attribution"),
        ("'đặt 100 que · bù 5 que · đổi 3 que'", "đặt note"),
        ("'bù 5 que'", "bù note"),
        ("'đổi 3 que'", "đổi note"),
        ("'đặt 30 que · bù 0 que · đổi 0 que'", "correction note"),
    ]:
        assert_contains(sql, needle, label)

    # Both event orders seed the same physical total so their results match.
    assert sql.count("'orderquantity', 100") == 2, "before/after dispatches must carry the same order quantity"
    assert sql.count("'shortagequantity', 5") >= 2, "before/after dispatches must carry the same shortage"
    assert sql.count("'returnsquantity', 2") == 2, "before/after dispatches must carry the same returns"
    assert sql.count("'wastequantity', 1") == 2, "before/after dispatches must carry the same waste"


def test_dryrun_covers_per_location_corrections_and_unapproved_drafts() -> None:
    sql = compact(read(DRYRUN))
    for needle, label in [
        ("production_bread_order_correction", "correction fixture"),
        ("v_report_multi_a", "kiosk A report"),
        ("v_report_multi_b", "kiosk B report"),
        ("'report_id', v_report_multi_a", "correction A report attribution"),
        ("'report_id', v_report_multi_b", "correction B report attribution"),
        ("'report_updated_at'", "stable content time fixture"),
        ("dryrun correction a", "correction A"),
        ("dryrun correction b", "correction B"),
        ("dryrun correction a2", "newer correction A2"),
        ("dryrun unapproved correction", "unapproved correction"),
        ("'approved_by_owner', true", "approved flag"),
        ("'approval_status', 'approved'", "approved status"),
        ("'approved_by_owner', false", "unapproved flag"),
        ("'corrected_locations'", "corrected locations"),
        ("v_correction_multi_id", "correction row id"),
        ("v_task.quantity <> 130", "correction A applied"),
        ("v_task.quantity <> 100", "correction B did not undo A"),
        ("v_task.quantity <> 95", "newer correction A2 wins over retried older A"),
        ("v_task.quantity <> 80", "approved correction applied"),
        ("'đặt 130 que · bù 0 que · đổi 0 que'", "correction A note"),
        ("'đặt 100 que · bù 0 que · đổi 0 que'", "correction B note"),
        ("'đặt 95 que · bù 0 que · đổi 0 que'", "correction A2 note"),
        ("'đặt 80 que · bù 0 que · đổi 0 que'", "approved correction note"),
    ]:
        assert_contains(sql, needle, label)

    # The same-location correction must be selected by stable content time, not
    # by the notification send/retry updated_at.
    assert_not_contains(sql, "updated_at desc", "dry-run relies on retry time")


def test_dryrun_covers_reset_multi_location_and_reopen() -> None:
    sql = compact(read(DRYRUN))
    for needle, label in [
        ("v_c_reset", "reset fixture"),
        ("v_c_multi", "multi-location fixture"),
        ("v_code_multi_a", "multi location A"),
        ("v_code_multi_b", "multi location B"),
        ("v_task.quantity <> 140", "multi-location sum"),
        ("v_task.quantity <> 0", "zero/reset total"),
        ("v_task.items <> '[]'::jsonb", "reset items"),
        ("'giao cố định'", "today's standing note"),
        ("reopened_at = now()", "reopen fixture"),
        ("a reopened task was enriched", "reopen assertion"),
        ("a dropped dispatch location was not reset", "reset assertion"),
    ]:
        assert_contains(sql, needle, label)


def test_dryrun_keeps_dealer_driver_units_and_extra_stop_note() -> None:
    sql = compact(read(DRYRUN))
    for needle, label in [
        ("dryrun dealer note", "dealer note fixture"),
        ("v_task.quantity <> 7", "dealer quantity untouched"),
        ("coalesce(cardinality(v_task.order_ids), 0) <> 1", "dealer order ids untouched"),
        ("v_task.employee_code is distinct from v_emp", "driver untouched"),
        ("v_task.units <> 2", "units untouched"),
        ("giao trước 6h", "extra-stop note fixture"),
        ("giao trước 5h", "edited extra-stop note fixture"),
        ("position('giao thêm' in coalesce(v_task.dealer_note, ''))", "extra-stop note preserved"),
        ("a new dealer order after completion was hidden", "new dealer order assertion"),
        ("an edited extra-stop note after completion was hidden", "edited stop assertion"),
    ]:
        assert_contains(sql, needle, label)


def main() -> None:
    tests = sorted(
        (name, value)
        for name, value in globals().items()
        if name.startswith("test_") and callable(value)
    )
    for name, test in tests:
        test()
        print(f"PASS: {name}")
    print(f"PASS: {len(tests)} kiosk dispatch quantity contracts")


if __name__ == "__main__":
    main()
