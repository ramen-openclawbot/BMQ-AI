// Excel export of the revenue ledger currently shown on the detail page.
// The rows are already filtered and sorted by the page; this module only builds
// the workbook so the numbers stay exactly what the screen displays.

import * as XLSX from "xlsx";

import { displayNetRevenue, revenueLineVat } from "./revenue-vat.ts";

export const REVENUE_LEDGER_DETAIL_HEADER = [
  "Ngày",
  "Khách/đại lý",
  "Kênh",
  "Sản phẩm",
  "Số lượng",
  "Đơn giá",
  "Doanh thu chưa thuế",
  "VAT",
  "Tổng có thuế",
  "Trạng thái",
  "Ghi chú",
] as const;

export type RevenueLedgerSort = "date" | "revenue" | "name";

export type RevenueLedgerRow = {
  revenue_date: string;
  channel: string;
  customer_name: string;
  raw_payload: unknown;
  product_name: string | null;
  quantity: number | null;
  unit_price: number | null;
  gross_revenue: number | null;
  vat_rate?: number | null;
  vat_amount: number;
  total_with_vat: number;
  approval_status: string;
  audit_status?: string | null;
  review_status: string;
  reconciliation_status?: string | null;
  item_note: string | null;
};

export type RevenueLedgerFilters = {
  period?: string;
  dateFrom?: string;
  dateTo?: string;
  revenueDate?: string;
  channel?: string;
  customerLabel?: string;
  review?: string;
  scope?: string;
  sourceDocumentId?: string;
  q?: string;
  sort: RevenueLedgerSort;
};

export type RevenueLedgerExportInput = {
  rows: readonly RevenueLedgerRow[];
  filters: RevenueLedgerFilters;
};

export type RevenueBreakdown = {
  dayRows: { date: string; qty: number; revenue: number; rows: number }[];
  productRows: { name: string; qty: number; revenue: number }[];
  customerRows: { name: string; qty: number; revenue: number }[];
  maxDay: number;
  maxProduct: number;
  maxCustomer: number;
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const asNumber = (value: number | null | undefined): number => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

const customerOf = (row: RevenueLedgerRow): string =>
  String(asRecord(row.raw_payload).parent_customer_name || row.customer_name || "");

const productOf = (row: RevenueLedgerRow): string =>
  String(row.product_name || "Khác").trim() || "Khác";

/** Same aggregation as the page's breakdown memo: days desc, products by revenue desc, customers by the active sort. */
export function computeRevenueBreakdown(
  rows: readonly RevenueLedgerRow[],
  sort: RevenueLedgerSort,
): RevenueBreakdown {
  const days = new Map<string, { qty: number; revenue: number; rows: number }>();
  const products = new Map<string, { qty: number; revenue: number }>();
  const customers = new Map<string, { qty: number; revenue: number }>();

  for (const row of rows) {
    const net = displayNetRevenue(row).net;
    const qty = asNumber(row.quantity);

    const day = days.get(row.revenue_date) || { qty: 0, revenue: 0, rows: 0 };
    day.qty += qty;
    day.revenue += net;
    day.rows += 1;
    days.set(row.revenue_date, day);

    const product = productOf(row);
    const productTotals = products.get(product) || { qty: 0, revenue: 0 };
    productTotals.qty += qty;
    productTotals.revenue += net;
    products.set(product, productTotals);

    const customer = customerOf(row).trim() || "Khác";
    const customerTotals = customers.get(customer) || { qty: 0, revenue: 0 };
    customerTotals.qty += qty;
    customerTotals.revenue += net;
    customers.set(customer, customerTotals);
  }

  const dayRows = Array.from(days, ([date, value]) => ({ date, ...value }))
    .sort((a, b) => b.date.localeCompare(a.date));
  const productRows = Array.from(products, ([name, value]) => ({ name, ...value }))
    .sort((a, b) => b.revenue - a.revenue);
  const customerRows = Array.from(customers, ([name, value]) => ({ name, ...value }));
  if (sort === "name") customerRows.sort((a, b) => a.name.localeCompare(b.name, "vi"));
  else customerRows.sort((a, b) => b.revenue - a.revenue);

  return {
    dayRows,
    productRows,
    customerRows,
    maxDay: Math.max(1, ...dayRows.map((row) => row.revenue)),
    maxProduct: Math.max(1, ...productRows.map((row) => row.revenue)),
    maxCustomer: Math.max(1, ...customerRows.map((row) => row.revenue)),
  };
}

function displayDate(value: string | null | undefined): string {
  const text = String(value || "");
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : text;
}

const APPROVAL_LABELS: Record<string, string> = {
  approved: "Đã kiểm soát",
  trusted: "Đã kiểm soát",
  tied: "Khớp đối soát",
  matched: "Khớp",
  matched_po: "Khớp PO",
  po_delta: "Lệch PO",
  csv_only: "Chỉ có nguồn đối soát",
  pending: "Chờ duyệt",
  rejected: "Từ chối",
  superseded: "Đã thay thế",
};

function displayStatus(row: RevenueLedgerRow): string {
  // Same precedence as the page's ledgerDisplayStatus: adjusted/manual rows,
  // then review flags, then the approval state.
  if (row.audit_status === "adjusted" || row.reconciliation_status === "manual_override") return "Đã chỉnh sửa";
  if (row.review_status === "needs_manual_review" || row.audit_status === "needs_review") return "Cần kiểm tra";
  return APPROVAL_LABELS[row.approval_status] ?? "Chờ duyệt";
}

/** VAT shown by the page: the split-out VAT for VAT-inclusive lines, the stored VAT otherwise. */
function vatOf(row: RevenueLedgerRow): { net: number; vat: number } {
  const net = displayNetRevenue(row);
  const vat = net.includedRate !== null ? net.includedVat : revenueLineVat(row).vatAmount;
  return { net: net.net, vat };
}

function filterSummary(filters: RevenueLedgerFilters): string {
  const parts: string[] = [];
  if (filters.period) parts.push(`Kỳ: ${filters.period}`);
  if (filters.revenueDate && !filters.dateFrom && !filters.dateTo) {
    parts.push(`Ngày: ${displayDate(filters.revenueDate)}`);
  }
  if (filters.dateFrom) parts.push(`Từ ngày: ${displayDate(filters.dateFrom)}`);
  if (filters.dateTo) parts.push(`Đến ngày: ${displayDate(filters.dateTo)}`);
  if (filters.channel) parts.push(`Kênh: ${filters.channel}`);
  if (filters.customerLabel) parts.push(`Khách/đại lý: ${filters.customerLabel}`);
  if (filters.review) parts.push(filters.review === "review_queue" ? "Chỉ dòng cần kiểm tra" : `Trạng thái soát: ${filters.review}`);
  if (filters.scope) parts.push(filters.scope === "controlled_ledger" ? "Phạm vi: sổ đã kiểm soát" : `Phạm vi: ${filters.scope}`);
  if (filters.sourceDocumentId) parts.push(`Chứng từ nguồn: ${filters.sourceDocumentId}`);
  if (filters.q?.trim()) parts.push(`Từ khóa: "${filters.q.trim()}"`);
  return parts.length > 0 ? `Bộ lọc: ${parts.join(" · ")}` : "Bộ lọc: Tất cả dữ liệu";
}

function detailRows(input: RevenueLedgerExportInput): (string | number)[][] {
  const rows: (string | number)[][] = [
    ["Sổ doanh thu"],
    [filterSummary(input.filters)],
    [...REVENUE_LEDGER_DETAIL_HEADER],
  ];

  let quantity = 0;
  let netTotal = 0;
  let vatTotal = 0;
  let total = 0;

  for (const row of input.rows) {
    const { net, vat } = vatOf(row);
    const lineTotal = net + vat;
    const qty = asNumber(row.quantity);
    quantity += qty;
    netTotal += net;
    vatTotal += vat;
    total += lineTotal;
    rows.push([
      displayDate(row.revenue_date),
      customerOf(row),
      row.channel,
      row.product_name || "",
      qty,
      asNumber(row.unit_price),
      net,
      vat,
      lineTotal,
      displayStatus(row),
      row.item_note || "",
    ]);
  }

  rows.push(["Tổng", "", "", "", quantity, "", netTotal, vatTotal, total, "", ""]);
  return rows;
}

/** The page's VAT and receivable cards only count approved lines. */
function approvedTotals(rows: readonly RevenueLedgerRow[]): {
  rows: number;
  qty: number;
  net: number;
  vat: number;
  total: number;
} {
  let count = 0;
  let qty = 0;
  let net = 0;
  let vat = 0;
  let total = 0;
  for (const row of rows) {
    if (row.approval_status !== "approved") continue;
    const amounts = vatOf(row);
    count += 1;
    qty += asNumber(row.quantity);
    net += amounts.net;
    vat += amounts.vat;
    total += amounts.net + amounts.vat;
  }
  return { rows: count, qty, net, vat, total };
}

function summaryRows(input: RevenueLedgerExportInput): (string | number)[][] {
  const breakdown = computeRevenueBreakdown(input.rows, input.filters.sort);
  const approved = approvedTotals(input.rows);
  const rows: (string | number)[][] = [["Tổng hợp"]];

  rows.push([], ["Theo ngày"], ["Ngày", "Số dòng", "Số lượng", "Doanh thu chưa thuế"]);
  for (const row of breakdown.dayRows) {
    rows.push([displayDate(row.date), row.rows, row.qty, row.revenue]);
  }

  rows.push([], ["Theo khách"], ["Khách/đại lý", "Số lượng", "Doanh thu chưa thuế"]);
  for (const row of breakdown.customerRows) {
    rows.push([row.name, row.qty, row.revenue]);
  }

  rows.push([], ["Theo sản phẩm"], ["Sản phẩm", "Số lượng", "Doanh thu chưa thuế"]);
  for (const row of breakdown.productRows) {
    rows.push([row.name, row.qty, row.revenue]);
  }

  rows.push(
    [],
    ["Kiểm soát (chỉ dòng đã duyệt)"],
    ["Chỉ tiêu", "Giá trị"],
    ["Số dòng đã duyệt", approved.rows],
    ["Số lượng đã duyệt", approved.qty],
    ["Doanh thu chưa thuế đã duyệt", approved.net],
    ["VAT đã duyệt", approved.vat],
    ["Tổng có thuế đã duyệt (công nợ)", approved.total],
  );

  return rows;
}

function applyNumberFormat(
  sheet: XLSX.WorkSheet,
  format: (row: number, column: number) => string = () => "#,##0",
): void {
  if (!sheet["!ref"]) return;
  const range = XLSX.utils.decode_range(sheet["!ref"]);
  for (let row = range.s.r; row <= range.e.r; row += 1) {
    for (let column = range.s.c; column <= range.e.c; column += 1) {
      const cell = sheet[XLSX.utils.encode_cell({ r: row, c: column })];
      if (cell?.t !== "n") continue;
      const wanted = format(row, column);
      // "#,##0.##" prints a dangling separator on whole numbers ("10,").
      cell.z = wanted === "#,##0.##" && Number.isInteger(cell.v) ? "#,##0" : wanted;
    }
  }
}

function detailSheet(input: RevenueLedgerExportInput): XLSX.WorkSheet {
  const sheet = XLSX.utils.aoa_to_sheet(detailRows(input));
  sheet["!cols"] = [
    { wch: 12 },
    { wch: 30 },
    { wch: 16 },
    { wch: 28 },
    { wch: 10 },
    { wch: 14 },
    { wch: 20 },
    { wch: 14 },
    { wch: 18 },
    { wch: 14 },
    { wch: 34 },
  ];
  applyNumberFormat(sheet, (_row, column) => (column === 4 ? "#,##0.##" : "#,##0"));
  return sheet;
}

function summarySheet(input: RevenueLedgerExportInput): XLSX.WorkSheet {
  const rows = summaryRows(input);
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet["!cols"] = [{ wch: 30 }, { wch: 12 }, { wch: 14 }, { wch: 22 }];
  applyNumberFormat(sheet, (row, column) => {
    const cells = rows[row] || [];
    if (column === 1 && /^Số lượng/.test(String(cells[0] ?? ""))) return "#,##0.##";
    if (column === 2 && cells.length === 4) return "#,##0.##";
    if (column === 1 && cells.length === 3) return "#,##0.##";
    return "#,##0";
  });
  return sheet;
}

/** Builds the workbook object; the caller decides how to download it. */
export function buildRevenueLedgerWorkbook(input: RevenueLedgerExportInput): XLSX.WorkBook {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, detailSheet(input), "Chi tiết");
  XLSX.utils.book_append_sheet(workbook, summarySheet(input), "Tổng hợp");
  return workbook;
}

function asciiSlug(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function revenueLedgerExportFileName(filters: RevenueLedgerFilters): string {
  const channel = asciiSlug(filters.channel || "") || "TAT-CA";
  const dateRange = [filters.dateFrom, filters.dateTo]
    .map((value) => asciiSlug(String(value || "")))
    .filter(Boolean)
    .join("_");
  const date = dateRange || asciiSlug(filters.revenueDate || "") || asciiSlug(filters.period || "");
  return `Doanh-thu_${channel}_${date || "TAT-CA"}.xlsx`;
}

/** Browser download of the workbook; the only side-effecting helper in this module. */
export function downloadRevenueLedgerWorkbook(input: RevenueLedgerExportInput): string {
  const fileName = revenueLedgerExportFileName(input.filters);
  XLSX.writeFile(buildRevenueLedgerWorkbook(input), fileName);
  return fileName;
}
