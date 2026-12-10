// Attendance review workbook for the Bếp BN payroll (pre-approval).
//
// Pure and framework-free: the caller passes exactly the inputs the payroll
// draft already uses (period, catalogue, attendance, measures, adjustments and
// reviewer decisions) and gets back the summary + daily sheets. Work-day
// figures always come from computePayroll on the review-applied rows, so the
// review sheet can never disagree with the payroll engine.

import * as XLSX from "xlsx";

import { applyIssueReviews, type IssueReview } from "./issue-review.ts";
import { aggregateAttendance, computePayroll } from "./engine.ts";
import { rationalToNumber } from "./money.ts";
import { resolveRulesConfig } from "./rules-config.ts";
import type {
  AttendanceRow,
  PayrollAdjustment,
  PayrollEmployee,
  PayrollEmployeeMeasures,
  PayrollGroup,
  PayrollPeriod,
} from "./types.ts";

/** Review groups in the order used by the summary sheet. */
export const ATTENDANCE_REVIEW_GROUPS: readonly PayrollGroup[] = [
  "Bếp bánh",
  "Bếp Tân Tạo",
  "Bán hàng",
  "Kho BN",
  "Giao hàng",
  "Văn phòng",
];

export const ATTENDANCE_REVIEW_SUMMARY_HEADER = [
  "Nhóm",
  "Mã NV",
  "Họ tên",
  "Ngày công chuẩn",
  "Ngày công",
  "Ngày lễ",
  "Đi trễ (lần)",
  "Ngày thiếu giờ vào/ra",
  "Ngày không tính",
  "Ghi chú",
];

export interface AttendanceReviewInput {
  period: PayrollPeriod;
  employees: readonly PayrollEmployee[];
  rows: readonly AttendanceRow[];
  measures?: Record<string, PayrollEmployeeMeasures>;
  adjustments?: readonly PayrollAdjustment[];
  issueReviews?: readonly IssueReview[];
  /** Empty or omitted → every group. */
  groups?: readonly PayrollGroup[];
  approved: boolean;
}

export interface AttendanceReviewSheets {
  summary: (string | number)[][];
  daily: (string | number)[][];
}

const quantityFormat = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 2 });

function formatQuantity(value: Parameters<typeof rationalToNumber>[0]): string {
  return quantityFormat.format(rationalToNumber(value));
}

/** The groups that actually have at least one employee, in review order. */
export function groupsPresent(
  employees: readonly Pick<PayrollEmployee, "group">[],
): PayrollGroup[] {
  const present = new Set(employees.map((employee) => employee.group));
  return ATTENDANCE_REVIEW_GROUPS.filter((group) => present.has(group));
}

/** ISO YYYY-MM-DD → dd/mm. */
function dayMonth(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
}

/** HH:MM:SS / HH:MM → HH:MM. */
function hourMinute(value: string): string {
  return value.slice(0, 5);
}

/** Inclusive ISO date range, using UTC so the host timezone never matters. */
function datesBetween(from: string, to: string): string[] {
  const dates: string[] = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cursor <= end) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

/** Filter to the selected groups, keeping the canonical group order. */
function selectedGroups(groups: readonly PayrollGroup[] | undefined): PayrollGroup[] {
  if (!groups || groups.length === 0) return [...ATTENDANCE_REVIEW_GROUPS];
  const wanted = new Set(groups);
  return ATTENDANCE_REVIEW_GROUPS.filter((group) => wanted.has(group));
}

function groupOrder(group: PayrollGroup): number {
  const index = ATTENDANCE_REVIEW_GROUPS.indexOf(group);
  return index < 0 ? ATTENDANCE_REVIEW_GROUPS.length : index;
}

/** Sort by group (review order), then by employee code. */
function selectedEmployees(
  employees: readonly PayrollEmployee[],
  groups: readonly PayrollGroup[],
): PayrollEmployee[] {
  const wanted = new Set(groups);
  return employees
    .filter((employee) => wanted.has(employee.group))
    .slice()
    .sort(
      (a, b) =>
        groupOrder(a.group) - groupOrder(b.group) || a.code.localeCompare(b.code),
    );
}

/** True when the selection covers every group that has employees. */
function coversAllGroups(employees: readonly Pick<PayrollEmployee, "group">[], groups: readonly PayrollGroup[]): boolean {
  if (groups.length === ATTENDANCE_REVIEW_GROUPS.length) return true;
  const wanted = new Set(groups);
  return groupsPresent(employees).every((group) => wanted.has(group));
}

function titleRows(input: AttendanceReviewInput, groups: readonly PayrollGroup[]): (string | number)[][] {
  const allGroups = coversAllGroups(input.employees, groups);
  const groupText = allGroups ? "Tất cả nhóm" : groups.join(", ");
  return [
    [`BẢNG CHẤM CÔNG ${input.period.name} — ${groupText}`],
    [input.approved ? "Đã duyệt bảng chấm công" : "Bản xem trước — chưa duyệt"],
  ];
}

function appendSuffix(text: string, suffix: string): string {
  return text === "" ? suffix.trim() : `${text}${suffix}`;
}

function spanText(row: Pick<AttendanceRow, "checkIn" | "checkOut">): string {
  if (row.checkIn && row.checkOut) {
    return `${hourMinute(row.checkIn)}–${hourMinute(row.checkOut)}`;
  }
  if (row.checkIn) return `${hourMinute(row.checkIn)}–?`;
  if (row.checkOut) return `?–${hourMinute(row.checkOut)}`;
  return "";
}

/**
 * One date can have several rows (split punch / re-import). Keep every complete
 * pair so a 06:00–08:00 + 17:00–19:00 day never becomes 06:00–19:00; only merge
 * a lone check-in with a lone check-out into one span.
 */
function dayCell(rows: readonly AttendanceRow[]): string {
  const complete = rows.filter((row) => row.checkIn && row.checkOut);
  const oneSided = rows.filter((row) => Boolean(row.checkIn) !== Boolean(row.checkOut));
  if (complete.length > 1 || (complete.length === 1 && oneSided.length > 0)) {
    const spans = [...complete, ...oneSided].map(spanText).filter(Boolean);
    const firstTime = (span: string) => span.replace(/^\?–/, "");
    return [...new Set(spans)].sort((a, b) => firstTime(a).localeCompare(firstTime(b))).join("; ");
  }
  if (complete.length === 1) return spanText(complete[0]);
  const checkIns = oneSided.map((row) => row.checkIn).filter((time): time is string => Boolean(time));
  const checkOuts = oneSided.map((row) => row.checkOut).filter((time): time is string => Boolean(time));
  if (checkIns.length > 0 && checkOuts.length > 0) {
    return `${hourMinute(checkIns.sort()[0])}–${hourMinute(checkOuts.sort().at(-1)!)}`;
  }
  return oneSided.map(spanText).filter(Boolean).join("; ");
}

/**
 * Build the review workbook rows. The payroll figures are computed from
 * `applyIssueReviews(rows, issueReviews)` exactly like BepBnPayrollPanel.
 */
export function buildAttendanceReviewRows(input: AttendanceReviewInput): AttendanceReviewSheets {
  const {
    period,
    rows,
    measures = {},
    adjustments = [],
    issueReviews = [],
  } = input;
  const groups = selectedGroups(input.groups);
  const employees = selectedEmployees(input.employees, groups);

  const reviewedRows = applyIssueReviews(rows, issueReviews);
  const result = computePayroll({
    period,
    employees,
    rows: reviewedRows,
    measures,
    adjustments,
  });
  const linesByCode = new Map(result.employees.map((line) => [line.employeeCode, line]));

  const excludedKeys = new Set<string>();
  const excludedByEmployee = new Map<string, Map<string, string[]>>();
  for (const review of issueReviews) {
    if (review.decision !== "excluded") continue;
    excludedKeys.add(`${review.employeeCode}|${review.workDate}`);
    const byDate = excludedByEmployee.get(review.employeeCode) ?? new Map<string, string[]>();
    const reasons = byDate.get(review.workDate) ?? [];
    const reason = review.note?.trim();
    // One date can have several excluded issue codes with the same note.
    if (reason && !reasons.includes(reason)) reasons.push(reason);
    byDate.set(review.workDate, reasons);
    excludedByEmployee.set(review.employeeCode, byDate);
  }

  const rowsByEmployee = new Map<string, AttendanceRow[]>();
  const rawRowsByDate = new Map<string, AttendanceRow[]>();
  for (const row of rows) {
    const list = rowsByEmployee.get(row.employeeCode) ?? [];
    list.push(row);
    rowsByEmployee.set(row.employeeCode, list);
    const key = `${row.employeeCode}|${row.date}`;
    const dayRows = rawRowsByDate.get(key) ?? [];
    dayRows.push(row);
    rawRowsByDate.set(key, dayRows);
  }

  const reviewedRowsByEmployee = new Map<string, AttendanceRow[]>();
  const reviewedPunchesByDate = new Map<string, { hasIn: boolean; hasOut: boolean }>();
  for (const row of reviewedRows) {
    const list = reviewedRowsByEmployee.get(row.employeeCode) ?? [];
    list.push(row);
    reviewedRowsByEmployee.set(row.employeeCode, list);
    const key = `${row.employeeCode}|${row.date}`;
    const punch = reviewedPunchesByDate.get(key) ?? { hasIn: false, hasOut: false };
    punch.hasIn = punch.hasIn || Boolean(row.checkIn);
    punch.hasOut = punch.hasOut || Boolean(row.checkOut);
    reviewedPunchesByDate.set(key, punch);
  }

  const rules = resolveRulesConfig(period.rules);
  const holidaySet = new Set(period.holidays);
  const lateEffectiveFrom = rules.lateDeduction.enabled
    ? rules.lateDeduction.effectiveFrom
    : null;

  /** "03/09: lý do" per excluded date, joined in date order. */
  const excludedText = (employeeCode: string): string => {
    const byDate = excludedByEmployee.get(employeeCode);
    if (!byDate) return "";
    return [...byDate.keys()]
      .sort()
      .map((date) => {
        const reasons = byDate.get(date) ?? [];
        return reasons.length > 0
          ? `${dayMonth(date)}: ${reasons.join("; ")}`
          : dayMonth(date);
      })
      .join("; ");
  };

  const isDelivery = (line: { group: PayrollGroup; employmentType: string }): boolean =>
    line.group === "Giao hàng" || line.employmentType === "delivery";

  const DAY_FLAG_NOTES: Record<string, string> = {
    office_default_days: "Không có chấm công: mặc định ngày công chuẩn",
    work_days_adjusted: "Điều chỉnh ngày công",
    paid_work_days_adjusted: "Điều chỉnh ngày công tính lương",
    short_shift: "Có ca ngắn (dưới 1 công)",
    plus_one_day: "Cộng thêm 1 ngày công",
    terminated: "Nghỉ việc trong kỳ",
    not_in_period: "Ngoài thời gian làm việc trong kỳ",
    holiday_excluded: "Không cộng ngày lễ",
    holiday_before_start: "Có ngày lễ ngoài thời gian làm việc",
    left_in_period: "Nghỉ trong kỳ",
  };

  // The engine intentionally has no day count for part-time (paid hourly) or
  // delivery (paid per delivery unit). Keep the engine value, but explain it and
  // mark every flag/measure that changes the day figure.
  const workNote = (line: { group: PayrollGroup; employmentType: string; flags: string[]; partTimeHours: Parameters<typeof rationalToNumber>[0]; deliveryUnits: Parameters<typeof rationalToNumber>[0]; actualWorkDays: Parameters<typeof rationalToNumber>[0]; workDays: Parameters<typeof rationalToNumber>[0] }, employeeCode: string): string => {
    const parts: string[] = [];
    const add = (text: string) => {
      if (text !== "" && !parts.includes(text)) parts.push(text);
    };
    if (isDelivery(line)) {
      add(`Giao hàng: ${formatQuantity(line.deliveryUnits)} công · không áp dụng ngày công`);
    } else if (line.employmentType === "part_time") {
      add(`Part-time: ${formatQuantity(line.partTimeHours)} giờ`);
    }
    for (const flag of line.flags) {
      const note = DAY_FLAG_NOTES[flag];
      if (note) add(note);
    }
    const manual = measures[employeeCode]?.actualWorkDays;
    if (manual?.source === "manual") {
      add(`Ngày công nhập tay: ${quantityFormat.format(Number(manual.value))}`);
    }
    if (line.flags.includes("paid_work_days_adjusted")) {
      add(`Ngày công tính lương: ${formatQuantity(line.workDays)}`);
    }
    if (line.flags.includes("part_time_hours_adjusted")) add("Điều chỉnh giờ part-time");
    const punched = (row: AttendanceRow) => Boolean(row.checkIn || row.checkOut);
    const rawCount = (rowsByEmployee.get(employeeCode) ?? []).filter(punched).length;
    const reviewedCount = (reviewedRowsByEmployee.get(employeeCode) ?? []).filter(punched).length;
    if (
      line.flags.includes("office_default_days") &&
      rawCount > 0 &&
      reviewedCount === 0
    ) {
      add("Cảnh báo: mọi chấm công bị không tính, ngày công đang theo mặc định văn phòng");
    }
    return parts.join("; ");
  };

  const dailyWorkDays = (line: { group: PayrollGroup; employmentType: string; actualWorkDays: Parameters<typeof rationalToNumber>[0]; partTimeHours: Parameters<typeof rationalToNumber>[0] }): string | number => {
    const actual = quantityFormat.format(rationalToNumber(line.actualWorkDays));
    if (isDelivery(line)) return `${actual} (không áp dụng ngày công)`;
    if (line.employmentType === "part_time") return `${actual} (PT ${formatQuantity(line.partTimeHours)} giờ)`;
    return rationalToNumber(line.actualWorkDays);
  };

  const summary: (string | number)[][] = [...titleRows(input, groups), ATTENDANCE_REVIEW_SUMMARY_HEADER];
  for (const employee of employees) {
    const line = linesByCode.get(employee.code);
    if (!line) continue;
    const employeeRows = reviewedRowsByEmployee.get(employee.code) ?? [];
    const employeeDates = new Set(employeeRows.map((row) => row.date));
    let missing = 0;
    for (const date of employeeDates) {
      const punch = reviewedPunchesByDate.get(`${employee.code}|${date}`);
      // Combine every row of the date; excluded days never reach payroll.
      if (punch && punch.hasIn !== punch.hasOut) missing += 1;
    }

    let lateCount = 0;
    // Payroll skips late deduction for part-time, delivery and some leavers;
    // count only what the engine actually deducted.
    if (rules.lateDeduction.enabled && line.lateMinutesDeducted > 0) {
      // Match the engine's late filters: effective date, holidays, zero-credit
      // days (short shift) and only dates still present after "không tính".
      const zeroCreditDates = new Set(
        aggregateAttendance(employeeRows, period)
          .shortShiftDayCredits.filter((day) => day.credit === 0)
          .map((day) => day.date),
      );
      const lateDates = new Set<string>();
      for (const row of employeeRows) {
        if (lateEffectiveFrom && row.date < lateEffectiveFrom) continue;
        if (holidaySet.has(row.date)) continue;
        if (zeroCreditDates.has(row.date)) continue;
        if (!row.checkIn && !row.checkOut) continue;
        if (
          typeof row.lateMinutes === "number" &&
          Number.isFinite(row.lateMinutes) &&
          Math.trunc(row.lateMinutes) >= 1
        ) {
          lateDates.add(row.date);
        }
      }
      lateCount = lateDates.size;
    }

    summary.push([
      employee.group,
      employee.code,
      employee.name,
      rationalToNumber(line.standardDays),
      rationalToNumber(line.actualWorkDays),
      rationalToNumber(line.holidayPayDays),
      lateCount,
      missing,
      excludedText(employee.code),
      workNote(line, employee.code),
    ]);
  }

  // An unmatched punch code is invisible in the employee loops. When every
  // group is exported, surface it so the reviewer can add the employee first.
  const catalogue = new Set(input.employees.map((employee) => employee.code));
  if (coversAllGroups(input.employees, groups)) {
    const unmatched = new Map<string, { name: string; dates: Set<string> }>();
    for (const row of rows) {
      if (catalogue.has(row.employeeCode)) continue;
      if (!row.checkIn && !row.checkOut) continue;
      const entry = unmatched.get(row.employeeCode) ?? {
        name: row.employeeName,
        dates: new Set<string>(),
      };
      entry.dates.add(row.date);
      unmatched.set(row.employeeCode, entry);
    }
    if (unmatched.size > 0) {
      summary.push([]);
      summary.push(["Chấm công chưa có trong danh mục"]);
      for (const [code, entry] of [...unmatched.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        summary.push([
          "Chưa có trong danh mục",
          code,
          entry.name,
          "",
          "",
          "",
          "",
          "",
          "",
          `Có chấm công: ${[...entry.dates].sort().map(dayMonth).join(", ")}`,
        ]);
      }
    }
  }

  const dates = datesBetween(period.dateFrom, period.dateTo);

  const dailyHeader = ["Mã NV", "Họ tên", ...dates.map(dayMonth), "Ngày công"];
  const daily: (string | number)[][] = [...titleRows(input, groups), dailyHeader];
  for (const employee of employees) {
    const line = linesByCode.get(employee.code);
    if (!line) continue;
    const cells = dates.map((date) => {
      let text = dayCell(rawRowsByDate.get(`${employee.code}|${date}`) ?? []);
      if (excludedKeys.has(`${employee.code}|${date}`)) {
        text = appendSuffix(text, " (KT)");
      }
      if (holidaySet.has(date)) {
        text = appendSuffix(text, " (Lễ)");
      }
      return text;
    });
    daily.push([
      employee.code,
      employee.name,
      ...cells,
      dailyWorkDays(line),
    ]);
  }

  return { summary, daily };
}

/** ASCII-safe slug, used only for the download file name. */
function asciiSlug(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function groupsSlug(groups: readonly PayrollGroup[] | undefined): string {
  if (!groups || groups.length === 0) return "tat-ca";
  const wanted = new Set(groups);
  const ordered = ATTENDANCE_REVIEW_GROUPS.filter((group) => wanted.has(group));
  if (ordered.length === ATTENDANCE_REVIEW_GROUPS.length) return "tat-ca";
  const source = ordered.length > 0 ? ordered : groups;
  const slug = source.map(asciiSlug).filter(Boolean).join("-");
  return slug === "" ? "tat-ca" : slug;
}

/** cham-cong-<period code>-<group slug | tat-ca>.xlsx */
export function attendanceReviewFileName(
  period: PayrollPeriod,
  groups?: readonly PayrollGroup[],
): string {
  const code =
    period.code.replace(/[^A-Za-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "") || "ky";
  return `cham-cong-${code}-${groupsSlug(groups)}.xlsx`;
}

function setColumnWidths(sheet: XLSX.WorkSheet, widths: number[]): void {
  sheet["!cols"] = widths.map((wch) => ({ wch }));
}

const SUMMARY_WIDTHS = [14, 10, 26, 16, 12, 10, 12, 18, 42, 30];
const DAILY_WIDTHS = { code: 10, name: 26, day: 13, total: 10 };

interface FrozenPane {
  xSplit: number;
  ySplit: number;
}

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

/**
 * SheetJS 0.20 writes sheet views but not freeze panes (the community build
 * ignores `!freeze`). Its CFB helper can read and rewrite the xlsx zip, so the
 * generated sheet XML gets the pane without pulling in another dependency.
 */
function freezeHeaders(bytes: ArrayBuffer, panes: FrozenPane[]): ArrayBuffer {
  const cfb = XLSX.CFB.read(new Uint8Array(bytes), { type: "array" });
  panes.forEach((pane, index) => {
    const suffix = `xl/worksheets/sheet${index + 1}.xml`;
    const fileIndex = (cfb.FullPaths as string[]).findIndex((path) => path.endsWith(suffix));
    if (fileIndex < 0) return;
    const file = cfb.FileIndex[fileIndex];
    const xml = textDecoder.decode(file.content as Uint8Array);
    const topLeftCell = `${XLSX.utils.encode_col(pane.xSplit)}${pane.ySplit + 1}`;
    const activePane = pane.xSplit > 0 ? "bottomRight" : "bottomLeft";
    const view =
      `<pane${pane.xSplit > 0 ? ` xSplit="${pane.xSplit}"` : ""} ySplit="${pane.ySplit}"` +
      ` topLeftCell="${topLeftCell}" activePane="${activePane}" state="frozen"/>` +
      `<selection pane="${activePane}" activeCell="${topLeftCell}" sqref="${topLeftCell}"/>`;
    const frozen = xml
      .replace(
        /<sheetView\b([^>]*)\/>/,
        (_match, attributes: string) => `<sheetView${attributes}>${view}</sheetView>`,
      )
      .replace(
        /<sheetView\b([^>]*)>([\s\S]*?)<\/sheetView>/,
        (match, attributes: string, inner: string) =>
          inner.includes("<pane") ? match : `<sheetView${attributes}>${view}${inner}</sheetView>`,
      );
    file.content = textEncoder.encode(frozen);
    file.size = (file.content as Uint8Array).length;
  });
  const output = XLSX.CFB.write(cfb, { fileType: "zip", type: "array", compression: false });
  if (output instanceof ArrayBuffer) return output;
  const view = output as Uint8Array;
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
}

/** Builds the workbook bytes; the caller decides how to download them. */
export function buildAttendanceReviewWorkbook({
  summary,
  daily,
}: AttendanceReviewSheets): ArrayBuffer {
  const workbook = XLSX.utils.book_new();

  const summarySheet = XLSX.utils.aoa_to_sheet(summary);
  setColumnWidths(summarySheet, SUMMARY_WIDTHS);
  (summarySheet as unknown as Record<string, unknown>)["!freeze"] = { xSplit: 0, ySplit: 3 };
  XLSX.utils.book_append_sheet(workbook, summarySheet, "Tổng hợp");

  const dailySheet = XLSX.utils.aoa_to_sheet(daily);
  const dayColumns = Math.max(0, (daily[2]?.length ?? 2) - 3);
  setColumnWidths(dailySheet, [
    DAILY_WIDTHS.code,
    DAILY_WIDTHS.name,
    ...Array.from({ length: dayColumns }, () => DAILY_WIDTHS.day),
    DAILY_WIDTHS.total,
  ]);
  (dailySheet as unknown as Record<string, unknown>)["!freeze"] = { xSplit: 2, ySplit: 3 };
  XLSX.utils.book_append_sheet(workbook, dailySheet, "Chi tiết theo ngày");

  const bytes = XLSX.write(workbook, {
    type: "array",
    bookType: "xlsx",
    compression: false,
  }) as ArrayBuffer;
  // Freeze the title/status/header rows; the daily sheet also keeps the two
  // employee columns visible while scrolling through the month.
  return freezeHeaders(bytes, [
    { xSplit: 0, ySplit: 3 },
    { xSplit: 2, ySplit: 3 },
  ]);
}
