// QA for Finance > Bank > Forecast: enter cash, weekly balances and shortfall warning,
// expected items, settings, desktop and phone, no-cash / error / viewer.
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
const EVIDENCE = process.env.EVIDENCE_DIR || "/tmp/bmq-finance-forecast-qa";
const PW = process.env.PLAYWRIGHT_CORE || "/private/tmp/pwqa/node_modules/playwright-core";
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = Number(process.env.QA_PORT || 5211);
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
const iso = (offset) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date(Date.now() + offset * 86400000));
function inputs(mode) {
  const sales = [];
  for (let back = 1; back <= 60; back += 1) { sales.push({ date: iso(-back), segment: "b2b", amount: 15000000 }); sales.push({ date: iso(-back), segment: "other", amount: 16000000 }); }
  return {
    today: iso(0),
    settings: { opening_cash: mode === "nocash" || mode === "viewer" ? null : 180000000, opening_date: mode === "nocash" || mode === "viewer" ? null : iso(0), min_cash: mode === "healthy" ? 0 : 200000000, b2b_delay_days: 30, other_delay_days: 0, payroll_monthly_override: null, payroll_days: [5, 20], pending_max_age_days: 30 },
    items: [{ id: "i1", label: "Thưởng Tết cho toàn bộ nhân viên bếp và bán hàng", direction: "out", amount: 120000000, due_date: iso(30), repeat: "none", created_at: iso(0) }, { id: "i2", label: "Rent", direction: "out", amount: 25000000, due_date: iso(10), repeat: "monthly", created_at: iso(0) }],
    bank_balance: { amount: 142500000, date: iso(-2) },
    sales_daily: sales,
    payments_weekly: Array.from({ length: 8 }, (_, i) => ({ week_start: iso(-7 * (i + 1)), amount: 127000000 })),
    payroll_monthly: [{ month: iso(-40).slice(0, 7), amount: 265000000 }],
    payables: [{ id: "p1", request_number: "PR-1", supplier_name: "A", status: "approved", remaining: 131000000, created_date: iso(-10), due_date: iso(-3) }],
    old_pending_total: 1683000000, old_pending_count: 244,
  };
}
async function cashRpc(fn, args) {
  const mode = cfg().data || "populated";
  window.__qaRpc.push({ fn, args });
  if (fn === "finance_bank_reconciliation") return { data: { summary: { statements: [], debit_count: 0, credit_count: 0 }, unmatched_debits: [], app_payments_not_in_bank: [], suspected_double_payments: [], credits: [], matched: [] }, error: null };
  if (fn === "finance_cash_forecast_inputs") {
    if (mode === "casherror") return { data: null, error: { message: "QA fixture: network error" } };
    return { data: inputs(mode), error: null };
  }
  if (mode === "viewer") return { data: null, error: { message: "insufficient_privilege" } };
  return { data: { ok: true, id: "new" }, error: null };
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
  rpc: (fn, args) => (/^finance_(cash_|bank_reconciliation)/.test(fn) ? cashRpc(fn, args) : builder("rpc:" + fn)),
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
  cacheDir: process.env.QA_VITE_CACHE || "/tmp/bmq-finance-forecast-qa/vite-cache",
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



const URL_F = "/finance?view=bank&side=forecast&month=2026-09";
const calls = (page, fn) => page.evaluate((name) => window.__qaRpc.filter((c) => c.fn === name).map((c) => c.args), fn);
const noOverflow = async (page, label) => { const ov = await overflow(page); assert.ok(ov <= 0, `overflow ${label}: ${ov}`); };

try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 640 }]) {
    const w = viewport.width;
    const { context, page, errors } = await open({ data: "populated" }, URL_F, viewport);
    await page.waitForSelector("[data-week-row]");
    assert.equal(await page.locator("[data-week-row]").count(), 8);
    assert.match(await page.locator("[data-forecast-verdict]").innerText(), /Cash drops below your 200,000,000 ₫ minimum/);
    assert.match(await page.locator("[data-forecast-excluded]").innerText(), /244 old payment requests/);
    await noOverflow(page, `populated ${w}`);
    await fullShot(page, path.join(EVIDENCE, `forecast-${w}.png`));
    record(`eight weeks, warning, excluded note ${w}`);

    await page.getByRole("button", { name: "13 weeks" }).click();
    assert.equal(await page.locator("[data-week-row]").count(), 13);
    await page.getByRole("button", { name: "8 weeks" }).click();
    await page.locator(".fin-fc-week").nth(1).click();
    assert.match(await page.locator(".fin-fc-detail").innerText(), /Cash at end of week/);
    await noOverflow(page, `detail ${w}`);
    await page.locator("[data-week-row]").nth(1).screenshot({ path: path.join(EVIDENCE, `week-${w}.png`) });
    record(`13 weeks and week detail ${w}`);

    await page.getByRole("button", { name: "Update" }).click();
    await page.getByLabel("Cash you have today").fill("250000000");
    assert.equal(await page.getByLabel("Cash you have today").inputValue(), "250,000,000");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForTimeout(200);
    const saved = (await calls(page, "finance_cash_save_settings"))[0].p;
    assert.equal(saved.opening_cash, 250000000);
    assert.match(saved.opening_date, /^\d{4}-\d{2}-\d{2}$/);
    record(`update cash stamps today ${w}`);

    await page.getByRole("button", { name: "Add", exact: true }).click();
    const form = page.getByRole("form", { name: "Add expected item" });
    assert.ok(await form.getByRole("button", { name: "Add to forecast" }).isDisabled());
    await form.getByLabel("What is it").fill("Thuế quý");
    await form.getByLabel("Amount (₫)").fill("45000000");
    await form.getByLabel("Date").fill("2027-12-31");
    await noOverflow(page, `item form ${w}`);
    await form.getByRole("button", { name: "Add to forecast" }).click();
    await page.waitForTimeout(200);
    assert.deepEqual((await calls(page, "finance_cash_save_item"))[0], { p_id: null, p_label: "Thuế quý", p_direction: "out", p_amount: 45000000, p_due_date: "2027-12-31", p_repeat: "none" });
    await page.getByRole("button", { name: "Remove" }).first().click();
    assert.equal((await calls(page, "finance_cash_delete_item")).length, 0, "removal asks to confirm");
    await page.getByRole("button", { name: "Confirm" }).click();
    await page.waitForTimeout(200);
    assert.equal((await calls(page, "finance_cash_delete_item")).length, 1);
    record(`add and remove expected item ${w}`);

    await page.locator(".fin-bank-fold > summary").click();
    const settings = page.getByRole("form", { name: "Forecast settings" });
    await settings.getByLabel("Pay days of the month").fill("40");
    assert.ok(await settings.getByRole("button", { name: "Save settings" }).isDisabled(), "bad pay day blocked");
    await settings.getByLabel("Pay days of the month").fill("5, 20");
    await settings.getByLabel("Business customers pay after (days)").fill("45");
    await noOverflow(page, `settings ${w}`);
    await settings.screenshot({ path: path.join(EVIDENCE, `settings-${w}.png`) });
    await settings.getByRole("button", { name: "Save settings" }).click();
    await page.waitForTimeout(200);
    const s2 = (await calls(page, "finance_cash_save_settings")).at(-1).p;
    assert.equal(s2.b2b_delay_days, 45);
    assert.deepEqual(s2.payroll_days, [5, 20]);
    assert.equal(s2.payroll_monthly_override, null);
    record(`settings ${w}`);

    for (const name of ["Statement", "Dealers", "Forecast"]) await page.getByRole("button", { name, exact: true }).waitFor();
    assert.deepEqual(errors, [], `page errors ${w}`);
    assert.deepEqual(await page.evaluate(() => window.__qaWrites), [], "no table writes");
    await context.close();
  }

  for (const [mode, selector] of [["nocash", "[data-week-row]"], ["healthy", "[data-forecast-verdict].is-good"], ["casherror", ".fin-bank .fin-error"]]) {
    const { context, page, errors } = await open({ data: mode }, URL_F, { width: 390, height: 844 });
    await page.waitForSelector(selector, { timeout: 25000 });
    await noOverflow(page, mode);
    if (mode === "nocash") {
      assert.match(await page.locator("[data-bmq-finance]").innerText(), /How much cash do you have today\?[\s\S]*Money in minus money out/);
      assert.equal(await page.locator("[data-forecast-verdict]").count(), 0, "no invented balance");
      await page.getByRole("button", { name: /Use the bank statement balance/ }).click();
      assert.equal(await page.getByLabel("Cash you have today").inputValue(), "142,500,000");
    }
    await fullShot(page, path.join(EVIDENCE, `forecast-${mode}.png`));
    assert.deepEqual(errors, []);
    record(`${mode} state`);
    await context.close();
  }
  {
    const { context, page } = await open({ data: "viewer" }, URL_F, { width: 390, height: 844 });
    await page.getByLabel("Cash you have today").fill("1000");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.locator("[role=alert]").waitFor();
    assert.match(await page.locator("[role=alert]").innerText(), /view Finance but not change it/);
    record("viewer cannot save, told why");
    await context.close();
  }
  console.log(`ALL ${results.length} PASS · evidence ${EVIDENCE}`);
} finally {
  await browser.close();
  await server.close();
}
