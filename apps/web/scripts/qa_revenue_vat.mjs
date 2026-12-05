// Browser QA for revenue VAT UI. FIXTURE auth + data; writes are never sent anywhere.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react-swc";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVIDENCE = process.env.EVIDENCE_DIR || "/tmp/bmq-revenue-vat-qa";
const PW = process.env.PLAYWRIGHT_CORE || "/private/tmp/pwqa/node_modules/playwright-core";
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = Number(process.env.QA_PORT || 5231);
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
  if (st.single) return { data: null, error: null };
  const rows = filled ? fixtureRows(st) : null;
  if (rows) return { data: rows, error: null, count: rows.length };
  return { data: [], error: null, count: 0 };
}
const vnDay = (offsetDays) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date(Date.now() - offsetDays * 86400000));
function fixtureRows(st) {
  const vline = (id, back, cust, gross, rate, over, raw) => ({
    id, period: vnDay(back).slice(0, 7), revenue_date: vnDay(back), channel: "B2B BMQ", source_tab: "B2B", source_row_number: 1, source_document_id: "d1",
    customer_id: cust === "VIETJET" ? "c-vj" : "c-kfm", parent_customer_id: null, customer_name: cust, product_name: "Bánh mì", quantity: 92, unit_price: 25000, gross_revenue: gross,
    vat_rate: rate, vat_rate_overridden: over, vat_amount: raw.amount_includes_vat ? 0 : gross * (rate || 0) / 100, total_with_vat: gross + (raw.amount_includes_vat ? 0 : gross * (rate || 0) / 100),
    source_type: "po_email_parse", approval_status: "approved", audit_status: "ok", confidence_status: "ok", review_status: "ok", reconciliation_status: "ok",
    raw_payload: raw, source_document: { status: "controlled" },
  });
  if (st.table === "mini_crm_customers") return [
    { id: "c-vj", customer_name: "VIETJET", customer_group: "b2b", is_active: true, is_npp: false, supplied_by_npp_customer_id: null, vat_rate: 8, vat_effective_from: vnDay(20) },
  ];
  if (st.table === "revenue_ledger_lines") return [
    vline("l1", 0, "VIETJET", 2300000, 8, false, {}),
    vline("l2", 0, "VIETJET", 2100000, 5, true, {}),
    vline("l3", 0, "Kingfoodmart", 1080000, null, false, { amount_includes_vat: true }),
  ];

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
  rpc: (fn, args) => { (window.__qaRpc = window.__qaRpc || []).push({ fn, args }); return builder("rpc:" + fn); },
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
  cacheDir: process.env.QA_VITE_CACHE || "/tmp/bmq-revenue-vat-qa/vite-cache",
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
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 640 }]) {
    const w = viewport.width;
    // Receivables page: customer VAT card + totals.
    let s = await open({ role: "owner", data: "populated" }, "/finance-control/revenue/debt", viewport);
    let page = s.page;
    await page.getByRole("button", { name: /VIETJET/ }).first().click();
    await page.getByRole("button", { name: "Xem công nợ" }).click();
    const card = page.locator("[data-customer-vat]");
    await card.waitFor();
    assert.match(await card.innerText(), /Đang cộng 8% VAT/);
    await card.locator("#customer-vat-rate").fill("101");
    assert.ok(await card.getByRole("button", { name: "Lưu VAT" }).isDisabled());
    await card.locator("#customer-vat-rate").fill("10");
    await card.getByRole("button", { name: "Lưu VAT" }).click();
    assert.equal((await page.evaluate(() => (window.__qaRpc || []).filter((c) => c.fn === "set_customer_vat").length)), 0, "no write before confirm");
    await card.scrollIntoViewIfNeeded();
    assert.ok((await overflow(page)) <= 0, "debt overflow " + w);
    await card.screenshot({ path: `${EVIDENCE}/card-${w}.png` });
    await card.getByRole("button", { name: "Xác nhận" }).click();
    await page.waitForTimeout(300);
    const call = await page.evaluate(() => window.__qaRpc.find((c) => c.fn === "set_customer_vat").args);
    assert.equal(call._rate, 10); assert.equal(call._customer_id, "c-vj"); assert.ok(call._effective_from);
    // Edit dialog on receivables.
    await page.getByRole("button", { name: "Sửa" }).locator("visible=true").first().click();
    let dialog = page.getByRole("dialog");
    await dialog.locator("[data-line-vat]").waitFor();
    assert.deepEqual(s.errors, []);
    await s.context.close();
    record("debt " + w);

    // Source detail edit dialog.
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date());
    s = await open({ role: "owner", data: "populated" }, `/finance-control/revenue/sources?period=${day.slice(0, 7)}`, viewport);
    page = s.page;
    const edits = page.getByRole("button", { name: /^(Edit|Sửa)$/ }).locator("visible=true");
    await edits.first().waitFor();
    const head = await page.locator("thead").last().innerText();
    assert.match(head, /Doanh thu \(chưa thuế\)/i); assert.match(head, /Công nợ phải thu \(gồm thuế\)/i);
    const bodyText = await page.locator("tbody").last().innerText();
    assert.match(bodyText, /2\.484\.000/); assert.match(bodyText, /VAT 8%/);
    // Kingfoodmart 1.080.000 đã gồm VAT → hiện 1.000.000 chưa thuế, VAT 80.000; công nợ giữ 1.080.000.
    assert.match(bodyText, /1\.000\.000[\s\S]*đã tách VAT 8%[\s\S]*1\.080\.000[\s\S]*gồm VAT 8%: 80\.000/);
    // 2.484.000 + 2.205.000 + 1.080.000
    const total = page.locator("[data-receivable-total]");
    assert.match(await total.innerText(), /5\.769\.000/);
    assert.ok((await overflow(page)) <= 0, "sources overflow " + w);
    await total.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${EVIDENCE}/summary-${w}.png` });
    await page.locator("table").last().evaluate((t) => { t.scrollIntoView({ block: "center" }); for (let n = t.parentElement; n; n = n.parentElement) if (n.scrollWidth > n.clientWidth) n.scrollLeft = n.scrollWidth; });
    await page.screenshot({ path: `${EVIDENCE}/table-${w}.png` });
    {
      const c = await open({ role: "owner", data: "populated" }, `/finance-control/revenue/sources?period=${day.slice(0, 7)}&scope=controlled_ledger&channel=${encodeURIComponent("B2B BMQ")}`, viewport);
      const panel = c.page.locator("[data-revenue-channel-breakdown]");
      await panel.waitFor();
      assert.ok((await panel.locator("li").count()) >= 2, "channel breakdown lists days and products " + w);
      assert.ok((await overflow(c.page)) <= 0, "channel breakdown overflow " + w);
      await panel.scrollIntoViewIfNeeded();
      await c.page.screenshot({ path: `${EVIDENCE}/channel-${w}.png` });
      await c.context.close();
    }
    if (viewport.width < 768) {
      assert.equal(await page.locator("#ledger-filter-grid").isVisible(), false, "mobile filters collapsed " + w);
      await page.locator("[data-revenue-filter-toggle]").click();
      assert.equal(await page.locator("#ledger-filter-grid").isVisible(), true, "mobile filters open " + w);
      await page.locator("[data-revenue-filter-toggle]").click();
      await page.locator("[data-revenue-sort]").selectOption("revenue");
      const list = page.locator("[data-revenue-mobile-list]");
      assert.equal(await list.locator("li").count(), 3, "mobile list shows every row " + w);
      await list.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${EVIDENCE}/list-${w}.png` });
    }
    const openRow = async (i) => { await edits.nth(i).click(); dialog = page.getByRole("dialog"); await dialog.locator("[data-line-vat]").waitFor(); };
    const close = async () => { await page.keyboard.press("Escape"); await page.getByRole("dialog").waitFor({ state: "detached" }); };
    await openRow(0);
    assert.equal(await dialog.locator("#line-vat-rate").inputValue(), "8");
    assert.match(await dialog.locator("[data-line-vat] input").nth(2).inputValue(), /2\.484\.000/);
    await dialog.locator("#line-vat-rate").fill("10");
    assert.match(await dialog.locator("[data-line-vat] input").nth(2).inputValue(), /2\.530\.000/);
    await dialog.locator("[data-line-vat]").scrollIntoViewIfNeeded();
    assert.ok(await page.evaluate(() => { const d = document.querySelector("[role=dialog]"); return d.scrollWidth <= d.clientWidth + 1; }), "dialog overflow " + w);
    await page.screenshot({ path: `${EVIDENCE}/dialog-${w}.png` });
    await dialog.getByRole("button", { name: "Lưu & ghi log" }).click();
    await page.waitForTimeout(300);
    const patch = await page.evaluate(() => window.__qaRpc.find((c) => c.fn === "edit_revenue_ledger_line").args._patch);
    assert.equal(patch.vat_rate, 10);
    if (await page.getByRole("dialog").count()) await close();
    await openRow(1);
    await dialog.getByRole("button", { name: "Dùng mức của khách" }).click();
    await dialog.getByRole("button", { name: "Lưu & ghi log" }).click();
    await page.waitForTimeout(300);
    const reset = await page.evaluate(() => window.__qaRpc.filter((c) => c.fn === "edit_revenue_ledger_line").pop().args._patch);
    assert.equal(reset.reset_vat_override, true); assert.ok(!("vat_rate" in reset));
    if (await page.getByRole("dialog").count()) await close();
    await openRow(2);
    assert.match(await dialog.locator("[data-line-vat]").innerText(), /đã gồm VAT/);
    await dialog.locator("[data-line-vat]").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${EVIDENCE}/included-${w}.png` });
    assert.deepEqual(s.errors, []);
    await s.context.close();
    record("sources " + w);
  }
} finally {
  await browser.close();
  await server.close();
}
console.log(`ALL ${results.length} REVENUE VAT QA CHECKS PASSED — evidence in ${EVIDENCE}`);
