import assert from "node:assert/strict";
import test from "node:test";

import {
  mapAdjustmentRow,
  mapAttendanceRow,
  mapCurrentPeriod,
  mapEmployeeRow,
  mapGpsAttendanceImportResult,
  mapGpsAttendancePreview,
  mapIssueReviewRow,
  mapOpenPeriodResult,
  mapPeriodRow,
  mapPeriodScheduleSummary,
  normalizeEmploymentType,
  normalizeGroup,
  normalizeImportSource,
  normalizeIssueCode,
  normalizeIssueDecision,
  normalizePeriodStatus,
  toAdjustmentInsertRow,
  toAttendancePayloadRow,
  toEmployeeUpsertRow,
  toIssueReviewUpsertRow,
  toPeriodInsertRow,
} from "./db-mapping.ts";
import type {
  PayrollBnAdjustmentRow,
  PayrollBnAttendanceRow,
  PayrollBnEmployeeRow,
  PayrollBnIssueReviewRow,
  PayrollBnPeriodInput,
  PayrollBnPeriodRow,
} from "./db-mapping.ts";
import type { AttendanceRow, PayrollEmployee } from "./types.ts";

function periodRow(overrides: Partial<PayrollBnPeriodRow> = {}): PayrollBnPeriodRow {
  return {
    id: "period-1",
    period_code: "T08.2026",
    period_name: "Tháng 8/2026",
    date_from: "2026-08-01",
    date_to: "2026-08-31",
    default_standard_days: "26.00",
    standard_days_by_group: { "Văn phòng": "22", "Bếp bánh": 27, "Kho BN": 27.0 },
    holidays: ["2026-08-15"],
    rules_config: { holidayPaid: false, plusOneDay: { enabled: true, days: 2 } },
    status: "locked",
    ...overrides,
  };
}

function employeeRow(overrides: Partial<PayrollBnEmployeeRow> = {}): PayrollBnEmployeeRow {
  return {
    id: "employee-1",
    period_id: "period-1",
    employee_code: "E01",
    employee_name: "Nguyễn Văn A",
    group_name: "Bếp bánh",
    employment_type: "official",
    monthly_salary: "10000000.00",
    hourly_rate: null,
    overtime_rate: 30000,
    allowance: 500000,
    standard_days_override: "26.50",
    start_date: "2025-01-01",
    end_date: null,
    ...overrides,
  };
}

function attendanceRow(overrides: Partial<PayrollBnAttendanceRow> = {}): PayrollBnAttendanceRow {
  return {
    id: "row-1",
    import_id: "import-1",
    period_id: "period-1",
    employee_code: "E01",
    employee_name: "Nguyễn Văn A",
    work_date: "2026-08-03",
    check_in: "08:00:00",
    check_out: "17:30:00",
    department: "Bếp bánh",
    ...overrides,
  };
}

function adjustmentRow(overrides: Partial<PayrollBnAdjustmentRow> = {}): PayrollBnAdjustmentRow {
  return {
    id: "adjustment-1",
    period_id: "period-1",
    employee_code: "E01",
    field: "work_days",
    old_value: 25,
    new_value: 26.5,
    reason: "Chốt lương",
    actor: "12345678-90ab-cdef-1234-567890abcdef",
    created_at: "2026-09-01T03:04:05.000Z",
    ...overrides,
  };
}

test("mapPeriodRow reads the period parameters and merges rules over defaults", () => {
  const period = mapPeriodRow(periodRow());

  assert.equal(period.code, "T08.2026");
  assert.equal(period.name, "Tháng 8/2026");
  assert.equal(period.dateFrom, "2026-08-01");
  assert.equal(period.dateTo, "2026-08-31");
  assert.equal(period.defaultStandardDays, 26);
  assert.deepEqual(period.standardDaysByGroup, { "Văn phòng": 22, "Bếp bánh": 27, "Kho BN": 27 });
  assert.deepEqual(period.holidays, ["2026-08-15"]);
  assert.equal(period.status, "locked");
  // partial config keeps safe defaults for everything not provided
  assert.equal(period.rules.holidayPaid, false);
  assert.equal(period.rules.plusOneDay.enabled, true);
  assert.equal(period.rules.plusOneDay.days, 2);
  assert.equal(period.rules.attendanceDays, true);
  assert.equal(period.rules.deductHour.enabled, true);
});

test("mapPeriodRow tolerates missing jsonb/numeric columns", () => {
  const period = mapPeriodRow(
    periodRow({
      default_standard_days: null,
      standard_days_by_group: null,
      holidays: null,
      rules_config: null,
      status: "something-else",
    }),
  );

  assert.equal(period.defaultStandardDays, 26);
  assert.deepEqual(period.standardDaysByGroup, {});
  assert.deepEqual(period.holidays, []);
  assert.equal(period.status, "draft");
  assert.equal(period.rules.attendanceDays, true);
});

test("normalizePeriodStatus only treats locked as locked", () => {
  assert.equal(normalizePeriodStatus("locked"), "locked");
  assert.equal(normalizePeriodStatus("draft"), "draft");
  assert.equal(normalizePeriodStatus(null), "draft");
});

test("mapEmployeeRow maps money as DB numbers and flags a terminated employee", () => {
  const active = mapEmployeeRow(employeeRow(), "2026-08-01");
  assert.equal(active.code, "E01");
  assert.equal(active.name, "Nguyễn Văn A");
  assert.equal(active.group, "Bếp bánh");
  assert.equal(active.employmentType, "official");
  assert.equal(active.monthlySalary, 10000000);
  assert.equal(active.hourlyRate, null);
  assert.equal(active.overtimeRate, 30000);
  assert.equal(active.allowance, 500000);
  assert.equal(active.standardDaysOverride, 26.5);
  assert.equal(active.startDate, "2025-01-01");
  assert.equal(active.endDate, null);
  assert.equal(active.terminated, false);

  // end_date strictly before the period start means they already left
  const terminated = mapEmployeeRow(employeeRow({ end_date: "2026-07-31" }), "2026-08-01");
  assert.equal(terminated.terminated, true);

  // last working day is the first day of the period: still in the period
  const lastDay = mapEmployeeRow(employeeRow({ end_date: "2026-08-01" }), "2026-08-01");
  assert.equal(lastDay.terminated, false);
});

test("mapEmployeeRow defaults a missing group and an unknown employment type", () => {
  const employee = mapEmployeeRow(
    employeeRow({ group_name: null, employment_type: "unknown" }),
    "2026-08-01",
  );
  assert.equal(employee.group, "Bếp bánh");
  assert.equal(employee.employmentType, "official");
});

test("mapAttendanceRow keeps the normalised times and falls back to an empty name", () => {
  const row = mapAttendanceRow(attendanceRow());
  assert.deepEqual(row, {
    employeeCode: "E01",
    employeeName: "Nguyễn Văn A",
    date: "2026-08-03",
    checkIn: "08:00:00",
    checkOut: "17:30:00",
    department: "Bếp bánh",
    shift: null,
    lateMinutes: null,
    earlyMinutes: null,
  });

  const machine = mapAttendanceRow(
    attendanceRow({ shift: "HC", late_minutes: "5", early_minutes: 0 }),
  );
  assert.equal(machine.shift, "HC");
  assert.equal(machine.lateMinutes, 5);
  assert.equal(machine.earlyMinutes, 0);

  const empty = mapAttendanceRow(
    attendanceRow({ employee_name: null, check_in: null, check_out: "", department: null }),
  );
  assert.equal(empty.employeeName, "");
  assert.equal(empty.checkIn, null);
  assert.equal(empty.checkOut, null);
  assert.equal(empty.department, null);
  assert.equal(empty.shift, null);
  assert.equal(empty.lateMinutes, null);
  assert.equal(empty.earlyMinutes, null);
});

test("mapAdjustmentRow shortens the actor id and maps both values", () => {
  const adjustment = mapAdjustmentRow(adjustmentRow());
  assert.equal(adjustment.employeeCode, "E01");
  assert.equal(adjustment.field, "work_days");
  assert.equal(adjustment.value, 26.5);
  assert.equal(adjustment.oldValue, 25);
  assert.equal(adjustment.reason, "Chốt lương");
  assert.equal(adjustment.actor, "12345678");
  assert.equal(adjustment.at, "2026-09-01T03:04:05.000Z");

  const valueless = mapAdjustmentRow(
    adjustmentRow({ field: "exclude_holiday", new_value: null, old_value: null, actor: null }),
  );
  assert.equal(valueless.field, "exclude_holiday");
  assert.equal(valueless.value, null);
  assert.equal(valueless.oldValue, null);
  assert.equal(valueless.actor, "");
});

test("mapAdjustmentRow rejects an unknown adjustment field", () => {
  assert.throws(() => mapAdjustmentRow(adjustmentRow({ field: "made_up" })), /không hợp lệ/);
});

test("toPeriodInsertRow builds the insert payload for createPeriod", () => {
  const input: PayrollBnPeriodInput = {
    code: "T10.2026",
    name: "Tháng 10/2026",
    dateFrom: "2026-10-01",
    dateTo: "2026-10-31",
    standardDaysByGroup: { "Văn phòng": 22, "Bếp bánh": 27, "Bếp Tân Tạo": 26, "Bán hàng": 26, "Kho BN": 27, "Giao hàng": 26 },
    holidays: ["2026-10-01"],
  };

  assert.deepEqual(toPeriodInsertRow(input), {
    period_code: "T10.2026",
    period_name: "Tháng 10/2026",
    date_from: "2026-10-01",
    date_to: "2026-10-31",
    standard_days_by_group: { "Văn phòng": 22, "Bếp bánh": 27, "Bếp Tân Tạo": 26, "Bán hàng": 26, "Kho BN": 27, "Giao hàng": 26 },
    holidays: ["2026-10-01"],
  });
});

test("toEmployeeUpsertRow maps a catalogue row and never writes daily_rate", () => {
  const employee: PayrollEmployee = {
    code: "E01",
    name: "Nguyễn Văn A",
    group: "Bếp bánh",
    employmentType: "official",
    monthlySalary: 10000000,
    hourlyRate: null,
    overtimeRate: 30000,
    allowance: 500000,
    standardDaysOverride: 26.5,
    startDate: "2025-01-01",
    endDate: null,
  };

  const row = toEmployeeUpsertRow("period-1", employee);
  assert.deepEqual(row, {
    period_id: "period-1",
    employee_code: "E01",
    employee_name: "Nguyễn Văn A",
    group_name: "Bếp bánh",
    employment_type: "official",
    monthly_salary: 10000000,
    hourly_rate: null,
    overtime_rate: 30000,
    allowance: 500000,
    standard_days_override: 26.5,
    start_date: "2025-01-01",
    end_date: null,
  });
  assert.equal("daily_rate" in row, false);
});

test("toAttendancePayloadRow and toAdjustmentInsertRow build write payloads", () => {
  const attendance: AttendanceRow = {
    employeeCode: "E01",
    employeeName: "",
    date: "2026-08-03",
    checkIn: "08:00:00",
    checkOut: null,
    department: null,
  };
  assert.deepEqual(toAttendancePayloadRow(attendance), {
    employee_code: "E01",
    employee_name: null,
    work_date: "2026-08-03",
    check_in: "08:00:00",
    check_out: null,
    department: null,
    shift: null,
    late_minutes: null,
    early_minutes: null,
  });

  assert.deepEqual(
    toAttendancePayloadRow({ ...attendance, shift: "V", lateMinutes: 3, earlyMinutes: 12 }),
    {
      employee_code: "E01",
      employee_name: null,
      work_date: "2026-08-03",
      check_in: "08:00:00",
      check_out: null,
      department: null,
      shift: "V",
      late_minutes: 3,
      early_minutes: 12,
    },
  );

  assert.deepEqual(
    toAdjustmentInsertRow("period-1", {
      employeeCode: "E01",
      field: "exclude_overtime",
      value: null,
      reason: "Chốt lương",
    }),
    {
      period_id: "period-1",
      employee_code: "E01",
      field: "exclude_overtime",
      new_value: null,
      reason: "Chốt lương",
    },
  );
});

test("toAdjustmentInsertRow keeps the previous value for the audit log", () => {
  assert.deepEqual(
    toAdjustmentInsertRow("period-1", {
      employeeCode: "E01",
      field: "work_days",
      value: 24.5,
      oldValue: 25,
      reason: "Điều chỉnh tay",
    }),
    {
      period_id: "period-1",
      employee_code: "E01",
      field: "work_days",
      old_value: 25,
      new_value: 24.5,
      reason: "Điều chỉnh tay",
    },
  );
});

function issueReviewRow(overrides: Partial<PayrollBnIssueReviewRow> = {}): PayrollBnIssueReviewRow {
  return {
    id: "review-1",
    period_id: "period-1",
    employee_code: "E01",
    work_date: "2026-09-03",
    issue_code: "missing_check_out",
    decision: "excluded",
    note: "chốt lương",
    actor: "12345678-90ab-cdef-1234-567890abcdef",
    created_at: "2026-09-03T03:04:05.000Z",
    ...overrides,
  };
}

test("mapIssueReviewRow maps the review and defaults a missing note", () => {
  assert.deepEqual(mapIssueReviewRow(issueReviewRow()), {
    employeeCode: "E01",
    workDate: "2026-09-03",
    issueCode: "missing_check_out",
    decision: "excluded",
    note: "chốt lương",
  });

  const accepted = mapIssueReviewRow(issueReviewRow({ decision: "accepted", note: null }));
  assert.equal(accepted.decision, "accepted");
  assert.equal(accepted.note, null);

  // An unknown decision is treated as an acceptance, never as an exclusion.
  assert.equal(mapIssueReviewRow(issueReviewRow({ decision: "other" })).decision, "accepted");
});

test("normalizeIssueCode rejects an unknown code", () => {
  assert.equal(normalizeIssueCode("holiday_attendance"), "holiday_attendance");
  assert.equal(normalizeIssueDecision("excluded"), "excluded");
  assert.equal(normalizeIssueDecision(null), "accepted");
  assert.throws(() => normalizeIssueCode("made_up"), /không hợp lệ/);
});

test("toIssueReviewUpsertRow builds the upsert payload", () => {
  assert.deepEqual(
    toIssueReviewUpsertRow("period-1", {
      employeeCode: "E01",
      workDate: "2026-09-03",
      issueCode: "missing_check_in",
      decision: "accepted",
    }),
    {
      period_id: "period-1",
      employee_code: "E01",
      work_date: "2026-09-03",
      issue_code: "missing_check_in",
      decision: "accepted",
      note: null,
    },
  );
});

// ---------------------------------------------------------------------------
// GPS attendance preview / import / schedule summary
// ---------------------------------------------------------------------------

test("normalizeImportSource defaults absent or unknown sources to machine", () => {
  assert.equal(normalizeImportSource("gps"), "gps");
  assert.equal(normalizeImportSource("machine"), "machine");
  assert.equal(normalizeImportSource(null), "machine");
  assert.equal(normalizeImportSource("other"), "machine");
});

test("mapGpsAttendancePreview maps rows, totals and skipped codes", () => {
  const preview = mapGpsAttendancePreview({
    period_id: "period-1",
    from: "2026-11-01",
    to: "2026-11-10",
    rows: [
      {
        employee_code: "E01",
        employee_name: "Nguyễn Văn A",
        department: "Bếp bánh",
        work_date: "2026-11-03",
        check_in: "08:10:00",
        check_out: "17:00:00",
        shift: null,
        late_minutes: 10,
        early_minutes: null,
        scheduled_shift_code: "SANG",
        scheduled_start: "08:00",
        has_override: false,
        already_in_period: true,
      },
    ],
    skipped_codes: ["OUT-1"],
    totals: {
      rows: 1,
      employees: 1,
      days_missing_out: 0,
      already_in_period: 1,
      to_insert: 0,
    },
  });

  assert.equal(preview.periodId, "period-1");
  assert.equal(preview.rows[0].employeeCode, "E01");
  assert.equal(preview.rows[0].date, "2026-11-03");
  assert.equal(preview.rows[0].checkIn, "08:10:00");
  assert.equal(preview.rows[0].lateMinutes, 10);
  assert.equal(preview.rows[0].scheduledShiftCode, "SANG");
  assert.equal(preview.rows[0].scheduledStart, "08:00");
  assert.equal(preview.rows[0].hasOverride, false);
  assert.equal(preview.rows[0].alreadyInPeriod, true);
  assert.deepEqual(preview.skippedCodes, ["OUT-1"]);
  assert.deepEqual(preview.totals, {
    rows: 1,
    employees: 1,
    daysMissingOut: 0,
    alreadyInPeriod: 1,
    toInsert: 0,
  });
});

test("mapGpsAttendancePreview tolerates missing fields", () => {
  const preview = mapGpsAttendancePreview(null);
  assert.equal(preview.periodId, "");
  assert.deepEqual(preview.rows, []);
  assert.deepEqual(preview.skippedCodes, []);
  assert.deepEqual(preview.totals, {
    rows: 0,
    employees: 0,
    daysMissingOut: 0,
    alreadyInPeriod: 0,
    toInsert: 0,
  });

  const row = mapGpsAttendancePreview({ rows: [{}] }).rows[0];
  assert.equal(row.employeeCode, "");
  assert.equal(row.date, "");
  assert.equal(row.checkIn, null);
  assert.equal(row.lateMinutes, null);
  assert.equal(row.hasOverride, false);
});

test("mapGpsAttendanceImportResult maps the import payload", () => {
  const result = mapGpsAttendanceImportResult({
    import_id: "import-1",
    inserted_rows: 5,
    skipped_existing: 1,
    already_imported: false,
    skipped_codes: ["OUT-1"],
  });
  assert.deepEqual(result, {
    importId: "import-1",
    insertedRows: 5,
    skippedExisting: 1,
    alreadyImported: false,
    skippedCodes: ["OUT-1"],
  });

  const empty = mapGpsAttendanceImportResult({});
  assert.equal(empty.importId, null);
  assert.equal(empty.insertedRows, 0);
  assert.equal(empty.skippedExisting, 0);
  assert.equal(empty.alreadyImported, false);
});

test("mapPeriodScheduleSummary maps counts, details and totals", () => {
  const summary = mapPeriodScheduleSummary({
    period_id: "period-1",
    date_from: "2026-11-01",
    date_to: "2026-11-30",
    covered_from: "2026-11-02",
    covered_to: "2026-11-15",
    employees: [
      {
        employee_code: "E01",
        employee_name: "Nguyễn Văn A",
        group_name: "Bếp bánh",
        scheduled_days: 3,
        off_days: 1,
        worked_days: 2,
        worked_scheduled: 2,
        no_show_days: 1,
        unscheduled_days: 0,
        late_days: 1,
        late_minutes_total: 10,
        missing_out_days: 1,
        approved_leaves: 1,
        approved_changes: 0,
        details: [
          {
            work_date: "2026-11-03",
            kind: "late",
            shift_start: "08:00",
            check_in: "08:10:00",
            check_out: "17:00:00",
            minutes_late: 10,
          },
          {
            work_date: "2026-11-04",
            kind: "missing_out",
            shift_start: "08:00",
            check_in: "08:00:00",
            check_out: null,
            minutes_late: null,
          },
        ],
      },
    ],
    totals: {
      employees: 1,
      scheduled_days: 3,
      off_days: 1,
      worked_days: 2,
      worked_scheduled: 2,
      no_show_days: 1,
      unscheduled_days: 0,
      late_days: 1,
      late_minutes_total: 10,
      missing_out_days: 1,
      approved_leaves: 1,
      approved_changes: 0,
    },
  });

  assert.equal(summary.periodId, "period-1");
  assert.equal(summary.coveredFrom, "2026-11-02");
  assert.equal(summary.coveredTo, "2026-11-15");
  assert.equal(summary.employees[0].employeeCode, "E01");
  assert.equal(summary.employees[0].groupName, "Bếp bánh");
  assert.equal(summary.employees[0].lateMinutesTotal, 10);
  assert.equal(summary.employees[0].approvedLeaves, 1);
  assert.equal(summary.employees[0].details[0].kind, "late");
  assert.equal(summary.employees[0].details[0].minutesLate, 10);
  assert.equal(summary.employees[0].details[1].checkOut, null);
  assert.equal(summary.totals.missingOutDays, 1);
});

test("mapPeriodScheduleSummary tolerates missing fields and unknown kinds", () => {
  const summary = mapPeriodScheduleSummary({ employees: [{}] });
  assert.equal(summary.periodId, "");
  assert.equal(summary.coveredFrom, null);
  assert.equal(summary.employees[0].scheduledDays, 0);
  assert.deepEqual(summary.employees[0].details, []);
  assert.equal(summary.totals.employees, 0);

  const detail = mapPeriodScheduleSummary({
    employees: [{ details: [{ kind: "other", work_date: "2026-11-03" }] }],
  }).employees[0].details[0];
  assert.equal(detail.kind, "no_show");
});

// ---------------------------------------------------------------------------
// Open-period / current-period RPC results
// ---------------------------------------------------------------------------

test("mapOpenPeriodResult maps the created period and the copied count", () => {
  const result = mapOpenPeriodResult({
    period_id: "period-11",
    period_code: "T11.2026",
    created: true,
    copied_employees: 12,
    source_period_code: "T10.2026",
  });

  assert.deepEqual(result, {
    periodId: "period-11",
    periodCode: "T11.2026",
    created: true,
    copiedEmployees: 12,
    sourcePeriodCode: "T10.2026",
  });
});

test("mapOpenPeriodResult tolerates missing fields", () => {
  assert.deepEqual(mapOpenPeriodResult(null), {
    periodId: "",
    periodCode: "",
    created: false,
    copiedEmployees: 0,
    sourcePeriodCode: null,
  });
  assert.deepEqual(mapOpenPeriodResult({ period_id: "p", created: false }), {
    periodId: "p",
    periodCode: "",
    created: false,
    copiedEmployees: 0,
    sourcePeriodCode: null,
  });
});

test("mapCurrentPeriod maps the month, period and latest code", () => {
  const current = mapCurrentPeriod({
    month: "2026-11-01",
    period: {
      id: "period-11",
      period_code: "T11.2026",
      period_name: "Kỳ lương tháng 11/2026 — Bếp BN",
      date_from: "2026-11-01",
      date_to: "2026-11-30",
      status: "draft",
      employees: 12,
    },
    latest_period_code: "T11.2026",
  });

  assert.deepEqual(current, {
    month: "2026-11-01",
    period: {
      id: "period-11",
      code: "T11.2026",
      name: "Kỳ lương tháng 11/2026 — Bếp BN",
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
      status: "draft",
      employees: 12,
    },
    latestPeriodCode: "T11.2026",
  });
});

test("mapCurrentPeriod tolerates a missing period and missing fields", () => {
  assert.deepEqual(mapCurrentPeriod({ month: "2026-11-01", period: null }), {
    month: "2026-11-01",
    period: null,
    latestPeriodCode: null,
  });

  const empty = mapCurrentPeriod(null);
  assert.equal(empty.month, "");
  assert.equal(empty.period, null);
  assert.equal(empty.latestPeriodCode, null);
});

test("mapCurrentPeriod reads an employees array as its count", () => {
  const current = mapCurrentPeriod({
    month: "2026-11-01",
    period: { id: "period-11", employees: [{ code: "E01" }, { code: "E02" }] },
  });
  assert.equal(current.period?.employees, 2);
});


test("delivery group, employment type and delivery_unit_base map both ways", () => {
  assert.equal(normalizeGroup("Giao hàng"), "Giao hàng");
  assert.equal(normalizeEmploymentType("delivery"), "delivery");
  assert.equal(normalizeEmploymentType("official"), "official");
  assert.equal(normalizeEmploymentType("part_time"), "part_time");

  const employee = mapEmployeeRow(
    employeeRow({
      group_name: "Giao hàng",
      employment_type: "delivery",
      delivery_unit_base: "4000000.00",
      monthly_salary: "10000000.00",
    }),
    "2026-09-01",
  );
  assert.equal(employee.group, "Giao hàng");
  assert.equal(employee.employmentType, "delivery");
  assert.equal(employee.deliveryUnitBase, 4_000_000);

  const upsert = toEmployeeUpsertRow("period-1", employee);
  assert.equal(upsert.group_name, "Giao hàng");
  assert.equal(upsert.employment_type, "delivery");
  assert.equal(upsert.delivery_unit_base, 4_000_000);

  const cleared = toEmployeeUpsertRow(
    "period-1",
    mapEmployeeRow(employeeRow({ delivery_unit_base: null }), "2026-09-01"),
  );
  assert.equal(cleared.delivery_unit_base, null);

  const omitted = toEmployeeUpsertRow("period-1", {
    code: "DUYEN",
    name: "Duyên",
    group: "Giao hàng",
    employmentType: "delivery",
    monthlySalary: 2_000_000,
  });
  assert.equal("delivery_unit_base" in omitted, false);
  assert.equal(toEmployeeUpsertRow("period-1", employee).delivery_unit_base, 4_000_000);
});

test("normalizeGroup accepts Bếp Tân Tạo and the upsert keeps the name", () => {
  assert.equal(normalizeGroup("Bếp Tân Tạo"), "Bếp Tân Tạo");

  const employee = mapEmployeeRow(employeeRow({ group_name: "Bếp Tân Tạo" }), "2026-12-01");
  assert.equal(employee.group, "Bếp Tân Tạo");

  const upsert = toEmployeeUpsertRow("period-1", employee);
  assert.equal(upsert.group_name, "Bếp Tân Tạo");
});

test("normalizeGroup accepts Bán hàng and the upsert keeps the name", () => {
  assert.equal(normalizeGroup("Bán hàng"), "Bán hàng");

  const employee = mapEmployeeRow(employeeRow({ group_name: "Bán hàng" }), "2026-12-01");
  assert.equal(employee.group, "Bán hàng");

  const upsert = toEmployeeUpsertRow("period-1", employee);
  assert.equal(upsert.group_name, "Bán hàng");
});

test("toTimeValue normalises GPS times with fractional seconds to HH:MM:SS", async () => {
  const { toTimeValue } = await import("./db-mapping.ts");
  assert.equal(toTimeValue("05:44:46.916333"), "05:44:46");
  assert.equal(toTimeValue("16:37:27"), "16:37:27");
  assert.equal(toTimeValue("08:00"), "08:00");
  assert.equal(toTimeValue(" "), null);
  assert.equal(toTimeValue(null), null);
  assert.equal(toTimeValue("not a time"), "not a time");
});
