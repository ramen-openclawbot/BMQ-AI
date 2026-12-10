import assert from "node:assert/strict";
import test from "node:test";
import * as XLSX from "xlsx";

import {
  REVENUE_LEDGER_DETAIL_HEADER,
  buildRevenueLedgerWorkbook,
  computeRevenueBreakdown,
  revenueLedgerExportFileName,
  type RevenueLedgerExportInput,
  type RevenueLedgerRow,
} from "./revenue-ledger-export.ts";
import { displayNetRevenue } from "./revenue-vat.ts";

const ROWS: RevenueLedgerRow[] = [
  {
    revenue_date: "2026-12-01",
    channel: "Đại lý",
    customer_name: "Cửa hàng A",
    raw_payload: { parent_customer_name: "" },
    product_name: "Bánh mì",
    quantity: 10,
    unit_price: 20_000,
    gross_revenue: 200_000,
    vat_amount: 0,
    total_with_vat: 200_000,
    approval_status: "approved",
    review_status: "resolved",
    item_note: "Ghi chú A",
  },
  {
    revenue_date: "2026-12-01",
    channel: "Đại lý",
    customer_name: "Chi nhánh B",
    raw_payload: { parent_customer_name: "Nhà phân phối B" },
    product_name: "Bánh ngọt",
    quantity: 5,
    unit_price: 30_000,
    gross_revenue: 150_000,
    vat_amount: 12_000,
    total_with_vat: 162_000,
    approval_status: "pending",
    review_status: "resolved",
    item_note: null,
  },
  {
    revenue_date: "2026-12-02",
    channel: "B2B BMQ",
    customer_name: "Chi nhánh B",
    raw_payload: { parent_customer_name: "Nhà phân phối B", amount_includes_vat: true },
    product_name: "Bánh mì",
    quantity: 2,
    unit_price: 54_000,
    gross_revenue: 108_000,
    vat_amount: 8_000,
    total_with_vat: 108_000,
    approval_status: "approved",
    review_status: "needs_manual_review",
    item_note: null,
  },
];

const INPUT: RevenueLedgerExportInput = {
  rows: ROWS,
  filters: { period: "2026-12", channel: "Đại lý", sort: "date" },
};

function sheetRows(sheet: XLSX.WorkSheet): (string | number)[][] {
  return XLSX.utils.sheet_to_json<(string | number)[]>(sheet, { header: 1, defval: "" });
}

test("detail sheet keeps the incoming row order, header and Tổng row", () => {
  const workbook = buildRevenueLedgerWorkbook(INPUT);
  assert.deepEqual(workbook.SheetNames, ["Chi tiết", "Tổng hợp"]);

  const sheet = workbook.Sheets["Chi tiết"];
  const rows = sheetRows(sheet);
  assert.equal(rows.length, 2 + 1 + 3 + 1); // info, filter summary, header, 3 data rows, total
  assert.equal(rows[0][0], "Sổ doanh thu");
  assert.match(String(rows[1][0]), /^Bộ lọc:/);
  assert.deepEqual(rows[2], [...REVENUE_LEDGER_DETAIL_HEADER]);

  const data = rows.slice(3, 6);
  assert.equal(data.length, 3);
  assert.deepEqual(data.map((row) => row[1]), ["Cửa hàng A", "Nhà phân phối B", "Nhà phân phối B"]);
  assert.deepEqual(data.map((row) => row[0]), ["01/12/2026", "01/12/2026", "02/12/2026"]);
  assert.deepEqual(data.map((row) => row[9]), ["Đã kiểm soát", "Chờ duyệt", "Cần kiểm tra"]);
  assert.equal(data[0][10], "Ghi chú A");

  const total = rows[6];
  assert.equal(total[0], "Tổng");
  assert.equal(total[4], 17);
  assert.equal(total[6], 450_000);
  assert.equal(total[7], 20_000);
  assert.equal(total[8], 470_000);
});

test("filter summary includes the page's review, scope and source-document filters", () => {
  const workbook = buildRevenueLedgerWorkbook({
    ...INPUT,
    filters: {
      ...INPUT.filters,
      review: "review_queue",
      scope: "controlled_ledger",
      sourceDocumentId: "doc-123",
    },
  });
  const summary = String(sheetRows(workbook.Sheets["Chi tiết"])[1][0]);
  assert.match(summary, /Chỉ dòng cần kiểm tra/);
  assert.match(summary, /sổ đã kiểm soát/);
  assert.match(summary, /doc-123/);
});

test("net totals match displayNetRevenue and VAT-inclusive lines are split like the page", () => {
  const workbook = buildRevenueLedgerWorkbook(INPUT);
  const rows = sheetRows(workbook.Sheets["Chi tiết"]);
  const data = rows.slice(3, 6);
  const total = rows[6];

  const expectedNet = ROWS.reduce((sum, row) => sum + displayNetRevenue(row).net, 0);
  assert.equal(total[6], expectedNet);
  assert.equal(expectedNet, 450_000);

  // The Kingfoodmart-style line stores 108,000 including 8% VAT: 100,000 + 8,000.
  assert.equal(data[2][6], 100_000);
  assert.equal(data[2][7], 8_000);
  assert.equal(data[2][8], 108_000);
  assert.equal(displayNetRevenue(ROWS[2]).net, data[2][6]);

  // A normal line keeps its stored VAT.
  assert.equal(data[1][6], 150_000);
  assert.equal(data[1][7], 12_000);
  assert.equal(data[1][8], 162_000);
});

test("numeric cells are real numbers with money and quantity formats", () => {
  const workbook = buildRevenueLedgerWorkbook(INPUT);
  const sheet = workbook.Sheets["Chi tiết"];

  for (const address of ["E4", "E5", "E6", "E7"]) {
    const cell = sheet[address];
    assert.ok(cell, `missing cell ${address}`);
    assert.equal(cell.t, "n", `${address} should be numeric`);
    assert.equal(cell.z, "#,##0", `${address} whole quantities keep a plain format`);
  }

  for (const address of ["F4", "G4", "H4", "I4", "F5", "G5", "H5", "I5", "F6", "G6", "H6", "I6", "G7", "H7", "I7"]) {
    const cell = sheet[address];
    assert.ok(cell, `missing cell ${address}`);
    assert.equal(cell.t, "n", `${address} should be numeric`);
    assert.equal(cell.z, "#,##0", `${address} should use the money format`);
  }
  assert.equal(sheet["E4"].v, 10);
  assert.equal(sheet["G4"].v, 200_000);
  assert.equal(sheet["A4"].t, "s");
});

test("Tổng hợp has the three breakdown blocks in the page's order", () => {
  const workbook = buildRevenueLedgerWorkbook(INPUT);
  const rows = sheetRows(workbook.Sheets["Tổng hợp"]);
  const labels = rows.map((row) => row[0]);
  assert.ok(labels.includes("Theo ngày"));
  assert.ok(labels.includes("Theo khách"));
  assert.ok(labels.includes("Theo sản phẩm"));

  const dayStart = labels.indexOf("Theo ngày") + 2;
  assert.deepEqual(rows.slice(dayStart, dayStart + 2).map((row) => row[0]), ["02/12/2026", "01/12/2026"]);
  assert.deepEqual(rows[dayStart], ["02/12/2026", 1, 2, 100_000]);
  assert.deepEqual(rows[dayStart + 1], ["01/12/2026", 2, 15, 350_000]);

  const customerStart = labels.indexOf("Theo khách") + 2;
  const customers = rows.slice(customerStart, customerStart + 2);
  assert.deepEqual(customers.map((row) => row[0]), ["Nhà phân phối B", "Cửa hàng A"]);

  const productStart = labels.indexOf("Theo sản phẩm") + 2;
  assert.deepEqual(rows.slice(productStart, productStart + 2).map((row) => [row[0], row[1], row[2]]), [
    ["Bánh mì", 12, 300_000],
    ["Bánh ngọt", 5, 150_000],
  ]);

  const approvedStart = labels.indexOf("Kiểm soát (chỉ dòng đã duyệt)") + 2;
  assert.deepEqual(rows.slice(approvedStart, approvedStart + 5).map((row) => row.slice(0, 2)), [
    ["Số dòng đã duyệt", 2],
    ["Số lượng đã duyệt", 12],
    ["Doanh thu chưa thuế đã duyệt", 300_000],
    ["VAT đã duyệt", 8_000],
    ["Tổng có thuế đã duyệt (công nợ)", 308_000],
  ]);
});

test("customer breakdown follows sort=name A→Z and otherwise revenue desc", () => {
  const byName = computeRevenueBreakdown(ROWS, "name");
  assert.deepEqual(byName.customerRows.map((row) => row.name), ["Cửa hàng A", "Nhà phân phối B"]);
  assert.deepEqual(byName.customerRows.map((row) => row.revenue), [200_000, 250_000]);

  const byRevenue = computeRevenueBreakdown(ROWS, "revenue");
  assert.deepEqual(byRevenue.customerRows.map((row) => row.name), ["Nhà phân phối B", "Cửa hàng A"]);
  assert.deepEqual(byRevenue.customerRows.map((row) => row.revenue), [250_000, 200_000]);

  assert.deepEqual(byName.dayRows.map((row) => row.date), ["2026-12-02", "2026-12-01"]);
  assert.deepEqual(byName.productRows.map((row) => row.name), ["Bánh mì", "Bánh ngọt"]);
  assert.equal(byName.maxDay, 350_000);
  assert.equal(byName.maxProduct, 300_000);
  assert.equal(byName.maxCustomer, 250_000);
});

test("status follows the page's adjusted and review precedence", () => {
  const rows: RevenueLedgerRow[] = [
    { ...ROWS[0], audit_status: "adjusted" },
    { ...ROWS[0], audit_status: "needs_review" },
    { ...ROWS[0], reconciliation_status: "manual_override" },
  ];
  const workbook = buildRevenueLedgerWorkbook({ ...INPUT, rows });
  const data = sheetRows(workbook.Sheets["Chi tiết"]).slice(3, 6);
  assert.deepEqual(data.map((row) => row[9]), ["Đã chỉnh sửa", "Cần kiểm tra", "Đã chỉnh sửa"]);
});

test("rejected and superseded lines are not labelled as awaiting approval", () => {
  const rows: RevenueLedgerRow[] = [
    { ...ROWS[0], approval_status: "rejected" },
    { ...ROWS[0], approval_status: "superseded" },
    { ...ROWS[0], approval_status: "pending" },
  ];
  const workbook = buildRevenueLedgerWorkbook({ ...INPUT, rows });
  const data = sheetRows(workbook.Sheets["Chi tiết"]).slice(3, 6);
  assert.deepEqual(data.map((row) => row[9]), ["Từ chối", "Đã thay thế", "Chờ duyệt"]);
});

test("fractional quantities keep their decimals in both sheets", () => {
  const rows: RevenueLedgerRow[] = [
    { ...ROWS[0], quantity: 2.5 },
    { ...ROWS[1], quantity: 2.5 },
  ];
  const workbook = buildRevenueLedgerWorkbook({ ...INPUT, rows });
  const detail = workbook.Sheets["Chi tiết"];
  assert.equal(detail["E4"].v, 2.5);
  assert.equal(detail["E4"].z, "#,##0.##");
  assert.equal(detail["E6"].v, 5);
  assert.equal(detail["E6"].z, "#,##0");

  const summary = workbook.Sheets["Tổng hợp"];
  assert.equal(summary["C5"].v, 5);
  assert.equal(summary["C5"].z, "#,##0");
  assert.equal(summary["D5"].z, "#,##0");
});

test("filter summary ignores revenueDate when a date range is applied", () => {
  const workbook = buildRevenueLedgerWorkbook({
    ...INPUT,
    filters: {
      ...INPUT.filters,
      revenueDate: "2026-12-05",
      dateFrom: "2026-12-01",
      dateTo: "2026-12-31",
    },
  });
  const summary = String(sheetRows(workbook.Sheets["Chi tiết"])[1][0]);
  assert.doesNotMatch(summary, /Ngày: 05\/12\/2026/);
  assert.match(summary, /Từ ngày: 01\/12\/2026/);
  assert.match(summary, /Đến ngày: 31\/12\/2026/);
});

test("file name is ASCII and reflects channel plus period or date range", () => {
  const periodName = revenueLedgerExportFileName({ channel: "Đại lý", period: "2026-12", sort: "date" });
  assert.equal(periodName, "Doanh-thu_DAI-LY_2026-12.xlsx");
  assert.match(periodName, /^[\x20-\x7E]+$/);

  const rangeName = revenueLedgerExportFileName({
    dateFrom: "2026-12-01",
    dateTo: "2026-12-31",
    sort: "date",
  });
  assert.equal(rangeName, "Doanh-thu_TAT-CA_2026-12-01_2026-12-31.xlsx");
  assert.match(rangeName, /^[\x20-\x7E]+$/);

  const dayName = revenueLedgerExportFileName({ revenueDate: "2026-12-09", channel: "B2B BMQ", sort: "date" });
  assert.equal(dayName, "Doanh-thu_B2B-BMQ_2026-12-09.xlsx");

  // A specific date filter must win over the page's always-present period.
  const rangeWithPeriod = revenueLedgerExportFileName({
    channel: "Đại lý",
    period: "2026-12",
    dateFrom: "2026-12-01",
    dateTo: "2026-12-01",
    sort: "date",
  });
  assert.equal(rangeWithPeriod, "Doanh-thu_DAI-LY_2026-12-01_2026-12-01.xlsx");

  const dayWithPeriod = revenueLedgerExportFileName({
    channel: "Đại lý",
    period: "2026-12",
    revenueDate: "2026-12-09",
    sort: "date",
  });
  assert.equal(dayWithPeriod, "Doanh-thu_DAI-LY_2026-12-09.xlsx");
});
