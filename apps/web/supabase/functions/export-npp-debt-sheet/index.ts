import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.90.1";
import * as XLSX from "npm:xlsx@0.18.5";
import { getCorsHeaders, corsPreflightResponse } from "../_shared/cors.ts";

const DEFAULT_PARENT_FOLDER_ID = "1Add8Lj3NiOUel-7h-0wpWUU1-qXzgwdi";
const CUSTOMER_DEBT_GMAIL_SENDER = "no-reply@bmq.vn";
const CUSTOMER_DEBT_DEFAULT_CC = "ketoantruong@bmq.vn";
const COMPANY_HEADER_LINES = [
  "CÔNG TY CỔ PHẦN THỰC PHẨM BMQ MST: 0311840107",
  "Địa chỉ: Tầng 2, 68 Nguyễn Huệ, phường Sài Gòn, Thành phố Hồ Chí Minh",
];
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

type DbClient = ReturnType<typeof createClient<any, "public", any>>;
type QueryError = { message?: string } | null;
type Customer = {
  id: string;
  customer_name: string;
  is_npp?: boolean | null;
  supplied_by_npp_customer_id?: string | null;
  npp_management_fee_vnd?: number | string | null;
  debt_emails?: string[] | null;
  is_active?: boolean | null;
};
type LedgerLine = {
  id: string;
  revenue_date: string;
  channel?: string | null;
  customer_id?: string | null;
  parent_customer_id?: string | null;
  customer_name?: string | null;
  product_name?: string | null;
  item_note?: string | null;
  quantity?: number | string | null;
  unit_price?: number | string | null;
  gross_revenue?: number | string | null;
  vat_rate?: number | string | null;
  vat_amount?: number | string | null;
  total_with_vat?: number | string | null;
  raw_payload?: unknown;
  approval_status?: string | null;
  revenue_source_documents?: { source_name?: string | null } | null;
};

type CustomerProductLabel = {
  productName: string;
  skuCode: string | null;
  unitPrice: number | null;
  isActive: boolean;
};
type DebtGroup = {
  id: string;
  name: string;
  customer: Customer | null;
  lines: LedgerLine[];
  quantity: number;
  gross: number;
  vat: number;
  fee: number;
  payable: number;
};
type SheetData = { range: string; values: unknown[][] };
type DriveFile = { id: string; name?: string; webViewLink?: string | null; modifiedTime?: string | null };
type DebtEmailConfig = { senderEmail: string; cc: string[]; connectedEmail: string | null };

const jsonResponse = (body: unknown, status = 200, corsHeaders?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const assertIsoDate = (value: unknown, field: string) => {
  const date = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`${field}_invalid`);
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new Error(`${field}_invalid`);
  return date;
};

const normalizeText = (value: unknown) =>
  String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const formatRangeName = (fromDate: string, toDate: string) => {
  const [, fm, fd] = fromDate.split("-");
  const [, tm, td] = toDate.split("-");
  return `${fd}.${fm}-${td}.${tm}`;
};

const vnDate = (date: string) => {
  const [y, m, d] = date.split("-");
  return `${d}/${m}/${y}`;
};

const safeSheetTitle = (name: string) =>
  String(name || "Sheet")
    .replace(/[\\/?*[\]:]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90) || "Sheet";

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

async function getAccessToken(supabaseAdmin: DbClient): Promise<string> {
  const { data: tokenData, error } = await supabaseAdmin
    .from("app_settings")
    .select("value")
    .eq("key", "google_drive_refresh_token")
    .maybeSingle();
  if (error || !tokenData?.value) throw new Error("missing_google_drive_refresh_token");

  const clientId = Deno.env.get("GOOGLE_CLIENT_ID");
  const clientSecret = Deno.env.get("GOOGLE_CLIENT_SECRET");
  if (!clientId || !clientSecret) throw new Error("missing_google_oauth_env");

  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ refresh_token: String(tokenData.value), client_id: clientId, client_secret: clientSecret, grant_type: "refresh_token" }),
  });
  if (!tokenResponse.ok) throw new Error(`google_token_refresh_failed:${await tokenResponse.text()}`);
  const tokens = await tokenResponse.json();
  if (!tokens.access_token) throw new Error("google_access_token_missing");
  return tokens.access_token;
}

async function getAppSetting(supabaseAdmin: DbClient, key: string): Promise<string | null> {
  const { data } = await supabaseAdmin
    .from("app_settings")
    .select("value")
    .eq("key", key)
    .maybeSingle();
  return data?.value ? String(data.value) : null;
}

function parseEmailList(value: string | null | undefined): string[] {
  return String(value || "")
    .split(/[;,]/)
    .map((email) => email.trim().toLowerCase())
    .filter((email) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email));
}

async function getGmailAccessToken(supabaseAdmin: DbClient): Promise<string> {
  const refreshToken =
    await getAppSetting(supabaseAdmin, "debt_gmail_refresh_token")
    || await getAppSetting(supabaseAdmin, "google_gmail_refresh_token");
  if (!refreshToken) throw new Error("missing_debt_gmail_refresh_token");

  const clientId = Deno.env.get("GOOGLE_CLIENT_ID");
  const clientSecret = Deno.env.get("GOOGLE_CLIENT_SECRET");
  if (!clientId || !clientSecret) throw new Error("missing_google_oauth_env");

  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret, grant_type: "refresh_token" }),
  });
  if (!tokenResponse.ok) throw new Error(`gmail_token_refresh_failed:${await tokenResponse.text()}`);
  const tokens = await tokenResponse.json();
  if (!tokens.access_token) throw new Error("gmail_access_token_missing");
  return tokens.access_token;
}

async function getDebtEmailConfig(supabaseAdmin: DbClient): Promise<DebtEmailConfig> {
  const senderEmail =
    await getAppSetting(supabaseAdmin, "customer_debt_gmail_sender")
    || Deno.env.get("CUSTOMER_DEBT_GMAIL_SENDER")
    || CUSTOMER_DEBT_GMAIL_SENDER;
  const cc = parseEmailList(
    await getAppSetting(supabaseAdmin, "customer_debt_default_cc")
    || Deno.env.get("CUSTOMER_DEBT_DEFAULT_CC")
    || CUSTOMER_DEBT_DEFAULT_CC,
  );
  const connectedEmail =
    await getAppSetting(supabaseAdmin, "debt_gmail_connected_email")
    || await getAppSetting(supabaseAdmin, "google_gmail_connected_email");
  return { senderEmail, cc, connectedEmail };
}

const parseGoogleJson = (text: string) => {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_error) {
    return { raw: text };
  }
};

const friendlyGoogleError = (message: string) => {
  if (message.includes("customer_debt_email_missing")) {
    return "Khách hàng chưa có Email nhận công nợ. Vào CRM khách hàng → Sửa khách hàng → nhập Email nhận công nợ rồi gửi lại.";
  }
  if (message.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || message.includes("insufficient authentication scopes")) {
    return "Google Drive đang kết nối bằng quyền read-only. Vào Cài đặt hệ thống → Tích hợp Google Drive → Ngắt kết nối/Kết nối lại để cấp quyền tạo Google Sheet, rồi export lại.";
  }
  return message;
};

async function googleJson(accessToken: string, url: string, init: RequestInit = {}) {
  const response = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const text = await response.text();
  const data = parseGoogleJson(text);
  if (!response.ok) throw new Error(`google_api_error:${response.status}:${text}`);
  return data;
}

const escapeDriveQueryValue = (value: string) => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

async function findExistingDebtSheet(accessToken: string, parentFolderId: string, spreadsheetName: string): Promise<DriveFile | null> {
  const query = [
    `name = '${escapeDriveQueryValue(spreadsheetName)}'`,
    `'${escapeDriveQueryValue(parentFolderId)}' in parents`,
    "mimeType = 'application/vnd.google-apps.spreadsheet'",
    "trashed = false",
  ].join(" and ");
  const result = await googleJson(accessToken, `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=files(id,name,webViewLink,modifiedTime)&orderBy=modifiedTime desc&supportsAllDrives=true&includeItemsFromAllDrives=true&pageSize=1`);
  const files = Array.isArray(result?.files) ? result.files as DriveFile[] : [];
  return files[0] || null;
}

function sheetIdByTitle(spreadsheet: { sheets?: Array<{ properties?: { sheetId?: number; title?: string | null } }> }, title: string) {
  return spreadsheet.sheets?.find((sheet) => sheet.properties?.title === title)?.properties?.sheetId;
}

async function getSheetId(accessToken: string, spreadsheetId: string, title: string) {
  const spreadsheet = await googleJson(accessToken, `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets(properties(sheetId,title))`);
  const sheetId = sheetIdByTitle(spreadsheet, title);
  if (sheetId == null) throw new Error(`sheet_id_missing:${title}`);
  return sheetId;
}

async function prepareSpreadsheetForOverwrite(accessToken: string, spreadsheetId: string, desiredTitles: string[]) {
  let spreadsheet = await googleJson(accessToken, `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=spreadsheetId,spreadsheetUrl,properties(title),sheets(properties(sheetId,title))`);
  const existingSheets = Array.isArray(spreadsheet?.sheets) ? spreadsheet.sheets as Array<{ properties?: { sheetId?: number; title?: string | null } }> : [];
  const existingTitles = new Set(existingSheets.map((sheet) => String(sheet.properties?.title || "")).filter(Boolean));
  const desired = new Set(desiredTitles);
  const requests: unknown[] = [];

  for (const title of desiredTitles) {
    if (!existingTitles.has(title)) requests.push({ addSheet: { properties: { title } } });
  }
  for (const sheet of existingSheets) {
    const title = String(sheet.properties?.title || "");
    const sheetId = sheet.properties?.sheetId;
    if (sheetId != null && title && !desired.has(title)) requests.push({ deleteSheet: { sheetId } });
  }

  if (requests.length) {
    await googleJson(accessToken, `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, { method: "POST", body: JSON.stringify({ requests }) });
    spreadsheet = await googleJson(accessToken, `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=spreadsheetId,spreadsheetUrl,properties(title),sheets(properties(sheetId,title))`);
  }

  await googleJson(accessToken, `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchClear`, {
    method: "POST",
    body: JSON.stringify({ ranges: desiredTitles.map((title) => `'${title.replace(/'/g, "''")}'!A:Z`) }),
  });
  return spreadsheet;
}

async function canExportRevenue(supabaseAdmin: DbClient, userId: string): Promise<boolean> {
  const [{ data: roleRows }, { data: permRows }] = await Promise.all([
    supabaseAdmin.from("user_roles").select("role").eq("user_id", userId),
    supabaseAdmin.from("user_module_permissions").select("can_view,can_edit").eq("user_id", userId).eq("module_key", "finance_revenue"),
  ]);
  return Boolean(
    (roleRows || []).some((row: { role?: string }) => row.role === "owner") ||
    (permRows || []).some((row: { can_view?: boolean; can_edit?: boolean }) => row.can_view || row.can_edit)
  );
}

const getRouteCustomerId = (line: LedgerLine) => {
  const raw = asRecord(line.raw_payload);
  return String(raw.route_customer_id || raw.routeCustomerId || raw.agency_customer_id || "").trim();
};
const getRouteCustomerName = (line: LedgerLine) => {
  const raw = asRecord(line.raw_payload);
  return String(raw.route_customer_name || raw.routeCustomerName || raw.agency_customer_name || raw.route || "").trim();
};

const lineBelongsToCustomer = (line: LedgerLine, customer: Customer) => {
  const routeId = getRouteCustomerId(line);
  const routeName = getRouteCustomerName(line);
  return (
    line.customer_id === customer.id ||
    line.parent_customer_id === customer.id ||
    routeId === customer.id ||
    normalizeText(line.customer_name) === normalizeText(customer.customer_name) ||
    Boolean(routeName && normalizeText(routeName) === normalizeText(customer.customer_name))
  );
};

const sum = (lines: LedgerLine[], key: "quantity" | "gross_revenue") => lines.reduce((total, line) => total + Number(line[key] || 0), 0);

const roundMoney = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/** Rows with null VAT (historical rows before the VAT backfill) mean no VAT. */
const lineVatAmount = (line: LedgerLine) => {
  if (line.vat_amount !== null && line.vat_amount !== undefined && String(line.vat_amount).trim() !== "") {
    return Number(line.vat_amount) || 0;
  }
  const rate = Number(line.vat_rate ?? 0);
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  return roundMoney((Number(line.gross_revenue || 0) * rate) / 100);
};

const lineTotalWithVat = (line: LedgerLine) => {
  if (line.total_with_vat !== null && line.total_with_vat !== undefined && String(line.total_with_vat).trim() !== "") {
    return Number(line.total_with_vat) || 0;
  }
  return roundMoney(Number(line.gross_revenue || 0) + lineVatAmount(line));
};

const sumVat = (lines: LedgerLine[]) => roundMoney(lines.reduce((total, line) => total + lineVatAmount(line), 0));
const sumReceivable = (lines: LedgerLine[]) => roundMoney(lines.reduce((total, line) => total + lineTotalWithVat(line), 0));

const DEBT_LINE_PAGE_SIZE = 1000;

async function fetchDebtLines(supabaseAdmin: DbClient, fromDate: string, toDate: string) {
  const rows: LedgerLine[] = [];
  for (let offset = 0; ; offset += DEBT_LINE_PAGE_SIZE) {
    const { data, error } = await supabaseAdmin
      .from("revenue_ledger_lines")
      .select("id,revenue_date,channel,customer_id,parent_customer_id,customer_name,product_name,item_note,quantity,unit_price,gross_revenue,vat_rate,vat_amount,total_with_vat,raw_payload,approval_status,revenue_source_documents(source_name)")
      .eq("approval_status", "approved")
      .gte("revenue_date", fromDate)
      .lte("revenue_date", toDate)
      .order("revenue_date", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + DEBT_LINE_PAGE_SIZE - 1);
    if (error) throw error;
    const batch = (data || []) as LedgerLine[];
    rows.push(...batch);
    if (batch.length < DEBT_LINE_PAGE_SIZE) return rows;
  }
}

const buildCustomerProductLabelMap = async (supabaseAdmin: DbClient, customerIds: string[]) => {
  const ids = Array.from(new Set(customerIds.filter(Boolean)));
  const map = new Map<string, CustomerProductLabel[]>();
  if (!ids.length) return map;

  const { data, error } = await supabaseAdmin
    .from("mini_crm_customer_price_list")
    .select("customer_id,price_vnd_per_unit,is_active,product_skus(sku_code,product_name)")
    .in("customer_id", ids)
    .order("is_active", { ascending: false })
    .order("updated_at", { ascending: false });
  if (error) throw error;

  for (const row of (data || []) as Array<{ customer_id?: string | null; price_vnd_per_unit?: number | string | null; is_active?: boolean | null; product_skus?: { sku_code?: string | null; product_name?: string | null } | null }>) {
    const customerId = String(row.customer_id || "").trim();
    const productName = String(row.product_skus?.product_name || "").trim();
    if (!customerId || !productName) continue;
    const labels = map.get(customerId) || [];
    labels.push({
      productName,
      skuCode: row.product_skus?.sku_code ? String(row.product_skus.sku_code) : null,
      unitPrice: row.price_vnd_per_unit == null ? null : Number(row.price_vnd_per_unit),
      isActive: row.is_active !== false,
    });
    map.set(customerId, labels);
  }
  return map;
};

const pickCustomerProductLabel = (labels: CustomerProductLabel[] | undefined, unitPrice: unknown) => {
  if (!labels?.length) return null;
  const price = Number(unitPrice || 0);
  if (price > 0) {
    const samePriceActive = labels.find((label) => label.isActive && label.unitPrice != null && Math.abs(label.unitPrice - price) < 0.5);
    if (samePriceActive) return samePriceActive.productName;
    const samePrice = labels.find((label) => label.unitPrice != null && Math.abs(label.unitPrice - price) < 0.5);
    if (samePrice) return samePrice.productName;
  }
  return labels.find((label) => label.isActive)?.productName || labels[0].productName;
};

const crmProductNameForLine = (
  line: LedgerLine,
  customerIdCandidates: Array<string | null | undefined>,
  productLabelsByCustomerId: Map<string, CustomerProductLabel[]>
) => {
  for (const id of customerIdCandidates) {
    const productName = pickCustomerProductLabel(productLabelsByCustomerId.get(String(id || "").trim()), line.unit_price);
    if (productName) return productName;
  }
  return line.product_name || line.item_note || line.customer_name || "Doanh thu";
};

const sheetRange = (title: string, columns: string, rows: number) => `'${title.replace(/'/g, "''")}'!A1:${columns}${rows}`;

const escapeHtml = (value: unknown) =>
  String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const formatVnd = (value: number) =>
  new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND", maximumFractionDigits: 0 }).format(Number(value || 0));

function bytesToBinaryString(bytes: Uint8Array) {
  let output = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    output += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return output;
}

function bytesToBase64(bytes: Uint8Array) {
  return btoa(bytesToBinaryString(bytes));
}

function utf8ToBase64(value: string) {
  return bytesToBase64(new TextEncoder().encode(value));
}

function toBase64Url(value: string) {
  return utf8ToBase64(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function wrapBase64(value: string) {
  return value.replace(/.{1,76}/g, "$&\r\n").trim();
}

function parseRangeTitle(range: string) {
  const quoted = range.match(/^'((?:''|[^'])+)'!/);
  if (quoted) return quoted[1].replace(/''/g, "'");
  const plain = range.match(/^([^!]+)!/);
  return plain?.[1] || "TOTAL";
}

function safeExcelSheetTitle(name: string, used: Set<string>) {
  const base = String(name || "Sheet")
    .replace(/[\\/?*[\]:]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 31) || "Sheet";
  let title = base;
  let counter = 2;
  while (used.has(title)) {
    const suffix = ` ${counter}`;
    title = `${base.slice(0, 31 - suffix.length)}${suffix}`;
    counter += 1;
  }
  used.add(title);
  return title;
}

function buildDebtWorkbookBytes(sheets: SheetData[]) {
  const workbook = XLSX.utils.book_new();
  const usedTitles = new Set<string>();
  for (const sheet of sheets) {
    const title = safeExcelSheetTitle(parseRangeTitle(sheet.range), usedTitles);
    const worksheet = XLSX.utils.aoa_to_sheet(sheet.values);
    worksheet["!cols"] = Array.from({ length: Math.max(...sheet.values.map((row) => row.length), 1) }, (_unused, index) => ({ wch: index === 0 ? 28 : 18 }));
    XLSX.utils.book_append_sheet(workbook, worksheet, title);
  }
  const bytes = XLSX.write(workbook, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
  return new Uint8Array(bytes);
}

function buildDebtEmailHtml(input: { customerName: string; fromDate: string; toDate: string; payable: number; vat: number; lineCount: number; isNpp: boolean; attachmentName: string }) {
  return `
    <div style="font-family:Arial,sans-serif;line-height:1.55;color:#1f2937">
      <p>Kính gửi Quý khách hàng: <strong>${escapeHtml(input.customerName)}</strong>,</p>
      <p>BMQ gửi Anh/Chị file công nợ đính kèm trong kỳ <strong>${vnDate(input.fromDate)} đến ${vnDate(input.toDate)}</strong>.</p>
      <table style="border-collapse:collapse;margin:12px 0">
        <tr><td style="padding:4px 12px 4px 0">Loại khách hàng</td><td><strong>${input.isNpp ? "NPP / đại lý cấp 1" : "Khách hàng trực tiếp"}</strong></td></tr>
        <tr><td style="padding:4px 12px 4px 0">Tổng số dòng doanh thu</td><td><strong>${input.lineCount}</strong></td></tr>
        <tr><td style="padding:4px 12px 4px 0">VAT</td><td><strong>${formatVnd(input.vat)}</strong></td></tr>
        <tr><td style="padding:4px 12px 4px 0">Tổng công nợ cần đối soát</td><td><strong>${formatVnd(input.payable)}</strong></td></tr>
      </table>
      <p>File đính kèm: <strong>${escapeHtml(input.attachmentName)}</strong></p>
      <p>Anh/Chị vui lòng kiểm tra số liệu trong file đính kèm. Nếu có chênh lệch, phản hồi lại email này để BMQ đối soát và điều chỉnh.</p>
      <p>Trân trọng,<br/>BMQ Finance</p>
    </div>`;
}

function buildMimeEmail(input: { from: string; to: string[]; cc: string[]; subject: string; html: string; attachmentName: string; attachmentBytes: Uint8Array }) {
  const boundary = `bmq_debt_${crypto.randomUUID()}`;
  const encodedSubject = `=?UTF-8?B?${utf8ToBase64(input.subject)}?=`;
  const encodedAttachmentName = encodeURIComponent(input.attachmentName);
  const headers = [
    `From: BMQ Finance <${input.from}>`,
    `To: ${input.to.join(", ")}`,
    ...(input.cc.length ? [`Cc: ${input.cc.join(", ")}`] : []),
    `Subject: ${encodedSubject}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ];

  const parts = [
    headers.join("\r\n"),
    "",
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(utf8ToBase64(input.html)),
    `--${boundary}`,
    `Content-Type: ${XLSX_MIME}; name*=UTF-8''${encodedAttachmentName}`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; filename*=UTF-8''${encodedAttachmentName}`,
    "",
    wrapBase64(bytesToBase64(input.attachmentBytes)),
    `--${boundary}--`,
    "",
  ];
  return parts.join("\r\n");
}

async function sendDebtEmail(input: { to: string[]; customerName: string; fromDate: string; toDate: string; spreadsheetName: string; payable: number; vat: number; lineCount: number; isNpp: boolean; workbookBytes: Uint8Array; config: DebtEmailConfig; supabaseAdmin: DbClient }) {
  const emailEnabled = (Deno.env.get("CUSTOMER_DEBT_EMAIL_ENABLED") || "true").toLowerCase() !== "false";
  if (!emailEnabled) return { skipped: true, reason: "CUSTOMER_DEBT_EMAIL_ENABLED=false" };
  const { senderEmail, cc, connectedEmail } = input.config;
  const attachmentName = `${input.spreadsheetName}.xlsx`;
  const subject = `BMQ - Công nợ ${input.customerName} ${vnDate(input.fromDate)}-${vnDate(input.toDate)}`;
  const html = buildDebtEmailHtml({ ...input, attachmentName });
  const accessToken = await getGmailAccessToken(input.supabaseAdmin);
  const raw = toBase64Url(buildMimeEmail({ from: senderEmail, to: input.to, cc, subject, html, attachmentName, attachmentBytes: input.workbookBytes }));
  const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ raw }),
  });
  const text = await response.text();
  const data = parseGoogleJson(text);
  if (!response.ok) throw new Error(`gmail_send_failed:${response.status}:${text}`);
  return { sent: true, provider: "google_gmail_oauth", from: senderEmail, connectedEmail, cc, subject, attachmentName, response: data };
}


serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);
  if (req.method === "OPTIONS") return corsPreflightResponse(req);

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return jsonResponse({ error: "Unauthorized" }, 401, corsHeaders);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, { auth: { persistSession: false, autoRefreshToken: false } });

    const token = authHeader.replace("Bearer ", "");
    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) return jsonResponse({ error: "Invalid or expired token" }, 401, corsHeaders);
    if (!(await canExportRevenue(supabaseAdmin, user.id))) return jsonResponse({ error: "finance_revenue_permission_required" }, 403, corsHeaders);

    const body = await req.json().catch(() => ({}));
    const fromDate = assertIsoDate(body.fromDate || body.from_date, "from_date");
    const toDate = assertIsoDate(body.toDate || body.to_date, "to_date");
    const customerId = String(body.customerId || body.customer_id || body.nppCustomerId || body.npp_customer_id || "").trim();
    if (!customerId) throw new Error("customer_id_required");
    const parentFolderId = String(body.parentFolderId || DEFAULT_PARENT_FOLDER_ID).trim();
    const shouldSendEmail = body.sendEmail === true || body.send_email === true;
    const overwriteExisting = body.overwrite === true || body.overwrite_existing === true;

    const { data: customer, error: customerError } = await supabaseAdmin
      .from("mini_crm_customers")
      .select("id,customer_name,is_npp,supplied_by_npp_customer_id,npp_management_fee_vnd,debt_emails,is_active")
      .eq("id", customerId)
      .maybeSingle();
    if (customerError) throw customerError;
    if (!customer) throw new Error("customer_not_found");

    const recipientEmails: string[] = Array.from(new Set((Array.isArray(customer.debt_emails) ? customer.debt_emails : [])
      .map((email: string) => String(email || "").trim().toLowerCase())
      .filter((email: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))));
    const isNpp = Boolean(customer.is_npp);

    let debtAdjustment: {
      opening_balance_vnd?: number | string | null;
      amount_collected_vnd?: number | string | null;
      payment_due_date?: string | null;
    } | null = null;
    if (!isNpp) {
      const { data: adjustment, error: adjustmentError } = await supabaseAdmin
        .from("customer_debt_period_adjustments")
        .select("opening_balance_vnd,amount_collected_vnd,payment_due_date")
        .eq("customer_id", customerId)
        .eq("period_from", fromDate)
        .eq("period_to", toDate)
        .maybeSingle();
      if (adjustmentError) throw adjustmentError;
      debtAdjustment = adjustment;
    }

    const { data: children, error: childError } = await supabaseAdmin
      .from("mini_crm_customers")
      .select("id,customer_name,npp_management_fee_vnd,is_active")
      .eq("supplied_by_npp_customer_id", customerId)
      .order("customer_name", { ascending: true });
    if (childError) throw childError;

    const allLines = await fetchDebtLines(supabaseAdmin, fromDate, toDate);
    const childRows = (children || []) as Customer[];
    const productLabelsByCustomerId = await buildCustomerProductLabelMap(supabaseAdmin, [
      customerId,
      ...childRows.map((child) => child.id),
    ]);
    const data: SheetData[] = [];
    const customerName = String(customer.customer_name || "Khách hàng");
    const spreadsheetName = `${customerName.replace(/^Đại lý cấp 1\s*-\s*/i, "").trim()} ${formatRangeName(fromDate, toDate)} Công nợ`;

    let summaryCount = 0;
    let emailLineCount = 0;
    let emailPayable = 0;
    let emailVat = 0;
    if (isNpp) {
      const childById = new Map(childRows.map((c) => [c.id, c]));
      const childByName = new Map(childRows.map((c) => [normalizeText(c.customer_name), c]));
      const groups = new Map<string, DebtGroup>();
      const ensureGroup = (id: string, name: string, groupCustomer: Customer | null) => {
        if (!groups.has(id)) groups.set(id, { id, name, customer: groupCustomer, lines: [], quantity: 0, gross: 0, vat: 0, fee: Number(groupCustomer?.npp_management_fee_vnd || 0), payable: 0 });
        return groups.get(id)!;
      };
      for (const c of childRows) ensureGroup(c.id, c.customer_name, c);
      for (const line of allLines) {
        const routeId = getRouteCustomerId(line);
        const routeName = getRouteCustomerName(line);
        let groupCustomer = routeId ? childById.get(routeId) || null : null;
        if (!groupCustomer && line.customer_id) groupCustomer = childById.get(line.customer_id) || null;
        if (!groupCustomer && routeName) groupCustomer = childByName.get(normalizeText(routeName)) || null;
        const belongs = line.parent_customer_id === customerId || line.customer_id === customerId || Boolean(groupCustomer) || normalizeText(line.customer_name) === normalizeText(customerName);
        if (!belongs) continue;
        const group = groupCustomer ? ensureGroup(groupCustomer.id, groupCustomer.customer_name, groupCustomer) : ensureGroup("unmapped", "Chưa map đại lý", null);
        group.lines.push(line);
        group.quantity += Number(line.quantity || 0);
        group.gross = roundMoney(group.gross + Number(line.gross_revenue || 0));
        group.vat = roundMoney(group.vat + lineVatAmount(line));
      }
      const summaries = Array.from(groups.values()).map((g) => ({ ...g, payable: roundMoney(g.gross + g.vat - g.fee) })).sort((a, b) => b.gross - a.gross);
      summaryCount = summaries.length;
      emailLineCount = summaries.reduce((s, g) => s + g.lines.length, 0);
      emailPayable = roundMoney(summaries.reduce((s, g) => s + g.payable, 0));
      emailVat = roundMoney(summaries.reduce((s, g) => s + g.vat, 0));

      const totalValues = [
        ...COMPANY_HEADER_LINES.map((line) => [line]),
        ["SỔ CHI TIẾT CÔNG NỢ"],
        [`${customerName} • Từ ${vnDate(fromDate)} đến ${vnDate(toDate)}`],
        [`Email nhận công nợ: ${recipientEmails.join(", ") || "Chưa có email nhận công nợ"}`],
        [],
        ["Đại lý", "Số lượng", "Tổng tiền bánh", "VAT", "Phí quản lí", "Công nợ phải thanh toán"],
        ...summaries.map((g) => [g.name, g.quantity, g.gross, g.vat, g.fee, g.payable]),
        ["TỔNG", summaries.reduce((s, g) => s + g.quantity, 0), summaries.reduce((s, g) => s + g.gross, 0), summaries.reduce((s, g) => s + g.vat, 0), summaries.reduce((s, g) => s + g.fee, 0), summaries.reduce((s, g) => s + g.payable, 0)],
      ];
      data.push({ range: "TOTAL!A1:F" + totalValues.length, values: totalValues });
      for (const group of summaries.filter((x) => x.id !== "unmapped")) {
        const title = safeSheetTitle(group.name);
        const values = [
          ...COMPANY_HEADER_LINES.map((line) => [line]),
          ["SỔ CHI TIẾT CÔNG NỢ"],
          [`${group.name} • Từ ${vnDate(fromDate)} đến ${vnDate(toDate)}`],
          [],
          ["Ngày", "Sản phẩm", "Số lượng", "Đơn giá", "Doanh thu", "VAT", "Thành tiền"],
          ...group.lines.map((line) => [
            line.revenue_date,
            crmProductNameForLine(line, [group.id, line.customer_id, line.parent_customer_id, customerId], productLabelsByCustomerId),
            Number(line.quantity || 0),
            Number(line.unit_price || 0),
            Number(line.gross_revenue || 0),
            lineVatAmount(line),
            lineTotalWithVat(line),
          ]),
          [],
          ["", "", "", "", "Tổng tiền bánh", "", group.gross],
          ["", "", "", "", "VAT", "", group.vat],
          ["", "", "", "", "Phí quản lí", "", -group.fee],
          ["", "", "", "", "Công nợ phải thanh toán", "", group.payable],
        ];
        data.push({ range: sheetRange(title, "G", values.length), values });
      }
    } else {
      const directLines = allLines.filter((line) => lineBelongsToCustomer(line, customer as Customer));
      summaryCount = directLines.length;
      const gross = roundMoney(sum(directLines, "gross_revenue"));
      const vat = sumVat(directLines);
      const receivable = sumReceivable(directLines);
      const quantity = sum(directLines, "quantity");
      const openingBalance = Number(debtAdjustment?.opening_balance_vnd || 0);
      const amountCollected = Number(debtAdjustment?.amount_collected_vnd || 0);
      const remainingDebt = roundMoney(openingBalance + receivable - amountCollected);
      const paymentDueDate = debtAdjustment?.payment_due_date ? vnDate(debtAdjustment.payment_due_date) : "";
      emailLineCount = directLines.length;
      emailPayable = remainingDebt;
      emailVat = vat;
      const values = [
        ...COMPANY_HEADER_LINES.map((line) => [line]),
        ["SỔ CHI TIẾT CÔNG NỢ"],
        [`${customerName} • Từ ${vnDate(fromDate)} đến ${vnDate(toDate)}`],
        [`Email nhận công nợ: ${recipientEmails.join(", ") || "Chưa có email nhận công nợ"}`],
        [],
        ["Dư đầu kỳ", "", "", "", "", "", "", openingBalance],
        ["Doanh thu phát sinh", "", "", "", "", "", "", gross],
        ["VAT", "", "", "", "", "", "", vat],
        ["Đã thu", "", "", "", "", "", "", -amountCollected],
        ["CÔNG NỢ CÒN LẠI", "", "", "", "", "", "", remainingDebt],
        ["Hạn thanh toán", paymentDueDate],
        [],
        ["Ngày", "Kênh", "Sản phẩm", "Số lượng", "Đơn giá", "Doanh thu", "VAT", "Công nợ"],
        ...directLines.map((line) => [
          line.revenue_date,
          line.channel || "",
          crmProductNameForLine(line, [line.customer_id, line.parent_customer_id, customerId], productLabelsByCustomerId),
          Number(line.quantity || 0),
          Number(line.unit_price || 0),
          Number(line.gross_revenue || 0),
          lineVatAmount(line),
          lineTotalWithVat(line),
        ]),
        [],
        ["", "", "TỔNG DOANH THU", quantity, "", gross, vat, receivable],
      ];
      data.push({ range: `TOTAL!A1:H${values.length}`, values });
    }

    const workbookBytes = buildDebtWorkbookBytes(data);
    let spreadsheetId: string | null = null;
    let webViewLink: string | null = null;
    const shareResults: Array<{ email: string; ok: boolean; permissionId?: string | null; error?: string }> = [];
    let emailResult: unknown = null;
    let attachmentName: string | null = null;
    let overwrittenExisting = false;

    if (shouldSendEmail) {
      if (!recipientEmails.length) throw new Error("customer_debt_email_missing");
      const debtEmailConfig = await getDebtEmailConfig(supabaseAdmin);
      emailResult = await sendDebtEmail({
        to: recipientEmails,
        customerName,
        fromDate,
        toDate,
        spreadsheetName,
        payable: emailPayable,
        vat: emailVat,
        lineCount: emailLineCount,
        isNpp,
        workbookBytes,
        config: debtEmailConfig,
        supabaseAdmin,
      });
      attachmentName = String(asRecord(emailResult).attachmentName || `${spreadsheetName}.xlsx`);
    } else {
      const accessToken = await getAccessToken(supabaseAdmin);
      const desiredSheetTitles = data.map((sheet) => safeSheetTitle(parseRangeTitle(sheet.range)));
      const existingFile = await findExistingDebtSheet(accessToken, parentFolderId, spreadsheetName);
      let spreadsheet: { spreadsheetId?: string; spreadsheetUrl?: string; sheets?: Array<{ properties?: { sheetId?: number; title?: string | null } }> };

      if (existingFile && !overwriteExisting) {
        return jsonResponse({
          success: false,
          code: "debt_sheet_exists",
          error: "File công nợ này đã tồn tại. Anh muốn ghi đè hay huỷ?",
          spreadsheetName,
          existingFileId: existingFile.id,
          existingWebViewLink: existingFile.webViewLink || null,
        }, 409, corsHeaders);
      }

      if (existingFile && overwriteExisting) {
        spreadsheetId = existingFile.id;
        webViewLink = existingFile.webViewLink || null;
        spreadsheet = await prepareSpreadsheetForOverwrite(accessToken, spreadsheetId, desiredSheetTitles);
        overwrittenExisting = true;
        webViewLink = String(spreadsheet.spreadsheetUrl || webViewLink || "");
      } else {
        spreadsheet = await googleJson(accessToken, "https://sheets.googleapis.com/v4/spreadsheets?fields=spreadsheetId,spreadsheetUrl,properties(title),sheets(properties(sheetId,title))", {
          method: "POST",
          body: JSON.stringify({ properties: { title: spreadsheetName }, sheets: [{ properties: { title: "TOTAL" } }] }),
        });
        spreadsheetId = String(spreadsheet.spreadsheetId || "");
        webViewLink = String(spreadsheet.spreadsheetUrl || "");

        const sheetTitles = desiredSheetTitles.filter((title) => title !== "TOTAL");
        const addSheetRequests = sheetTitles.map((title) => ({ addSheet: { properties: { title } } }));
        if (addSheetRequests.length) {
          await googleJson(accessToken, `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, { method: "POST", body: JSON.stringify({ requests: addSheetRequests }) });
          spreadsheet = await googleJson(accessToken, `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=spreadsheetId,spreadsheetUrl,properties(title),sheets(properties(sheetId,title))`);
        }
      }

      await googleJson(accessToken, `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`, {
        method: "POST",
        body: JSON.stringify({ valueInputOption: "USER_ENTERED", data }),
      });

      const totalSheetId = sheetIdByTitle(spreadsheet, "TOTAL") ?? await getSheetId(accessToken, spreadsheetId, "TOTAL");
      const totalColumnCount = isNpp ? 6 : 8;
      await googleJson(accessToken, `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, {
        method: "POST",
        body: JSON.stringify({
          requests: [
            { repeatCell: { range: { sheetId: totalSheetId, startRowIndex: 0, endRowIndex: 5 }, cell: { userEnteredFormat: { textFormat: { bold: true }, horizontalAlignment: "CENTER" } }, fields: "userEnteredFormat(textFormat,horizontalAlignment)" } },
            { repeatCell: { range: { sheetId: totalSheetId, startRowIndex: 6, endRowIndex: 7 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.85, green: 0.47, blue: 0.04 } } }, fields: "userEnteredFormat(textFormat,backgroundColor)" } },
            { autoResizeDimensions: { dimensions: { sheetId: totalSheetId, dimension: "COLUMNS", startIndex: 0, endIndex: totalColumnCount } } },
          ],
        }),
      });

      try {
        await googleJson(accessToken, `https://www.googleapis.com/drive/v3/files/${spreadsheetId}?addParents=${encodeURIComponent(parentFolderId)}&fields=id,parents,webViewLink&supportsAllDrives=true`, { method: "PATCH", body: JSON.stringify({}) });
      } catch (moveError) {
        console.warn("[export-npp-debt-sheet] move to folder skipped", moveError);
      }
    }

    return jsonResponse({ success: true, spreadsheetId, spreadsheetName, webViewLink, summaryCount, recipientEmails, isNpp, emailResult, shareResults, attachmentName, overwrittenExisting }, 200, corsHeaders);
  } catch (error) {
    console.error("[export-npp-debt-sheet] Error", error);
    const rawMessage = error instanceof Error ? error.message : "Unknown error";
    return jsonResponse({ success: false, error: friendlyGoogleError(rawMessage) }, 500, corsHeaders);
  }
});
