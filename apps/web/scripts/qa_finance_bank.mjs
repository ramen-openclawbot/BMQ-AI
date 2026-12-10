// QA for the Finance "Bank" tab: statement upload (CSV + Excel), preview, import, review,
// manual match / ignore / undo, at desktop and phone widths, populated / empty / error.
//
// FIXTURE AUTH + FIXTURE DATA: AuthContext and the Supabase client are replaced by in-memory
// fixtures; finance RPCs answer from scripts/fixtures/finance-qa.json (live shape, names aliased,
// amounts scaled). Every write is refused and recorded. This proves the real page renders and
// navigates; it is not real-user acceptance.
//
// Usage: PLAYWRIGHT_CORE=/path/to/playwright-core CHROME=/path/to/chrome node scripts/qa_finance_reports.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react-swc";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVIDENCE = process.env.EVIDENCE_DIR || "/tmp/bmq-finance-bank-qa";
const PW = process.env.PLAYWRIGHT_CORE || "/private/tmp/pwqa/node_modules/playwright-core";
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = Number(process.env.QA_PORT || 5207);
const { chromium } = createRequire(import.meta.url)(PW);
fs.mkdirSync(EVIDENCE, { recursive: true });

const SUPABASE_FIXTURE = `
const cfg = () => JSON.parse(localStorage.getItem("qa-shell") || "{}");
window.__qaWrites = window.__qaWrites || [];
const WRITE = new Set(["insert", "update", "upsert", "delete"]);
function settle(st) {
  const mode = cfg().data || "populated";
  if (st.write) { window.__qaWrites.push(st.table + ":" + st.write); return { data: null, error: { message: "QA fixture: writes disabled" }, count: null }; }
  if (mode === "error") return { data: null, error: { message: "QA fixture: network error", code: "QA" }, count: null };
  // "partial": only the revenue ledger fails; every other source answers.
  if (mode === "partial" && st.table === "revenue_ledger_lines") return { data: null, error: { message: "QA fixture: ledger down" }, count: null };
  const filled = mode === "populated" || mode === "partial";
  if (st.head) {
    let count = 0;
    if (filled && st.table === "payment_requests" && st.filters.status === "pending") count = 3;
    if (filled && st.table === "purchase_orders" && st.filters.status === "draft") count = 2;
    if (filled && st.table === "customer_po_inbox" && st.filters.match_status === "pending_approval") count = 4;
    return { data: null, error: null, count };
  }
  if (!filled && st.table.startsWith("rpc:finance_")) return { data: null, error: null };
  if (st.single) return { data: null, error: null };
  const rows = filled ? fixtureRows(st) : null;
  if (rows) return { data: rows, error: null, count: rows.length };
  return { data: [], error: null, count: 0 };
}
const vnDay = (offsetDays) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date(Date.now() - offsetDays * 86400000));
const FINANCE = ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, "scripts/fixtures/finance-qa.json"), "utf8"))).replace(/\\/g, "\\\\")};
function fixtureRows(st) {
  const fin = { "rpc:finance_pnl": "pnl", "rpc:finance_pnl_accrual": "pnl_accrual", "rpc:finance_variance": "variance", "rpc:finance_ap_rollforward": "ap", "rpc:finance_accrual_schedule": "accruals", "rpc:finance_close_checklist": "close" }[st.table];
  if (st.table === "rpc:finance_fx_monthly") {
    // Flat 25,000 VND per USD keeps the expected USD figures easy to read.
    return ["2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"].map((month) => ({ month, vnd_per_usd: 25000, days: 20, source: "vietcombank_transfer" }));
  }
  if (fin === "accruals" && cfg().accrualsDraft) return FINANCE.accruals_draft;
  if (fin) return FINANCE[fin];
  if (st.table === "finance_manual_adjustments") return FINANCE.manual_adjustments;
  if (st.table === "revenue_ledger_lines") {
    const rows = [];
    // The ledger lags: no figures for today and yesterday.
    for (let back = 2; back < 20; back += 1) {
      const day = vnDay(back);
      if (day.slice(0, 7) !== st.filters.period) continue;
      const wave = Math.sin(back / 2);
      // Full ledger row shape, so the real revenue pages render with it too.
      const line = (channel, customer, amount, qty) => ({
        id: day + "-" + channel + "-" + customer, period: day.slice(0, 7), revenue_date: day, channel, source_tab: channel,
        customer_id: "c-" + customer, parent_customer_id: null, customer_name: customer, quantity: qty,
        gross_revenue: Math.round(amount), source_type: "dealer_portal", approval_status: "approved",
        raw_payload: {}, source_document: { status: "controlled" },
      });
      rows.push(line("ĐẠI LÝ", "NPP Bình Tân", (9 + 2 * wave) * 1e6, 1400));
      rows.push(line("ĐẠI LÝ", "Đại lý Quận 7", (6 + wave) * 1e6, 900));
      rows.push(line("BÁNH NGỌT", "Bánh ngọt Q7", (9 + 2 * Math.cos(back)) * 1e6, 600));
      rows.push(line("Retail Kiosk", "Kiosk Bình Thạnh", (3 + wave) * 1e6, 220));
      if (back % 3 === 0) rows.push(line("B2B BMQ", "Siêu thị Co.op", 4.5e6, 300));
    }
    return rows;
  }
  if (st.table === "rpc:get_kiosk_point_revenue_reviews") {
    const names = ["Kiosk Bình Thạnh", "Kiosk Phú Nhuận", "Kiosk Bình Dương", "Kiosk Quận 7", "Kiosk Thủ Đức", "Kiosk Gò Vấp", "Kiosk Tân Bình", "Kiosk Quận 10", "Kiosk Hotline"];
    const rows = names.map((name, i) => ({
      report_id: "r" + i, report_date: vnDay(0), location_id: "loc-" + i, location_name: name, staff_name: "NV " + (i + 1),
      submitted_at: new Date().toISOString(), review_status: "pending", reviewed_at: null, reviewed_by_name: null, review_note: null, report_notes: null,
      channels: [
        { channel_code: "retail", channel_name: "Khách lẻ", quantity: 40 + i * 7, source_amount_vnd: (40 + i * 7) * 14000, effective_amount_vnd: (40 + i * 7) * 14000, corrected: false },
        { channel_code: "grab", channel_name: "Grab", quantity: 12 + i * 2, source_amount_vnd: (12 + i * 2) * 14000, effective_amount_vnd: (12 + i * 2) * 14000, corrected: false },
      ],
    }));
    rows.push({ ...rows[1], report_id: "dup" });
    return rows;
  }
  if (st.table === "production_orders") return [{ status: "planned" }, { status: "planned" }, { status: "planned" }, { status: "draft" }, { status: "completed" }].map((r, i) => ({ id: "po" + i, ...r }));
  if (st.table === "inventory_items") return [
    { id: "i1", name: "Bơ lạt", quantity: 2, min_stock: 10 },
    { id: "i2", name: "Pate gan", quantity: 0, min_stock: 5 },
    { id: "i3", name: "Bột mì", quantity: 80, min_stock: 20 },
  ];
  return null;
}
window.__qaRpc = window.__qaRpc || [];
const line = (id, date, amount, description, extra) => ({ id, txn_date: date, amount, description, counterparty: null, reference: null, ...extra });
const BANK = {
  summary: { from: "2026-09-01", to: "2026-09-30", statements: [{ id: "s1", file_name: "VCB_sao_ke_thang_9_2026_tai_khoan_chinh.xlsx", account_no: "0123456789", period_from: "2026-09-01", period_to: "2026-09-30", opening_balance: 100000000, closing_balance: 80000000, imported_at: "2026-10-01T00:00:00Z" }], debit_total: 486250000, credit_total: 512000000, debit_count: 58, credit_count: 2, matched_count: 54, matched_amount: 452000000, unmatched_count: 2, unmatched_amount: 5515000, ambiguous_count: 1, ignored_count: 1, coverage_from: "2026-09-01", coverage_to: "2026-09-30", credits_truncated: false, matched_truncated: false, unmatched_truncated: false },
  unmatched_debits: [
    line("u1", "2026-09-28", 5400000, "MBVCB.6093236958.CT DEN:TUI BANH MI BAO BI MINH TUAN THANH TOAN DON HANG THANG 9", { match_status: "ambiguous", match_reason: "needs review", statement_id: "s1", line_no: 1, balance: null }),
    line("u2", "2026-09-21", 11000, "PHI DICH VU SMS BANKING", { match_status: "unmatched", match_reason: null, statement_id: "s1", line_no: 2, balance: null }),
    line("u3", "2026-09-03", 104000, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ", { match_status: "unmatched", match_reason: null, statement_id: "s1", line_no: 3, balance: null }),
  ],
  app_payments_not_in_bank: [{ id: "p1", payment_number: "PAY-000231", payment_date: "2026-09-17", amount: 10800000, supplier_name: "Bao bì Minh Tuấn", reference_number: null, payment_request_numbers: ["PR-364250A2"] }],
  suspected_double_payments: [{ kind: "same_amount_counterparty", amount: 1800000, group_key: "minh tuan", count: 2, first_date: "2026-09-10", last_date: "2026-09-12", lines: [{ line_id: "d1", txn_date: "2026-09-10", amount: 1800000, description: "CK MINH TUAN" }, { line_id: "d2", txn_date: "2026-09-12", amount: 1800000, description: "CK MINH TUAN" }] }],
  credits: [line("c1", "2026-09-05", 12000000, "DAI LY ANH THANH CHUYEN TIEN BANH"), line("c2", "2026-09-06", 500000000, "NOP TIEN")],
  matched: [
    { ...line("m1", "2026-09-08", 8640000, "CT 6093236958 THANH TOAN"), match_kind: "payment", ref_number: "PAY-000199", match_status: "matched", match_confidence: 1, match_reason: "amount+date+reference", matched_at: null, note: null },
    { ...line("m2", "2026-09-09", 22000, "PHI CHUYEN KHOAN"), match_kind: null, ref_number: null, match_status: "ignored", match_confidence: null, match_reason: null, matched_at: null, note: "bank fee" },
  ],
};
const EMPTY = { summary: { ...BANK.summary, statements: [], debit_total: 0, credit_total: 0, debit_count: 0, credit_count: 0, matched_count: 0, matched_amount: 0, unmatched_count: 0, unmatched_amount: 0, ambiguous_count: 0, ignored_count: 0 }, unmatched_debits: [], app_payments_not_in_bank: [], suspected_double_payments: [], credits: [], matched: [] };
async function bankRpc(fn, args) {
  const mode = cfg().data || "populated";
  window.__qaRpc.push({ fn, args });
  if (fn === "finance_bank_reconciliation") {
    if (mode === "bankerror") return { data: null, error: { message: "QA fixture: network error" } };
    return { data: mode === "empty" ? EMPTY : BANK, error: null };
  }
  if (fn === "finance_bank_line_candidates") return { data: args.p_line_id === "u1" ? [{ kind: "payment", ref_id: "pay-1", label: "PAY-000240", party: "Bao bì Minh Tuấn", record_date: "2026-09-27", amount: 5400000, day_gap: 1 }] : [], error: null };
  if (mode === "viewer") return { data: null, error: { message: "insufficient_privilege" } };
  if (fn === "finance_bank_import_statement") return { data: { ok: true, duplicate_file: false, inserted: args.p_lines.length, duplicates: 0 }, error: null };
  return { data: { ok: true }, error: null };
}
function builder(table) {
  const st = { table, filters: {}, head: false, single: false, write: null };
  const proxy = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === "then") return (ok, ko) => Promise.resolve(settle(st)).then(ok, ko);
      if (prop === "catch") return (ko) => Promise.resolve(settle(st)).catch(ko);
      if (prop === "finally") return (fn) => Promise.resolve(settle(st)).finally(fn);
      return (...args) => {
        if (WRITE.has(prop)) st.write = prop;
        if (prop === "select" && args[1] && args[1].head) st.head = true;
        if (prop === "eq") st.filters[args[0]] = args[1];
        if (prop === "single" || prop === "maybeSingle") st.single = true;
        return proxy;
      };
    },
  });
  return proxy;
}
const user = { id: "qa-user", email: "qa@bmq.test", user_metadata: {} };
const channel = { on() { return channel; }, subscribe() { return channel; }, unsubscribe() {} };
export const supabase = {
  from: (table) => builder(table),
  rpc: (fn, args) => (fn.startsWith("finance_bank_") ? bankRpc(fn, args) : builder("rpc:" + fn)),
  schema: () => ({ from: (table) => builder(table), rpc: (fn) => builder("rpc:" + fn) }),
  functions: { invoke: async (name) => { window.__qaWrites.push("invoke:" + name); return { data: null, error: { message: "QA fixture: functions disabled" } }; } },
  storage: { from: () => ({ getPublicUrl: () => ({ data: { publicUrl: "" } }), createSignedUrl: async () => ({ data: null, error: null }), list: async () => ({ data: [], error: null }), upload: async () => ({ data: null, error: { message: "QA fixture: writes disabled" } }), download: async () => ({ data: null, error: null }) }) },
  auth: {
    getSession: async () => ({ data: { session: { access_token: "qa-fixture-token", user } }, error: null }),
    getUser: async () => ({ data: { user }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    refreshSession: async () => ({ data: { session: { access_token: "qa-fixture-token", user } }, error: null }),
    signOut: async () => ({ error: null }),
  },
  channel: () => channel,
  removeChannel: () => {},
};
export default supabase;
`;

const AUTH_FIXTURE = `
import React, { createContext, useContext } from "react";
const cfg = JSON.parse(localStorage.getItem("qa-shell") || "{}");
const role = cfg.role || "owner";
const MODULES = {
  owner: null,
  limited: ["dashboard", "inventory", "kitchen_inventory", "goods_receipts", "payment_requests", "suppliers"],
  none: [],
}[role];
const name = cfg.name || "Tâm Vũ";
const user = { id: "qa-user", email: "qa@bmq.test", user_metadata: { full_name: name } };
const can = (key) => MODULES === null || MODULES.includes(key);
const value = {
  user,
  session: { access_token: "qa-fixture-token", user },
  profile: { id: "qa-profile", user_id: "qa-user", full_name: name, email: user.email },
  loading: false,
  timedOut: false,
  roles: role === "owner" ? ["owner"] : ["staff"],
  authzLoaded: true,
  authzError: false,
  isOwner: role === "owner",
  canAccessModule: can,
  canEditModule: can,
  signOut: async () => { window.__qaSignedOut = true; },
  refreshProfile: async () => {},
  refreshRoles: async () => {},
};
const Ctx = createContext(value);
export function AuthProvider({ children }) { return React.createElement(Ctx.Provider, { value }, children); }
export function useAuth() { return useContext(Ctx); }
`;

const fixtures = {
  name: "qa-demo3-fixtures",
  enforce: "pre",
  resolveId(id) {
    if (id === "@/integrations/supabase/client" || id.endsWith("/src/integrations/supabase/client") || id.endsWith("/src/integrations/supabase/client.ts")) return "\0qa-supabase";
    if (id === "@/contexts/AuthContext" || id.endsWith("/src/contexts/AuthContext") || id.endsWith("/src/contexts/AuthContext.tsx")) return "\0qa-auth.jsx";
    return null;
  },
  load(id) {
    if (id === "\0qa-supabase") return SUPABASE_FIXTURE;
    if (id === "\0qa-auth.jsx") return AUTH_FIXTURE;
    return null;
  },
};

const server = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: "error",
  cacheDir: process.env.QA_VITE_CACHE || "/tmp/bmq-finance-bank-qa/vite-cache",
  server: { port: PORT, strictPort: true, host: "127.0.0.1" },
  define: { __APP_VERSION__: JSON.stringify("qa"), __APP_SEMVER__: JSON.stringify("vqa") },
  resolve: { alias: { "@": path.join(ROOT, "src") } },
  plugins: [fixtures, react()],
});
await server.listen();
const BASE = `http://127.0.0.1:${PORT}`;

const browser = await chromium.launch({ executablePath: CHROME });
const results = [];
const record = (name, detail = {}) => {
  results.push({ name, ...detail });
  console.log("PASS", name);
};

async function open(cfg, route, viewport, extra = {}) {
  const context = await browser.newContext({ viewport, reducedMotion: extra.reducedMotion || "reduce", locale: "vi-VN" });
  await context.addInitScript((value) => {
    localStorage.setItem("qa-shell", JSON.stringify(value));
    if (value.language) localStorage.setItem("app-language", value.language);
  }, cfg);
  await context.route("**/*", (r) => {
    const url = r.request().url();
    if (url.startsWith(BASE) || url.startsWith("data:") || url.startsWith("blob:") || /fonts\.(googleapis|gstatic)\.com/.test(url)) return r.continue();
    return r.abort();
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(BASE + route, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-bmq-shell='demo3-v1']", { timeout: 30000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(250);
  return { context, page, errors };
}

const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

const WIDTHS = [
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
  { width: 320, height: 640 },
];

async function fullShot(page, file) {
  await page.addStyleTag({ content: ".d3-app{height:auto!important}.d3-main{overflow:visible!important}" });
  await page.waitForTimeout(150);
  await page.screenshot({ path: file, fullPage: true });
}



import { createRequire as req2 } from "node:module";
const XLSX = req2(import.meta.url)("xlsx");
const csv = Buffer.from("﻿Số tài khoản,0123456789\nNgày giao dịch,Số tham chiếu,Số tiền ghi nợ,Số tiền ghi có,Số dư,Mô tả\n05/09/2026,FT0001,\"2.500.000\",,\"7.500.000\",Thanh toán NCC\n12/09/2026,FT0002,,\"5.000.000\",\"12.500.000\",Thu tiền đại lý\n", "utf8");
const sheet = XLSX.utils.aoa_to_sheet([
  ["SAO KÊ TÀI KHOẢN - VIETCOMBANK"], ["Số tài khoản", "0123456789"],
  ["Ngày giao dịch", "Số tham chiếu", "Số tiền ghi nợ", "Số tiền ghi có", "Số dư", "Mô tả"],
  ["x", "FT0001", 2500000, null, 7500000, "Thanh toan NCC"],
  ["13/09/2026", "FT0002", null, 5000000, 12500000, "Thu tien"],
]);
// A real Excel date cell (serial 46270 = 2026-09-05), as banks export it.
sheet.A4 = { t: "n", v: 46270, z: "dd/mm/yyyy" };
const book = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(book, sheet, "Sheet1");
const xlsxFile = XLSX.write(book, { type: "buffer", bookType: "xlsx" });

const URL_BANK = "/finance?view=bank&month=2026-09";
const calls = (page, fn) => page.evaluate((name) => window.__qaRpc.filter((c) => c.fn === name).map((c) => c.args), fn);
const noOverflow = async (page, label) => { const ov = await overflow(page); assert.ok(ov <= 0, `overflow ${label}: ${ov}`); };

try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 640 }]) {
    const w = viewport.width;
    const { context, page, errors } = await open({ data: "populated" }, URL_BANK, viewport);
    await page.waitForSelector(".fin-bank-kpis");
    await noOverflow(page, `populated ${w}`);
    if (w >= 390) assert.ok(await page.locator(".fin-tabs").evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `all six tabs fit ${w}`);
    assert.match(await page.locator(".fin-bank-kpis").innerText(), /\$19\.4K[\s\S]*54[\s\S]*58[\s\S]*3/);
    await fullShot(page, path.join(EVIDENCE, `bank-${w}.png`));
    record(`populated report ${w}`);

    await page.locator(".fin-bank-open", { hasText: "Review" }).first().click();
    await page.waitForSelector(".fin-bank-drawer li");
    await noOverflow(page, `drawer ${w}`);
    await page.locator(".fin-bank-drawer").screenshot({ path: path.join(EVIDENCE, `drawer-${w}.png`) });
    await page.getByRole("button", { name: "Match", exact: true }).click();
    await page.waitForTimeout(200);
    assert.deepEqual((await calls(page, "finance_bank_set_match"))[0], { p_line_id: "u1", p_action: "match", p_kind: "payment", p_ref_id: "pay-1", p_note: null });
    record(`review and match ${w}`);

    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.locator(".fin-bank-open", { hasText: "Review" }).nth(1).click();
    assert.ok(await page.getByRole("button", { name: "Ignore", exact: true }).isDisabled(), "ignore needs a note");
    await page.getByLabel("What this transaction was").fill("bank fee");
    await page.getByRole("button", { name: "Ignore", exact: true }).click();
    await page.waitForTimeout(200);
    assert.equal((await calls(page, "finance_bank_set_match"))[1].p_action, "ignore");
    await page.locator(".fin-bank-fold > summary").first().click();
    await page.getByRole("button", { name: "Undo" }).first().click();
    await page.waitForTimeout(200);
    assert.equal((await calls(page, "finance_bank_set_match"))[2].p_action, "unmatch");
    await page.locator(".fin-bank-fold > summary").nth(1).click();
    await noOverflow(page, `folds ${w}`);
    record(`ignore, undo and folds ${w}`);

    for (const [name, buffer, mime] of [["sao-ke.csv", csv, "text/csv"], ["sao-ke.xlsx", xlsxFile, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]]) {
      const before = (await calls(page, "finance_bank_import_statement")).length;
      await page.getByLabel("Bank statement file").setInputFiles({ name, mimeType: mime, buffer });
      await page.waitForSelector("[data-bank-preview]", { timeout: 20000 });
      assert.equal((await calls(page, "finance_bank_import_statement")).length, before, "nothing imported before confirm");
      await noOverflow(page, `preview ${name} ${w}`);
      if (name.endsWith("xlsx")) await page.locator("[data-bank-preview]").screenshot({ path: path.join(EVIDENCE, `preview-${w}.png`) });
      await page.getByRole("button", { name: "Import 2 lines" }).click();
      await page.waitForSelector(".fin-bank-msg.is-good");
      const sent = (await calls(page, "finance_bank_import_statement")).at(-1);
      assert.deepEqual(sent.p_lines.map((l) => [l.txnDate, l.direction, l.amount]), [["2026-09-05", "debit", 2500000], [name.endsWith("csv") ? "2026-09-12" : "2026-09-13", "credit", 5000000]], name);
      assert.equal(sent.p_meta.account_no, "0123456789");
      assert.match(sent.p_meta.file_sha256, /^[0-9a-f]{64}$/);
      record(`upload, preview, import ${name} ${w}`);
    }

    await page.getByLabel("Bank statement file").setInputFiles({ name: "wrong.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
    await page.waitForSelector(".fin-bank-msg.is-bad");
    assert.match(await page.locator(".fin-bank-msg.is-bad").innerText(), /No transaction table found/);
    await noOverflow(page, `bad file ${w}`);
    assert.deepEqual(errors, [], `page errors ${w}`);
    assert.deepEqual(await page.evaluate(() => window.__qaWrites), [], "no table writes");
    record(`wrong file is explained ${w}`);
    await context.close();
  }

  for (const [mode, selector] of [["empty", ".fin-empty"], ["bankerror", ".fin-error"]]) {
    const { context, page, errors } = await open({ data: mode }, URL_BANK, { width: 390, height: 844 });
    await page.waitForSelector(`.fin-bank ${selector}`, { timeout: 20000 });
    await noOverflow(page, mode);
    await fullShot(page, path.join(EVIDENCE, `bank-${mode}.png`));
    assert.deepEqual(errors, []);
    record(`${mode} state`);
    await context.close();
  }

  {
    const { context, page } = await open({ data: "viewer" }, URL_BANK, { width: 390, height: 844 });
    await page.waitForSelector(".fin-bank");
    await page.getByLabel("Bank statement file").setInputFiles({ name: "sao-ke.csv", mimeType: "text/csv", buffer: csv });
    await page.getByRole("button", { name: "Import 2 lines" }).click();
    await page.waitForSelector(".fin-bank-msg.is-bad");
    assert.match(await page.locator(".fin-bank-msg.is-bad").innerText(), /view Finance but not change it/);
    record("viewer cannot import, told why");
    await context.close();
  }
  console.log(`ALL ${results.length} PASS · evidence ${EVIDENCE}`);
} finally {
  await browser.close();
  await server.close();
}
