import assert from "node:assert/strict";
import test from "node:test";
import * as XLSX from "xlsx";

import {
  ATTENDANCE_REVIEW_GROUPS,
  attendanceReviewFileName,
  buildAttendanceReviewRows,
  buildAttendanceReviewWorkbook,
  groupsPresent,
  type AttendanceReviewInput,
} from "./attendance-review-export.ts";
import { computePayroll } from "./engine.ts";
import { applyIssueReviews, type IssueReview } from "./issue-review.ts";
import { rationalToNumber } from "./money.ts";
import { resolveRulesConfig } from "./rules-config.ts";
import {
  T09_REAL_EMPLOYEES,
  T09_REAL_ROWS,
} from "./payroll-bn-t09-real.fixture.ts";
import {
  MISSIONS_T09_EMPLOYEES,
  MISSIONS_T09_PERIOD,
  MISSIONS_T09_ROWS,
} from "./t09-attendance.fixture.ts";
import type { AttendanceRow, PayrollEmployee } from "./types.ts";

const MISSION_ROWS: AttendanceRow[] = MISSIONS_T09_ROWS.map((row) => ({
  ...row,
  department: null,
}));

function baseInput(overrides: Partial<AttendanceReviewInput> = {}): AttendanceReviewInput {
  return {
    period: MISSIONS_T09_PERIOD,
    employees: MISSIONS_T09_EMPLOYEES,
    rows: MISSION_ROWS,
    measures: {},
    adjustments: [],
    issueReviews: [],
    approved: false,
    ...overrides,
  };
}

/** Employee rows, skipping the title / status / header rows. */
function summaryEmployees(sheets: ReturnType<typeof buildAttendanceReviewRows>): (string | number)[][] {
  return sheets.summary.slice(3);
}

function summaryByCode(
  sheets: ReturnType<typeof buildAttendanceReviewRows>,
): Map<string, (string | number)[]> {
  return new Map(summaryEmployees(sheets).map((row) => [String(row[1]), row]));
}

function dailyByCode(
  sheets: ReturnType<typeof buildAttendanceReviewRows>,
): Map<string, (string | number)[]> {
  return new Map(sheets.daily.slice(3).map((row) => [String(row[0]), row]));
}

/** Column index of one ISO date in the daily sheet (2 fixed columns before dates). */
function dayColumn(iso: string): number {
  const [year, month, day] = iso.split("-").map(Number);
  const start = new Date(`${MISSIONS_T09_PERIOD.dateFrom}T00:00:00Z`);
  const current = new Date(Date.UTC(year, month - 1, day));
  const days = Math.round((current.getTime() - start.getTime()) / 86_400_000);
  return 2 + days;
}

function assertWorkDaysMatchEngine(
  employees: readonly PayrollEmployee[],
  rows: readonly AttendanceRow[],
  reviews: readonly IssueReview[],
): void {
  const sheets = buildAttendanceReviewRows(
    baseInput({ employees, rows, issueReviews: reviews }),
  );
  const result = computePayroll({
    period: MISSIONS_T09_PERIOD,
    employees,
    rows: applyIssueReviews(rows, reviews),
    measures: {},
    adjustments: [],
  });
  const summary = summaryByCode(sheets);
  for (const line of result.employees) {
    const row = summary.get(line.employeeCode);
    assert.ok(row, `missing summary row for ${line.employeeCode}`);
    assert.equal(
      row[4],
      rationalToNumber(line.actualWorkDays),
      `Ngày công ${line.employeeCode}`,
    );
    assert.equal(
      row[5],
      rationalToNumber(line.holidayPayDays),
      `Ngày lễ ${line.employeeCode}`,
    );
  }
}

test("ATTENDANCE_REVIEW_GROUPS keeps the required order", () => {
  assert.deepEqual(ATTENDANCE_REVIEW_GROUPS, [
    "Bếp bánh",
    "Bếp Tân Tạo",
    "Bán hàng",
    "Kho BN",
    "Giao hàng",
    "Văn phòng",
  ]);
});

test("group filtering: one group, two ordered groups, empty means everyone", () => {
  assert.deepEqual(groupsPresent(MISSIONS_T09_EMPLOYEES), ["Bếp bánh", "Kho BN"]);

  const one = buildAttendanceReviewRows(baseInput({ groups: ["Kho BN"] }));
  const oneRows = summaryEmployees(one);
  assert.equal(oneRows.length, 3);
  assert.deepEqual([...new Set(oneRows.map((row) => row[0]))], ["Kho BN"]);
  assert.match(String(one.summary[0][0]), /— Kho BN$/);

  const two = buildAttendanceReviewRows(
    baseInput({ groups: ["Kho BN", "Bếp bánh"] }),
  );
  const twoRows = summaryEmployees(two);
  assert.equal(twoRows.length, 7);
  assert.deepEqual([...new Set(twoRows.map((row) => row[0]))], ["Bếp bánh", "Kho BN"]);
  assert.deepEqual(
    twoRows.map((row) => String(row[1])),
    ["00005", "00030", "00033", "00034", "00001", "00002", "00006"],
  );

  const all = buildAttendanceReviewRows(baseInput({ groups: [] }));
  assert.equal(summaryEmployees(all).length, MISSIONS_T09_EMPLOYEES.length);
  assert.match(String(all.summary[0][0]), /— Tất cả nhóm$/);
});

test("summary work days equal computePayroll on review-applied rows for every fixture employee", () => {
  assertWorkDaysMatchEngine(MISSIONS_T09_EMPLOYEES, MISSION_ROWS, []);
  assertWorkDaysMatchEngine(T09_REAL_EMPLOYEES, T09_REAL_ROWS, []);
});

test("an excluded review adds a reason + (KT) and lowers Ngày công like the engine", () => {
  const review: IssueReview = {
    employeeCode: "00025",
    workDate: "2026-09-03",
    issueCode: "missing_check_out",
    decision: "excluded",
    note: "Đã đối chiếu với quản lý",
  };
  const before = buildAttendanceReviewRows(
    baseInput({ employees: T09_REAL_EMPLOYEES, rows: T09_REAL_ROWS }),
  );
  const after = buildAttendanceReviewRows(
    baseInput({
      employees: T09_REAL_EMPLOYEES,
      rows: T09_REAL_ROWS,
      issueReviews: [review],
    }),
  );

  const beforeRow = summaryByCode(before).get("00025")!;
  const afterRow = summaryByCode(after).get("00025")!;
  assert.equal(Number(beforeRow[4]) - Number(afterRow[4]), 1);
  assert.match(String(afterRow[8]), /03\/09/);
  assert.match(String(afterRow[8]), /Đã đối chiếu với quản lý/);
  assert.match(String(dailyByCode(after).get("00025")![dayColumn("2026-09-03")]), /\(KT\)$/);

  const expected = computePayroll({
    period: MISSIONS_T09_PERIOD,
    employees: T09_REAL_EMPLOYEES,
    rows: applyIssueReviews(T09_REAL_ROWS, [review]),
  });
  assert.equal(
    afterRow[4],
    rationalToNumber(expected.employees.find((line) => line.employeeCode === "00025")!.actualWorkDays),
  );
});

test("a check-in without check-out renders HH:MM–? and counts in Ngày thiếu giờ", () => {
  const rows = T09_REAL_ROWS.map((row) =>
    row.employeeCode === "00025" && row.date === "2026-09-04"
      ? { ...row, checkOut: null }
      : row,
  );
  const sheets = buildAttendanceReviewRows(
    baseInput({ employees: T09_REAL_EMPLOYEES, rows }),
  );
  const summary = summaryByCode(sheets).get("00025")!;
  assert.equal(summary[7], 1);
  assert.equal(
    dailyByCode(sheets).get("00025")![dayColumn("2026-09-04")],
    "04:58–?",
  );

  const expected = computePayroll({
    period: MISSIONS_T09_PERIOD,
    employees: T09_REAL_EMPLOYEES,
    rows,
  });
  assert.equal(
    summary[4],
    rationalToNumber(expected.employees.find((line) => line.employeeCode === "00025")!.actualWorkDays),
  );
});

test("the status row reflects approval on both sheets", () => {
  const draft = buildAttendanceReviewRows(baseInput({ approved: false }));
  assert.equal(draft.summary[1][0], "Bản xem trước — chưa duyệt");
  assert.equal(draft.daily[1][0], "Bản xem trước — chưa duyệt");

  const approved = buildAttendanceReviewRows(baseInput({ approved: true }));
  assert.equal(approved.summary[1][0], "Đã duyệt bảng chấm công");
  assert.equal(approved.daily[1][0], "Đã duyệt bảng chấm công");
});

test("workbook round-trips with both sheets and the same row counts", () => {
  const sheets = buildAttendanceReviewRows(
    baseInput({ employees: T09_REAL_EMPLOYEES, rows: T09_REAL_ROWS }),
  );
  const anDays = dailyByCode(sheets).get("00025")!;
  assert.equal(anDays[dayColumn("2026-09-01")], "(Lễ)");
  assert.equal(anDays[dayColumn("2026-09-02")], "12:58–18:01 (Lễ)");

  const bytes = buildAttendanceReviewWorkbook(sheets);
  const workbook = XLSX.read(bytes, { type: "array" });
  assert.deepEqual(workbook.SheetNames, ["Tổng hợp", "Chi tiết theo ngày"]);

  const summary = XLSX.utils.sheet_to_json<(string | number)[]>(
    workbook.Sheets["Tổng hợp"],
    { header: 1 },
  );
  const daily = XLSX.utils.sheet_to_json<(string | number)[]>(
    workbook.Sheets["Chi tiết theo ngày"],
    { header: 1 },
  );
  assert.equal(summary.length, sheets.summary.length);
  assert.equal(daily.length, sheets.daily.length);
  assert.equal(summary[2][0], "Nhóm");
  assert.equal(daily[2][0], "Mã NV");
  assert.equal(daily[2].at(-1), "Ngày công");
  assert.equal(daily[2][dayColumn("2026-09-03")], "03/09");
});

test("the file name is ASCII-only", () => {
  const twoGroups = attendanceReviewFileName(MISSIONS_T09_PERIOD, [
    "Bếp bánh",
    "Kho BN",
  ]);
  assert.equal(twoGroups, "cham-cong-T09.2026-bep-banh-kho-bn.xlsx");
  assert.match(twoGroups, /^[\x20-\x7E]+$/);

  const all = attendanceReviewFileName(MISSIONS_T09_PERIOD);
  assert.equal(all, "cham-cong-T09.2026-tat-ca.xlsx");
  assert.match(all, /^[\x20-\x7E]+$/);
  assert.equal(
    attendanceReviewFileName(MISSIONS_T09_PERIOD, [...ATTENDANCE_REVIEW_GROUPS]),
    "cham-cong-T09.2026-tat-ca.xlsx",
  );

  for (const group of ATTENDANCE_REVIEW_GROUPS) {
    assert.match(
      attendanceReviewFileName(MISSIONS_T09_PERIOD, [group]),
      /^[\x20-\x7E]+$/,
    );
  }
});

test("Đi trễ (lần) counts distinct late dates only where payroll deducts", () => {
  const latePeriod = {
    ...MISSIONS_T09_PERIOD,
    rules: resolveRulesConfig({
      lateDeduction: { enabled: true, effectiveFrom: "2026-09-01", hoursPerDay: 8 },
    }),
  };
  const engine = computePayroll({ period: latePeriod, employees: MISSIONS_T09_EMPLOYEES, rows: MISSION_ROWS });
  const sheets = buildAttendanceReviewRows(baseInput({ period: latePeriod }));
  const summary = summaryByCode(sheets);
  let deducted = 0;
  for (const line of engine.employees) {
    const row = summary.get(line.employeeCode)!;
    if (line.lateMinutesDeducted === 0) {
      assert.equal(row[6], 0, `no deduction -> 0 for ${line.employeeCode}`);
      continue;
    }
    deducted += 1;
    const late = MISSION_ROWS.filter(
      (item) => item.employeeCode === line.employeeCode && Math.trunc(item.lateMinutes ?? 0) >= 1 && (item.checkIn || item.checkOut),
    );
    assert.ok(Number(row[6]) > 0);
    assert.ok(Number(row[6]) <= new Set(late.map((item) => item.date)).size);
  }
  assert.ok(deducted > 0, "fixture has at least one employee with a late deduction");
  // Part-time 00001 is never deducted, so it shows 0.
  assert.equal(summary.get("00001")![6], 0);
});

test("multiple rows on one date are merged for the daily cell and missing-punch count", () => {
  const rows: AttendanceRow[] = [
    ...T09_REAL_ROWS.filter(
      (row) =>
        !(
          row.employeeCode === "00025" &&
          (row.date === "2026-09-04" ||
            row.date === "2026-09-05" ||
            row.date === "2026-09-06")
        ),
    ),
    // Re-import can leave an empty row before the credited one.
    { employeeCode: "00025", employeeName: "VinhAn", date: "2026-09-04", checkIn: null, checkOut: null, department: null },
    { employeeCode: "00025", employeeName: "VinhAn", date: "2026-09-04", checkIn: "05:00:00", checkOut: "14:00:00", department: null },
    // A split punch: the check-in and check-out arrived on different rows.
    { employeeCode: "00025", employeeName: "VinhAn", date: "2026-09-05", checkIn: "06:00:00", checkOut: null, department: null },
    { employeeCode: "00025", employeeName: "VinhAn", date: "2026-09-05", checkIn: null, checkOut: "15:00:00", department: null },
    // Two complete, short pairs must stay separate (not 06:00–19:00).
    { employeeCode: "00025", employeeName: "VinhAn", date: "2026-09-06", checkIn: "06:00:00", checkOut: "08:00:00", department: null },
    { employeeCode: "00025", employeeName: "VinhAn", date: "2026-09-06", checkIn: "17:00:00", checkOut: "19:00:00", department: null },
  ];
  const sheets = buildAttendanceReviewRows(
    baseInput({ employees: T09_REAL_EMPLOYEES, rows }),
  );
  const summary = summaryByCode(sheets).get("00025")!;
  assert.equal(summary[7], 0);
  const daily = dailyByCode(sheets).get("00025")!;
  assert.equal(daily[dayColumn("2026-09-04")], "05:00–14:00");
  assert.equal(daily[dayColumn("2026-09-05")], "06:00–15:00");
  assert.equal(daily[dayColumn("2026-09-06")], "06:00–08:00; 17:00–19:00");

  const expected = computePayroll({
    period: MISSIONS_T09_PERIOD,
    employees: T09_REAL_EMPLOYEES,
    rows,
  });
  assert.equal(
    summary[4],
    rationalToNumber(expected.employees.find((line) => line.employeeCode === "00025")!.actualWorkDays),
  );
});

test("part-time hours and delivery work units are shown beside the engine day count", () => {
  const partTime = buildAttendanceReviewRows(baseInput());
  const partTimeRow = summaryByCode(partTime).get("00001")!;
  assert.equal(partTimeRow[4], 0);
  assert.match(String(partTimeRow[9]), /Part-time: [\d.,]+ giờ/);
  assert.match(String(dailyByCode(partTime).get("00001")!.at(-1)), /\(PT [\d.,]+ giờ\)/);

  const delivery: PayrollEmployee = {
    code: "GH01",
    name: "Tài xế",
    group: "Giao hàng",
    employmentType: "delivery",
    monthlySalary: 5_000_000,
    deliveryUnitBase: 10_000,
    deliveryUnits: 12,
  };
  const deliverySheets = buildAttendanceReviewRows(
    baseInput({ employees: [delivery], rows: [], measures: {}, adjustments: [] }),
  );
  const deliveryRow = summaryByCode(deliverySheets).get("GH01")!;
  assert.equal(deliveryRow[4], 0);
  assert.match(String(deliveryRow[9]), /Giao hàng: 12 công · không áp dụng ngày công/);
  assert.match(
    String(dailyByCode(deliverySheets).get("GH01")!.at(-1)),
    /không áp dụng ngày công/,
  );
});

test("a repeated excluded reason on one date is only written once", () => {
  const reviews: IssueReview[] = [
    {
      employeeCode: "00025",
      workDate: "2026-09-03",
      issueCode: "missing_check_out",
      decision: "excluded",
      note: "Nghỉ",
    },
    {
      employeeCode: "00025",
      workDate: "2026-09-03",
      issueCode: "missing_check_in",
      decision: "excluded",
      note: "Nghỉ",
    },
  ];
  const sheets = buildAttendanceReviewRows(
    baseInput({ employees: T09_REAL_EMPLOYEES, rows: T09_REAL_ROWS, issueReviews: reviews }),
  );
  const text = String(summaryByCode(sheets).get("00025")![8]);
  assert.equal(text, "03/09: Nghỉ");
  assert.equal((text.match(/Nghỉ/g) ?? []).length, 1);
});

test("an excluded missing-punch day is not counted as missing anymore", () => {
  const rows = T09_REAL_ROWS.map((row) =>
    row.employeeCode === "00025" && row.date === "2026-09-04"
      ? { ...row, checkOut: null }
      : row,
  );
  const review: IssueReview = {
    employeeCode: "00025",
    workDate: "2026-09-04",
    issueCode: "missing_check_out",
    decision: "excluded",
    note: "Không tính",
  };
  const sheets = buildAttendanceReviewRows(
    baseInput({ employees: T09_REAL_EMPLOYEES, rows, issueReviews: [review] }),
  );
  const summary = summaryByCode(sheets).get("00025")!;
  assert.equal(summary[7], 0);
  assert.match(String(summary[8]), /04\/09: Không tính/);
  assert.match(String(dailyByCode(sheets).get("00025")![dayColumn("2026-09-04")]), /\(KT\)$/);
});

test("day-changing flags and manual measures are explained in Ghi chú", () => {
  const office: PayrollEmployee = {
    code: "VP01",
    name: "Nhân viên văn phòng",
    group: "Văn phòng",
    employmentType: "official",
    monthlySalary: 10_000_000,
  };
  const officeSheets = buildAttendanceReviewRows(
    baseInput({ employees: [office], rows: [], measures: {}, adjustments: [] }),
  );
  const officeRow = summaryByCode(officeSheets).get("VP01")!;
  assert.match(String(officeRow[9]), /mặc định ngày công chuẩn/);

  const manualEmployee = T09_REAL_EMPLOYEES[0];
  const manualSheets = buildAttendanceReviewRows(
    baseInput({
      employees: [manualEmployee],
      rows: T09_REAL_ROWS,
      measures: {
        [manualEmployee.code]: {
          actualWorkDays: { value: 20, source: "manual" as const },
        },
      },
    }),
  );
  const manualRow = summaryByCode(manualSheets).get(manualEmployee.code)!;
  assert.match(String(manualRow[9]), /Ngày công nhập tay: 20/);
});

test("unmatched punch codes are listed when every group is exported", () => {
  const extra: AttendanceRow = {
    employeeCode: "99999",
    employeeName: "Nhân viên mới",
    date: "2026-09-03",
    checkIn: "08:00:00",
    checkOut: "17:00:00",
    department: null,
  };
  const all = buildAttendanceReviewRows(baseInput({ rows: [...MISSION_ROWS, extra] }));
  const text = all.summary.map((row) => row.join(" | ")).join("\n");
  assert.match(text, /Chấm công chưa có trong danh mục/);
  assert.match(text, /99999/);
  assert.match(text, /03\/09/);

  const oneGroup = buildAttendanceReviewRows(
    baseInput({ groups: ["Kho BN"], rows: [...MISSION_ROWS, extra] }),
  );
  assert.doesNotMatch(
    oneGroup.summary.map((row) => row.join(" | ")).join("\n"),
    /Chấm công chưa có trong danh mục/,
  );
});

test("a part-time delivery employee is only labelled as delivery", () => {
  const combo: PayrollEmployee = {
    code: "GH02",
    name: "Tài xế part-time",
    group: "Giao hàng",
    employmentType: "part_time",
    hourlyRate: 50_000,
    monthlySalary: 5_000_000,
    deliveryUnitBase: 10_000,
    deliveryUnits: 5,
  };
  const sheets = buildAttendanceReviewRows(
    baseInput({ employees: [combo], rows: [], measures: {}, adjustments: [] }),
  );
  const row = summaryByCode(sheets).get("GH02")!;
  assert.doesNotMatch(String(row[9]), /Part-time/);
  assert.match(String(row[9]), /Giao hàng: 5 công · không áp dụng ngày công/);
  assert.doesNotMatch(String(dailyByCode(sheets).get("GH02")!.at(-1)), /PT /);
});

test("Maestro fixes: blank unmatched rows, catalogue-wide 'all', duplicate spans, paid days note", () => {
  const blank: AttendanceRow = { employeeCode: "99998", employeeName: "Trống", date: "2026-09-04", checkIn: null, checkOut: null, department: null };
  const extra: AttendanceRow = { employeeCode: "99999", employeeName: "Mới", date: "2026-09-03", checkIn: "08:00:00", checkOut: "17:00:00", department: null };
  const present = groupsPresent(MISSIONS_T09_EMPLOYEES);
  const sheets = buildAttendanceReviewRows(baseInput({ groups: present, rows: [...MISSION_ROWS, blank, { ...extra, date: "2026-09-05", checkIn: null, checkOut: null }, extra] }));
  const text = sheets.summary.map((row) => row.join(" | ")).join("\n");
  assert.match(String(sheets.summary[0][0]), /Tất cả nhóm$/);
  assert.match(text, /99999/);
  assert.doesNotMatch(text, /99998/);
  assert.match(text, /Có chấm công: 03\/09$/m);

  const dup = T09_REAL_ROWS.filter((row) => !(row.employeeCode === "00025" && row.date === "2026-09-04"));
  const pair = { employeeCode: "00025", employeeName: "VinhAn", date: "2026-09-04", checkIn: "05:00:00", checkOut: "14:00:00", department: null };
  const lone = { ...pair, checkIn: null, checkOut: "04:00:00" };
  const daily = dailyByCode(buildAttendanceReviewRows(baseInput({ employees: T09_REAL_EMPLOYEES, rows: [...dup, pair, { ...pair }, lone] }))).get("00025")!;
  assert.equal(daily[dayColumn("2026-09-04")], "?–04:00; 05:00–14:00");
});
