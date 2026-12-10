// QA for Finance > Bank > Dealers: assign money in (suggestion, remember payer, not a dealer),
// balances, cash and old debt entry, undo / remove, desktop and phone, empty / error / viewer.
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
const EVIDENCE = process.env.EVIDENCE_DIR || "/tmp/bmq-finance-dealers-qa";
const PW = process.env.PLAYWRIGHT_CORE || "/private/tmp/pwqa/node_modules/playwright-core";
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = Number(process.env.QA_PORT || 5209);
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
const D = (n) => "00000000-0000-0000-0000-00000000000" + n;
const row = (n, name, sales, received, extra) => ({ customer_id: D(n), customer_name: name, start_date: "2026-09-01", opening_balance: 0, sales, received, balance: sales - received, has_opening: false, opening_pending: false, opening_pending_amount: 0, opening_pending_start_date: null, last_received_date: null, ...extra });
const DEALERS = {
  as_of: "2026-09-30", effective_as_of: "2026-09-24", statement_from: "2026-09-01", statement_through: "2026-09-24",
  statement_accounts: [{ account_no: "0123456789", through: "2026-09-24" }],
  receivables: [
    row(1, "Kingfoodmart", 394906579, 250000000),
    row(2, "Đại lý cấp 1 - Anh Thanh", 161590000, 150000000, { has_opening: true, opening_balance: 12000000, balance: 23590000 }),
    row(3, "ĐẠI LÝ PHẠM PHÚ THỨ", 30810000, 30810000),
    row(4, "ĐẠI LÝ THÍCH QUẢNG ĐỨC TÊN RẤT DÀI ĐỂ KIỂM TRA XUỐNG DÒNG", 25090000, 26000000),
    row(5, "VIETJET", 63950000, 0, { opening_pending: true, opening_pending_amount: 5000000, opening_pending_start_date: "2026-09-28" }),
  ],
  totals: { dealer_count: 5, opening: 12000000, sales: 676346579, received: 456810000, balance: 231536579, without_opening: 4 },
  unattributed_sales: 650000,
  to_assign: [
    { id: "l1", line_id: "l1", txn_date: "2026-09-23", amount: 4550000, description: "MBVCB.6093236958.NGUYEN VAN HUNG chuyen tien.CT tu 0123456789 NGUYEN VAN HUNG toi 0999888777", counterparty: null, reference: null, suggestions: [{ customer_id: D(3), customer_name: "ĐẠI LÝ PHẠM PHÚ THỨ", reason: "amount" }, { customer_id: D(2), customer_name: "Đại lý cấp 1 - Anh Thanh", reason: "name" }] },
    { id: "l2", line_id: "l2", txn_date: "2026-09-20", amount: 12000, description: "LAI TIEN GUI", counterparty: null, reference: null, suggestions: [] },
  ],
  to_assign_truncated: false,
  recent_receipts: [
    { id: "r1", line_id: "l9", customer_id: D(1), customer_name: "Kingfoodmart", source: "bank", status: "assigned", amount: 250000000, received_date: "2026-09-15", match_reason: "saved:kingfoodmart", reason: null, auto: true, note: null, created_at: "2026-09-15T00:00:00Z" },
    { id: "r2", line_id: null, customer_id: D(3), customer_name: "ĐẠI LÝ PHẠM PHÚ THỨ", source: "cash", status: "assigned", amount: 1500000, received_date: "2026-09-12", match_reason: null, reason: null, auto: false, note: "tài xế thu", created_at: "2026-09-12T00:00:00Z" },
  ],
  recent_receipts_truncated: false, cash_after_statement: 700000, cash_after_statement_count: 1,
  dealers: [1,2,3,4,5].map((n) => ({ id: D(n), name: ["Kingfoodmart","Đại lý cấp 1 - Anh Thanh","ĐẠI LÝ PHẠM PHÚ THỨ","ĐẠI LÝ THÍCH QUẢNG ĐỨC TÊN RẤT DÀI ĐỂ KIỂM TRA XUỐNG DÒNG","VIETJET"][n-1] })),
};
const EMPTY = { ...DEALERS, statement_from: null, statement_through: null, statement_accounts: [], effective_as_of: "2026-09-30", receivables: [], totals: { dealer_count: 0, opening: 0, sales: 0, received: 0, balance: 0, without_opening: 0 }, unattributed_sales: 0, to_assign: [], recent_receipts: [], cash_after_statement: 0, cash_after_statement_count: 0 };
async function dealerRpc(fn, args) {
  const mode = cfg().data || "populated";
  window.__qaRpc.push({ fn, args });
  if (fn === "finance_dealer_receivables") {
    if (mode === "dealererror") return { data: null, error: { message: "QA fixture: network error" } };
    return { data: mode === "empty" ? EMPTY : DEALERS, error: null };
  }
  if (fn === "finance_dealer_key_preview") {
    if (/^cong ty/i.test(args.p_key)) return { data: null, error: { message: "remember_key_not_distinctive" } };
    return { data: { ok: true, key: args.p_key, matching_lines: 3, sample_lines: [] }, error: null };
  }
  if (fn === "finance_bank_reconciliation") return { data: { summary: { statements: [], debit_count: 0, credit_count: 0, debit_total: 0, credit_total: 0, matched_count: 0, matched_amount: 0, unmatched_count: 0, ambiguous_count: 0 }, unmatched_debits: [], app_payments_not_in_bank: [], suspected_double_payments: [], credits: [], matched: [] }, error: null };
  if (mode === "viewer") return { data: null, error: { message: "insufficient_privilege" } };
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
  rpc: (fn, args) => (/^finance_(bank|dealer)_/.test(fn) ? dealerRpc(fn, args) : builder("rpc:" + fn)),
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
  cacheDir: process.env.QA_VITE_CACHE || "/tmp/bmq-finance-dealers-qa/vite-cache",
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



const URL_D = "/finance?view=bank&side=dealers&month=2026-09";
const calls = (page, fn) => page.evaluate((name) => window.__qaRpc.filter((c) => c.fn === name).map((c) => c.args), fn);
const noOverflow = async (page, label) => { const ov = await overflow(page); assert.ok(ov <= 0, `overflow ${label}: ${ov}`); };
const D = (n) => "00000000-0000-0000-0000-00000000000" + n;

try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 640 }]) {
    const w = viewport.width;
    const { context, page, errors } = await open({ data: "populated" }, URL_D, viewport);
    await page.waitForSelector("[data-balance-row]");
    await noOverflow(page, `populated ${w}`);
    const body = await page.locator("[data-bmq-finance]").innerText();
    assert.match(body, /Still owed[\s\S]*\$9\.3K/);
    assert.match(body, /Balances run to 24 Sept?/);
    assert.match(body, /Old debt not entered/);
    await fullShot(page, path.join(EVIDENCE, `dealers-${w}.png`));
    record(`balances ${w}`);

    const first = page.locator("[data-assign-row]").first();
    await first.locator(".fin-dealer-chip", { hasText: "PHẠM PHÚ THỨ" }).click();
    await first.locator("[data-key-preview]").waitFor();
    assert.equal(await first.getByLabel("Recognise transfers containing").inputValue(), "NGUYEN VAN HUNG");
    assert.match(await first.locator("[data-key-preview]").innerText(), /Also assigns 3 other transfers/);
    assert.equal((await calls(page, "finance_dealer_assign_credit")).length, 0, "a suggestion never assigns by itself");
    await noOverflow(page, `drawer ${w}`);
    await first.screenshot({ path: path.join(EVIDENCE, `assign-${w}.png`) });
    await first.getByLabel("Recognise transfers containing").fill("cong ty tnhh");
    await first.locator("[role=alert]").waitFor({ timeout: 15000 });
    assert.match(await first.locator("[role=alert]").innerText(), /too general/);
    assert.ok(await first.getByRole("button", { name: "Confirm" }).isDisabled(), "general text blocks confirm");
    await first.getByLabel("Recognise transfers containing").fill("NGUYEN VAN HUNG");
    await first.locator("[data-key-preview]").waitFor();
    await first.getByRole("button", { name: "Confirm" }).click();
    await page.waitForTimeout(200);
    assert.deepEqual((await calls(page, "finance_dealer_assign_credit"))[0], { p_line_id: "l1", p_action: "assign", p_customer_id: D(3), p_remember_key: "NGUYEN VAN HUNG" });
    record(`suggestion, preview, remember, confirm ${w}`);

    const second = page.locator("[data-assign-row]").nth(1);
    await second.getByRole("button", { name: "Assign" }).click();
    assert.ok(await second.getByRole("button", { name: "Confirm" }).isDisabled(), "needs a choice");
    await second.getByLabel("Paid by").selectOption("none");
    const box = second.getByRole("checkbox");
    if (await box.isChecked()) await box.uncheck();
    await second.getByRole("button", { name: "Confirm" }).click();
    await page.waitForTimeout(200);
    assert.deepEqual((await calls(page, "finance_dealer_assign_credit"))[1], { p_line_id: "l2", p_action: "not_dealer", p_customer_id: null, p_remember_key: null });
    record(`not a dealer ${w}`);

    const dealer = page.locator("[data-balance-row]").first();
    await dealer.locator(".fin-dealer-row").click();
    const cash = dealer.getByRole("form", { name: "Record cash received" });
    await cash.getByLabel("Amount (₫)").fill("1.500.000");
    await noOverflow(page, `forms ${w}`);
    await dealer.screenshot({ path: path.join(EVIDENCE, `forms-${w}.png`) });
    await cash.getByRole("button", { name: /Record 1,500,000/ }).click();
    await page.waitForTimeout(200);
    const sent = (await calls(page, "finance_dealer_record_cash"))[0];
    assert.equal(sent.p_amount, 1500000);
    assert.equal(sent.p_customer_id, D(1));
    assert.match(sent.p_idempotency_key, /^[0-9a-f-]{36}$/);
    const old = dealer.getByRole("form", { name: "Old debt" });
    await old.getByLabel(/Amount/).fill("-2.000.000");
    await old.getByRole("button", { name: "Save old debt" }).click();
    await page.waitForTimeout(200);
    assert.equal((await calls(page, "finance_dealer_set_opening"))[0].p_amount, -2000000);
    record(`cash and old debt ${w}`);

    await page.locator(".fin-bank-fold > summary").click();
    await page.getByRole("button", { name: "Undo" }).click();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    assert.ok(await page.getByRole("button", { name: "Remove cash" }).isDisabled(), "removal needs a reason");
    await page.getByLabel("Reason for removing").fill("wrong amount");
    await page.getByRole("button", { name: "Remove cash" }).click();
    await page.waitForTimeout(200);
    assert.equal((await calls(page, "finance_dealer_assign_credit"))[2].p_action, "undo");
    assert.deepEqual((await calls(page, "finance_dealer_void_cash"))[0], { p_id: "r2", p_reason: "wrong amount" });
    await noOverflow(page, `receipts ${w}`);
    record(`undo and remove cash ${w}`);

    await page.getByRole("button", { name: "Statement", exact: true }).click();
    await page.getByRole("button", { name: "Upload statement" }).waitFor();
    await page.getByRole("button", { name: "Dealers", exact: true }).click();
    await page.waitForSelector("[data-balance-row]");
    assert.deepEqual(errors, [], `page errors ${w}`);
    assert.deepEqual(await page.evaluate(() => window.__qaWrites), [], "no table writes");
    record(`switch sections ${w}`);
    await context.close();
  }

  for (const [mode, selector] of [["empty", ".fin-empty"], ["dealererror", ".fin-error"]]) {
    const { context, page, errors } = await open({ data: mode }, URL_D, { width: 390, height: 844 });
    await page.waitForSelector(`.fin-bank ${selector}`, { timeout: 25000 });
    await noOverflow(page, mode);
    await fullShot(page, path.join(EVIDENCE, `dealers-${mode}.png`));
    assert.deepEqual(errors, []);
    record(`${mode} state`);
    await context.close();
  }

  {
    const { context, page } = await open({ data: "viewer" }, URL_D, { width: 390, height: 844 });
    await page.waitForSelector("[data-balance-row]");
    const dealer = page.locator("[data-balance-row]").first();
    await dealer.locator(".fin-dealer-row").click();
    const cash = dealer.getByRole("form", { name: "Record cash received" });
    await cash.getByLabel("Amount (₫)").fill("1000");
    await cash.getByRole("button", { name: /Record/ }).click();
    await cash.locator("[role=alert]").waitFor();
    assert.match(await cash.locator("[role=alert]").innerText(), /view Finance but not change it/);
    record("viewer cannot record cash, told why");
    await context.close();
  }
  console.log(`ALL ${results.length} PASS · evidence ${EVIDENCE}`);
} finally {
  await browser.close();
  await server.close();
}
