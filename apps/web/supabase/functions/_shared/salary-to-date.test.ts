// Deno tests for the provisional salary-to-date builder.
//
// Self-contained assertions keep this runnable with only the Deno binary (no
// @types/node / remote import), matching delivery-transfer.test.ts.

import {
  buildDeliveryUnitsByDay,
  buildGpsAttendanceRows,
  buildSalaryToDate,
  mergeAttendanceRows,
} from "./salary-to-date.ts";
import { computePayroll } from "../../../src/lib/payroll-bn/engine.ts";
import {
  mapAttendanceRow,
  mapEmployeeRow,
  mapPeriodRow,
  type PayrollBnAdjustmentRow,
  type PayrollBnAttendanceRow,
  type PayrollBnEmployeeRow,
  type PayrollBnPeriodRow,
} from "../../../src/lib/payroll-bn/db-mapping.ts";

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null) return false;
  if (typeof left !== typeof right) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => deepEqual(value, right[index]));
  }
  if (typeof left === "object" && typeof right === "object") {
    const leftKeys = Object.keys(left as Record<string, unknown>).sort();
    const rightKeys = Object.keys(right as Record<string, unknown>).sort();
    if (leftKeys.length !== rightKeys.length) return false;
    if (leftKeys.some((key, index) => key !== rightKeys[index])) return false;
    return leftKeys.every((key) =>
      deepEqual(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
      )
    );
  }
  return false;
}

function assertEquals(actual: unknown, expected: unknown, label = "value"): void {
  if (!deepEqual(actual, expected)) {
    throw new Error(
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertEqual(actual: unknown, expected: unknown, label = "value"): void {
  if (!Object.is(actual, expected)) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

const PERIOD: PayrollBnPeriodRow = {
  id: "period-t12",
  period_code: "T12-2026",
  period_name: "Kỳ lương tháng 12/2026",
  date_from: "2026-12-01",
  date_to: "2026-12-31",
  default_standard_days: 26,
  standard_days_by_group: { "Bếp bánh": 26, "Văn phòng": 22 },
  holidays: [],
  rules_config: {},
  status: "draft",
};

const AS_OF = "2026-12-06";

function employee(
  code: string,
  overrides: Partial<PayrollBnEmployeeRow> = {},
): PayrollBnEmployeeRow {
  return {
    period_id: PERIOD.id,
    employee_code: code,
    employee_name: `Nhân viên ${code}`,
    group_name: "Bếp bánh",
    employment_type: "official",
    monthly_salary: 8_000_000,
    ...overrides,
  };
}

function row(
  date: string,
  code = "E1",
  checkIn: string | null = "08:00:00",
  checkOut: string | null = "17:00:00",
  lateMinutes: number | null = null,
): PayrollBnAttendanceRow {
  return {
    period_id: PERIOD.id,
    employee_code: code,
    employee_name: `Nhân viên ${code}`,
    work_date: date,
    check_in: checkIn,
    check_out: checkOut,
    department: "Bếp bánh",
    shift: "HC",
    late_minutes: lateMinutes,
    early_minutes: null,
  };
}

function adjustment(
  code: string,
  field: string,
  value: number | string | null,
  createdAt: string,
): PayrollBnAdjustmentRow {
  return {
    period_id: PERIOD.id,
    employee_code: code,
    field,
    new_value: value,
    reason: "test",
    created_at: createdAt,
  };
}

function gpsEvent(
  code: string,
  date: string,
  kind: "in" | "out",
  serverReceivedAt: string,
) {
  return {
    employee_code: code,
    work_date: date,
    event_kind: kind,
    decision: "accepted",
    server_received_at: serverReceivedAt,
  };
}

/** Five accepted in/out pairs, 08:00→17:00 Vietnam time by default. */
function gpsFiveDayEvents(code: string, checkOutUtc = "10:00:00") {
  const events = [];
  for (let day = 1; day <= 5; day += 1) {
    const date = `2026-12-0${day}`;
    events.push(gpsEvent(code, date, "in", `${date}T01:00:00.000Z`));
    events.push(gpsEvent(code, date, "out", `${date}T${checkOutUtc}.000Z`));
  }
  return events;
}

const FIVE_DAYS = [
  row("2026-12-01"),
  row("2026-12-02"),
  row("2026-12-03"),
  row("2026-12-04"),
  row("2026-12-05"),
];

function engineAmount(
  employeeRow: PayrollBnEmployeeRow,
  attendanceRows: PayrollBnAttendanceRow[],
  deliveryUnits = 0,
): number {
  const result = computePayroll({
    period: mapPeriodRow(PERIOD),
    employees: [mapEmployeeRow(employeeRow, PERIOD.date_from)],
    rows: attendanceRows.map(mapAttendanceRow),
    deliveryUnits: { [employeeRow.employee_code]: deliveryUnits },
  });
  return Number(result.employees[0].netPayRounded);
}

Deno.test("official: 5 work days of 26 at 8.000.000 matches the engine", () => {
  const employeeRow = employee("E1");
  const result = buildSalaryToDate({
    employeeCode: "E1",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    attendanceRows: FIVE_DAYS,
  });

  assertEqual(result.kind, "official");
  assertEqual(result.amount_vnd, 1_538_000);
  assertEqual(result.amount_vnd, engineAmount(employeeRow, FIVE_DAYS));
  assertEquals(result.breakdown, {
    work_days: 5,
    standard_days: 26,
    monthly_salary: 8_000_000,
  });
  assertEqual(result.employee.code, "E1");
  assertEqual(result.employee.employment_type, "official");
  assertEqual(result.as_of, AS_OF);
  assertEqual(result.reason, null);
});

Deno.test("part-time: 22,5 hours × 50.000 is the engine part-time pay", () => {
  const employeeRow = employee("E2", {
    group_name: "Bếp bánh",
    employment_type: "part_time",
    monthly_salary: null,
    hourly_rate: 50_000,
  });
  const rows = [
    row("2026-12-01", "E2", "08:00:00", "15:30:00"),
    row("2026-12-02", "E2", "08:00:00", "15:30:00"),
    row("2026-12-03", "E2", "08:00:00", "15:30:00"),
  ];
  const result = buildSalaryToDate({
    employeeCode: "E2",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    attendanceRows: rows,
  });

  assertEqual(result.kind, "part_time");
  assertEqual(result.amount_vnd, 1_125_000);
  assertEqual(result.amount_vnd, engineAmount(employeeRow, rows));
  assertEquals(result.breakdown, { hours: 22.5, hourly_rate: 50_000 });
});

Deno.test("delivery units: day units are summed, clipped and match the engine", () => {
  const employeeRow = employee("E3", {
    group_name: "Giao hàng",
    employment_type: "delivery",
    monthly_salary: 0,
    delivery_unit_base: 40_000,
  });
  const result = buildSalaryToDate({
    employeeCode: "E3",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    deliveryUnitsByDay: [
      { employee_code: "E3", delivery_date: "2026-12-02", units: 2 },
      { employee_code: "E3", delivery_date: "2026-12-05", units: 1.5 },
      { employee_code: "E3", delivery_date: "2026-12-06", units: 1.25 },
      // After as_of and another employee: both must be ignored.
      { employee_code: "E3", delivery_date: "2026-12-12", units: 50 },
      { employee_code: "E9", delivery_date: "2026-12-06", units: 99 },
    ],
  });

  assertEqual(result.kind, "delivery_units");
  assertEqual(result.amount_vnd, 6_000);
  assertEqual(result.amount_vnd, engineAmount(employeeRow, [], 4.75));
  assertEqual(result.breakdown.units, 4.75);
  assertEqual(result.breakdown.unit_rate, 40_000);
  assertEqual(result.breakdown.today_units, 1.25);
  assertEqual(result.breakdown.days_in_month, 31);
  assertEqual(result.breakdown.monthly_salary, 0);
});

Deno.test("delivery aggregation follows delivery_units_by_day date source and base rules", () => {
  const rows = buildDeliveryUnitsByDay(
    "E3",
    [
      { delivery_date: "2026-12-02", units: 2 },
      { delivery_date: "2026-12-02", units: 0.5 },
      { delivery_date: "2026-12-06", units: 2 },
    ],
    [{ effective_from: "2026-12-05", base_units_per_day: 1 }],
    // A history exists, so a day before its effective date uses the 0,5
    // historical fallback, not this current setting.
    0.75,
  );

  assertEquals(rows, [
    { employee_code: "E3", delivery_date: "2026-12-02", units: 3 },
    { employee_code: "E3", delivery_date: "2026-12-06", units: 3 },
  ]);
  // No completed task on 2026-12-03 means no row for that date, exactly like
  // the RPC's `where t.status = 'completed' ... group by t.delivery_date`.
  assertEqual(rows.length, 2);
});

Deno.test("delivery aggregation uses the active current base when there is no history", () => {
  assertEquals(
    buildDeliveryUnitsByDay(
      "E3",
      [{ delivery_date: "2026-12-02", units: 0 }],
      [],
      0.25,
    ),
    [{ employee_code: "E3", delivery_date: "2026-12-02", units: 0.25 }],
  );
  assertEquals(
    buildDeliveryUnitsByDay("E3", [{ delivery_date: "2026-12-02", units: 0 }], [], null),
    [{ employee_code: "E3", delivery_date: "2026-12-02", units: 0.5 }],
  );
});

Deno.test("an explicit zero history base stays zero", () => {
  // A cleared base is a real 0 in delivery_driver_setting_history (the column
  // is NOT NULL); the RPC's coalesce keeps 0 and only NULL falls back to 0,5.
  assertEquals(
    buildDeliveryUnitsByDay(
      "E3",
      [{ delivery_date: "2026-12-05", units: 0 }],
      [{ effective_from: "2026-12-01", base_units_per_day: 0 }],
      0.75,
    ),
    [{ employee_code: "E3", delivery_date: "2026-12-05", units: 0 }],
  );
});

Deno.test("fixed monthly: 13.400.000 × 6/31 rounds like the engine", () => {
  const employeeRow = employee("E4", {
    group_name: "Giao hàng",
    employment_type: "delivery",
    monthly_salary: 13_400_000,
    delivery_unit_base: null,
  });
  const result = buildSalaryToDate({
    employeeCode: "E4",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    attendanceRows: FIVE_DAYS.map((item) => row(item.work_date, "E4")),
  });

  assertEqual(result.kind, "fixed_monthly");
  // 13.400.000 × 6 / 31 = 2.593.548,39 → 2.594.000 (nearest 1.000, half up).
  assertEqual(result.amount_vnd, 2_594_000);
  assertEquals(result.breakdown, {
    monthly_salary: 13_400_000,
    elapsed_days: 6,
    days_in_month: 31,
  });
});

Deno.test("fixed monthly keeps the engine extras, allowance and mission reward", () => {
  const employeeRow = employee("E7", {
    group_name: "Giao hàng",
    employment_type: "delivery",
    monthly_salary: 13_400_000,
    delivery_unit_base: null,
    allowance: 50_000,
  });
  const result = buildSalaryToDate({
    employeeCode: "E7",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    deliveryExtras: 100_000,
    missionBonus: 500_000,
  });

  assertEqual(result.kind, "fixed_monthly");
  // 13.400.000 × 6 / 31 + 100.000 + 50.000 + 500.000 = 3.243.548,39 → 3.244.000.
  assertEqual(result.amount_vnd, 3_244_000);
  assertEquals(result.breakdown, {
    monthly_salary: 13_400_000,
    elapsed_days: 6,
    days_in_month: 31,
    mission_bonus_vnd: 500_000,
  });
});

Deno.test("fixed monthly honours a net-pay override created before as_of", () => {
  const employeeRow = employee("E8", {
    group_name: "Giao hàng",
    employment_type: "delivery",
    monthly_salary: 13_400_000,
    delivery_unit_base: null,
  });
  const result = buildSalaryToDate({
    employeeCode: "E8",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    adjustments: [adjustment("E8", "net_pay", 4_000_000, "2026-12-05T10:00:00.000Z")],
  });

  assertEqual(result.kind, "fixed_monthly");
  // 4.000.000 × 6 / 31 = 774.193,5 → 774.000
  assertEqual(result.amount_vnd, 774_000);
});

Deno.test("fixed monthly pays nothing for terminated or not-in-period drivers", () => {
  const base = {
    group_name: "Giao hàng",
    employment_type: "delivery",
    monthly_salary: 9_000_000,
    delivery_unit_base: null,
  };
  const terminated = buildSalaryToDate({
    employeeCode: "T1",
    asOf: AS_OF,
    period: PERIOD,
    employee: employee("T1", { ...base, end_date: "2026-11-30" }),
  });
  const notInPeriod = buildSalaryToDate({
    employeeCode: "T2",
    asOf: AS_OF,
    period: PERIOD,
    employee: employee("T2", { ...base, start_date: "2027-01-01" }),
  });

  assertEqual(terminated.kind, "fixed_monthly");
  assertEqual(terminated.amount_vnd, 0);
  assertEqual(notInPeriod.kind, "fixed_monthly");
  assertEqual(notInPeriod.amount_vnd, 0);
});

Deno.test("fixed monthly override prorates over the period, not employed days", () => {
  const employeeRow = employee("T3", {
    group_name: "Giao hàng",
    employment_type: "delivery",
    monthly_salary: 9_000_000,
    delivery_unit_base: null,
    start_date: "2026-12-16",
  });
  const result = buildSalaryToDate({
    employeeCode: "T3",
    asOf: "2026-12-20",
    period: PERIOD,
    employee: employeeRow,
    adjustments: [adjustment("T3", "net_pay", 9_000_000, "2026-12-19T10:00:00.000Z")],
  });

  // Period elapsed 20/31, not employed 5/31: 9.000.000 × 20/31 = 5.806.451,61.
  assertEqual(result.amount_vnd, 5_806_000);
});

Deno.test("official and part-time net-pay overrides prorate over the period", () => {
  const officialRow = employee("T4");
  const official = buildSalaryToDate({
    employeeCode: "T4",
    asOf: AS_OF,
    period: PERIOD,
    employee: officialRow,
    attendanceRows: FIVE_DAYS.map((item) => row(item.work_date, "T4")),
    adjustments: [adjustment("T4", "net_pay", 12_000_000, "2026-12-05T10:00:00.000Z")],
  });
  const partTimeRow = employee("T5", {
    employment_type: "part_time",
    monthly_salary: null,
    hourly_rate: 50_000,
  });
  const partTime = buildSalaryToDate({
    employeeCode: "T5",
    asOf: AS_OF,
    period: PERIOD,
    employee: partTimeRow,
    attendanceRows: FIVE_DAYS.map((item) => row(item.work_date, "T5")),
    adjustments: [adjustment("T5", "net_pay", 12_000_000, "2026-12-05T10:00:00.000Z")],
  });

  // 12.000.000 × 6/31 = 2.322.580,65 → 2.323.000.
  assertEqual(official.amount_vnd, 2_323_000);
  assertEqual(partTime.amount_vnd, 2_323_000);
});

Deno.test("adjustments created after as_of are ignored, earlier ones apply", () => {
  const employeeRow = employee("E9");
  const beforeAsOf = buildSalaryToDate({
    employeeCode: "E9",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    attendanceRows: FIVE_DAYS.map((item) => row(item.work_date, "E9")),
    adjustments: [adjustment("E9", "work_days", 6, "2026-12-05T10:00:00.000Z")],
  });
  const afterAsOf = buildSalaryToDate({
    employeeCode: "E9",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    attendanceRows: FIVE_DAYS.map((item) => row(item.work_date, "E9")),
    adjustments: [adjustment("E9", "work_days", 10, "2026-12-10T10:00:00.000Z")],
  });

  assertEqual(beforeAsOf.breakdown.work_days, 6);
  assertEqual(beforeAsOf.amount_vnd, 1_846_000);
  assertEqual(afterAsOf.breakdown.work_days, 5);
  assertEqual(afterAsOf.amount_vnd, 1_538_000);
});

Deno.test("attendance and delivery rows after as_of never count", () => {
  const employeeRow = employee("E1");
  const withFuture = [
    ...FIVE_DAYS,
    row("2026-12-07"),
    row("2026-12-20"),
  ];
  const result = buildSalaryToDate({
    employeeCode: "E1",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    attendanceRows: withFuture,
  });

  assertEqual(result.breakdown.work_days, 5);
  assertEqual(result.amount_vnd, 1_538_000);
  assertEqual(result.amount_vnd, engineAmount(employeeRow, FIVE_DAYS));
});

Deno.test("late minutes from the published shift deduct when present", () => {
  const employeeRow = employee("E5", { monthly_salary: 12_480_000 });
  const result = buildSalaryToDate({
    employeeCode: "E5",
    asOf: "2026-12-20",
    period: PERIOD,
    employee: employeeRow,
    attendanceRows: [row("2026-12-15", "E5", "08:00:00", "17:00:00", 29)],
  });

  assertEqual(result.amount_vnd, 451_000);
  assertEqual(result.amount_vnd, engineAmount(employeeRow, [
    row("2026-12-15", "E5", "08:00:00", "17:00:00", 29),
  ]));
  assertEqual(result.breakdown.late_minutes, 29);
  assertEqual(result.breakdown.late_deduction_vnd, 29_000);
});

Deno.test("GPS events produce the expected official work days and salary", () => {
  const employeeRow = employee("G1");
  const gpsRows = buildGpsAttendanceRows({
    periodId: PERIOD.id,
    employeeCode: "G1",
    employeeName: "Nhân viên G1",
    department: "Bếp bánh",
    from: "2026-12-01",
    to: AS_OF,
    events: gpsFiveDayEvents("G1"),
  });

  assertEqual(gpsRows.length, 5);
  assertEqual(gpsRows[0].check_in, "08:00:00");
  assertEqual(gpsRows[0].check_out, "17:00:00");

  const result = buildSalaryToDate({
    employeeCode: "G1",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    attendanceRows: gpsRows,
  });
  assertEqual(result.breakdown.work_days, 5);
  assertEqual(result.amount_vnd, 1_538_000);
});

Deno.test("GPS events produce the expected part-time hours", () => {
  const employeeRow = employee("G2", {
    employment_type: "part_time",
    monthly_salary: null,
    hourly_rate: 50_000,
  });
  const gpsRows = buildGpsAttendanceRows({
    periodId: PERIOD.id,
    employeeCode: "G2",
    employeeName: "Nhân viên G2",
    department: "Bếp bánh",
    from: "2026-12-01",
    to: AS_OF,
    // 15:30 Vietnam = 08:30 UTC → 7,5 giờ mỗi ngày × 5 ngày.
    events: gpsFiveDayEvents("G2", "08:30:00"),
  });

  const result = buildSalaryToDate({
    employeeCode: "G2",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    attendanceRows: gpsRows,
  });
  assertEqual(result.breakdown.hours, 37.5);
  assertEqual(result.amount_vnd, 1_875_000);
});

Deno.test("GPS late minutes use the published shift start and grace", () => {
  const base = {
    periodId: PERIOD.id,
    employeeCode: "G3",
    employeeName: "Nhân viên G3",
    department: "Bếp bánh",
    from: "2026-12-01",
    to: AS_OF,
    events: [
      gpsEvent("G3", "2026-12-01", "in", "2026-12-01T01:20:00.000Z"),
      gpsEvent("G3", "2026-12-01", "out", "2026-12-01T10:00:00.000Z"),
    ],
    scheduledShifts: [{ work_date: "2026-12-01", start_time: "08:00:00" }],
  };

  const late = buildGpsAttendanceRows({ ...base, lateGraceMinutes: 10 });
  const withinGrace = buildGpsAttendanceRows({ ...base, lateGraceMinutes: 30 });

  // 08:20 Vietnam is 20 minutes after the 08:00 published shift start.
  assertEqual(late[0].late_minutes, 20);
  assertEqual(withinGrace[0].late_minutes, 0);
});

Deno.test("an imported attendance row wins over GPS for the same date", () => {
  const employeeRow = employee("G4");
  const gpsRows = buildGpsAttendanceRows({
    periodId: PERIOD.id,
    employeeCode: "G4",
    employeeName: "Nhân viên G4",
    department: "Bếp bánh",
    from: "2026-12-01",
    to: AS_OF,
    events: gpsFiveDayEvents("G4"),
  });
  const imported = [row("2026-12-03", "G4", "08:00:00", "12:00:00")];

  const merged = mergeAttendanceRows("G4", imported, gpsRows);
  assertEqual(merged.length, 5);
  const importedDay = merged.find((item) => item.work_date === "2026-12-03");
  assertEqual(importedDay?.check_out, "12:00:00");

  const result = buildSalaryToDate({
    employeeCode: "G4",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    attendanceRows: merged,
  });
  // Four full GPS days + the imported 4-hour day (½ công) = 4,5 công.
  assertEqual(result.breakdown.work_days, 4.5);
  assertEqual(result.amount_vnd, 1_385_000);
});

Deno.test("delivery_units prorates only the fixed monthly salary", () => {
  const employeeRow = employee("D1", {
    group_name: "Giao hàng",
    employment_type: "delivery",
    monthly_salary: 10_000_000,
    delivery_unit_base: 4_000_000,
  });
  const result = buildSalaryToDate({
    employeeCode: "D1",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    deliveryUnitsByDay: [
      { employee_code: "D1", delivery_date: "2026-12-02", units: 7 },
    ],
  });

  assertEqual(result.kind, "delivery_units");
  // 10.000.000 × 6/31 fixed + 7 × 4.000.000 / 31 units = 2.838.709,68 → 2.839.000.
  assertEqual(result.amount_vnd, 2_839_000);
  assertEqual(result.breakdown.monthly_salary, 10_000_000);
  assertEqual(result.breakdown.monthly_salary_to_date, 1_935_000);
  assertEqual(result.breakdown.units, 7);
  assertEqual(result.breakdown.unit_rate, 4_000_000);
  assertEqual(result.breakdown.elapsed_days, 6);
  assertEqual(result.breakdown.days_in_month, 31);
});

Deno.test("delivery_units prorates a net-pay override like a monthly figure", () => {
  const employeeRow = employee("D2", {
    group_name: "Giao hàng",
    employment_type: "delivery",
    monthly_salary: 10_000_000,
    delivery_unit_base: 4_000_000,
  });
  const result = buildSalaryToDate({
    employeeCode: "D2",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    adjustments: [adjustment("D2", "net_pay", 6_000_000, "2026-12-05T10:00:00.000Z")],
    deliveryUnitsByDay: [
      { employee_code: "D2", delivery_date: "2026-12-02", units: 7 },
    ],
  });

  // 6.000.000 × 6/31 = 1.161.290,32 → 1.161.000.
  assertEqual(result.amount_vnd, 1_161_000);
  assertEqual(result.breakdown.monthly_salary_to_date, 1_935_000);
});

Deno.test("delivery_units does not double-prorate a mid-month starter", () => {
  const employeeRow = employee("D3", {
    group_name: "Giao hàng",
    employment_type: "delivery",
    monthly_salary: 9_000_000,
    delivery_unit_base: 4_000_000,
    start_date: "2026-12-16",
  });
  const result = buildSalaryToDate({
    employeeCode: "D3",
    asOf: "2026-12-20",
    period: PERIOD,
    employee: employeeRow,
  });

  // 9.000.000 × 5/31 = 1.451.612,90 → 1.452.000. Multiplying the engine's
  // already-prorated fixedPay by 5/31 again would give only ~234.000.
  assertEqual(result.amount_vnd, 1_452_000);
  assertEqual(result.breakdown.monthly_salary_to_date, 1_452_000);
  assertEqual(result.breakdown.elapsed_days, 5);
});

Deno.test("a confirmed mission bonus is added by the engine and exposed", () => {
  const employeeRow = employee("E6");
  const expected = computePayroll({
    period: mapPeriodRow(PERIOD),
    employees: [{ ...mapEmployeeRow(employeeRow, PERIOD.date_from), missionBonus: 500_000 }],
    rows: FIVE_DAYS.map((item) => row(item.work_date, "E6")).map(mapAttendanceRow),
  });
  const result = buildSalaryToDate({
    employeeCode: "E6",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    attendanceRows: FIVE_DAYS.map((item) => row(item.work_date, "E6")),
    missionBonus: 500_000,
  });

  assertEqual(result.amount_vnd, Number(expected.employees[0].netPayRounded));
  assertEqual(result.amount_vnd, 2_038_000);
  assertEqual(result.breakdown.mission_bonus_vnd, 500_000);
});

Deno.test("another employee's attendance rows are ignored", () => {
  const employeeRow = employee("E1");
  const result = buildSalaryToDate({
    employeeCode: "E1",
    asOf: AS_OF,
    period: PERIOD,
    employee: employeeRow,
    attendanceRows: [
      ...FIVE_DAYS,
      row("2026-12-01", "E2"),
      row("2026-12-02", "E2"),
      row("2026-12-03", "E2", "08:00:00", "17:00:00", 55),
    ],
  });

  assertEqual(result.employee.code, "E1");
  assertEqual(result.breakdown.work_days, 5);
  assertEqual(result.amount_vnd, engineAmount(employeeRow, FIVE_DAYS));
});

Deno.test("an employee outside the period gets a null amount with a reason", () => {
  const result = buildSalaryToDate({
    employeeCode: "E404",
    asOf: AS_OF,
    period: PERIOD,
    employee: null,
  });

  assertEqual(result.amount_vnd, null);
  assertEqual(result.reason, "employee_not_in_period");
  assertEquals(result.breakdown, {});
  assertEqual(result.employee.code, "E404");
});

Deno.test("a catalogue row for another code is never used", () => {
  const result = buildSalaryToDate({
    employeeCode: "E1",
    asOf: AS_OF,
    period: PERIOD,
    employee: employee("E2"),
    attendanceRows: FIVE_DAYS,
  });

  assertEqual(result.amount_vnd, null);
  assertEqual(result.reason, "employee_not_in_period");
  assertEqual(result.employee.code, "E1");
});
