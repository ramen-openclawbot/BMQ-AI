import assert from "node:assert/strict";
import test from "node:test";
import * as XLSX from "xlsx";

import { computePayroll } from "./engine.ts";
import { buildPayrollExportRows, buildPayrollWorkbook, payrollExportFileName, PAYROLL_EXPORT_HEADER } from "./export.ts";
import { buildPayrollNotes } from "./notes.ts";
import { T09_FIXTURE } from "./payroll-bn-t09.fixture.ts";
import { resolveRulesConfig } from "./rules-config.ts";
import type { IssueReview } from "./issue-review.ts";
import type { AdjustmentField, PayrollEmployee, PayrollPeriod } from "./types.ts";

const ADJUSTMENT_LABELS: Record<AdjustmentField, string> = {
  work_days: "NC thực tế",
  paid_work_days: "NC tính lương",
  part_time_hours: "Giờ part-time",
  overtime_hours: "Giờ tăng ca",
  exclude_overtime: "Không tính tăng ca",
  exclude_holiday: "Không tính ngày lễ",
  net_pay: "Thực nhận",
};

function exportT09() {
  const result = computePayroll({
    period: T09_FIXTURE.period,
    employees: T09_FIXTURE.employees,
    measures: T09_FIXTURE.measures,
    adjustments: T09_FIXTURE.adjustments,
  });
  const notes = new Map<string, string[]>();
  for (const item of T09_FIXTURE.adjustments) notes.set(item.employeeCode, [...(notes.get(item.employeeCode) ?? []), item.reason]);
  return buildPayrollExportRows(T09_FIXTURE.period, result, notes);
}

test("export rows follow the draft table: 20 employees, 3 group lines, 1 total", () => {
  const rows = exportT09();
  const header = rows.findIndex((row) => row[0] === PAYROLL_EXPORT_HEADER[0]);
  const body = rows.slice(header + 1);
  assert.equal(body.length, 20 + 3 + 1);
  assert.deepEqual(body.filter((row) => String(row[1]).startsWith("Nhóm ")).map((row) => row[1]), [
    "Nhóm Văn phòng",
    "Nhóm Bếp bánh",
    "Nhóm Kho BN",
  ]);
  const total = body.at(-1)!;
  assert.equal(total[1], "Tổng cộng");
  assert.equal(total[15], 96_681_000);
  assert.equal(total[14], 96_680_374.62);
  assert.equal(total[12], 0); // Thưởng nhiệm vụ
  assert.equal(PAYROLL_EXPORT_HEADER[12], "Thưởng nhiệm vụ");
});

test("export keeps exact per-employee values and notes", () => {
  const rows = exportT09();
  const huy = rows.find((row) => row[1] === "Hà Tuấn Huy")!;
  assert.equal(huy[6], 11); // NC tính lương
  assert.equal(huy[9], 7_192_307.69); // lương ngày công
  assert.equal(huy[10], 0); // no overtime rate
  assert.equal(huy[15], 7_192_000);
  const trang = rows.find((row) => row[1] === "Nguyễn Lê Huyền Trang")!;
  assert.match(String(trang[16]), /Chốt lương/);
  const long = rows.find((row) => row[1] === "Lê Nguyễn Hoàng Long")!;
  assert.equal(long[3], ""); // part-time has no standard days
  assert.equal(long[9], 6_152_100);
});

test("workbook round-trips through xlsx with the status in the title", () => {
  const rows = exportT09();
  const bytes = buildPayrollWorkbook(rows);
  const sheet = XLSX.read(bytes, { type: "array" }).Sheets["Bang luong"];
  const back = XLSX.utils.sheet_to_json<(string | number)[]>(sheet, { header: 1 });
  assert.match(String(back[1][0]), /Nháp, chưa chốt/);
  assert.equal(back.at(-1)![15], 96_681_000);
  assert.equal(payrollExportFileName(T09_FIXTURE.period), "bang-luong-bep-bn-T09.2026-nhap.xlsx");
});

test("excluded missing check-out is written to the export and workbook without changing amounts", () => {
  const result = computePayroll({
    period: T09_FIXTURE.period,
    employees: T09_FIXTURE.employees,
    measures: T09_FIXTURE.measures,
    adjustments: T09_FIXTURE.adjustments,
  });
  const reviews: IssueReview[] = [
    {
      employeeCode: "BN03",
      workDate: "2026-09-03",
      issueCode: "missing_check_out",
      decision: "excluded",
      note: "Đã đối chiếu với quản lý",
    },
  ];
  const notes = buildPayrollNotes(result.employees, T09_FIXTURE.adjustments, ADJUSTMENT_LABELS, reviews);
  const rows = buildPayrollExportRows(T09_FIXTURE.period, result, notes);
  const employee = rows.find((row) => row[0] === "BN03")!;
  const expected =
    /Ngày công không được tính do không chấm công giờ ra: 03\/09\. Vui lòng liên hệ cấp quản lý để giải trình\. Nếu được duyệt, ngày lương sẽ được chuyển bù vào tháng sau\./;

  assert.match(String(employee[16]), expected);
  // The note is display-only: every earlier column (all amounts) is identical.
  const withoutNotes = buildPayrollExportRows(T09_FIXTURE.period, result, new Map());
  assert.deepEqual(rows.map((row) => row.slice(0, 15)), withoutNotes.map((row) => row.slice(0, 15)));

  const sheet = XLSX.read(buildPayrollWorkbook(rows), { type: "array" }).Sheets["Bang luong"];
  const back = XLSX.utils.sheet_to_json<(string | number)[]>(sheet, { header: 1 });
  const exported = back.find((row) => row[0] === "BN03")!;
  assert.match(String(exported[16]), expected);
  assert.equal(back.at(-1)![15], 96_681_000);
});

test("withChangeColumn inserts ± % before Ghi chú for employees, groups and the total", async () => {
  const { comparePayroll } = await import("./compare.ts");
  const { withChangeColumn, formatChange } = await import("./export.ts");
  const current = computePayroll({
    period: T09_FIXTURE.period,
    employees: T09_FIXTURE.employees,
    measures: T09_FIXTURE.measures,
    adjustments: T09_FIXTURE.adjustments,
  });
  const comparison = comparePayroll(current, current);
  const rows = withChangeColumn(buildPayrollExportRows(T09_FIXTURE.period, current, new Map()), comparison, "T08.2026");
  const header = rows.find((row) => row[0] === "Mã NV")!;
  assert.equal(header[16], "± % so T08.2026");
  assert.equal(header[17], "Ghi chú");
  const body = rows.slice(rows.indexOf(header) + 1);
  assert.ok(body.length > 0);
  // Same period on both sides: 0,0% everywhere, "—" only where the pay is 0.
  for (const row of body) assert.equal(row[16], row[15] === 0 ? "—" : "0,0%");
  assert.equal(body.at(-1)![16], "0,0%");
  // Title rows are untouched and the amounts keep their columns.
  assert.deepEqual(rows[0], [`Bảng lương ${T09_FIXTURE.period.name} (${T09_FIXTURE.period.code})`]);
  assert.equal(body.at(-1)![15], 96_681_000);

  const noPrevious = withChangeColumn(buildPayrollExportRows(T09_FIXTURE.period, current, new Map()), comparePayroll(current, null), null);
  assert.equal(noPrevious.find((row) => row[0] === "Mã NV")![16], "± % so kỳ trước");
  assert.equal(noPrevious.at(-1)![16], "—");
  assert.deepEqual([formatChange(12.34), formatChange(-4), formatChange(0), formatChange(null)], ["+12,3%", "−4,0%", "0,0%", "—"]);
});

test("export keeps the group order and places Bếp Tân Tạo right after Bếp bánh", () => {
  const period: PayrollPeriod = {
    code: "T12.2026",
    name: "Kỳ lương tháng 12/2026",
    dateFrom: "2026-12-01",
    dateTo: "2026-12-31",
    standardDaysByGroup: { "Bếp bánh": 26, "Bếp Tân Tạo": 26, "Kho BN": 26 },
    defaultStandardDays: 26,
    holidays: [],
    rules: resolveRulesConfig(),
    status: "draft",
  };
  const employees: PayrollEmployee[] = [
    { code: "B1", name: "Bếp bánh", group: "Bếp bánh", employmentType: "official", monthlySalary: 7_800_000 },
    { code: "T1", name: "Bếp Tân Tạo", group: "Bếp Tân Tạo", employmentType: "official", monthlySalary: 7_800_000 },
    { code: "K1", name: "Kho BN", group: "Kho BN", employmentType: "official", monthlySalary: 7_800_000 },
  ];
  const measures = Object.fromEntries(
    employees.map((employee) => [employee.code, { actualWorkDays: { value: 26, source: "manual" as const } }]),
  );
  const result = computePayroll({ period, employees, measures });
  const rows = buildPayrollExportRows(period, result, new Map());
  const header = rows.findIndex((row) => row[0] === PAYROLL_EXPORT_HEADER[0]);
  const body = rows.slice(header + 1);

  assert.deepEqual(
    body.filter((row) => String(row[1]).startsWith("Nhóm ")).map((row) => row[1]),
    ["Nhóm Bếp bánh", "Nhóm Bếp Tân Tạo", "Nhóm Kho BN"],
  );
  assert.deepEqual(
    body.filter((row) => ["B1", "T1", "K1"].includes(String(row[0]))).map((row) => row[0]),
    ["B1", "T1", "K1"],
  );
});

test("export keeps the group order and places Bán hàng right after Bếp Tân Tạo", () => {
  const period: PayrollPeriod = {
    code: "T12.2026",
    name: "Kỳ lương tháng 12/2026",
    dateFrom: "2026-12-01",
    dateTo: "2026-12-31",
    standardDaysByGroup: { "Bếp bánh": 26, "Bếp Tân Tạo": 26, "Bán hàng": 26, "Kho BN": 26 },
    defaultStandardDays: 26,
    holidays: [],
    rules: resolveRulesConfig(),
    status: "draft",
  };
  const employees: PayrollEmployee[] = [
    { code: "B1", name: "Bếp bánh", group: "Bếp bánh", employmentType: "official", monthlySalary: 7_800_000 },
    { code: "T1", name: "Bếp Tân Tạo", group: "Bếp Tân Tạo", employmentType: "official", monthlySalary: 7_800_000 },
    { code: "S1", name: "Bán hàng", group: "Bán hàng", employmentType: "official", monthlySalary: 7_800_000 },
    { code: "K1", name: "Kho BN", group: "Kho BN", employmentType: "official", monthlySalary: 7_800_000 },
  ];
  const measures = Object.fromEntries(
    employees.map((employee) => [employee.code, { actualWorkDays: { value: 26, source: "manual" as const } }]),
  );
  const result = computePayroll({ period, employees, measures });
  const rows = buildPayrollExportRows(period, result, new Map());
  const header = rows.findIndex((row) => row[0] === PAYROLL_EXPORT_HEADER[0]);
  const body = rows.slice(header + 1);

  assert.deepEqual(
    body.filter((row) => String(row[1]).startsWith("Nhóm ")).map((row) => row[1]),
    ["Nhóm Bếp bánh", "Nhóm Bếp Tân Tạo", "Nhóm Bán hàng", "Nhóm Kho BN"],
  );
  assert.deepEqual(
    body.filter((row) => ["B1", "T1", "S1", "K1"].includes(String(row[0]))).map((row) => row[0]),
    ["B1", "T1", "S1", "K1"],
  );
});
