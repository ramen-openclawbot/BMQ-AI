// Supabase reads/writes for the Bếp BN payroll panel.
//
// Every function takes the client as its first argument and returns plain
// domain data, so the caller (react-query hook) can swap in the real Supabase
// client or a fake one in tests.
//
// The generated Database type does not include the new payroll_bn_* tables, so
// the client is typed through the small local `BepBnClient` shape below and the
// hook casts the real client into it once.
//
// No money is logged anywhere in this module.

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
  normalizeImportSource,
  normalizePeriodStatus,
  toAdjustmentInsertRow,
  toAttendancePayloadRow,
  toEmployeeUpsertRow,
  toIssueReviewUpsertRow,
  toOptionalNumber,
  toPeriodInsertRow,
} from "./db-mapping.ts";
import type {
  PayrollBnAdjustmentRow,
  PayrollBnAttendanceImportRow,
  PayrollBnAttendanceRow,
  PayrollBnEmployeeRow,
  PayrollBnIssueReviewRow,
  PayrollBnPeriodInput,
  PayrollBnPeriodRow,
} from "./db-mapping.ts";
import { toPublishPayload } from "./payslip.ts";
import type { PayslipRecord } from "./payslip.ts";
import type { AnomalyCode } from "./anomalies.ts";
import type { IssueDecision, IssueReview } from "./issue-review.ts";
import type {
  AdjustmentField,
  AttendanceImportSource,
  AttendanceRow,
  GpsAttendanceImportResult,
  GpsAttendancePreview,
  PayrollAdjustment,
  PayrollBnCurrentPeriod,
  PayrollBnOpenPeriodResult,
  PayrollEmployee,
  PayrollEmployeeMeasures,
  PayrollPeriod,
  PayrollPeriodStatus,
  PeriodScheduleSummary,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Local client shape (covers the new tables missing from generated types)
// ---------------------------------------------------------------------------

interface DbErrorLike {
  message?: string;
  code?: string | null;
  details?: string | null;
  hint?: string | null;
}

interface DbResult<T> {
  data: T | null;
  error: DbErrorLike | null;
}

export interface BepBnQuery {
  select(columns?: string): BepBnQuery;
  insert(values: unknown): BepBnQuery;
  upsert(values: unknown, options?: { onConflict?: string }): BepBnQuery;
  update(values: unknown): BepBnQuery;
  delete(): BepBnQuery;
  eq(column: string, value: unknown): BepBnQuery;
  order(column: string, options?: { ascending?: boolean }): BepBnQuery;
  limit(count: number): BepBnQuery;
  maybeSingle(): PromiseLike<DbResult<unknown>>;
  single(): PromiseLike<DbResult<unknown>>;
  then<TResult1 = DbResult<unknown>, TResult2 = never>(
    onfulfilled?: ((value: DbResult<unknown>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2>;
}

export interface BepBnClient {
  from(table: string): BepBnQuery;
  rpc(name: string, args?: Record<string, unknown>): PromiseLike<DbResult<unknown>>;
}

// ---------------------------------------------------------------------------
// Data returned to the UI
// ---------------------------------------------------------------------------

export interface BepBnPeriodSummary {
  id: string;
  code: string;
  name: string;
  dateFrom: string;
  dateTo: string;
  status: PayrollPeriodStatus;
}

export interface BepBnImportSummary {
  id: string;
  fileName: string;
  sha256: string;
  rowCount: number;
  importedAt: string;
  source: AttendanceImportSource;
}

export interface BepBnDeliveryUnitDay {
  employeeCode: string;
  /** YYYY-MM-DD. */
  deliveryDate: string;
  units: number;
}

export interface BepBnDeliveryExtra {
  id: string;
  employeeCode: string;
  amount: number;
  note: string;
  workDate: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface BepBnPeriodData {
  id: string;
  period: PayrollPeriod;
  employees: PayrollEmployee[];
  /** Always empty: manual figures go through the adjustment log. */
  measures: Record<string, PayrollEmployeeMeasures>;
  rows: AttendanceRow[];
  adjustments: PayrollAdjustment[];
  imports: BepBnImportSummary[];
  /** When the attendance of this period was approved, or null. */
  attendanceApprovedAt: string | null;
  /** Giao hàng — delivery units per day (delivery_units_by_day). */
  deliveryUnitsByDay: BepBnDeliveryUnitDay[];
  /** Giao hàng — total delivery units per employee for this period. */
  deliveryUnits: Record<string, number>;
  /** Giao hàng — delivery extras rows for this period. */
  deliveryExtraRows: BepBnDeliveryExtra[];
  /** Giao hàng — total extra amount per employee for this period. */
  deliveryExtras: Record<string, number>;
}

export interface BepBnImportResult {
  alreadyImported: boolean;
  insertedRows: number;
}

export interface BepBnAdjustmentInput {
  employeeCode: string;
  field: AdjustmentField;
  value: number | null;
  oldValue?: number | null;
  reason: string;
}

export interface BepBnImportInput {
  periodId: string;
  fileName: string;
  sha256: string;
  rows: AttendanceRow[];
}

export interface BepBnIssueReviewInput {
  employeeCode: string;
  workDate: string;
  issueCode: AnomalyCode;
  decision: IssueDecision;
  /** Required (non-blank) when the decision is `excluded`. */
  note?: string | null;
}

/** An employee phone registered for the payslip portal. */
export interface BepBnEmployeeContact {
  employeeCode: string;
  /** Normalised to 84xxxxxxxxx. */
  phone: string;
  active: boolean;
}

export interface BepBnEmployeeContactInput {
  employeeCode: string;
  phone: string;
  active: boolean;
}

/** A bank account per employee code, shared by every payroll period. */
export interface BepBnEmployeeBankAccount {
  employeeCode: string;
  bankName: string;
  accountNumber: string;
  accountHolder: string;
  updatedAt: string;
}

export interface BepBnEmployeeBankAccountInput {
  employeeCode: string;
  bankName: string;
  accountNumber: string;
  accountHolder: string;
}

/** A manual shift start shared by an employee code across every period. */
export interface BepBnEmployeeShift {
  employeeCode: string;
  /** HH:MM in 24-hour time. */
  shiftStart: string;
}

export interface BepBnEmployeeShiftInput {
  employeeCode: string;
  shiftStart: string;
}

// ---------------------------------------------------------------------------
// Error messages (Vietnamese, operator friendly)
// ---------------------------------------------------------------------------

const GENERIC_ERROR = "Không thực hiện được thao tác. Vui lòng thử lại.";
const INVALID_BANK_ACCOUNT_MESSAGE =
  "Thông tin tài khoản ngân hàng không hợp lệ (số tài khoản 6–20 chữ số).";
const INVALID_BANK_NAME_MESSAGE = "Tên ngân hàng phải từ 2 đến 80 ký tự.";
const INVALID_ACCOUNT_HOLDER_MESSAGE = "Tên chủ tài khoản phải từ 2 đến 120 ký tự.";

function invalidBankAccountMessage(message: string): string {
  if (message.includes("bank_name")) return INVALID_BANK_NAME_MESSAGE;
  if (message.includes("account_holder")) return INVALID_ACCOUNT_HOLDER_MESSAGE;
  return INVALID_BANK_ACCOUNT_MESSAGE;
}

/** Convert a PostgREST/Postgres error into a message an operator can act on. */
export function describeDbError(error: unknown): string {
  const raw = (error ?? {}) as DbErrorLike;
  const code = typeof raw.code === "string" ? raw.code : "";
  const message = typeof raw.message === "string" ? raw.message : "";

  switch (code) {
    case "40001":
      if (message.includes("payroll_bn_attendance_data_changed")) {
        return "Dữ liệu chấm công vừa thay đổi. Vui lòng tải lại và kiểm tra trước khi duyệt.";
      }
      return "Dữ liệu vừa thay đổi. Vui lòng tải lại và thử lại.";
    case "42501":
      return "Bạn không có quyền thực hiện thao tác này.";
    case "55006":
      return "Kỳ lương đã chốt, không thể thay đổi.";
    case "P0002":
      return "Không tìm thấy kỳ lương.";
    case "22023":
      if (message.includes("invalid_bank_account")) return invalidBankAccountMessage(message);
      if (message.includes("payroll_bn_period_month_in_future")) {
        return "Không thể mở kỳ lương của tháng trong tương lai.";
      }
      if (message.includes("payroll_bn_period_month_in_past")) {
        return "Không thể mở kỳ lương của tháng trước kỳ gần nhất.";
      }
      if (message.includes("invalid_sha256")) return "Mã sha256 của file chấm công không hợp lệ.";
      if (message.includes("invalid_rows")) return "Dữ liệu chấm công gửi lên không hợp lệ.";
      if (message.includes("payroll_bn_gps_range_invalid")) {
        return "Khoảng ngày lấy chấm công GPS không hợp lệ hoặc nằm ngoài kỳ lương.";
      }
      if (message.includes("date_out_of_period")) {
        return "Có dòng chấm công nằm ngoài khoảng ngày của kỳ hoặc thiếu mã nhân viên/ngày.";
      }
      if (message.includes("payroll_bn_delivery_extra_not_delivery")) {
        return "Chỉ nhân viên nhóm Giao hàng mới có khoản phát sinh giao hàng.";
      }
      if (message.includes("delivery_units_invalid")) {
        return "Công giao hàng phải lớn hơn hoặc bằng 0 và là bội của 0,25.";
      }
      if (message.includes("delivery_employee_not_in_catalogue")) {
        return "Mã nhân viên không phải tài xế Giao hàng trong bảng lương.";
      }
      return "Dữ liệu gửi lên không hợp lệ.";
    case "23505":
      if (message.includes("duplicate_employee_day")) {
        return "Trùng ngày chấm công của cùng một nhân viên trong file.";
      }
      if (message.includes("phone_normalized")) {
        return "Số điện thoại này đã gắn với một nhân viên khác. Mỗi số chỉ dùng cho một người.";
      }
      return "Dữ liệu đã tồn tại (trùng khoá duy nhất).";
    case "23503":
      return "Kỳ lương hoặc dữ liệu liên quan không tồn tại.";
    case "23514":
      return "Dữ liệu không thoả ràng buộc của hệ thống.";
    default:
      break;
  }

  if (message.includes("payroll_bn_period_month_in_future")) {
    return "Không thể mở kỳ lương của tháng trong tương lai.";
  }
  if (message.includes("invalid_bank_account")) return invalidBankAccountMessage(message);
  if (message.includes("payroll_bn_period_month_in_past")) {
    return "Không thể mở kỳ lương của tháng trước kỳ gần nhất.";
  }
  if (message.includes("payroll_bn_period_locked")) return "Kỳ lương đã chốt, không thể thay đổi.";
  if (message.includes("payroll_bn_lock_owner_only")) return "Chỉ chủ sở hữu mới được chốt kỳ lương.";
  if (message.includes("insufficient_privilege")) return "Bạn không có quyền thực hiện thao tác này.";
  if (message.includes("payroll_bn_period_not_found")) return "Không tìm thấy kỳ lương.";
  if (message.includes("payroll_bn_duplicate_employee_day")) {
    return "Trùng ngày chấm công của cùng một nhân viên trong file.";
  }
  if (message.includes("payroll_bn_delivery_extra_not_delivery")) {
    return "Chỉ nhân viên nhóm Giao hàng mới có khoản phát sinh giao hàng.";
  }
  if (message.includes("delivery_units_invalid")) {
    return "Công giao hàng phải lớn hơn hoặc bằng 0 và là bội của 0,25.";
  }
  if (message.includes("delivery_employee_not_in_catalogue")) {
    return "Mã nhân viên không phải tài xế Giao hàng trong bảng lương.";
  }
  if (message) return message;
  return GENERIC_ERROR;
}

function fail(error: DbErrorLike | null | undefined): never {
  throw new Error(describeDbError(error));
}

/**
 * The web app may ship before the additive delivery migration is applied.
 * Missing delivery RPC/table errors must not take the whole payroll page down;
 * every other error still fails loudly.
 */
function isMissingDeliverySchema(error: DbErrorLike | null | undefined): boolean {
  if (!error) return false;
  const code = typeof error.code === "string" ? error.code : "";
  const message = typeof error.message === "string" ? error.message : "";
  if (!/delivery/i.test(message)) return false;
  return (
    code === "PGRST202" ||
    code === "PGRST205" ||
    code === "42P01" ||
    code === "42883" ||
    /could not find|does not exist|schema cache/i.test(message)
  );
}

function asRows<T>(data: unknown): T[] {
  return Array.isArray(data) ? (data as T[]) : [];
}

function firstRow(data: unknown): Record<string, unknown> | null {
  if (Array.isArray(data)) {
    return data.length > 0 ? (data[0] as Record<string, unknown>) : null;
  }
  if (data && typeof data === "object") return data as Record<string, unknown>;
  return null;
}

function toRowCount(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listPeriods(client: BepBnClient): Promise<BepBnPeriodSummary[]> {
  const { data, error } = await client
    .from("payroll_bn_periods")
    .select("id, period_code, period_name, date_from, date_to, status")
    .order("date_from", { ascending: false });
  if (error) fail(error);

  return asRows<PayrollBnPeriodRow>(data).map((row) => ({
    id: row.id,
    code: row.period_code,
    name: row.period_name,
    dateFrom: row.date_from,
    dateTo: row.date_to,
    status: normalizePeriodStatus(row.status),
  }));
}

export async function loadPeriodData(
  client: BepBnClient,
  periodId: string,
): Promise<BepBnPeriodData | null> {
  const periodResult = await client
    .from("payroll_bn_periods")
    .select("*")
    .eq("id", periodId)
    .maybeSingle();
  if (periodResult.error) fail(periodResult.error);
  if (!periodResult.data) return null;

  const periodRow = periodResult.data as PayrollBnPeriodRow;
  const period = mapPeriodRow(periodRow);

  // Confirmed mission rewards feed employee.missionBonus for open periods only.
  // A locked period keeps its stored snapshot/published payslip behaviour and
  // must not be recomputed with a later mission review.
  const missionBonusPromise: PromiseLike<DbResult<unknown>> = period.status === "locked"
    ? Promise.resolve({ data: [] as unknown, error: null })
    : client.rpc("list_payroll_mission_bonus_for_period", { p_period_id: periodId });

  const [
    employeesResult,
    rowsResult,
    importsResult,
    adjustmentsResult,
    missionBonusResult,
    deliveryUnitsResult,
    deliveryExtrasResult,
  ] = await Promise.all([
    client
      .from("payroll_bn_period_employees")
      .select("*")
      .eq("period_id", periodId)
      .order("employee_code", { ascending: true }),
    client
      .from("payroll_bn_attendance_rows")
      .select("*")
      .eq("period_id", periodId)
      .order("work_date", { ascending: true }),
    client
      .from("payroll_bn_attendance_imports")
      .select("*")
      .eq("period_id", periodId)
      .order("imported_at", { ascending: false }),
    client
      .from("payroll_bn_adjustments")
      .select("*")
      .eq("period_id", periodId)
      // Oldest first: the engine lets the latest adjustment of a field win.
      .order("created_at", { ascending: true }),
    missionBonusPromise,
    // Delivery units and extras of the period. The RPC aggregates the same
    // completed delivery_tasks rows the delivery payroll uses.
    client.rpc("delivery_units_by_day", {
      p_from: period.dateFrom,
      p_to: period.dateTo,
    }),
    client
      .from("payroll_bn_delivery_extras")
      .select("*")
      .eq("period_id", periodId)
      .order("created_at", { ascending: true }),
  ]);

  if (employeesResult.error) fail(employeesResult.error);
  if (rowsResult.error) fail(rowsResult.error);
  if (importsResult.error) fail(importsResult.error);
  if (adjustmentsResult.error) fail(adjustmentsResult.error);
  if (missionBonusResult.error) fail(missionBonusResult.error);
  if (deliveryUnitsResult.error && !isMissingDeliverySchema(deliveryUnitsResult.error)) {
    fail(deliveryUnitsResult.error);
  }
  if (deliveryExtrasResult.error && !isMissingDeliverySchema(deliveryExtrasResult.error)) {
    fail(deliveryExtrasResult.error);
  }

  const missionBonusByCode = new Map<string, number>();
  for (const bonus of asRows<Record<string, unknown>>(missionBonusResult.data)) {
    const code = typeof bonus.employee_code === "string" ? bonus.employee_code : "";
    if (code === "") continue;
    const amount = Number(bonus.amount_vnd);
    if (Number.isFinite(amount) && amount >= 0) missionBonusByCode.set(code, amount);
  }

  const employees = asRows<PayrollBnEmployeeRow>(employeesResult.data).map((row) => {
    const employee = mapEmployeeRow(row, period.dateFrom);
    const bonus = missionBonusByCode.get(employee.code);
    return bonus === undefined ? employee : { ...employee, missionBonus: bonus };
  });

  const deliveryUnitsByDay: BepBnDeliveryUnitDay[] = asRows<Record<string, unknown>>(
    deliveryUnitsResult.data,
  ).map((row) => ({
    employeeCode: typeof row.employee_code === "string" ? row.employee_code : "",
    deliveryDate: typeof row.delivery_date === "string" ? row.delivery_date : "",
    units: toOptionalNumber(row.units) ?? 0,
  })).filter((row) => row.employeeCode !== "" && row.deliveryDate !== "");

  const deliveryUnits: Record<string, number> = {};
  for (const row of deliveryUnitsByDay) {
    deliveryUnits[row.employeeCode] = (deliveryUnits[row.employeeCode] ?? 0) + row.units;
  }

  const deliveryExtraRows: BepBnDeliveryExtra[] = asRows<Record<string, unknown>>(
    deliveryExtrasResult.data,
  ).map((row) => ({
    id: typeof row.id === "string" ? row.id : "",
    employeeCode: typeof row.employee_code === "string" ? row.employee_code : "",
    amount: toOptionalNumber(row.amount) ?? 0,
    note: typeof row.note === "string" ? row.note : "",
    workDate: typeof row.work_date === "string" ? row.work_date : null,
    createdBy: typeof row.created_by === "string" ? row.created_by : null,
    createdAt: typeof row.created_at === "string" ? row.created_at : "",
  })).filter((row) => row.id !== "" && row.employeeCode !== "");

  const deliveryExtras: Record<string, number> = {};
  for (const row of deliveryExtraRows) {
    deliveryExtras[row.employeeCode] = (deliveryExtras[row.employeeCode] ?? 0) + row.amount;
  }

  // Every existing computePayroll call site (draft, export, publish, previous
  // period) builds its input from these employee rows. Carrying the totals on
  // the row keeps delivery pay correct without touching those UI files.
  const employeesWithDelivery = employees.map((employee) => ({
    ...employee,
    deliveryUnits: deliveryUnits[employee.code] ?? 0,
    deliveryExtras: deliveryExtras[employee.code] ?? 0,
  }));

  return {
    id: periodRow.id,
    period,
    employees: employeesWithDelivery,
    measures: {},
    rows: asRows<PayrollBnAttendanceRow>(rowsResult.data).map(mapAttendanceRow),
    adjustments: asRows<PayrollBnAdjustmentRow>(adjustmentsResult.data).map(mapAdjustmentRow),
    imports: asRows<PayrollBnAttendanceImportRow>(importsResult.data).map((row) => ({
      id: row.id,
      fileName: row.file_name,
      sha256: row.sha256,
      rowCount: toRowCount(row.row_count),
      importedAt: row.imported_at,
      source: normalizeImportSource(row.source),
    })),
    attendanceApprovedAt: periodRow.attendance_approved_at ?? null,
    deliveryUnitsByDay,
    deliveryUnits,
    deliveryExtraRows,
    deliveryExtras,
  };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export async function importAttendance(
  client: BepBnClient,
  input: BepBnImportInput,
): Promise<BepBnImportResult> {
  const { data, error } = await client.rpc("payroll_bn_import_attendance", {
    _period_id: input.periodId,
    _file_name: input.fileName,
    _sha256: input.sha256,
    _rows: input.rows.map(toAttendancePayloadRow),
  });
  if (error) fail(error);

  const row = firstRow(data);
  return {
    alreadyImported: Boolean(row?.already_imported),
    insertedRows: toRowCount(row?.inserted_rows),
  };
}

/** Read-only preview of a GPS attendance pull; never writes. */
export async function previewGpsAttendance(
  client: BepBnClient,
  periodId: string,
  from: string,
  to: string,
): Promise<GpsAttendancePreview> {
  const { data, error } = await client.rpc("preview_payroll_bn_gps_attendance", {
    _period_id: periodId,
    _from: from,
    _to: to,
  });
  if (error) fail(error);
  return mapGpsAttendancePreview(firstRow(data));
}

/** Import GPS attendance into the same storage as the machine file. */
export async function importGpsAttendance(
  client: BepBnClient,
  periodId: string,
  from: string,
  to: string,
): Promise<GpsAttendanceImportResult> {
  const { data, error } = await client.rpc("import_payroll_bn_gps_attendance", {
    _period_id: periodId,
    _from: from,
    _to: to,
  });
  if (error) fail(error);
  return mapGpsAttendanceImportResult(firstRow(data));
}

/**
 * Fill missing GPS days (up to yesterday ICT) for one unapproved, unlocked
 * period when an editor opens it. Returns the number of inserted rows; an
 * approved/locked period returns 0 without writing.
 */
export async function syncGpsAttendanceForPeriod(
  client: BepBnClient,
  periodId: string,
): Promise<number> {
  const { data, error } = await client.rpc("payroll_bn_sync_gps_attendance_for_period", {
    _period_id: periodId,
  });
  if (error) fail(error);
  return toRowCount(firstRow(data)?.inserted_rows);
}

/** Read-only per-employee attendance vs published-schedule comparison. */
export async function getPeriodScheduleSummary(
  client: BepBnClient,
  periodId: string,
): Promise<PeriodScheduleSummary> {
  const { data, error } = await client.rpc("get_payroll_bn_period_schedule_summary", {
    _period_id: periodId,
  });
  if (error) fail(error);
  return mapPeriodScheduleSummary(firstRow(data));
}

export async function addAdjustment(
  client: BepBnClient,
  periodId: string,
  input: BepBnAdjustmentInput,
): Promise<void> {
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason === "") {
    // Reject before touching the DB: the adjustment log always requires a reason.
    throw new Error("Bắt buộc ghi lý do điều chỉnh.");
  }

  // Delivery pay does not use work days / overtime / part-time hours. Reject
  // those fields for a driver instead of saving an adjustment that does nothing.
  if (input.field !== "net_pay") {
    const employeeResult = await client
      .from("payroll_bn_period_employees")
      .select("employment_type, group_name")
      .eq("period_id", periodId)
      .eq("employee_code", input.employeeCode)
      .maybeSingle();
    if (employeeResult.error) fail(employeeResult.error);
    const employeeRow = firstRow(employeeResult.data);
    if (
      employeeRow &&
      (employeeRow.employment_type === "delivery" || employeeRow.group_name === "Giao hàng")
    ) {
      throw new Error(
        "Nhân viên Giao hàng chỉ nhận điều chỉnh Thực nhận; dùng khoản phát sinh giao hàng cho các khoản khác.",
      );
    }
  }

  const { error } = await client
    .from("payroll_bn_adjustments")
    .insert(toAdjustmentInsertRow(periodId, { ...input, reason }));
  if (error) fail(error);
}

export async function lockPeriod(client: BepBnClient, periodId: string): Promise<void> {
  const { error } = await client.rpc("payroll_bn_set_period_locked", { _period_id: periodId });
  if (error) fail(error);
}

/**
 * Set the standard working days of each group for one open (draft) period.
 * The payroll is computed from these values, so they are chosen before the
 * attendance is approved. Each value must be a number in (0, 31].
 */
export async function setPeriodStandardDays(
  client: BepBnClient,
  periodId: string,
  standardDaysByGroup: Record<string, number>,
): Promise<void> {
  const entries = Object.entries(standardDaysByGroup);
  if (entries.length === 0) throw new Error("Chưa nhập ngày công chuẩn.");
  const clean: Record<string, number> = {};
  for (const [group, value] of entries) {
    const days = Number(value);
    if (!Number.isFinite(days) || days <= 0 || days > 31) {
      throw new Error(`Ngày công chuẩn của nhóm ${group} phải lớn hơn 0 và không quá 31.`);
    }
    clean[group] = Math.round(days * 100) / 100;
  }

  const { data, error } = await client
    .from("payroll_bn_periods")
    .update({ standard_days_by_group: clean })
    .eq("id", periodId)
    .eq("status", "draft")
    .select("id");
  if (error) fail(error);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error("Không lưu được ngày công chuẩn: kỳ lương đã chốt hoặc không tồn tại.");
  }
}

export async function createPeriod(
  client: BepBnClient,
  input: PayrollBnPeriodInput,
): Promise<string> {
  const { data, error } = await client
    .from("payroll_bn_periods")
    .insert(toPeriodInsertRow(input))
    .select("id")
    .single();
  if (error) fail(error);

  const id = (data as { id?: string } | null)?.id;
  if (!id) throw new Error("Không tạo được kỳ lương (không nhận được mã kỳ).");
  return id;
}

export async function upsertEmployee(
  client: BepBnClient,
  periodId: string,
  employee: PayrollEmployee,
): Promise<void> {
  const { error } = await client
    .from("payroll_bn_period_employees")
    .upsert(toEmployeeUpsertRow(periodId, employee), { onConflict: "period_id,employee_code" });
  if (error) fail(error);
}

// ---------------------------------------------------------------------------
// Delivery (Giao hàng) — units, extras and delivery_unit_base
// ---------------------------------------------------------------------------

export interface BepBnDeliveryExtraInput {
  employeeCode: string;
  amount: number;
  note: string;
  /** YYYY-MM-DD, or null for a period-level extra. */
  workDate?: string | null;
}

/** A delivery unit quantity must be non-negative and a multiple of 0.25. */
export function normalizeDeliveryUnits(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  const quarters = parsed * 4;
  if (Math.abs(quarters - Math.round(quarters)) > 1e-9) return null;
  return Math.round(quarters) / 4;
}

function mapDeliveryUnitRow(row: Record<string, unknown>): BepBnDeliveryUnitDay | null {
  const employeeCode = typeof row.employee_code === "string" ? row.employee_code : "";
  const deliveryDate = typeof row.delivery_date === "string" ? row.delivery_date : "";
  if (employeeCode === "" || deliveryDate === "") return null;
  return { employeeCode, deliveryDate, units: toOptionalNumber(row.units) ?? 0 };
}

/** Read the per-day delivery units of a date range (delivery_units_by_day). */
export async function getDeliveryUnitsByDay(
  client: BepBnClient,
  from: string,
  to: string,
): Promise<BepBnDeliveryUnitDay[]> {
  const { data, error } = await client.rpc("delivery_units_by_day", { p_from: from, p_to: to });
  if (error) fail(error);
  return asRows<Record<string, unknown>>(data)
    .map(mapDeliveryUnitRow)
    .filter((row): row is BepBnDeliveryUnitDay => row !== null);
}

export async function listDeliveryExtras(
  client: BepBnClient,
  periodId: string,
): Promise<BepBnDeliveryExtra[]> {
  const { data, error } = await client
    .from("payroll_bn_delivery_extras")
    .select("*")
    .eq("period_id", periodId)
    .order("created_at", { ascending: true });
  if (error) fail(error);
  return asRows<Record<string, unknown>>(data).map((row) => ({
    id: typeof row.id === "string" ? row.id : "",
    employeeCode: typeof row.employee_code === "string" ? row.employee_code : "",
    amount: toOptionalNumber(row.amount) ?? 0,
    note: typeof row.note === "string" ? row.note : "",
    workDate: typeof row.work_date === "string" ? row.work_date : null,
    createdBy: typeof row.created_by === "string" ? row.created_by : null,
    createdAt: typeof row.created_at === "string" ? row.created_at : "",
  })).filter((row) => row.id !== "" && row.employeeCode !== "");
}

/** Insert one delivery extra. A locked period is rejected by the DB trigger. */
export async function addDeliveryExtra(
  client: BepBnClient,
  periodId: string,
  input: BepBnDeliveryExtraInput,
): Promise<void> {
  const employeeCode = String(input.employeeCode ?? "").trim();
  if (employeeCode === "") throw new Error("Thiếu mã nhân viên.");
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount === 0) {
    throw new Error("Số tiền phát sinh giao hàng không hợp lệ.");
  }
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (note === "") throw new Error("Bắt buộc ghi lý do phát sinh giao hàng.");

  // Surface an input that cannot apply: only a delivery catalogue row may carry
  // a delivery extra. The DB trigger re-checks the same rule.
  const employeeResult = await client
    .from("payroll_bn_period_employees")
    .select("employment_type, group_name")
    .eq("period_id", periodId)
    .eq("employee_code", employeeCode)
    .maybeSingle();
  if (employeeResult.error) fail(employeeResult.error);
  const employeeRow = firstRow(employeeResult.data);
  if (
    employeeRow &&
    employeeRow.employment_type !== "delivery" &&
    employeeRow.group_name !== "Giao hàng"
  ) {
    throw new Error("Chỉ nhân viên nhóm Giao hàng mới có khoản phát sinh giao hàng.");
  }

  const { error } = await client.from("payroll_bn_delivery_extras").insert({
    period_id: periodId,
    employee_code: employeeCode,
    amount,
    note,
    work_date: input.workDate ?? null,
  });
  if (error) fail(error);
}

export async function deleteDeliveryExtra(
  client: BepBnClient,
  extraId: string,
): Promise<void> {
  const id = String(extraId ?? "").trim();
  if (id === "") throw new Error("Thiếu mã khoản phát sinh.");
  const { error } = await client.from("payroll_bn_delivery_extras").delete().eq("id", id);
  if (error) fail(error);
}

/**
 * Set (or clear with null) the delivery unit base of one employee in an open
 * period. The existing locked-period trigger rejects writes to a locked month.
 */
export async function setDeliveryUnitBase(
  client: BepBnClient,
  periodId: string,
  employeeCode: string,
  value: number | null,
): Promise<void> {
  const code = String(employeeCode ?? "").trim();
  if (code === "") throw new Error("Thiếu mã nhân viên.");
  let base: number | null = null;
  if (value !== null && value !== undefined) {
    base = normalizeDeliveryUnits(value);
    if (base === null) {
      throw new Error("Đơn giá công giao hàng phải lớn hơn hoặc bằng 0 và là bội của 0,25.");
    }
  }

  const { data, error } = await client
    .from("payroll_bn_period_employees")
    .update({ delivery_unit_base: base })
    .eq("period_id", periodId)
    .eq("employee_code", code)
    .select("id");
  if (error) fail(error);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error("Không lưu được đơn giá công giao hàng: nhân viên không thuộc kỳ hoặc kỳ đã chốt.");
  }
}

// ---------------------------------------------------------------------------
// Issue reviews and attendance approval
// ---------------------------------------------------------------------------

export async function listIssueReviews(
  client: BepBnClient,
  periodId: string,
): Promise<IssueReview[]> {
  const { data, error } = await client
    .from("payroll_bn_issue_reviews")
    .select("*")
    .eq("period_id", periodId)
    .order("work_date", { ascending: true });
  if (error) fail(error);

  return asRows<PayrollBnIssueReviewRow>(data).map(mapIssueReviewRow);
}

export async function upsertIssueReview(
  client: BepBnClient,
  periodId: string,
  input: BepBnIssueReviewInput,
): Promise<void> {
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (input.decision === "excluded" && note === "") {
    // Reject before touching the DB: dropping a row always needs a reason.
    throw new Error("Bắt buộc ghi ghi chú khi loại bỏ dòng chấm công.");
  }

  const { error } = await client
    .from("payroll_bn_issue_reviews")
    .upsert(
      toIssueReviewUpsertRow(periodId, { ...input, note: note === "" ? null : note }),
      { onConflict: "period_id,employee_code,work_date,issue_code" },
    );
  if (error) fail(error);
}

export async function setAttendanceApproved(
  client: BepBnClient,
  periodId: string,
  approved: boolean,
  knownImportedAt?: string | null,
): Promise<void> {
  // When the caller supplies the newest import it loaded, use the guarded
  // overload: the RPC rejects approval if a newer import appeared meanwhile.
  const args: Record<string, unknown> = {
    _period_id: periodId,
    _approved: approved,
  };
  if (knownImportedAt !== undefined) args._known_imported_at = knownImportedAt;

  const { error } = await client.rpc("payroll_bn_set_attendance_approved", args);
  if (error) fail(error);
}

// ---------------------------------------------------------------------------
// Period discovery
// ---------------------------------------------------------------------------

/**
 * Catalogue of the latest period whose date_from is before this period.
 * Returns [] when there is no earlier period.
 */
export async function loadPreviousCatalog(
  client: BepBnClient,
  periodId: string,
): Promise<PayrollEmployee[]> {
  const periodsResult = await client
    .from("payroll_bn_periods")
    .select("id, date_from")
    .order("date_from", { ascending: false });
  if (periodsResult.error) fail(periodsResult.error);

  const periods = asRows<{ id: string; date_from: string }>(periodsResult.data);
  const current = periods.find((period) => period.id === periodId);
  if (!current) return [];
  const previous = periods.find((period) => period.date_from < current.date_from);
  if (!previous) return [];

  const employeesResult = await client
    .from("payroll_bn_period_employees")
    .select("*")
    .eq("period_id", previous.id)
    .order("employee_code", { ascending: true });
  if (employeesResult.error) fail(employeesResult.error);

  return asRows<PayrollBnEmployeeRow>(employeesResult.data).map((row) =>
    mapEmployeeRow(row, previous.date_from),
  );
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function lastDayOfMonth(year: number, month: number): string {
  const day = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Open (or return) the payroll period of a month. `null`/omitted means the
 * current month on the server (Asia/Ho_Chi_Minh).
 */
export async function openPeriod(
  client: BepBnClient,
  month?: string | null,
): Promise<PayrollBnOpenPeriodResult> {
  const { data, error } = await client.rpc("payroll_bn_open_period", {
    _month: month ?? null,
  });
  if (error) fail(error);
  return mapOpenPeriodResult(firstRow(data));
}

/** Read-only probe of the current Vietnam month used to show the open action. */
export async function getCurrentPeriod(client: BepBnClient): Promise<PayrollBnCurrentPeriod> {
  const { data, error } = await client.rpc("get_payroll_bn_current_period");
  if (error) fail(error);
  return mapCurrentPeriod(firstRow(data));
}

/**
 * Find (or create) the payroll period that covers the month of the rows.
 * The month comes from the earliest date; rows spanning two months are refused.
 */
export async function ensurePeriodForRows(
  client: BepBnClient,
  rows: readonly AttendanceRow[],
): Promise<string> {
  const dates = rows
    .map((row) => row.date)
    .filter((date) => typeof date === "string" && date.length >= 10)
    .sort();
  if (dates.length === 0) {
    throw new Error("Không có ngày chấm công để xác định kỳ lương.");
  }

  const first = dates[0];
  const last = dates[dates.length - 1];
  if (first.slice(0, 7) !== last.slice(0, 7)) {
    throw new Error("File chấm công trải qua nhiều tháng, không xác định được một kỳ lương.");
  }

  const yearText = first.slice(0, 4);
  const monthText = first.slice(5, 7);
  const year = Number(yearText);
  const month = Number(monthText);
  const dateFrom = `${yearText}-${monthText}-01`;
  const dateTo = lastDayOfMonth(year, month);

  const existing = await client
    .from("payroll_bn_periods")
    .select("id")
    .eq("date_from", dateFrom)
    .eq("date_to", dateTo)
    .maybeSingle();
  if (existing.error) fail(existing.error);
  const existingId = (existing.data as { id?: string } | null)?.id;
  if (existingId) return existingId;

  return createPeriod(client, {
    code: `T${monthText}.${yearText}`,
    name: `Kỳ lương tháng ${monthText}/${yearText} — Bếp BN`,
    dateFrom,
    dateTo,
    standardDaysByGroup: { "Văn phòng": 22, "Bếp bánh": 26, "Bếp Tân Tạo": 26, "Bán hàng": 26, "Kho BN": 26, "Giao hàng": 26 },
    holidays: [],
  });
}

// ---------------------------------------------------------------------------
// Payslip portal: employee contacts + publishing
// ---------------------------------------------------------------------------

/**
 * Normalise a Vietnamese mobile number to 84xxxxxxxxx, or null when it is not a
 * valid mobile. Same semantics as normalizeDealerPhone.
 */
export function normalizePayslipPhone(input: unknown): string | null {
  const raw = String(input ?? "").trim();
  if (!raw) return null;

  let digits = raw.replace(/[^\d+]/g, "");
  if (digits.startsWith("+84")) digits = `84${digits.slice(3)}`;
  digits = digits.replace(/\D/g, "");

  if (digits.startsWith("0084")) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = `84${digits.slice(1)}`;

  return /^84(3|5|7|8|9)\d{8}$/.test(digits) ? digits : null;
}

export async function fetchEmployeeContacts(client: BepBnClient): Promise<BepBnEmployeeContact[]> {
  const { data, error } = await client
    .from("payroll_bn_employee_contacts")
    .select("employee_code, phone_normalized, active")
    .order("employee_code", { ascending: true });
  if (error) fail(error);

  return asRows<{ employee_code: string; phone_normalized: string; active?: boolean | null }>(data).map((row) => ({
    employeeCode: row.employee_code,
    phone: row.phone_normalized,
    active: row.active !== false,
  }));
}

export async function upsertEmployeeContact(
  client: BepBnClient,
  input: BepBnEmployeeContactInput,
): Promise<void> {
  const employeeCode = String(input.employeeCode ?? "").trim();
  if (employeeCode === "") {
    throw new Error("Thiếu mã nhân viên.");
  }

  const phone = normalizePayslipPhone(input.phone);
  if (!phone) {
    throw new Error("Số điện thoại không hợp lệ. Vui lòng nhập số di động Việt Nam.");
  }

  const { error } = await client
    .from("payroll_bn_employee_contacts")
    .upsert(
      { employee_code: employeeCode, phone_normalized: phone, active: Boolean(input.active) },
      { onConflict: "employee_code" },
    );
  if (error) fail(error);
}

export async function deleteEmployeeContact(client: BepBnClient, employeeCode: string): Promise<void> {
  const code = String(employeeCode ?? "").trim();
  if (code === "") {
    throw new Error("Thiếu mã nhân viên.");
  }

  const { error } = await client
    .from("payroll_bn_employee_contacts")
    .delete()
    .eq("employee_code", code);
  if (error) fail(error);
}

export async function fetchEmployeeBankAccounts(
  client: BepBnClient,
): Promise<BepBnEmployeeBankAccount[]> {
  const { data, error } = await client.rpc("list_payroll_bn_employee_bank_accounts");
  if (error) fail(error);

  return asRows<Record<string, unknown>>(data)
    .map((row) => ({
      employeeCode: typeof row.employee_code === "string" ? row.employee_code : "",
      bankName: typeof row.bank_name === "string" ? row.bank_name : "",
      accountNumber: typeof row.account_number === "string" ? row.account_number : "",
      accountHolder: typeof row.account_holder === "string" ? row.account_holder : "",
      updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
    }))
    .filter((row) => row.employeeCode !== "");
}

export async function upsertEmployeeBankAccount(
  client: BepBnClient,
  input: BepBnEmployeeBankAccountInput,
): Promise<void> {
  const employeeCode = String(input.employeeCode ?? "").trim();
  if (employeeCode === "") {
    throw new Error("Thiếu mã nhân viên.");
  }

  // The RPC normalises whitespace, strips separators from the account number
  // and uppercases the holder, so send the operator's input unchanged.
  const { error } = await client.rpc("upsert_payroll_bn_employee_bank_account", {
    p_employee_code: employeeCode,
    p_bank_name: input.bankName,
    p_account_number: input.accountNumber,
    p_account_holder: input.accountHolder,
  });
  if (error) fail(error);
}

export async function deleteEmployeeBankAccount(
  client: BepBnClient,
  employeeCode: string,
): Promise<void> {
  const code = String(employeeCode ?? "").trim();
  if (code === "") {
    throw new Error("Thiếu mã nhân viên.");
  }

  const { error } = await client.rpc("delete_payroll_bn_employee_bank_account", {
    p_employee_code: code,
  });
  if (error) fail(error);
}

/** Validate a manual shift start as HH:MM (00:00–23:59). */
export function normalizeShiftStart(input: unknown): string | null {
  const text = String(input ?? "").trim();
  return /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(text) ? text : null;
}

export async function listEmployeeShifts(client: BepBnClient): Promise<BepBnEmployeeShift[]> {
  const { data, error } = await client
    .from("payroll_bn_employee_shifts")
    .select("employee_code, shift_start")
    .order("employee_code", { ascending: true });
  if (error) fail(error);

  return asRows<{ employee_code: string; shift_start: string }>(data).map((row) => ({
    employeeCode: row.employee_code,
    shiftStart: String(row.shift_start ?? "").slice(0, 5),
  }));
}

export async function upsertEmployeeShift(
  client: BepBnClient,
  input: BepBnEmployeeShiftInput,
): Promise<void> {
  const employeeCode = String(input.employeeCode ?? "").trim();
  if (employeeCode === "") {
    throw new Error("Thiếu mã nhân viên.");
  }

  const shiftStart = normalizeShiftStart(input.shiftStart);
  if (!shiftStart) {
    throw new Error("Giờ vào ca không hợp lệ. Vui lòng nhập HH:MM (00:00–23:59).");
  }

  const { error } = await client
    .from("payroll_bn_employee_shifts")
    .upsert(
      { employee_code: employeeCode, shift_start: shiftStart },
      { onConflict: "employee_code" },
    );
  if (error) fail(error);
}

export async function deleteEmployeeShift(client: BepBnClient, employeeCode: string): Promise<void> {
  const code = String(employeeCode ?? "").trim();
  if (code === "") {
    throw new Error("Thiếu mã nhân viên.");
  }

  const { error } = await client
    .from("payroll_bn_employee_shifts")
    .delete()
    .eq("employee_code", code);
  if (error) fail(error);
}

/** Convert a publish RPC error into a message an operator can act on. */
export function describePublishPayslipsError(error: unknown): string {
  const raw = (error ?? {}) as DbErrorLike;
  const code = typeof raw.code === "string" ? raw.code : "";
  const message = typeof raw.message === "string" ? raw.message : "";

  if (message.includes("payroll_bn_publish_owner_only") || code === "42501") {
    return "Chỉ chủ sở hữu mới được phát hành phiếu lương.";
  }
  if (message.includes("payroll_bn_period_not_locked") || code === "55006") {
    return "Chỉ phát hành được phiếu lương của kỳ đã chốt.";
  }
  if (message.includes("payroll_bn_payslip_employee_not_in_period") || code === "22023") {
    return "Có nhân viên không thuộc kỳ lương, không thể phát hành phiếu lương.";
  }
  return describeDbError(error);
}

/** Publish (replace) the payslips of a locked period; returns the row count. */
export async function publishPayslips(
  client: BepBnClient,
  periodId: string,
  payslips: readonly PayslipRecord[],
): Promise<number> {
  const { data, error } = await client.rpc("payroll_bn_publish_payslips", {
    _period_id: periodId,
    _payslips: toPublishPayload(payslips),
  });
  if (error) throw new Error(describePublishPayslipsError(error));
  return toRowCount(data);
}

export async function fetchPublishedPayslipCount(
  client: BepBnClient,
  periodId: string,
): Promise<number> {
  const { data, error } = await client
    .from("payroll_bn_payslips")
    .select("id")
    .eq("period_id", periodId);
  if (error) fail(error);
  return asRows<{ id: string }>(data).length;
}
