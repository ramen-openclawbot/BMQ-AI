// Provisional month-to-date salary for one signed-in payslip employee.
//
// Pure and dependency-free beyond the payroll engine: it maps the raw payroll
// rows the manager page already reads (db-mapping.ts) to the single employee,
// clips inputs to the as-of date (Asia/Ho_Chi_Minh "today") and lets the existing
// engine compute the amount. The official payroll rules are never reimplemented
// here. The only special case is a fixed-salary driver (employment_type
// delivery, delivery_unit_base null): the engine's fixed component is replaced
// by monthly_salary × elapsed days / days in month, while every other engine
// component (allowance, delivery extras, mission reward, net-pay adjustment)
// still comes from computePayroll.
//
// No logging and no raw rows leave this module: callers only receive the
// public response shape below.

import { computePayroll } from "../../../src/lib/payroll-bn/engine.ts";
import {
  addRational,
  divRational,
  mulRational,
  rational,
  rationalFromNumber,
  roundHalfUpToStep,
  roundVndToThousand,
  subRational,
  type Rational,
} from "../../../src/lib/payroll-bn/money.ts";
import {
  mapAdjustmentRow,
  mapAttendanceRow,
  mapEmployeeRow,
  mapPeriodRow,
  type PayrollBnAdjustmentRow,
  type PayrollBnAttendanceRow,
  type PayrollBnEmployeeRow,
  type PayrollBnPeriodRow,
} from "../../../src/lib/payroll-bn/db-mapping.ts";
import type { PayrollEmployee, PayrollPeriod } from "../../../src/lib/payroll-bn/types.ts";

export type SalaryToDateKind =
  | "official"
  | "part_time"
  | "delivery_units"
  | "fixed_monthly";

export interface SalaryToDateBreakdown {
  work_days?: number;
  standard_days?: number;
  monthly_salary?: number;
  /** Fixed monthly salary prorated to the elapsed days (delivery_units). */
  monthly_salary_to_date?: number;
  hours?: number;
  hourly_rate?: number;
  units?: number;
  unit_rate?: number;
  today_units?: number;
  elapsed_days?: number;
  days_in_month?: number;
  late_minutes?: number;
  late_deduction_vnd?: number;
  mission_bonus_vnd?: number;
}

export interface SalaryToDatePeriod {
  id: string;
  date_from: string;
  date_to: string;
  status: string;
}

export interface SalaryToDateEmployee {
  code: string;
  name: string;
  employment_type: string;
}

export interface SalaryToDateResult {
  period: SalaryToDatePeriod;
  as_of: string;
  employee: SalaryToDateEmployee;
  kind: SalaryToDateKind;
  amount_vnd: number | null;
  breakdown: SalaryToDateBreakdown;
  /** Set only when the employee has no catalogue row in the period. */
  reason: "employee_not_in_period" | null;
}

/** One delivery_units_by_day row (already includes the day's base units). */
export interface SalaryDeliveryUnitDay {
  employee_code: string;
  delivery_date: string;
  units: number;
}

/** One completed delivery_tasks row for the signed-in driver. */
export interface DeliveryTaskUnitInput {
  delivery_date: string;
  units: number;
}

/** One delivery_driver_setting_history row (effective-dated base units). */
export interface DeliverySettingHistoryInput {
  effective_from: string;
  base_units_per_day: number | null;
}

/** One payroll_bn_attendance_events row (GPS/app check-in evidence). */
export interface GpsAttendanceEventInput {
  employee_code: string;
  work_date: string;
  event_kind: string;
  decision: string;
  server_received_at: string;
}

/** Published registered shift start of one work date. */
export interface GpsScheduledShiftInput {
  work_date: string;
  start_time: string | null;
}

export interface GpsAttendanceConversionInput {
  periodId: string;
  employeeCode: string;
  employeeName: string;
  department: string | null;
  /** Inclusive Vietnam-local dates. */
  from: string;
  to: string;
  events: readonly GpsAttendanceEventInput[];
  scheduledShifts?: readonly GpsScheduledShiftInput[];
  lateGraceMinutes?: number | null;
}

function timeToSeconds(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = value.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] ?? "0");
  if (![hours, minutes, seconds].every((part) => Number.isFinite(part))) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

/** A timestamptz instant as Vietnam-local HH:MM:SS (Asia/Ho_Chi_Minh). */
function vietnamTimeFromMs(timestamp: number): string | null {
  if (!Number.isFinite(timestamp)) return null;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh",
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(timestamp));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const hours = get("hour");
  const minutes = get("minute");
  const seconds = get("second");
  if (!hours || !minutes || !seconds) return null;
  return `${hours}:${minutes}:${seconds}`;
}

/**
 * Port of public.payroll_bn_gps_attendance_rows for one employee.
 *
 * Match the SQL exactly:
 *   * only accepted events inside [from, to] create a day;
 *   * check-in = earliest accepted "in", check-out = latest accepted "out"
 *     strictly after that check-in (otherwise null);
 *   * late_minutes uses the published registered shift start and the
 *     late_grace_minutes setting, floored to whole minutes (0 when within
 *     grace, null when there is no published shift or no check-in);
 *   * department is the period roster group, shift/early_minutes stay null.
 *
 * payroll_bn_attendance_day_overrides is only an approval flag in the preview
 * and never changes the times; the import also writes the same event-derived
 * row, so it needs no separate branch here. A day with only an override and no
 * accepted event is not a worked day in the preview or the import.
 */
export function buildGpsAttendanceRows(
  input: GpsAttendanceConversionInput,
): PayrollBnAttendanceRow[] {
  const byDate = new Map<string, { ins: number[]; outs: number[] }>();
  for (const event of input.events) {
    if (event.employee_code !== input.employeeCode) continue;
    if (event.decision !== "accepted") continue;
    if (event.work_date < input.from || event.work_date > input.to) continue;
    const timestamp = Date.parse(event.server_received_at);
    if (!Number.isFinite(timestamp)) continue;
    const bucket = byDate.get(event.work_date) ?? { ins: [], outs: [] };
    if (event.event_kind === "in") bucket.ins.push(timestamp);
    else if (event.event_kind === "out") bucket.outs.push(timestamp);
    else continue;
    byDate.set(event.work_date, bucket);
  }

  const startByDate = new Map<string, number | null>();
  for (const shift of input.scheduledShifts ?? []) {
    startByDate.set(shift.work_date, timeToSeconds(shift.start_time));
  }
  const graceValue = input.lateGraceMinutes;
  const grace = typeof graceValue === "number" && Number.isFinite(graceValue) && graceValue > 0
    ? Math.trunc(graceValue)
    : 0;

  return [...byDate.keys()].sort().map((date) => {
    const bucket = byDate.get(date) as { ins: number[]; outs: number[] };
    const checkInAt = bucket.ins.length > 0 ? Math.min(...bucket.ins) : null;
    const checkOutAt = bucket.outs.length > 0 ? Math.max(...bucket.outs) : null;
    const checkIn = checkInAt === null ? null : vietnamTimeFromMs(checkInAt);
    const checkOut = checkInAt !== null && checkOutAt !== null && checkOutAt > checkInAt
      ? vietnamTimeFromMs(checkOutAt)
      : null;

    const startSeconds = startByDate.get(date) ?? null;
    const checkInSeconds = timeToSeconds(checkIn);
    let lateMinutes: number | null = null;
    if (startSeconds !== null && checkInSeconds !== null) {
      const minutesLate = Math.max(0, Math.floor((checkInSeconds - startSeconds) / 60));
      lateMinutes = minutesLate > grace ? minutesLate : 0;
    }

    return {
      period_id: input.periodId,
      employee_code: input.employeeCode,
      employee_name: input.employeeName,
      work_date: date,
      check_in: checkIn,
      check_out: checkOut,
      department: input.department,
      shift: null,
      late_minutes: lateMinutes,
      early_minutes: null,
    };
  });
}

/**
 * Merge already-imported attendance rows with GPS-derived rows. An imported row
 * wins for every work_date it covers, so a day is never counted twice.
 */
export function mergeAttendanceRows(
  employeeCode: string,
  imported: readonly PayrollBnAttendanceRow[],
  derived: readonly PayrollBnAttendanceRow[],
): PayrollBnAttendanceRow[] {
  const byDate = new Map<string, PayrollBnAttendanceRow>();
  for (const row of imported) {
    if (row.employee_code !== employeeCode || !row.work_date) continue;
    byDate.set(row.work_date, row);
  }
  for (const row of derived) {
    if (row.employee_code !== employeeCode || !row.work_date) continue;
    if (!byDate.has(row.work_date)) byDate.set(row.work_date, row);
  }
  return [...byDate.values()].sort((left, right) =>
    left.work_date.localeCompare(right.work_date)
  );
}

/**
 * Exact pure port of public.delivery_units_by_day for one employee.
 *
 * The date source is the same as the RPC: only `delivery_tasks` rows with
 * `status = 'completed'` produce a day. The RPC groups by `t.delivery_date`
 * over that filtered set and does not generate calendar days, so a day with no
 * completed task has no row and gets no base units. Base units then come from
 * the effective-dated history (latest on/before the day), the active current
 * setting, or the 0,5 default.
 */
export function buildDeliveryUnitsByDay(
  employeeCode: string,
  tasks: readonly DeliveryTaskUnitInput[],
  history: readonly DeliverySettingHistoryInput[],
  currentBase: number | null,
  defaultBase = 0.5,
): SalaryDeliveryUnitDay[] {
  const unitsByDate = new Map<string, number>();
  for (const task of tasks) {
    if (task.delivery_date === "") continue;
    const units = Number.isFinite(task.units) ? task.units : 0;
    unitsByDate.set(task.delivery_date, (unitsByDate.get(task.delivery_date) ?? 0) + units);
  }

  const sortedHistory = [...history]
    .filter((item) => item.effective_from !== "")
    .sort((left, right) => left.effective_from.localeCompare(right.effective_from));
  const hasHistory = sortedHistory.length > 0;

  return [...unitsByDate.keys()].sort().map((date) => {
    let historyBase: number | null = null;
    for (const item of sortedHistory) {
      if (item.effective_from <= date) historyBase = item.base_units_per_day;
    }
    // Same coalesce as delivery_units_by_day: an explicit 0 is a real base
    // (0 is not null), while a NULL history value falls back to 0,5. The
    // history column is NOT NULL, so a cleared base is stored as 0.
    const base = historyBase ?? (hasHistory ? defaultBase : currentBase) ?? defaultBase;
    return {
      employee_code: employeeCode,
      delivery_date: date,
      units: base + (unitsByDate.get(date) ?? 0),
    };
  });
}

export interface SalaryToDateInput {
  /** Authoritative employee code, taken from the session by the caller. */
  employeeCode: string;
  /** YYYY-MM-DD in Asia/Ho_Chi_Minh. */
  asOf: string;
  period: PayrollBnPeriodRow;
  /** Catalogue row of this employee in the period, or null. */
  employee: PayrollBnEmployeeRow | null;
  attendanceRows?: readonly PayrollBnAttendanceRow[];
  adjustments?: readonly PayrollBnAdjustmentRow[];
  deliveryUnitsByDay?: readonly SalaryDeliveryUnitDay[];
  /** Total delivery extras (VND) of this employee in the period. */
  deliveryExtras?: number | null;
  /** Confirmed mission reward (VND) of this employee in the period. */
  missionBonus?: number | null;
}

function dayNumber(date: string): number {
  const parsed = Date.parse(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function diffDays(from: string, to: string): number {
  const start = dayNumber(from);
  const end = dayNumber(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return Math.round((end - start) / 86_400_000);
}

/** Inclusive number of calendar days of the period. */
export function daysInPeriod(period: PayrollPeriod): number {
  const from = dayNumber(period.dateFrom);
  const to = dayNumber(period.dateTo);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return 0;
  return Math.round((to - from) / 86_400_000) + 1;
}

/** Elapsed employed days from the period start (or start_date) through asOf. */
export function elapsedDaysTo(
  period: PayrollPeriod,
  employee: PayrollEmployee,
  asOf: string,
): number {
  const from = employee.startDate && employee.startDate > period.dateFrom
    ? employee.startDate
    : period.dateFrom;
  const asOfClamped = asOf < period.dateTo ? asOf : period.dateTo;
  const until = employee.endDate && employee.endDate < asOfClamped
    ? employee.endDate
    : asOfClamped;
  if (!Number.isFinite(dayNumber(from)) || !Number.isFinite(dayNumber(until))) return 0;
  if (until < from) return 0;
  return diffDays(from, until) + 1;
}

/**
 * Elapsed days of the period itself, ignoring start/end dates. A net-pay
 * override is a full-month figure, so it is prorated over this basis rather
 * than over employed days (which would prorate a mid-month starter twice).
 */
export function elapsedPeriodDays(period: PayrollPeriod, asOf: string): number {
  const asOfClamped = asOf < period.dateTo ? asOf : period.dateTo;
  if (!Number.isFinite(dayNumber(period.dateFrom)) || !Number.isFinite(dayNumber(asOfClamped))) {
    return 0;
  }
  if (asOfClamped < period.dateFrom) return 0;
  return diffDays(period.dateFrom, asOfClamped) + 1;
}

/** Exact rational → display number with at most 2 decimals (half up). */
function display(value: Rational): number {
  return Number(roundHalfUpToStep(mulRational(value, rational(100)), 1n)) / 100;
}

/** Whole VND rounded exactly like the engine's final net-pay step. */
function money(value: Rational): number {
  return Number(roundVndToThousand(value));
}

function finiteNonNegative(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Delivery extras may be negative (a correction against the period). */
function finiteNumber(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * End of the as-of day in Vietnam (UTC+7, no DST). Adjustments created after
 * this instant are future-dated bookkeeping and never belong to a to-date
 * figure.
 */
function asOfEndMs(asOf: string): number | null {
  const parsed = Date.parse(`${asOf}T23:59:59.999+07:00`);
  return Number.isFinite(parsed) ? parsed : null;
}

function baseResult(
  period: SalaryToDatePeriod,
  asOf: string,
  employee: SalaryToDateEmployee,
  kind: SalaryToDateKind,
): SalaryToDateResult {
  return {
    period,
    as_of: asOf,
    employee,
    kind,
    amount_vnd: null,
    breakdown: {},
    reason: null,
  };
}

/**
 * Build the provisional salary of one employee up to `asOf`.
 *
 * The session code wins: a catalogue row for another code is treated exactly
 * like a missing row, so no caller can read a colleague's figures by passing a
 * different row.
 */
export function buildSalaryToDate(input: SalaryToDateInput): SalaryToDateResult {
  const mappedPeriod = mapPeriodRow(input.period);
  const asOf = input.asOf;

  const period: PayrollPeriod = {
    ...mappedPeriod,
    // Salary "đến hôm nay" only earns holidays that already happened. Keeping a
    // later holiday would pay a day that has not occurred yet.
    holidays: mappedPeriod.holidays.filter((date) => date <= asOf),
  };
  const periodResponse: SalaryToDatePeriod = {
    id: input.period.id,
    date_from: period.dateFrom,
    date_to: period.dateTo,
    status: period.status,
  };

  if (!input.employee || input.employee.employee_code !== input.employeeCode) {
    return {
      ...baseResult(
        periodResponse,
        asOf,
        { code: input.employeeCode, name: "", employment_type: "" },
        "official",
      ),
      reason: "employee_not_in_period",
    };
  }

  const employee = mapEmployeeRow(input.employee, period.dateFrom);
  if (employee.code !== input.employeeCode) {
    return {
      ...baseResult(
        periodResponse,
        asOf,
        { code: input.employeeCode, name: "", employment_type: "" },
        "official",
      ),
      reason: "employee_not_in_period",
    };
  }

  const isDelivery = employee.employmentType === "delivery" || employee.group === "Giao hàng";
  const kind: SalaryToDateKind = employee.employmentType === "delivery" &&
      (employee.deliveryUnitBase === null || employee.deliveryUnitBase === undefined)
    ? "fixed_monthly"
    : isDelivery
    ? "delivery_units"
    : employee.employmentType === "part_time"
    ? "part_time"
    : "official";

  const publicEmployee: SalaryToDateEmployee = {
    code: employee.code,
    name: employee.name,
    employment_type: employee.employmentType,
  };

  const rows = (input.attendanceRows ?? [])
    .filter((row) =>
      row.employee_code === employee.code &&
      row.work_date >= period.dateFrom &&
      row.work_date <= asOf
    )
    .map(mapAttendanceRow);

  // An adjustment is bookkeeping for a moment in time. A row created after the
  // as-of day cannot belong to a to-date figure; missing/invalid timestamps are
  // kept for backwards compatibility with old rows.
  const adjustmentCutoff = asOfEndMs(asOf);
  const adjustments = (input.adjustments ?? [])
    .filter((row) => {
      if (row.employee_code !== employee.code) return false;
      if (adjustmentCutoff === null) return true;
      const createdAt = Date.parse(row.created_at);
      return !Number.isFinite(createdAt) || createdAt <= adjustmentCutoff;
    })
    .map(mapAdjustmentRow);

  const deliveryRows = (input.deliveryUnitsByDay ?? []).filter((row) =>
    row.employee_code === employee.code &&
    row.delivery_date >= period.dateFrom &&
    row.delivery_date <= asOf
  );
  let deliveryUnits = 0;
  let todayUnits = 0;
  for (const row of deliveryRows) {
    const units = Number.isFinite(row.units) ? row.units : 0;
    deliveryUnits += units;
    if (row.delivery_date === asOf) todayUnits += units;
  }

  // Mission rewards are aggregated per period by the RPC and carry no earned
  // date, so they are intentionally included in full (unlike adjustments).
  const missionBonus = finiteNonNegative(input.missionBonus);
  const deliveryExtras = finiteNumber(input.deliveryExtras);

  const employeeForEngine: PayrollEmployee = {
    ...employee,
    missionBonus,
    deliveryUnits,
    deliveryExtras,
  };

  const result = computePayroll({
    period,
    employees: [employeeForEngine],
    rows,
    measures: {},
    adjustments,
    deliveryUnits: { [employee.code]: deliveryUnits },
    deliveryExtras: { [employee.code]: deliveryExtras },
  });
  const line = result.employees[0];
  if (!line) {
    return {
      ...baseResult(periodResponse, asOf, publicEmployee, kind),
      reason: "employee_not_in_period",
    };
  }

  const totalDays = daysInPeriod(period);
  const elapsedDays = elapsedDaysTo(period, employee, asOf);
  // A full-month net-pay override is prorated over the period's elapsed days;
  // using employed days here would prorate a mid-month starter twice.
  const elapsedPeriod = elapsedPeriodDays(period, asOf);
  const monthlySalary = employee.monthlySalary ?? 0;

  // The engine deliberately produces an all-zero line for a terminated
  // employee or one outside the period. Never re-add a prorated fixed salary
  // on top of that zero line.
  if (line.flags.includes("terminated") || line.flags.includes("not_in_period")) {
    return {
      ...baseResult(periodResponse, asOf, publicEmployee, kind),
      amount_vnd: 0,
      breakdown: {},
    };
  }

  // Fixed monthly driver: no attendance basis, so the engine's fixed component
  // is replaced by the salary prorated over the elapsed days. Every other
  // component the engine applies (allowance, delivery extras, mission reward,
  // a net-pay override) is kept, so the to-date figure never silently drops
  // money the final payslip includes.
  if (kind === "fixed_monthly") {
    const elapsedPay = totalDays > 0
      ? divRational(
        mulRational(rationalFromNumber(monthlySalary), rational(elapsedDays)),
        rational(totalDays),
      )
      : rational(0);
    const netAdjusted = line.flags.includes("net_pay_adjusted");
    // A net-pay override is a full-month figure: prorate it over the period's
    // elapsed days, not over employed days.
    const amount = netAdjusted
      ? money(totalDays > 0
        ? divRational(mulRational(line.netPay, rational(elapsedPeriod)), rational(totalDays))
        : rational(0))
      : money(addRational(elapsedPay, subRational(line.netPay, line.fixedPay)));
    const breakdown: SalaryToDateBreakdown = {
      monthly_salary: monthlySalary,
      elapsed_days: elapsedDays,
      days_in_month: totalDays,
    };
    if (missionBonus > 0) {
      breakdown.mission_bonus_vnd = money(line.missionBonus);
    }
    return {
      ...baseResult(periodResponse, asOf, publicEmployee, kind),
      amount_vnd: amount,
      breakdown,
    };
  }

  const breakdown: SalaryToDateBreakdown = {};
  let amount = Number(line.netPayRounded);
  if (line.flags.includes("net_pay_adjusted")) {
    // Full-month override, prorated exactly like the fixed/delivery branches.
    amount = money(totalDays > 0
      ? divRational(mulRational(line.netPay, rational(elapsedPeriod)), rational(totalDays))
      : rational(0));
  }
  if (kind === "official") {
    breakdown.work_days = display(line.workDays);
    breakdown.standard_days = display(line.standardDays);
    breakdown.monthly_salary = employee.monthlySalary ?? 0;
  } else if (kind === "part_time") {
    breakdown.hours = display(line.partTimeHours);
    breakdown.hourly_rate = employee.hourlyRate ?? 0;
  } else {
    // delivery_units: the engine's fixedPay is already prorated by employed
    // days. Rebuild the fixed slice from the monthly salary × elapsed employed
    // days so a mid-month starter is not prorated twice. Units × unit_rate and
    // every other component stay exactly as the engine computed them.
    const fixedPayToDate = totalDays > 0
      ? divRational(
        mulRational(rationalFromNumber(monthlySalary), rational(elapsedDays)),
        rational(totalDays),
      )
      : rational(0);
    amount = line.flags.includes("net_pay_adjusted")
      ? amount
      : money(addRational(subRational(line.netPay, line.fixedPay), fixedPayToDate));

    breakdown.units = display(line.deliveryUnits);
    breakdown.unit_rate = employee.deliveryUnitBase ?? 0;
    breakdown.today_units = display(rationalFromNumber(todayUnits));
    breakdown.days_in_month = totalDays;
    breakdown.elapsed_days = elapsedDays;
    breakdown.monthly_salary = employee.monthlySalary ?? 0;
    breakdown.monthly_salary_to_date = money(fixedPayToDate);
  }
  if (line.lateMinutesDeducted > 0) {
    breakdown.late_minutes = line.lateMinutesDeducted;
    breakdown.late_deduction_vnd = money(line.lateDeduction);
  }
  if (missionBonus > 0) {
    breakdown.mission_bonus_vnd = money(line.missionBonus);
  }

  return {
    ...baseResult(periodResponse, asOf, publicEmployee, kind),
    amount_vnd: amount,
    breakdown,
  };
}
