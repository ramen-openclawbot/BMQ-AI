import assert from "node:assert/strict";
import test from "node:test";

import { createPayrollSalaryApi, normalizeSalaryToDate } from "./salary-api.ts";
import { PAYSLIP_SESSION_STORAGE_KEY } from "./api.ts";
import { PAYSLIP_DEVICE_ID_STORAGE_KEY } from "./device-id.ts";
import { PayslipSessionExpiredError } from "./types.ts";
import type { PayslipStorage } from "./api.ts";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: BodyInit | null;
}

interface FakeResponse {
  status?: number;
  body?: unknown;
}

function createFakeFetch(responses: FakeResponse[]) {
  const calls: RecordedCall[] = [];
  let index = 0;

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? {}).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    calls.push({
      url: String(input),
      method: String(init?.method ?? "GET"),
      headers,
      body: (init?.body as BodyInit | null | undefined) ?? null,
    });
    const spec = responses[Math.min(index, responses.length - 1)] ?? {};
    index += 1;
    return new Response(JSON.stringify(spec.body ?? {}), {
      status: spec.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

function memoryStorage(): PayslipStorage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

function signedInStorage(): PayslipStorage {
  const storage = memoryStorage();
  storage.setItem(PAYSLIP_SESSION_STORAGE_KEY, "psp_abc");
  storage.setItem(PAYSLIP_DEVICE_ID_STORAGE_KEY, "00000000-0000-4000-8000-000000000000");
  return storage;
}

const BASE = "https://ref.supabase.co/functions/v1";

const PAYLOAD = {
  success: true,
  period: {
    id: "period-t12",
    date_from: "2026-12-01",
    date_to: "2026-12-31",
    status: "draft",
  },
  as_of: "2026-12-06",
  employee: { code: "E1", name: "Nguyễn Văn A", employment_type: "official" },
  kind: "official",
  amount_vnd: 1_538_000,
  breakdown: {
    work_days: 5,
    standard_days: "26",
    monthly_salary: 8_000_000,
    monthly_salary_to_date: "1935000",
  },
  provisional: true,
};

test("normalizeSalaryToDate maps the payload to camelCase", () => {
  const salary = normalizeSalaryToDate(PAYLOAD);

  assert.deepEqual(salary.period, {
    id: "period-t12",
    dateFrom: "2026-12-01",
    dateTo: "2026-12-31",
    status: "draft",
  });
  assert.equal(salary.asOf, "2026-12-06");
  assert.deepEqual(salary.employee, {
    code: "E1",
    name: "Nguyễn Văn A",
    employmentType: "official",
  });
  assert.equal(salary.kind, "official");
  assert.equal(salary.amountVnd, 1_538_000);
  assert.deepEqual(salary.breakdown, {
    workDays: 5,
    standardDays: 26,
    monthlySalary: 8_000_000,
    monthlySalaryToDate: 1_935_000,
  });
  assert.equal(salary.provisional, true);
  assert.equal(salary.reason, null);
});

test("normalizeSalaryToDate keeps a null amount for an employee outside the period", () => {
  const salary = normalizeSalaryToDate({
    success: true,
    period: { id: "period-t12", date_from: "2026-12-01", date_to: "2026-12-31", status: "draft" },
    as_of: "2026-12-06",
    employee: { code: "E404", name: "", employment_type: "" },
    kind: "official",
    amount_vnd: null,
    breakdown: {},
    provisional: true,
    reason: "employee_not_in_period",
  });

  assert.equal(salary.amountVnd, null);
  assert.equal(salary.reason, "employee_not_in_period");
  assert.deepEqual(salary.breakdown, {});
});

test("getSalaryToDate sends the psp_ session and device headers over GET", async () => {
  const { fetchImpl, calls } = createFakeFetch([{ body: PAYLOAD }]);
  const api = createPayrollSalaryApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage: signedInStorage(),
  });

  const salary = await api.getSalaryToDate();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE}/payslip-salary-to-date`);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].headers["x-payslip-session"], "psp_abc");
  assert.equal(calls[0].headers["x-payslip-device"], "00000000-0000-4000-8000-000000000000");
  assert.equal(calls[0].headers.apikey, "anon");
  assert.equal(calls[0].headers.authorization, "Bearer anon");
  assert.equal(calls[0].body, null);
  assert.equal(salary.amountVnd, 1_538_000);
  assert.equal(salary.breakdown.workDays, 5);
});

test("a 401 clears the stored session and throws PayslipSessionExpiredError", async () => {
  const { fetchImpl } = createFakeFetch([
    { status: 401, body: { success: false, code: "session_invalid", error: "expired" } },
  ]);
  const storage = signedInStorage();
  const api = createPayrollSalaryApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage,
  });

  await assert.rejects(() => api.getSalaryToDate(), PayslipSessionExpiredError);
  assert.equal(storage.getItem(PAYSLIP_SESSION_STORAGE_KEY), null);
});

test("period_not_found is shown as an actionable Vietnamese message", async () => {
  const { fetchImpl } = createFakeFetch([
    { status: 404, body: { success: false, code: "period_not_found", error: "period_not_found" } },
  ]);
  const api = createPayrollSalaryApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage: signedInStorage(),
  });

  await assert.rejects(
    () => api.getSalaryToDate(),
    (failure: Error) => failure.message === "Chưa mở kỳ lương tháng này.",
  );
});

test("a missing session never calls the network", async () => {
  const { fetchImpl, calls } = createFakeFetch([{ body: PAYLOAD }]);
  const api = createPayrollSalaryApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage: memoryStorage(),
  });

  await assert.rejects(() => api.getSalaryToDate(), PayslipSessionExpiredError);
  assert.equal(calls.length, 0);
});
