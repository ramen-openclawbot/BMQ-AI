// Browser QA for the fixed day-off sheet and the shift-manager "Xếp ca" panel on
// luong.banhmique.vn. FIXTURE DATA ONLY: every Supabase Edge Function call is
// answered below and all other non-local network is blocked; nothing reaches
// production. Proves screens and client flow, not real-device acceptance.
//
// Usage: PLAYWRIGHT_CORE=/path/to/playwright-core node scripts/qa_shift_manager.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react-swc";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVIDENCE = process.env.EVIDENCE_DIR || "/tmp/bmq-shift-manager-qa";
const PW = process.env.PLAYWRIGHT_CORE;
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = Number(process.env.QA_PORT || 5191);
const HOST = "luong.banhmique.vn";
const FAKE_SUPABASE = "https://qa-fixture.supabase.co";
const { chromium } = createRequire(import.meta.url)(PW);
fs.mkdirSync(EVIDENCE, { recursive: true });

const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const plus = (date, n) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const monday = (date) => { const dow = new Date(`${date}T00:00:00Z`).getUTCDay() || 7; return plus(date, 1 - dow); };
const THIS_WEEK = monday(today);
const NEXT_WEEK = plus(THIS_WEEK, 7);

const KITCHEN_TYPES = [["ca-0500", "05:00"], ["ca-0600", "06:00"], ["ca-0700", "07:00"], ["ca-0800", "08:00"], ["ca-0900", "09:00"]];
const PACK_TYPES = [["ca-0900", "09:00"]];
const typeRows = (types) => types.map(([code, start], i) => ({ code, label: `Ca ${start}`, start_time: start, end_time: null, sort: i + 1, active: true }));

const KITCHEN = [
  ["00004", "Mohamad Saly Ha", ["ca-0500", "ca-0500", "ca-0600", null, "ca-0500", "ca-0500", "ca-0500"]],
  ["00038", "Nguyễn Khoa Văn", ["ca-0600", "ca-0600", null, "ca-0800", "ca-0600", "ca-0500", "ca-0500"]],
  ["Bếp fulltime", "Trần Bảo Thắng", ["ca-0600", null, "ca-0600", "ca-0700", "ca-0600", "ca-0600", "ca-0600"]],
  ["00005", "Nguyễn Anh Thư", ["ca-0700", "ca-0700", "ca-0800", "ca-0800", "ca-0700", null, undefined]],
  ["00030", "Lê Nguyễn Hoàng Long", ["ca-0700", "ca-0700", "ca-0700", "ca-0700", "ca-0800", undefined, null]],
  ["00034", "Hà Tuấn Huy", ["ca-0700", "ca-0700", "ca-0700", "ca-0700", null, "ca-0700", undefined]],
  ["00025", "Lưu Vĩnh An", ["ca-0900", "ca-0900", "ca-0900", null, "ca-0900", "ca-0900", "ca-0900"]],
];
const PACK = [
  ["00003", "Huỳnh Kim Ngân", ["ca-0900", "ca-0900", "ca-0900", "ca-0900", "ca-0900", "ca-0900", null]],
  ["00001", "Trần Kỳ Duyên", ["ca-0900", null, "ca-0900", "ca-0900", "ca-0900", "ca-0900", "ca-0900"]],
];

function board(state, weekStart, group) {
  const kitchen = group === "Bếp bánh";
  const rows = (kitchen ? KITCHEN : PACK).map(([code, name, cells]) => ({
    employee_code: code, employee_name: name, employment_type: "official", group_name: group,
    entries: cells.map((cell, i) => {
      const date = plus(weekStart, i);
      const override = state.cells[`${code}:${date}`];
      const value = override !== undefined ? override : cell;
      return { work_date: date, shift_code: value ?? null, state: value === undefined ? null : "registered", source: value === undefined ? null : "manager", previous_shift_code: null, has_entry: value !== undefined };
    }),
  }));
  const staffing = Array.from({ length: 7 }, (_, i) => {
    const date = plus(weekStart, i);
    const staff = rows.filter((r) => { const e = r.entries[i]; return e.has_entry && e.shift_code !== null; }).length;
    const off = rows.filter((r) => { const e = r.entries[i]; return e.has_entry && e.shift_code === null; }).length;
    return { work_date: date, staff, off_count: off, min_staff_per_day: 5, max_off_per_day: 2, below_min_staff: kitchen && staff < 5, off_full: off >= 2 };
  });
  return {
    week_start: weekStart, group_name: group,
    week: { week_start: weekStart, status: state.published[weekStart] ? "published" : "open", opens_at: null, deadline: null, can_edit: false, closed_dates: [] },
    settings: { max_off_per_day: 2, min_staff_per_day: 5, late_grace_minutes: 0 },
    shift_types: typeRows(kitchen ? KITCHEN_TYPES : PACK_TYPES),
    employees: rows,
    staffing,
    pending_day_offs: kitchen && !state.decided.dayoff ? [{ employee_code: "00038", employee_name: "Nguyễn Khoa Văn", iso_dow: 3, state: "pending", submitted_at: new Date().toISOString() }] : [],
    pending_requests: !kitchen && !state.decided.req ? [{ id: "req-1", week_start: weekStart, work_date: plus(weekStart, 5), employee_code: "00003", employee_name: "Huỳnh Kim Ngân", kind: "leave", from_shift_code: "ca-0900", to_shift_code: null, reason: "Em về quê đám cưới em gái.", state: "pending", decision_note: null, created_at: new Date().toISOString() }] : [],
    late: weekStart === THIS_WEEK && kitchen ? [
      { employee_code: "00005", employee_name: "Nguyễn Anh Thư", work_date: THIS_WEEK, shift_code: "ca-0700", shift_start: "07:00", check_in_at: `${THIS_WEEK}T00:29:00Z`, minutes_late: 29 },
      { employee_code: "Bếp fulltime", employee_name: "Trần Bảo Thắng", work_date: plus(THIS_WEEK, 1), shift_code: "ca-0600", shift_start: "06:00", check_in_at: `${plus(THIS_WEEK, 1)}T23:12:00Z`, minutes_late: 12 },
    ] : [],
  };
}

function weekPayload(state, manager) {
  return {
    eligible: true,
    week: { week_start: NEXT_WEEK, status: "open", opens_at: null, deadline: null, can_edit: true, closed_dates: [] },
    shift_types: typeRows(KITCHEN_TYPES),
    days: Array.from({ length: 7 }, (_, i) => ({ work_date: plus(NEXT_WEEK, i), closed: false, my: null, shifts: [], quota_groups: [], off_count: 0, off_full: false, total_staff: 6 })),
    suggestion: [],
    current_week: [{ work_date: today, shift_code: "ca-0600", state: "registered", source: "manager" }],
    requests: [], can_request: false,
    day_off: state.dayOff,
    day_off_counts: [1, 2, 3, 4, 5, 6, 7].map((d) => ({ iso_dow: d, taken: d === 6 || d === 7 ? 2 : d % 2, max: 2 })),
    is_shift_manager: manager,
  };
}

const server = await createServer({
  root: ROOT, configFile: false, logLevel: "error",
  cacheDir: process.env.QA_VITE_CACHE || `${EVIDENCE}/vite-cache`,
  server: { port: PORT, strictPort: true, host: "127.0.0.1", allowedHosts: true },
  define: {
    __APP_VERSION__: JSON.stringify("qa"), __APP_SEMVER__: JSON.stringify("vqa"),
    "import.meta.env.VITE_SUPABASE_URL": JSON.stringify(FAKE_SUPABASE),
    "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": JSON.stringify("qa-anon"),
  },
  resolve: { alias: { "@": path.join(ROOT, "src") } },
  plugins: [react()],
});
await server.listen();
const browser = await chromium.launch({ executablePath: CHROME, args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`] });

async function open(viewport, { manager, dayOff = null }) {
  const context = await browser.newContext({ viewport, locale: "vi-VN", reducedMotion: "reduce" });
  await context.addInitScript(() => localStorage.setItem("bmq_payslip_session", "psp_qa"));
  const state = { dayOff, cells: {}, published: {}, decided: {}, calls: [] };
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = request.url();
    const fn = url.match(/\/functions\/v1\/([\w-]+)/)?.[1];
    if (url.startsWith(FAKE_SUPABASE) && fn) {
      let body = { error: "QA fixture: not mocked" };
      const payload = JSON.parse(request.postData() || "{}");
      if (fn === "payslip-list") body = { employee: { code: manager ? "00025" : "00038", name: manager ? "Lưu Vĩnh An" : "Nguyễn Khoa Văn", groupName: "Bếp bánh" }, payslips: [] };
      else if (fn === "payslip-attendance-today") body = { success: true, gate_enabled: false };
      else if (fn === "payslip-mission") body = { success: true, offer: null };
      else if (fn === "payslip-shifts") {
        { const { session_token: _s, ...rest } = payload; state.calls.push(rest); }
        const a = payload.action;
        if (a === "choose_day_off") { state.dayOff = { iso_dow: payload.iso_dow, state: "pending" }; body = { success: true, day_off: state.dayOff }; }
        else if (a === "manager_board") {
          if (!["Bếp bánh", "Kho BN"].includes(payload.group)) {
            return route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "Bạn không quản lý nhóm này.", code: "payroll_shift_forbidden" }) });
          }
          body = { success: true, board: board(state, payload.week_start, payload.group) };
        } else if (a === "manager_set_entry") { state.cells[`${payload.employee_code}:${payload.work_date}`] = payload.shift_code; body = { success: true, entry: { work_date: payload.work_date, shift_code: payload.shift_code, state: "registered", source: "manager", has_entry: true } }; }
        else if (a === "manager_copy_week") body = { success: true, result: { week_start: payload.week_start, group_name: payload.group, employees: 7, cells_added: 3, cells_from_previous: 3, cells_off: 0, cells_existing: 46, cells_locked: 0 } };
        else if (a === "manager_publish") { state.published[payload.week_start] = true; body = { success: true, week: { week_start: payload.week_start, status: "published" } }; }
        else if (a === "manager_decide_day_off") { state.decided.dayoff = true; body = { success: true, day_off: { iso_dow: 3, state: payload.approve ? "approved" : "rejected" } }; }
        else if (a === "manager_decide_request") { state.decided.req = true; body = { success: true, request: null, coverage: null }; }
        else body = { success: true, week: weekPayload(state, manager) };
      }
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    }
    if (url.startsWith(`http://${HOST}:${PORT}`) || url.startsWith("data:") || url.startsWith("blob:") || /fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
    return route.abort();
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`http://${HOST}:${PORT}/`, { waitUntil: "domcontentloaded" });
  return { context, page, errors, state };
}
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const pass = (name) => console.log("PASS", name);

for (const vp of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
  const w = vp.width;
  // 1) Employee: one-time day-off sheet.
  {
    const { context, page, errors, state } = await open(vp, { manager: false });
    const sheet = page.locator("[data-day-off-sheet]");
    await sheet.waitFor({ timeout: 20_000 });
    assert.ok(await page.locator("[data-day-off-option='6']").isDisabled(), "full weekday disabled");
    assert.ok(await page.locator("[data-day-off-submit]").isDisabled(), "submit disabled before choosing");
    await page.locator("[data-day-off-option='3']").click();
    await page.screenshot({ path: `${EVIDENCE}/dayoff-sheet-${w}.png` });
    await page.locator("[data-day-off-submit]").click();
    await sheet.waitFor({ state: "detached" });
    assert.deepEqual(state.calls.find((c) => c.action === "choose_day_off"), { action: "choose_day_off", iso_dow: 3 });
    await page.locator("[data-day-off-status]").getByText("Nghỉ T4 hằng tuần").waitFor();
    await page.locator("[data-day-off-status]").getByText("Chờ duyệt").waitFor();
    assert.equal(await page.locator("[data-shift-manager]").count(), 0, "employee never sees Xếp ca");
    assert.equal(await page.getByText("Đăng ký ngay").count(), 0, "self-registration hidden");
    assert.ok((await overflow(page)) <= 0, "no horizontal overflow");
    await page.screenshot({ path: `${EVIDENCE}/dayoff-status-${w}.png`, fullPage: true });
    assert.deepEqual(errors, []);
    await context.close();
    pass(`employee day-off sheet ${w}`);
  }
  // 1b) Employee skips: sheet closes, stays closed after reload, can reopen.
  {
    const { context, page, errors, state } = await open(vp, { manager: false });
    await page.locator("[data-day-off-sheet]").waitFor({ timeout: 20_000 });
    await page.screenshot({ path: `${EVIDENCE}/dayoff-skip-sheet-${w}.png` });
    await page.locator("[data-day-off-skip]").click();
    await page.locator("[data-day-off-sheet]").waitFor({ state: "detached" });
    await page.locator("[data-day-off-choose]").waitFor();
    assert.equal(state.calls.filter((c) => c.action === "choose_day_off").length, 0, "skip sends nothing");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("[data-day-off-choose]").waitFor({ timeout: 20_000 });
    assert.equal(await page.locator("[data-day-off-sheet]").count(), 0, "skip remembered after reload");
    await page.locator("[data-day-off-choose]").click();
    await page.locator("[data-day-off-sheet]").waitFor();
    assert.deepEqual(errors, []);
    await context.close();
    pass(`employee day-off skip ${w}`);
  }
  // 2) Manager: Xếp ca panel.
  {
    const { context, page, errors, state } = await open(vp, { manager: true, dayOff: { iso_dow: 4, state: "approved" } });
    const panel = page.locator("[data-shift-manager]");
    await panel.locator("[data-shift-grid]").waitFor({ timeout: 20_000 });
    assert.equal(await page.locator("[data-day-off-sheet]").count(), 0, "approved day off: no sheet");
    await page.screenshot({ path: `${EVIDENCE}/manager-${w}.png`, fullPage: true });
    const cell = `00030:${plus(NEXT_WEEK, 5)}`;
    await panel.locator(`[data-shift-cell='${cell}']`).click();
    await panel.locator("[data-shift-picker]").waitFor();
    await page.screenshot({ path: `${EVIDENCE}/manager-picker-${w}.png`, fullPage: true });
    await panel.locator("[data-shift-picker]").getByRole("button", { name: "8h", exact: true }).click();
    await panel.locator("[data-shift-picker]").waitFor({ state: "detached" });
    assert.deepEqual(state.calls.find((c) => c.action === "manager_set_entry"), { action: "manager_set_entry", employee_code: "00030", work_date: plus(NEXT_WEEK, 5), shift_code: "ca-0800" });
    assert.equal((await panel.locator(`[data-shift-cell='${cell}']`).textContent()).trim(), "8h");
    await panel.getByRole("button", { name: "Duyệt" }).first().click();
    await panel.getByText("Đã duyệt ngày nghỉ của Nguyễn Khoa Văn.").waitFor();
    await panel.locator("[data-shift-publish]").click();
    await panel.getByText(/Đã công bố lịch/).waitFor();
    assert.ok(await panel.locator("[data-shift-publish]").isDisabled());
    await panel.locator("[data-shift-manager-group='Kho BN']").click();
    await panel.getByText("Huỳnh Kim Ngân").first().waitFor();
    await page.screenshot({ path: `${EVIDENCE}/manager-pack-${w}.png`, fullPage: true });
    await panel.getByRole("tab", { name: "Tuần này" }).click();
    await panel.locator("[data-shift-manager-group='Bếp bánh']").click();
    await panel.locator("[data-shift-late]").getByText("−29 phút").waitFor();
    assert.equal(await panel.locator("[data-shift-late] button").count(), 0, "late list has no controls");
    assert.ok((await overflow(page)) <= 0, "no horizontal overflow");
    await page.screenshot({ path: `${EVIDENCE}/manager-late-${w}.png`, fullPage: true });
    assert.deepEqual(errors, []);
    await context.close();
    pass(`manager panel ${w}`);
  }
}

await browser.close();
await server.close();
console.log("ALL PASS", EVIDENCE);
