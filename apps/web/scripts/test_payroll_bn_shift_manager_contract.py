#!/usr/bin/env python3
"""Static contracts for Bếp phó shift manager + fixed day off + late deduction."""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "supabase/migrations/20261202100000_payroll_bn_shift_manager.sql"
SMOKE = ROOT / "scripts/smoke_payroll_bn_shift_manager.sql"
SHARED = ROOT / "supabase/functions/_shared/payroll-shifts.ts"
SHARED_TEST = ROOT / "supabase/functions/_shared/payroll-shifts.test.ts"
EDGE = ROOT / "supabase/functions/payslip-shifts/index.ts"
TYPES = ROOT / "src/lib/payslip-portal/types.ts"
API = ROOT / "src/lib/payslip-portal/shift-api.ts"
API_TEST = ROOT / "src/lib/payslip-portal/shift-api.test.ts"
RULES = ROOT / "src/lib/payroll-bn/rules-config.ts"
ENGINE = ROOT / "src/lib/payroll-bn/engine.ts"
ENGINE_TEST = ROOT / "src/lib/payroll-bn/engine-late-deduction.test.ts"
PAYSLIP = ROOT / "src/lib/payroll-bn/payslip.ts"

NEW_FUNCTIONS = [
    "payroll_bn_shift_manager_groups",
    "payroll_bn_shift_employee_group",
    "payroll_bn_shift_code_allowed",
    "payroll_bn_shift_set_entry_internal",
    "payroll_bn_shift_publish_internal",
    "payroll_bn_shift_decide_request_internal",
    "submit_payroll_bn_day_off",
    "get_payroll_bn_shift_manager_board",
    "manager_set_payroll_bn_shift_entry",
    "manager_copy_payroll_bn_shift_week",
    "manager_publish_payroll_bn_shift_week",
    "manager_decide_payroll_bn_shift_request",
    "manager_decide_payroll_bn_day_off",
]

MANAGER_RPCS = [
    "get_payroll_bn_shift_manager_board",
    "manager_set_payroll_bn_shift_entry",
    "manager_copy_payroll_bn_shift_week",
    "manager_publish_payroll_bn_shift_week",
    "manager_decide_payroll_bn_shift_request",
    "manager_decide_payroll_bn_day_off",
]


def read(path: Path) -> str:
    assert path.exists(), f"Missing expected file: {path.relative_to(ROOT)}"
    return path.read_text(encoding="utf-8")


def sql() -> str:
    return read(MIGRATION).lower()


def assert_contains(text: str, needle: str, label: str) -> None:
    assert needle in text, f"Missing {label}: {needle!r}"


def function_body(text: str, name: str) -> str:
    start = text.index(f"create or replace function public.{name}")
    end = text.index("$sql$;", start) if "$sql$;" in text[start:] else text.index("$$;", start)
    return text[start:end]


def test_new_migration_only_and_header() -> None:
    assert MIGRATION.name == "20261202100000_payroll_bn_shift_manager.sql"
    assert read(MIGRATION).startswith("-- ============================================================================")
    s = sql()
    assert "has not been applied to production" in s
    # The new layer must be additive: no old migration file is referenced as writable.
    assert "create table if not exists public.payroll_bn_shift_manager" in s
    assert "alter table public.payroll_bn_shift_types" in s


def test_per_group_shift_types_and_groups() -> None:
    s = sql()
    for needle, label in [
        ("add column if not exists group_names text[]", "group_names column"),
        ("'ca-0800', 'ca 08:00', time '08:00', 4, true, array['bếp bánh']::text[]", "ca-0800 seed"),
        ("'ca-0900', 'ca 09:00', time '09:00', 5, true, null", "ca-0900 seed"),
        ("where code in ('ca-0500', 'ca-0600', 'ca-0700', 'ca-0800')", "early shifts group"),
        ("set group_names = array['bếp bánh']::text[]", "kitchen-only group"),
        ("set group_names = null", "shared 09:00 group"),
        ("not ('kho bn' = any (coalesce(eligible_groups, '{}'::text[])))", "add kho bn"),
        ("array['kho bn']::text[]", "kho bn array"),
    ]:
        assert_contains(s, needle, label)
    assert "where code = 'ca-0430'" not in s, "ca-0430 must not be reactivated"


def test_manager_table_helper_and_seed() -> None:
    s = sql()
    for needle, label in [
        ("create table if not exists public.payroll_bn_shift_managers", "manager table"),
        ("employee_code text primary key", "manager pk"),
        ("group_names text[] not null check (cardinality(group_names) > 0)", "manager groups check"),
        ("active boolean not null default true", "manager active"),
        ("create or replace function public.payroll_bn_shift_manager_groups(p_code text)", "manager helper"),
        ("returns text[]", "manager helper return"),
        ("and m.active", "only active managers"),
        ("'00025', '{bếp bánh,kho bn}'::text[], true", "00025 seed"),
        ("alter table public.payroll_bn_shift_managers enable row level security", "manager RLS"),
        ("create policy payroll_bn_shift_managers_select", "manager select policy"),
        ("public.has_role((select auth.uid()), 'owner')", "owner helper"),
        ("public.has_module_permission((select auth.uid()), 'payroll', 'edit')", "payroll edit helper"),
    ]:
        assert_contains(s, needle, label)
    helper = function_body(s, "payroll_bn_shift_manager_groups")
    assert "coalesce(" in helper and "'{}'::text[]" in helper, "helper returns empty array"
    assert "security definer" in helper


def test_day_off_table_checks_and_audit() -> None:
    s = sql()
    for needle, label in [
        ("create table if not exists public.payroll_bn_employee_day_off", "day off table"),
        ("employee_code text primary key", "one choice per employee"),
        ("iso_dow integer not null check (iso_dow between 1 and 7)", "iso dow check"),
        ("state in ('pending', 'approved', 'rejected')", "day off states"),
        ("submitted_at timestamptz not null default now()", "submitted at"),
        ("decided_by_code text", "decided by code"),
        ("decision_note text check (decision_note is null or length(decision_note) <= 500)", "note length"),
        ("audit_payroll_bn_employee_day_off_changes", "audit trigger"),
        ("tg_table_name = 'payroll_bn_employee_day_off'", "audit branch"),
        ("'day_off_' || lower(tg_op)", "audit action"),
        ("alter table public.payroll_bn_employee_day_off enable row level security", "day off RLS"),
        ("add column if not exists day_off_created boolean not null default false", "created-cell marker"),
    ]:
        assert_contains(s, needle, label)
    assert "create policy" not in s.split("create table if not exists public.payroll_bn_employee_day_off", 1)[1].split("-- ---------------------------------------------------------------------------\n-- 4)", 1)[0], (
        "day off table must have no browser policy"
    )


def test_group_aware_coverage_and_validation() -> None:
    s = sql()
    coverage = function_body(s, "payroll_bn_shift_coverage")
    for needle, label in [
        ("v_group.group_name", "per group loop"),
        ("'group_name', v_group.group_name", "coverage group key"),
        ("v_group_map->>en.employee_code", "entry group map"),
        ("jsonb_object_agg(e.employee_code, e.group_name)", "one-time group map"),
        ("t.group_names is null", "unrestricted shift"),
        ("v_group.group_name = any (t.group_names)", "restricted shift"),
    ]:
        assert_contains(coverage, needle, label)

    registration = function_body(s, "submit_payroll_bn_shift_registration")
    for needle, label in [
        ("v_group := public.payroll_bn_shift_employee_group(v_employee)", "employee group"),
        ("public.payroll_bn_shift_code_allowed(v_shift, v_group)", "code group validation"),
        ("shift_invalid_shift", "invalid shift error"),
        ("(v_group_map->>en.employee_code) = v_group", "per-group waitlist count"),
    ]:
        assert_contains(registration, needle, label)

    request = function_body(s, "submit_payroll_bn_shift_request")
    for needle, label in [
        ("v_group := public.payroll_bn_shift_employee_group(v_employee)", "request employee group"),
        ("public.payroll_bn_shift_code_allowed(v_to, v_group)", "request target group"),
        ("shift_invalid_shift", "request invalid shift"),
    ]:
        assert_contains(request, needle, label)

    week = function_body(s, "get_payroll_bn_shift_week")
    for needle, label in [
        ("'eligible'", "eligible key"),
        ("'week'", "week key"),
        ("'shift_types'", "shift types key"),
        ("'days'", "days key"),
        ("'suggestion'", "suggestion key"),
        ("'current_week'", "current week key"),
        ("'requests'", "requests key"),
        ("'can_request'", "can request key"),
        ("'day_off', case", "day off key"),
        ("'day_off_counts', v_day_off_counts", "day off counts key"),
        ("'is_shift_manager', cardinality(v_manager_groups) > 0", "manager flag"),
        ("v_group = any (t.group_names)", "filtered shift types"),
        ("public.payroll_bn_shift_manager_groups(v_employee)", "manager helper in week"),
    ]:
        assert_contains(week, needle, label)


def test_new_functions_service_role_only() -> None:
    s = sql()
    for name in NEW_FUNCTIONS:
        assert_contains(s, f"revoke all on function public.{name}(", f"{name} revoke")
        pattern = re.compile(
            rf"grant execute on function public\.{re.escape(name)}\([^;]*;\s*",
            re.S,
        )
        match = pattern.search(s)
        assert match, f"Missing {name} execute grant"
        grant = match.group(0).lower()
        assert "to service_role" in grant, f"{name} must grant service_role"
        assert "authenticated" not in grant and " anon" not in grant, (
            f"{name} must not be granted to anon/authenticated"
        )
    assert not re.search(r"grant execute on function public\.(?:manager_|submit_payroll_bn_day_off|get_payroll_bn_shift_manager_board)[^;]*to authenticated", s, re.S)


def test_every_manager_rpc_checks_manager_groups() -> None:
    s = sql()
    for name in MANAGER_RPCS:
        body = function_body(s, name)
        assert "public.payroll_bn_shift_manager_groups(" in body, (
            f"{name} must check payroll_bn_shift_manager_groups"
        )
        assert "payroll_shift_forbidden" in body, f"{name} must raise forbidden"
        assert "security definer" in body, f"{name} must be security definer"
        assert "set search_path = public" in body, f"{name} must set search_path"
        for table in ("payroll_bn_attendance_events", "payroll_bn_attendance_rows"):
            for verb in ("insert into", "update", "delete from"):
                assert f"{verb} public.{table}" not in body, (
                    f"{name} must never write {table}"
                )


def test_manager_board_copy_set_publish_decide_rules() -> None:
    s = sql()
    board = function_body(s, "get_payroll_bn_shift_manager_board")
    for needle, label in [
        ("v_manager_groups := public.payroll_bn_shift_manager_groups(v_manager)", "board manager groups"),
        ("not (v_group = any (v_manager_groups))", "board group ownership"),
        ("'employees'", "employees"),
        ("'staffing'", "staffing"),
        ("'pending_day_offs'", "pending day offs"),
        ("'pending_requests'", "pending requests"),
        ("public.payroll_bn_shift_request_impact(", "request impact"),
        ("'late'", "late list"),
        ("payroll_bn_attendance_events", "late check-in source"),
        ("event_kind = 'in'", "first in event"),
        ("order by ev.server_received_at asc", "first accepted check-in"),
        ("v_grace", "late grace"),
        ("c.minutes_late > v_grace", "late filter"),
    ]:
        assert_contains(board, needle, label)

    set_entry = function_body(s, "manager_set_payroll_bn_shift_entry")
    for needle, label in [
        ("v_group = any (public.payroll_bn_shift_manager_groups(v_manager))", "set manager group"),
        ("v_employee = v_manager", "set no self approval"),
        ("p_work_date < v_today", "set past check"),
        ("p_work_date = v_today and v_week_row.status = 'published'", "set published today check"),
        ("v_week_row.closed_dates", "set closed date check"),
        ("raise exception 'shift_date_locked'", "set date lock"),
        ("public.payroll_bn_shift_set_entry_internal(", "shared set body"),
        ("'manager_entry_set'", "manager audit"),
        ("'manager_code', v_manager", "audit manager code"),
    ]:
        assert_contains(set_entry, needle, label)

    copy = function_body(s, "manager_copy_payroll_bn_shift_week")
    for needle, label in [
        ("v_group = any (public.payroll_bn_shift_manager_groups(v_manager))", "copy manager group"),
        ("v_date < v_today", "copy past lock"),
        ("v_date = v_today and v_week_row.status = 'published'", "copy published-today lock"),
        ("v_week_row.closed_dates", "copy closed date lock"),
        ("if v_existing.id is not null then", "copy skips existing"),
        ("v_previous.shift_code", "copy previous week"),
        ("v_day_off.state = 'approved'", "copy approved day off"),
        ("v_shift_code := null", "copy off cell"),
        ("'cells_added'", "copy counts"),
    ]:
        assert_contains(copy, needle, label)

    publish = function_body(s, "manager_publish_payroll_bn_shift_week")
    assert "public.payroll_bn_shift_manager_groups(v_manager)" in publish
    assert "s.eligible_groups" in publish
    assert "not (btrim(g.value) = any (v_groups))" in publish
    assert "public.payroll_bn_shift_publish_internal(p_week_start, null)" in publish

    old_publish = function_body(s, "publish_payroll_bn_shift_week")
    assert "public.payroll_bn_shift_publish_internal(p_week_start, v_uid)" in old_publish

    decide = function_body(s, "manager_decide_payroll_bn_shift_request")
    for needle, label in [
        ("public.payroll_bn_shift_employee_group(r.employee_code)", "request employee group"),
        ("v_target_employee = v_manager", "request no self approval"),
        ("v_group = any (public.payroll_bn_shift_manager_groups(v_manager))", "request manager group"),
        ("public.payroll_bn_shift_decide_request_internal(", "shared decide body"),
        ("null,\n    true", "date lock enforced"),
    ]:
        assert_contains(decide, needle, label)

    internal = function_body(s, "payroll_bn_shift_decide_request_internal")
    for needle, label in [
        ("v_week_row.status = 'published' and v_request.work_date <= v_today", "request lock condition"),
        ("raise exception 'shift_date_locked'", "request date lock"),
    ]:
        assert_contains(internal, needle, label)

    day_off = function_body(s, "manager_decide_payroll_bn_day_off")
    for needle, label in [
        ("v_group = any (public.payroll_bn_shift_manager_groups(v_manager))", "day off manager group"),
        ("v_employee = v_manager", "day off no self approval"),
        ("v_row.state = 'pending'", "pending-only decisions"),
        ("raise exception 'day_off_full'", "approval max re-check"),
        ("v_target_date <= v_today", "only future"),
        ("w.status = 'open'", "never rewrite published weeks"),
        ("en.source in ('employee', 'carried')", "employee or carried cell"),
        ("day_off_touched = true", "touched-cell marker"),
        ("if v_existing.id is null then", "fill empty cell"),
        ("day_off_created", "created-cell marker"),
        ("delete from public.payroll_bn_shift_entries", "revoking removes created cells"),
        ("raise exception 'day_off_not_pending'", "not pending error"),
        ("'cells_created'", "created count"),
        ("'cells_removed'", "removed count"),
    ]:
        assert_contains(day_off, needle, label)

    submit_day_off = function_body(s, "submit_payroll_bn_day_off")
    for needle, label in [
        ("public.payroll_bn_shift_eligible(v_employee, null)", "day off eligibility"),
        ("v_existing.state <> 'rejected'", "already set guard"),
        ("raise exception 'day_off_already_set'", "already set error"),
        ("pg_advisory_xact_lock", "group/day advisory lock"),
        ("payroll_bn_day_off:", "day off lock key"),
        ("v_taken >= v_max", "group full check"),
        ("raise exception 'day_off_full'", "full error"),
        ("'pending'", "pending state"),
        ("public.payroll_bn_shift_employee_group(o.employee_code) = v_group", "group count"),
    ]:
        assert_contains(submit_day_off, needle, label)


def test_edge_shared_parsers_and_actions() -> None:
    shared = read(SHARED)
    for needle, label in [
        ("export function validateDayOffInput", "day off parser"),
        ("export function validateManagerBoardInput", "board parser"),
        ("export function validateManagerSetEntryInput", "set entry parser"),
        ("export function validateManagerPublishInput", "publish parser"),
        ("export function validateManagerDecideRequestInput", "decide request parser"),
        ("export function validateManagerDecideDayOffInput", "decide day off parser"),
        ("export function mapShiftManagerError", "manager error map"),
        ("payroll_shift_forbidden", "forbidden code"),
        ("shift_date_locked", "date lock code"),
        ("day_off_full", "day off full code"),
        ("day_off_already_set", "day off already code"),
        ("day_off_not_pending", "day off not pending code"),
        ("shift_invalid_shift", "invalid shift code"),
    ]:
        assert_contains(shared, needle, label)

    tests = read(SHARED_TEST)
    for needle, label in [
        ("day-off validation accepts ISO weekdays", "day off test"),
        ("manager board/copy parser", "board parser test"),
        ("manager set-entry parser", "set parser test"),
        ("manager publish parser", "publish parser test"),
        ("manager decide-request parser", "decide request test"),
        ("manager decide-day-off parser", "decide day off test"),
        ("manager error map", "error map test"),
    ]:
        assert_contains(tests, needle, label)

    edge = read(EDGE)
    for needle, label in [
        ('action !== "choose_day_off"', "choose action"),
        ('action !== "manager_board"', "board action"),
        ('action !== "manager_set_entry"', "set action"),
        ('action !== "manager_copy_week"', "copy action"),
        ('action !== "manager_publish"', "publish action"),
        ('action !== "manager_decide_request"', "decide request action"),
        ('action !== "manager_decide_day_off"', "decide day off action"),
        ("submit_payroll_bn_day_off", "day off RPC"),
        ("get_payroll_bn_shift_manager_board", "board RPC"),
        ("manager_set_payroll_bn_shift_entry", "set RPC"),
        ("manager_copy_payroll_bn_shift_week", "copy RPC"),
        ("manager_publish_payroll_bn_shift_week", "publish RPC"),
        ("manager_decide_payroll_bn_shift_request", "decide request RPC"),
        ("manager_decide_payroll_bn_day_off", "decide day off RPC"),
        ("p_manager_code: session.employee_code", "manager code from session"),
        ("p_employee_code: session.employee_code", "employee code from session"),
    ]:
        assert_contains(edge, needle, label)
    assert "body.manager_code" not in edge, "manager code must never come from the body"
    assert 'body["employee_code"]' in edge, "manager target employee is parsed explicitly"


def test_client_types_and_actions() -> None:
    types = read(TYPES)
    for needle, label in [
        ("export interface PayrollDayOff", "day off type"),
        ("export interface PayrollDayOffCount", "day off count type"),
        ("export interface PayrollShiftManagerBoard", "manager board type"),
        ("export interface PayrollShiftManagerEntry", "manager entry type"),
        ("dayOff: PayrollDayOff | null", "week day off"),
        ("dayOffCounts: PayrollDayOffCount[]", "week day off counts"),
        ("isShiftManager: boolean", "week manager flag"),
        ("chooseDayOff(isoDow: number)", "choose method"),
        ("getManagerBoard(weekStart: string, group: string)", "board method"),
        ("managerSetEntry(", "set method"),
        ("managerCopyWeek(", "copy method"),
        ("managerPublishWeek(", "publish method"),
        ("managerDecideRequest(", "decide request method"),
        ("managerDecideDayOff(", "decide day off method"),
    ]:
        assert_contains(types, needle, label)

    api = read(API)
    for needle, label in [
        ("export function normalizeShiftManagerBoard", "board normaliser"),
        ('action: "choose_day_off"', "choose action"),
        ('action: "manager_board"', "board action"),
        ('action: "manager_set_entry"', "set action"),
        ('action: "manager_copy_week"', "copy action"),
        ('action: "manager_publish"', "publish action"),
        ('action: "manager_decide_request"', "decide request action"),
        ('action: "manager_decide_day_off"', "decide day off action"),
        ("dayOff: asDayOff(row.day_off)", "week day off mapping"),
        ("dayOffCounts:", "week day off count mapping"),
        ("isShiftManager: row.is_shift_manager === true", "week manager flag mapping"),
    ]:
        assert_contains(api, needle, label)

    api_test = read(API_TEST)
    for needle, label in [
        ("chooseDayOff posts iso_dow", "choose test"),
        ("manager board posts week/group", "board test"),
        ("managerSetEntry posts", "set test"),
        ("manager copy/publish/decide actions", "manager actions test"),
        ("null off cells plus the late list", "null off / late test"),
    ]:
        assert_contains(api_test, needle, label)


def test_late_deduction_rule_engine_and_payslip() -> None:
    rules = read(RULES)
    for needle, label in [
        ("export interface LateDeductionRule", "rule interface"),
        ("effectiveFrom: string", "effective from"),
        ("hoursPerDay: number", "hours per day"),
        ("lateDeduction: { enabled: true, effectiveFrom: \"2026-12-01\", hoursPerDay: 8 }", "default rule"),
        ("partial.lateDeduction?.effectiveFrom", "resolve effective default"),
        ("partial.lateDeduction?.hoursPerDay", "resolve hours default"),
        ("...config.lateDeduction", "clone rule"),
    ]:
        assert_contains(rules, needle, label)

    engine = read(ENGINE)
    for needle, label in [
        ("aggregate.lateMinutes", "aggregate late minutes"),
        ("lateMinutesDeducted", "employee minutes"),
        ("lateDeduction", "employee deduction"),
        ("flags.push(\"late_deduction\")", "late flag"),
        ("monthlySalary, rational(lateMinutesDeducted)", "exact formula numerator"),
        ("Math.round(lateHoursPerDay * 60)", "exact formula denominator"),
        ("holidaySet.has(row.date)", "holiday late excluded"),
        ("isZeroRational(credit)", "zero-credit late excluded"),
        ("subRational(", "subtract from gross"),
    ]:
        assert_contains(engine, needle, label)

    payslip = read(PAYSLIP)
    assert_contains(payslip, 'line("late_deduction", "Trừ đi trễ"', "payslip line")

    test_file = read(ENGINE_TEST)
    for needle, label in [
        ("29 late minutes in December", "exact formula test"),
        ("dated November never deduct", "old period test"),
        ("part-time pay is unchanged", "part-time test"),
        ("null lateMinutes", "null test"),
        ("disabled late-deduction rule", "disabled test"),
        ("undefined stored late-rule fields", "undefined fields fallback"),
        ("paid holiday never deduct", "holiday late test"),
        ("zero-credit short-shift day", "zero-credit late test"),
    ]:
        assert_contains(test_file, needle, label)


def test_smoke_covers_required_cases() -> None:
    smoke = read(SMOKE)
    lowered = smoke.lower()
    for needle, label in [
        ("begin;", "transaction"),
        ("do $$", "single DO block"),
        ("set_config('request.jwt.claims'", "service-role claims"),
        ("rollback;", "rollback-only"),
        ("payroll_bn_shift_week_start", "week helper"),
        ("submit_payroll_bn_day_off", "day off submit"),
        ("day_off_full", "full day rejection"),
        ("payroll_shift_forbidden", "forbidden cases"),
        ("manager_copy_payroll_bn_shift_week", "copy week"),
        ("copy_week_overwrote_existing", "copy does not overwrite"),
        ("shift_date_locked", "today published lock"),
        ("manager_decide_payroll_bn_day_off", "approve day off"),
        ("day_off_not_pending", "decided day off blocked"),
        ("approved_off_cell_not_restored", "approved cells restored"),
        ("carried_cell_not_off", "carried cell becomes off"),
        ("carried_cell_not_restored_on_revoke", "carried cell restored"),
        ("approval_created_cell_not_removed", "created cells removed"),
        ("empty_future_cell_not_filled_off", "future empty cell"),
        ("manager_future_cell_overwritten", "manager cell preserved"),
        ("payroll_bn_shift_coverage", "per-group coverage"),
        ("group_a_coverage_wrong", "group a coverage"),
        ("group_b_coverage_wrong", "group b coverage"),
        ("group_restricted_shift_leaked", "restricted shift"),
        ("shift_manager_smoke_pass", "final notice"),
    ]:
        assert_contains(lowered, needle, label)
    assert smoke.count("do $$") == 1, "smoke must be one DO block"
    assert "\\set" not in smoke and "\\gset" not in smoke, "smoke must be pure SQL"
    assert "commit;" not in lowered, "smoke must never commit"


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_"):
            fn()
            print(f"PASS {name}")
