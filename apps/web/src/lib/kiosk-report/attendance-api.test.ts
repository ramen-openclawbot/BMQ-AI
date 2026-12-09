import assert from "node:assert/strict";
import test from "node:test";

import {
  createKioskReportAttendanceApi,
  KIOSK_REPORT_SESSION_STORAGE_KEY,
  KioskReportSessionExpiredError,
  normalizeKioskAttendanceToday,
  type KioskReportAttendanceStorage,
} from "./attendance-api.ts";
import { PAYSLIP_DEVICE_ID_STORAGE_KEY } from "../payslip-portal/device-id.ts";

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

function memoryStorage(): KioskReportAttendanceStorage {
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

const BASE = "https://ref.supabase.co/functions/v1";

function signedInStorage(): KioskReportAttendanceStorage {
  const storage = memoryStorage();
  storage.setItem(KIOSK_REPORT_SESSION_STORAGE_KEY, "krp_abc");
  return storage;
}

test("getToday sends the report session and device headers and normalises the payload", async () => {
  const storage = signedInStorage();
  const { fetchImpl, calls } = createFakeFetch([
    {
      body: {
        success: true,
        employee: { code: "BN001", name: "Nguyễn Văn Bán Hàng", mapped: true },
        gate_enabled: true,
        site_configured: true,
        site_name: "Điểm bán 91 Bùi Viện",
        site_radius_m: 70,
        site: {
          name: "Điểm bán 91 Bùi Viện",
          latitude: 10.766874,
          longitude: 106.692794,
          radius_m: 70,
        },
        today: {
          work_date: "2026-12-09",
          status: "missing_in",
          message: "Ngày công không được tính, vui lòng liên hệ quản lý duyệt",
          events: [],
        },
        month_work_days: 6,
        salary: {
          amount_vnd: 1_846_000,
          provisional: true,
          kind: "official",
          breakdown: { work_days: 6, standard_days: 26 },
          reason: null,
        },
        consent: {
          required_version: "2026-11-09",
          accepted: false,
          accepted_at: null,
          withdrawn_at: null,
        },
        reason_code: null,
        message: "",
      },
    },
  ]);
  const api = createKioskReportAttendanceApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage,
  });

  const result = await api.getToday();
  assert.equal(calls[0].url, `${BASE}/report-attendance-today`);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].headers["x-report-session"], "krp_abc");
  assert.match(calls[0].headers["x-payslip-device"], /^[0-9a-f-]{36}$/);
  assert.equal(
    calls[0].headers["x-payslip-device"],
    storage.getItem(PAYSLIP_DEVICE_ID_STORAGE_KEY),
  );
  assert.equal(result.employee.code, "BN001");
  assert.equal(result.employee.mapped, true);
  assert.equal(result.gateEnabled, true);
  assert.equal(result.siteConfigured, true);
  assert.equal(result.siteName, "Điểm bán 91 Bùi Viện");
  assert.equal(result.siteLatitude, 10.766874);
  assert.equal(result.siteLongitude, 106.692794);
  assert.equal(result.siteRadiusM, 70);
  assert.equal(result.today.status, "missing_in");
  assert.equal(result.monthWorkDays, 6);
  assert.equal(result.salary?.amountVnd, 1_846_000);
  assert.equal(result.salary?.provisional, true);
  assert.equal(result.salary?.breakdown.work_days, 6);
  assert.deepEqual(result.consent, {
    requiredVersion: "2026-11-09",
    accepted: false,
    acceptedAt: null,
    withdrawnAt: null,
  });
});

test("checkIn sends multipart fields and maps the server decision", async () => {
  const storage = signedInStorage();
  const { fetchImpl, calls } = createFakeFetch([
    {
      body: {
        success: true,
        decision: "rejected",
        reason_code: "outside_geofence",
        suspected_proxy: false,
        distance_m: 120.5,
        work_date: "2026-12-09",
        event_id: "event-1",
      },
    },
  ]);
  const api = createKioskReportAttendanceApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage,
  });

  const result = await api.checkIn({
    kind: "in",
    latitude: 10.75,
    longitude: 106.65,
    accuracyM: 8,
    capturedAt: "2026-12-09T01:00:00.000Z",
    selfie: new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }),
  });

  assert.equal(calls[0].url, `${BASE}/report-attendance-checkin`);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers["x-report-session"], "krp_abc");
  assert.match(calls[0].headers["x-payslip-device"], /^[0-9a-f-]{36}$/);
  assert.equal(calls[0].headers["content-type"], undefined, "browser must set the multipart boundary");
  assert.ok(calls[0].body instanceof FormData);
  const form = calls[0].body as FormData;
  assert.equal(form.get("kind"), "in");
  assert.equal(form.get("lat"), "10.75");
  assert.equal(form.get("lng"), "106.65");
  assert.equal(form.get("accuracy"), "8");
  assert.equal(form.get("captured_at"), "2026-12-09T01:00:00.000Z");
  assert.ok(form.get("selfie") instanceof Blob);

  assert.equal(result.decision, "rejected");
  assert.equal(result.reasonCode, "outside_geofence");
  assert.match(result.message, /ngoài phạm vi điểm bán/);
  assert.equal(result.distanceM, 120.5);
  assert.equal(result.eventId, "event-1");
});

test("401 clears the report session and throws the expiry error", async () => {
  const storage = signedInStorage();
  const { fetchImpl } = createFakeFetch([
    { status: 401, body: { success: false, code: "report_session_invalid" } },
  ]);
  const api = createKioskReportAttendanceApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage,
  });

  await assert.rejects(() => api.getToday(), (error: unknown) => {
    assert.ok(error instanceof KioskReportSessionExpiredError);
    return true;
  });
  assert.equal(storage.getItem(KIOSK_REPORT_SESSION_STORAGE_KEY), null);
});

test("device_mismatch clears the report session and forces a new login", async () => {
  const storage = signedInStorage();
  const { fetchImpl } = createFakeFetch([
    {
      status: 401,
      body: {
        success: false,
        code: "device_mismatch",
        error: "Phiên báo cáo không khớp thiết bị. Vui lòng đăng nhập lại.",
      },
    },
  ]);
  const api = createKioskReportAttendanceApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage,
  });

  await assert.rejects(() => api.getToday(), (error: unknown) => {
    assert.ok(error instanceof KioskReportSessionExpiredError);
    return true;
  });
  assert.equal(storage.getItem(KIOSK_REPORT_SESSION_STORAGE_KEY), null);
});

test("a 200 rejected device_mismatch also clears the report session", async () => {
  const storage = signedInStorage();
  const { fetchImpl } = createFakeFetch([
    {
      body: {
        success: true,
        decision: "rejected",
        reason_code: "device_mismatch",
        suspected_proxy: false,
        work_date: "2026-12-09",
        event_id: "event-device-mismatch",
      },
    },
  ]);
  const api = createKioskReportAttendanceApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage,
  });

  await assert.rejects(
    () =>
      api.checkIn({
        kind: "in",
        latitude: 10.75,
        longitude: 106.65,
        accuracyM: 8,
        capturedAt: "2026-12-09T01:00:00.000Z",
        selfie: new Blob([new Uint8Array([1])], { type: "image/jpeg" }),
      }),
    (error: unknown) => {
      assert.ok(error instanceof KioskReportSessionExpiredError);
      return true;
    },
  );
  assert.equal(storage.getItem(KIOSK_REPORT_SESSION_STORAGE_KEY), null);
});

test("an unmapped account surfaces the server's Vietnamese refusal", async () => {
  const storage = signedInStorage();
  const { fetchImpl } = createFakeFetch([
    {
      status: 409,
      body: {
        success: false,
        code: "employee_not_mapped",
        error: "Tài khoản báo cáo chưa được gắn mã nhân viên lương. Vui lòng liên hệ quản lý.",
      },
    },
  ]);
  const api = createKioskReportAttendanceApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage,
  });

  await assert.rejects(
    () =>
      api.checkIn({
        kind: "in",
        latitude: 10.75,
        longitude: 106.65,
        accuracyM: 8,
        capturedAt: "2026-12-09T01:00:00.000Z",
        selfie: new Blob([new Uint8Array([1])], { type: "image/jpeg" }),
      }),
    /chưa được gắn mã nhân viên lương/,
  );
});

test("acceptConsent and withdrawConsent post JSON through the report checkin endpoint", async () => {
  const storage = signedInStorage();
  const { fetchImpl, calls } = createFakeFetch([
    {
      body: {
        success: true,
        consent: {
          required_version: "2026-11-09",
          accepted: true,
          accepted_at: "2026-12-09T01:00:00.000Z",
          withdrawn_at: null,
        },
      },
    },
    {
      body: {
        success: true,
        consent: {
          required_version: "2026-11-09",
          accepted: false,
          accepted_at: "2026-12-09T01:00:00.000Z",
          withdrawn_at: "2026-12-09T02:00:00.000Z",
        },
      },
    },
  ]);
  const api = createKioskReportAttendanceApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage,
  });

  const accepted = await api.acceptConsent("2026-11-09");
  assert.equal(calls[0].url, `${BASE}/report-attendance-checkin`);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers["content-type"], "application/json");
  assert.equal(calls[0].headers["x-report-session"], "krp_abc");
  assert.deepEqual(JSON.parse(String(calls[0].body)), {
    action: "accept_consent",
    version: "2026-11-09",
  });
  assert.equal(accepted.accepted, true);

  const withdrawn = await api.withdrawConsent();
  assert.deepEqual(JSON.parse(String(calls[1].body)), { action: "withdraw_consent" });
  assert.equal(withdrawn.accepted, false);
  assert.ok(withdrawn.withdrawnAt);
});

test("normalise handles a null salary and never invents another employee", () => {
  const payload = normalizeKioskAttendanceToday({
    employee: { code: null, name: null, mapped: false },
    gate_enabled: false,
    site_configured: false,
    today: { work_date: "2026-12-09", status: "missing_in", events: [] },
    month_work_days: 0,
    salary: null,
    reason_code: "employee_not_mapped",
    message: "Tài khoản báo cáo chưa được gắn mã nhân viên lương. Vui lòng liên hệ quản lý.",
  });
  assert.equal(payload.employee.code, null);
  assert.equal(payload.employee.mapped, false);
  assert.equal(payload.salary, null);
  assert.equal(payload.reasonCode, "employee_not_mapped");
  assert.equal(payload.today.events.length, 0);
});
