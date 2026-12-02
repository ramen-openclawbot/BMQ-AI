import assert from "node:assert/strict";
import test from "node:test";

import { computePayroll } from "./engine.ts";
import { rational, RATIONAL_ZERO } from "./money.ts";
import { resolveRulesConfig } from "./rules-config.ts";
import type {
  AttendanceRow,
  PayrollEmployee,
  PayrollPeriod,
} from "./types.ts";

const SALARY = 12_480_000;
const STANDARD_DAYS = 26;

function period(partial: Partial<PayrollPeriod> = {}): PayrollPeriod {
  return {
    code: "T12-LATE",
    name: "T12 late",
    dateFrom: "2026-12-01",
    dateTo: "2026-12-31",
    standardDaysByGroup: { "Bếp bánh": STANDARD_DAYS },
    defaultStandardDays: STANDARD_DAYS,
    holidays: [],
    rules: resolveRulesConfig(),
    status: "draft",
    ...partial,
  };
}

function official(partial: Partial<PayrollEmployee> = {}): PayrollEmployee {
  return {
    code: "E1",
    name: "Nhân viên chính thức",
    group: "Bếp bánh",
    employmentType: "official",
    monthlySalary: SALARY,
    ...partial,
  };
}

function partTime(partial: Partial<PayrollEmployee> = {}): PayrollEmployee {
  return {
    code: "E2",
    name: "Nhân viên part-time",
    group: "Bếp bánh",
    employmentType: "part_time",
    hourlyRate: 50_000,
    ...partial,
  };
}

function row(
  date: string,
  lateMinutes: number | null,
  employeeCode = "E1",
): AttendanceRow {
  return {
    employeeCode,
    employeeName: employeeCode,
    date,
    checkIn: "08:00:00",
    checkOut: "17:00:00",
    department: "Bếp bánh",
    lateMinutes,
  };
}

test("29 late minutes in December deduct salary × minutes / (days × hours × 60)", () => {
  const result = computePayroll({
    period: period(),
    employees: [official()],
    rows: [row("2026-12-15", 29)],
  });
  const line = result.employees[0];

  assert.equal(line.lateMinutesDeducted, 29);
  // 12.480.000 × 29 / (26 × 8 × 60) = 29.000 exactly.
  assert.deepEqual(line.lateDeduction, rational(29_000));
  assert.ok(line.flags.includes("late_deduction"));
  // One attended day = 480.000; gross is reduced by the deduction.
  assert.deepEqual(line.dayPay, rational(480_000));
  assert.deepEqual(line.grossPay, rational(451_000));
  assert.equal(Number(line.netPayRounded), 451_000);
});

test("the same late rows dated November never deduct", () => {
  const result = computePayroll({
    period: period({
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
    }),
    employees: [official()],
    rows: [row("2026-11-15", 29)],
  });
  const line = result.employees[0];

  assert.equal(line.lateMinutesDeducted, 0);
  assert.deepEqual(line.lateDeduction, RATIONAL_ZERO);
  assert.equal(line.flags.includes("late_deduction"), false);
  assert.deepEqual(line.grossPay, rational(480_000));
});

test("part-time pay is unchanged by late minutes", () => {
  const result = computePayroll({
    period: period(),
    employees: [partTime()],
    rows: [row("2026-12-15", 29, "E2")],
  });
  const line = result.employees[0];

  assert.equal(line.lateMinutesDeducted, 0);
  assert.deepEqual(line.lateDeduction, RATIONAL_ZERO);
  assert.deepEqual(line.partTimeHours, rational(8));
  assert.deepEqual(line.partTimePay, rational(400_000));
  assert.deepEqual(line.grossPay, rational(400_000));
});

test("a null lateMinutes contributes zero", () => {
  const result = computePayroll({
    period: period(),
    employees: [official()],
    rows: [row("2026-12-15", null)],
  });
  const line = result.employees[0];

  assert.equal(line.lateMinutesDeducted, 0);
  assert.deepEqual(line.lateDeduction, RATIONAL_ZERO);
  assert.deepEqual(line.grossPay, rational(480_000));
});

test("a disabled late-deduction rule deducts nothing", () => {
  const result = computePayroll({
    period: period({
      rules: resolveRulesConfig({
        lateDeduction: {
          enabled: false,
          effectiveFrom: "2026-12-01",
          hoursPerDay: 8,
        },
      }),
    }),
    employees: [official()],
    rows: [row("2026-12-15", 29)],
  });
  const line = result.employees[0];

  assert.equal(line.lateMinutesDeducted, 0);
  assert.deepEqual(line.lateDeduction, RATIONAL_ZERO);
  assert.equal(line.flags.includes("late_deduction"), false);
  assert.deepEqual(line.grossPay, rational(480_000));
});

test("two rows for one date count the late minutes once, not twice", () => {
  const result = computePayroll({
    period: period(),
    employees: [official()],
    rows: [
      row("2026-12-03", 15),
      row("2026-12-03", 15),
    ],
  });
  const line = result.employees[0];

  assert.equal(line.lateMinutesDeducted, 15);
  assert.deepEqual(line.lateDeduction, rational(15_000));
  assert.deepEqual(line.grossPay, rational(465_000));
});

test("the late deduction is capped so gross and net never go negative", () => {
  const result = computePayroll({
    period: period(),
    employees: [official()],
    // One day earns 480.000; 600 minutes would deduct 600.000 without a cap.
    rows: [row("2026-12-15", 600)],
  });
  const line = result.employees[0];

  assert.equal(line.lateMinutesDeducted, 600);
  assert.deepEqual(line.lateDeduction, rational(480_000));
  assert.deepEqual(line.grossPay, RATIONAL_ZERO);
  assert.equal(Number(line.netPayRounded), 0);
  assert.ok(line.flags.includes("late_deduction_capped"));
});

test("undefined stored late-rule fields fall back to the safe defaults", () => {
  const partial = {
    lateDeduction: {
      enabled: true,
      effectiveFrom: undefined,
      hoursPerDay: undefined,
    },
  } as unknown as Parameters<typeof resolveRulesConfig>[0];
  const rules = resolveRulesConfig(partial);

  assert.equal(rules.lateDeduction.effectiveFrom, "2026-12-01");
  assert.equal(rules.lateDeduction.hoursPerDay, 8);

  const emptyDate = resolveRulesConfig({
    lateDeduction: { enabled: true, effectiveFrom: "", hoursPerDay: 8 },
  });
  assert.equal(emptyDate.lateDeduction.effectiveFrom, "2026-12-01");
});

test("late minutes on a paid holiday never deduct", () => {
  const result = computePayroll({
    period: period({ holidays: ["2026-12-15"] }),
    employees: [official()],
    rows: [row("2026-12-15", 29)],
  });
  const line = result.employees[0];

  assert.equal(line.lateMinutesDeducted, 0);
  assert.deepEqual(line.lateDeduction, RATIONAL_ZERO);
});

test("late minutes on a zero-credit short-shift day never deduct", () => {
  const result = computePayroll({
    period: period(),
    employees: [official()],
    rows: [{
      ...row("2026-12-15", 29),
      checkIn: "08:00:00",
      checkOut: "11:00:00",
    }],
  });
  const line = result.employees[0];

  assert.equal(line.lateMinutesDeducted, 0);
  assert.deepEqual(line.lateDeduction, RATIONAL_ZERO);
  assert.deepEqual(line.actualWorkDays, RATIONAL_ZERO);
});
