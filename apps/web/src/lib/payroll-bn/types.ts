// Shared domain types for the Bếp BN payroll module (GĐ1, no UI).
//
// Kept framework-free and dependency-free (except money's Rational) so the
// parser, anomaly detector, engine and reconciler can be unit-tested with
// node:test without any Supabase/React runtime.
//
// The engine accepts per-employee figures for the period:
//   * employment type  — official (chính thức) or part_time
//   * group            — Văn phòng, Bếp bánh, Bếp Tân Tạo, Bán hàng, Kho BN or Giao hàng
//   * monthly salary, hourly rate, allowance, start/end date, terminated flag
//   * actual work days / part-time hours / overtime hours, each with a source
// Every quantity can either be entered directly from the payroll sheet
// (`manual`) or derived from the attendance rows (`attendance`).

import type { Rational } from "./money.ts";
import type { RulesConfig } from "./rules-config.ts";

export type PayrollPeriodStatus = "draft" | "locked";

export interface PayrollPeriod {
  code: string;
  name: string;
  /** Inclusive ISO dates (YYYY-MM-DD). */
  dateFrom: string;
  dateTo: string;
  /** R2 — standard work days per group. */
  standardDaysByGroup: Record<string, number>;
  /** R2 — fallback standard work days when the group is absent. */
  defaultStandardDays: number;
  /** R9 — paid holiday dates in the period. */
  holidays: string[];
  rules: RulesConfig;
  status: PayrollPeriodStatus;
}

/** Result of opening (or returning) one payroll month. */
export interface PayrollBnOpenPeriodResult {
  periodId: string;
  periodCode: string;
  created: boolean;
  copiedEmployees: number;
  /** Code of the period the catalogue was copied from, or null. */
  sourcePeriodCode: string | null;
}

/** One current-month period returned by get_payroll_bn_current_period. */
export interface PayrollBnCurrentPeriodSummary {
  id: string;
  code: string;
  name: string;
  dateFrom: string;
  dateTo: string;
  status: PayrollPeriodStatus;
  /** Number of catalogue employees in the period. */
  employees: number;
}

/** Current-month probe used to decide whether the "open" action is needed. */
export interface PayrollBnCurrentPeriod {
  /** First day of the current Asia/Ho_Chi_Minh month (YYYY-MM-DD). */
  month: string;
  period: PayrollBnCurrentPeriodSummary | null;
  latestPeriodCode: string | null;
}

/** The Bếp BN payroll groups, including delivery drivers. */
export type PayrollGroup = "Văn phòng" | "Bếp bánh" | "Bếp Tân Tạo" | "Bán hàng" | "Kho BN" | "Giao hàng";

export type EmploymentType = "official" | "part_time" | "delivery";

/** Where a per-employee quantity came from. */
export type MeasureSource = "manual" | "attendance";

export interface SourcedQuantity {
  value: number;
  source: MeasureSource;
}

/** Direct payroll-sheet figures for one employee (mode a). */
export interface PayrollEmployeeMeasures {
  actualWorkDays?: SourcedQuantity;
  partTimeHours?: SourcedQuantity;
  overtimeHours?: SourcedQuantity;
}

export interface PayrollEmployee {
  code: string;
  name: string;
  group: PayrollGroup;
  employmentType: EmploymentType;
  /** Lương chính thức (monthly salary in VND). */
  monthlySalary?: number | null;
  /** Đơn giá giờ (hourly rate in VND) for part-time pay. */
  hourlyRate?: number | null;
  /** Phụ cấp (fixed allowance in VND), added to gross pay. */
  allowance?: number | null;
  /** R3 — overtime hourly rate; missing/0 means overtime is worth 0. */
  overtimeRate?: number | null;
  /** R2/R7 — manual standard/work days override for the employee. */
  standardDaysOverride?: number | null;
  /** R9 — first working date (YYYY-MM-DD); holidays before it are not paid. */
  startDate?: string | null;
  /** R9 — last working date (YYYY-MM-DD); holidays after it are not paid. */
  endDate?: string | null;
  /** R9 — a terminated employee keeps an empty row (no holiday, no pay). */
  terminated?: boolean;
  /**
   * Surprise mission bonus of the period, in VND. Missing/null means 0; it is
   * added to gross pay before the final rounding (never a substitute for R1–R9).
   */
  missionBonus?: number | null;
  /** Giao hàng — đơn giá một đơn vị công giao hàng (delivery_unit_base). */
  deliveryUnitBase?: number | null;
  /**
   * Giao hàng — tổng công giao hàng của kỳ, gắn sẵn khi đọc period data để
   * mọi call site computePayroll không phải truyền map riêng.
   */
  deliveryUnits?: number | null;
  /** Giao hàng — tổng khoản phát sinh của kỳ, gắn sẵn như deliveryUnits. */
  deliveryExtras?: number | null;
}

/** The machine shift column (Ca). Only HC / V are recognised. */
export type AttendanceShift = "HC" | "V" | null;

export interface AttendanceRow {
  employeeCode: string;
  employeeName: string;
  /** YYYY-MM-DD. */
  date: string;
  /** Normalised HH:MM:SS, or null when the machine has no value. */
  checkIn: string | null;
  checkOut: string | null;
  department: string | null;
  /**
   * Machine columns (Trễ / Sớm / Ca) kept for the mission module only. The
   * payroll engine (R1–R9) ignores them. `null` when the workbook has no such
   * column or the cell is empty.
   */
  shift?: AttendanceShift;
  lateMinutes?: number | null;
  earlyMinutes?: number | null;
}

/** Where an attendance import came from. */
export type AttendanceImportSource = "machine" | "gps";

/** One GPS attendance row returned by the preview helper. */
export interface GpsAttendancePreviewRow {
  employeeCode: string;
  employeeName: string;
  department: string | null;
  /** YYYY-MM-DD. */
  date: string;
  checkIn: string | null;
  checkOut: string | null;
  shift: string | null;
  lateMinutes: number | null;
  earlyMinutes: number | null;
  scheduledShiftCode: string | null;
  scheduledStart: string | null;
  hasOverride: boolean;
  alreadyInPeriod: boolean;
}

export interface GpsAttendancePreviewTotals {
  rows: number;
  employees: number;
  daysMissingOut: number;
  alreadyInPeriod: number;
  toInsert: number;
}

export interface GpsAttendancePreview {
  periodId: string;
  /** Clamped period range (YYYY-MM-DD). */
  from: string;
  to: string;
  rows: GpsAttendancePreviewRow[];
  skippedCodes: string[];
  totals: GpsAttendancePreviewTotals;
}

export interface GpsAttendanceImportResult {
  importId: string | null;
  insertedRows: number;
  skippedExisting: number;
  alreadyImported: boolean;
  skippedCodes: string[];
}

export type PeriodScheduleDetailKind =
  | "no_show"
  | "late"
  | "unscheduled"
  | "missing_out";

export interface PeriodScheduleDetail {
  workDate: string;
  kind: PeriodScheduleDetailKind;
  shiftStart: string | null;
  checkIn: string | null;
  checkOut: string | null;
  minutesLate: number | null;
}

export interface PeriodScheduleEmployee {
  employeeCode: string;
  employeeName: string;
  groupName: string | null;
  scheduledDays: number;
  offDays: number;
  workedDays: number;
  workedScheduled: number;
  noShowDays: number;
  unscheduledDays: number;
  lateDays: number;
  lateMinutesTotal: number;
  missingOutDays: number;
  approvedLeaves: number;
  approvedChanges: number;
  details: PeriodScheduleDetail[];
}

export interface PeriodScheduleTotals {
  employees: number;
  scheduledDays: number;
  offDays: number;
  workedDays: number;
  workedScheduled: number;
  noShowDays: number;
  unscheduledDays: number;
  lateDays: number;
  lateMinutesTotal: number;
  missingOutDays: number;
  approvedLeaves: number;
  approvedChanges: number;
}

export interface PeriodScheduleSummary {
  periodId: string;
  dateFrom: string;
  dateTo: string;
  coveredFrom: string | null;
  coveredTo: string | null;
  employees: PeriodScheduleEmployee[];
  totals: PeriodScheduleTotals;
}

export type AdjustmentField =
  | "work_days"
  | "paid_work_days"
  | "part_time_hours"
  | "overtime_hours"
  | "exclude_overtime"
  | "exclude_holiday"
  | "net_pay";

export interface PayrollAdjustment {
  employeeCode: string;
  field: AdjustmentField;
  value?: number | string | null;
  reason: string;
  actor: string;
  at: string;
  oldValue?: number | string | null;
}

export interface PayrollLineBase {
  standardDays: Rational;
  /** R9 — NC thực tế before holidays. */
  actualWorkDays: Rational;
  /** R9 — holidays added to the payable day count. */
  holidayPayDays: Rational;
  /** R9 — NC tính lương = NC thực tế + ngày lễ được cộng. */
  workDays: Rational;
  /** R8 — part-time hours tracked separately from days. */
  partTimeHours: Rational;
  /** R3 — overtime hours tracked separately. */
  overtimeHours: Rational;
  overtimeAppliedHours: Rational;
  /** R1 — lương ngày công = lương chính thức × NC tính lương / NC chuẩn. */
  dayPay: Rational;
  /** R4 — part-time pay = part-time hours × hourly rate. */
  partTimePay: Rational;
  /** R3 — overtime actually paid = applied hours × rate (0 without a rate). */
  overtimePay: Rational;
  /** Overtime computed but not paid (excluded / reconcile-only, Q3). */
  overtimePayReconciled: Rational;
  /** Phụ cấp. */
  allowance: Rational;
  /** Thưởng nhiệm vụ bất ngờ (mặc định 0; cộng vào gross trước khi làm tròn). */
  missionBonus: Rational;
  /** 2026-12-01 — tiền trừ đi trễ (full-time), đã trừ khỏi gross; nhóm = tổng. */
  lateDeduction: Rational;
  /** Giao hàng — tổng công giao hàng của nhân viên trong kỳ. */
  deliveryUnits: Rational;
  /** Giao hàng — đơn giá một đơn vị công (delivery_unit_base). */
  deliveryUnitRate: Rational;
  /** Giao hàng — lương cố định (monthly_salary). */
  fixedPay: Rational;
  /** Giao hàng — lương theo công = công × đơn giá / số ngày lịch của tháng. */
  deliveryUnitPay: Rational;
  /** Giao hàng — khoản phát sinh trong kỳ. */
  deliveryExtras: Rational;
  grossPay: Rational;
  netPay: Rational;
  /** R5 — final rounded amount in whole đồng. */
  netPayRounded: bigint;
  flags: string[];
}

export interface PayrollEmployeeLine extends PayrollLineBase {
  kind: "employee";
  employeeCode: string;
  employeeName: string;
  group: PayrollGroup;
  employmentType: EmploymentType;
  /**
   * 2026-10-09 — attendance dates credited below one full công under the
   * short-shift rule, with the exact credit. Only filled when NC thực tế comes
   * from attendance; manual measures, office defaults, part-time and terminated
   * rows keep it empty. Never affects any computed amount.
   */
  shortShiftDays: Array<{ date: string; credit: 0 | 0.5 }>;
  /**
   * 2026-12-01 — late minutes counted from attendance rows on/after the rule's
   * effectiveFrom. 0 for part-time, terminated and rows before that date.
   */
  lateMinutesDeducted: number;
}

export interface PayrollGroupLine extends PayrollLineBase {
  kind: "group";
  employeeCode: null;
  employeeName: null;
  group: PayrollGroup;
  employeeCount: number;
}

export interface PayrollTotalLine extends PayrollLineBase {
  kind: "total";
  employeeCode: null;
  employeeName: null;
  group: null;
  employeeCount: number;
}

export type PayrollLine = PayrollEmployeeLine | PayrollGroupLine | PayrollTotalLine;

export interface PayrollResult {
  periodCode: string;
  lines: PayrollLine[];
  employees: PayrollEmployeeLine[];
  groups: PayrollGroupLine[];
  total: PayrollTotalLine;
  warnings: string[];
}
