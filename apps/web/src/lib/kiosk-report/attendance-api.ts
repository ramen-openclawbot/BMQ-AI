// Browser-side GPS attendance client for baocao.banhmique.vn.
//
// Talks only to report-attendance-today / report-attendance-checkin and never
// computes the attendance decision itself: the server re-checks the report
// session, payroll employee mapping, gate, device, geofence and in/out order.
// The report session token lives in localStorage under
// 'bmq_report_session_token' (the key KioskReportPortal already uses) and the
// device id is the same persistent UUID/header pair as the payslip portal.

import { getOrCreateDeviceId } from "../payslip-portal/device-id.ts";
import { PAYROLL_ATTENDANCE_CONSENT_VERSION } from "../../../supabase/functions/_shared/payroll-attendance.ts";

export const KIOSK_REPORT_SESSION_STORAGE_KEY = "bmq_report_session_token";

export type KioskReportAttendanceDayStatus =
  | "complete"
  | "missing_in"
  | "missing_out"
  | "approved_override";

export interface KioskReportAttendanceEvent {
  eventKind: "in" | "out";
  decision: "accepted" | "rejected";
  reasonCode: string | null;
  message: string;
  workDate: string;
  serverReceivedAt: string;
  distanceM: number | null;
  suspectedProxy: boolean;
}

export interface KioskReportAttendanceSalary {
  amountVnd: number | null;
  provisional: boolean;
  kind: string | null;
  breakdown: Record<string, number>;
  reason: string | null;
}

export interface KioskReportAttendanceConsent {
  requiredVersion: string;
  accepted: boolean;
  acceptedAt: string | null;
  withdrawnAt: string | null;
}

export interface KioskReportAttendanceTodayPayload {
  employee: {
    code: string | null;
    name: string | null;
    mapped: boolean;
  };
  gateEnabled: boolean;
  siteConfigured: boolean;
  siteName: string | null;
  siteLatitude: number | null;
  siteLongitude: number | null;
  siteRadiusM: number | null;
  today: {
    workDate: string;
    status: KioskReportAttendanceDayStatus;
    message: string;
    events: KioskReportAttendanceEvent[];
  };
  monthWorkDays: number;
  salary: KioskReportAttendanceSalary | null;
  consent: KioskReportAttendanceConsent;
  reasonCode: string | null;
  message: string;
}

export interface KioskReportAttendanceCheckinInput {
  kind: "in" | "out";
  latitude: number | null;
  longitude: number | null;
  accuracyM: number | null;
  capturedAt: string;
  selfie: Blob;
  selfieFileName?: string;
}

export interface KioskReportAttendanceCheckinResult {
  decision: "accepted" | "rejected";
  reasonCode: string | null;
  message: string;
  suspectedProxy: boolean;
  workDate: string | null;
  distanceM: number | null;
  eventId: string | null;
}

export class KioskReportSessionExpiredError extends Error {
  constructor(message = "Phiên báo cáo đã hết hạn. Vui lòng đăng nhập lại.") {
    super(message);
    this.name = "KioskReportSessionExpiredError";
  }
}

export interface KioskReportAttendanceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface KioskReportAttendanceApiOptions {
  /** Edge Functions base, e.g. https://<ref>.supabase.co/functions/v1 */
  baseUrl?: string;
  /** Supabase publishable/anon key sent as apikey + Bearer. */
  anonKey?: string;
  fetch?: typeof fetch;
  storage?: KioskReportAttendanceStorage;
  sessionKey?: string;
}

interface FunctionResult {
  ok: boolean;
  status: number;
  data: Record<string, unknown> | null;
}

function readEnv(): Record<string, string | undefined> {
  return (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
}

function defaultBaseUrl(): string {
  const url = readEnv().VITE_SUPABASE_URL ?? "";
  return url ? `${url.replace(/\/+$/, "")}/functions/v1` : "";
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

function defaultStorage(): KioskReportAttendanceStorage {
  const candidate = (globalThis as { localStorage?: KioskReportAttendanceStorage }).localStorage;
  if (candidate && typeof candidate.getItem === "function") return candidate;
  return memoryStorage();
}

function serverMessage(data: Record<string, unknown> | null): string | null {
  if (!data) return null;
  if (typeof data.message === "string" && data.message.trim() !== "") return data.message;
  if (typeof data.error === "string" && data.error.trim() !== "") return data.error;
  return null;
}

function serverReasonCode(data: Record<string, unknown> | null): string | null {
  if (!data) return null;
  const value = data.reason_code ?? data.code;
  return typeof value === "string" && value !== "" ? value : null;
}

/** Prefer the server's Vietnamese text, then the local reason mapping. */
export function kioskAttendanceErrorMessage(
  reasonCode: string | null | undefined,
  fallback?: string | null,
): string {
  if (fallback && fallback.trim() !== "") return fallback;
  switch (reasonCode) {
    case "employee_not_mapped":
      return "Tài khoản báo cáo chưa được gắn mã nhân viên lương. Vui lòng liên hệ quản lý.";
    case "report_staff_forbidden":
      return "Chỉ nhân viên báo cáo điểm bán mới được chấm công.";
    case "outside_geofence":
      return "Bạn đang ở ngoài phạm vi điểm bán. Vui lòng đến đúng vị trí và thử lại.";
    case "gate_disabled":
      return "Chấm công GPS chưa được bật cho nhân viên này. Vui lòng liên hệ quản lý.";
    case "device_mismatch":
      return "Thiết bị không khớp phiên chấm công. Vui lòng đăng nhập lại.";
    case "session_invalid":
      return "Phiên báo cáo đã hết hạn. Vui lòng đăng nhập lại.";
    case "already_recorded":
      return "Hôm nay bạn đã chấm công mục này rồi.";
    case "checkout_before_checkin":
      return "Bạn cần chấm công vào trước khi chấm công ra.";
    default:
      return "Không thực hiện được chấm công. Vui lòng thử lại.";
  }
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function asDayStatus(value: unknown): KioskReportAttendanceDayStatus {
  return value === "complete" || value === "missing_in" || value === "missing_out" ||
      value === "approved_override"
    ? value
    : "missing_in";
}

function asEvent(value: unknown): KioskReportAttendanceEvent | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const reasonCode = typeof row.reason_code === "string" ? row.reason_code : null;
  const decision = row.decision === "accepted" ? "accepted" : "rejected";
  return {
    eventKind: row.event_kind === "out" ? "out" : "in",
    decision,
    reasonCode,
    message: kioskAttendanceErrorMessage(
      decision === "accepted" ? null : reasonCode,
      typeof row.message === "string" ? row.message : null,
    ),
    workDate: String(row.work_date ?? ""),
    serverReceivedAt: String(row.server_received_at ?? ""),
    distanceM: asNumber(row.distance_m),
    suspectedProxy: row.suspected_proxy === true,
  };
}

function asSalary(value: unknown): KioskReportAttendanceSalary | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const breakdown: Record<string, number> = {};
  if (row.breakdown && typeof row.breakdown === "object") {
    for (const [key, raw] of Object.entries(row.breakdown as Record<string, unknown>)) {
      const numberValue = asNumber(raw);
      if (numberValue !== null) breakdown[key] = numberValue;
    }
  }
  return {
    amountVnd: asNumber(row.amount_vnd),
    provisional: row.provisional === true,
    kind: typeof row.kind === "string" ? row.kind : null,
    breakdown,
    reason: typeof row.reason === "string" ? row.reason : null,
  };
}

function asConsent(
  value: unknown,
  fallbackVersion = PAYROLL_ATTENDANCE_CONSENT_VERSION,
): KioskReportAttendanceConsent {
  const row = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const requiredVersion = typeof row.required_version === "string" &&
      row.required_version.trim() !== ""
    ? row.required_version
    : fallbackVersion;
  return {
    requiredVersion,
    accepted: row.accepted === true,
    acceptedAt: typeof row.accepted_at === "string" ? row.accepted_at : null,
    withdrawnAt: typeof row.withdrawn_at === "string" ? row.withdrawn_at : null,
  };
}

export function normalizeKioskAttendanceToday(
  data: Record<string, unknown> | null,
): KioskReportAttendanceTodayPayload {
  const employee = (data?.employee ?? {}) as Record<string, unknown>;
  const today = (data?.today ?? {}) as Record<string, unknown>;
  const site = (data?.site ?? {}) as Record<string, unknown>;
  const events = Array.isArray(today.events)
    ? today.events.map(asEvent).filter((event): event is KioskReportAttendanceEvent => event !== null)
    : [];
  const status = asDayStatus(today.status);
  const reasonCode = typeof data?.reason_code === "string" ? data.reason_code : null;

  return {
    employee: {
      code: typeof employee.code === "string" && employee.code.trim() !== "" ? employee.code : null,
      name: typeof employee.name === "string" ? employee.name : null,
      mapped: employee.mapped === true,
    },
    gateEnabled: data?.gate_enabled === true,
    siteConfigured: data?.site_configured === true,
    siteName: typeof data?.site_name === "string" && data.site_name.trim() !== ""
      ? data.site_name
      : null,
    siteLatitude: asNumber(site.latitude),
    siteLongitude: asNumber(site.longitude),
    siteRadiusM: asNumber(data?.site_radius_m ?? site.radius_m),
    today: {
      workDate: String(today.work_date ?? ""),
      status,
      message: typeof today.message === "string" ? today.message : "",
      events,
    },
    monthWorkDays: Math.max(0, Math.trunc(asNumber(data?.month_work_days) ?? 0)),
    salary: asSalary(data?.salary),
    consent: asConsent(data?.consent),
    reasonCode,
    message: typeof data?.message === "string"
      ? data.message
      : kioskAttendanceErrorMessage(reasonCode),
  };
}

export function createKioskReportAttendanceApi(
  options: KioskReportAttendanceApiOptions = {},
) {
  const env = readEnv();
  const baseUrl = (options.baseUrl ?? defaultBaseUrl()).replace(/\/+$/, "");
  const anonKey = options.anonKey ?? env.VITE_SUPABASE_PUBLISHABLE_KEY ?? "";
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const storage = options.storage ?? defaultStorage();
  const sessionKey = options.sessionKey ?? KIOSK_REPORT_SESSION_STORAGE_KEY;

  const baseHeaders = (): Record<string, string> => {
    const result: Record<string, string> = {};
    if (anonKey) {
      result.apikey = anonKey;
      result.Authorization = `Bearer ${anonKey}`;
    }
    return result;
  };

  const requireSession = (): { token: string; deviceId: string } => {
    const token = storage.getItem(sessionKey);
    if (!token) throw new KioskReportSessionExpiredError();
    return { token, deviceId: getOrCreateDeviceId(storage) };
  };

  const handleUnauthorized = (result: FunctionResult): void => {
    // A dead session or a device mismatch forces a fresh login/session. A
    // device_mismatch can be a 200 rejected decision, so check the reason code
    // regardless of HTTP status.
    const code = serverReasonCode(result.data);
    if (
      code === "report_session_invalid" ||
      code === "report_session_required" ||
      code === "session_invalid" ||
      code === "device_mismatch" ||
      code === "device_required"
    ) {
      storage.removeItem(sessionKey);
      throw new KioskReportSessionExpiredError();
    }
  };

  const parse = async (response: Response): Promise<FunctionResult> => {
    let data: Record<string, unknown> | null = null;
    try {
      data = (await response.json()) as Record<string, unknown>;
    } catch {
      data = null;
    }
    return { ok: response.ok, status: response.status, data };
  };

  const request = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await fetchImpl(url, init);
    } catch {
      throw new Error("Không thể kết nối máy chủ chấm công. Vui lòng kiểm tra mạng và thử lại.");
    }
  };

  const submitConsent = async (
    payload: Record<string, unknown>,
  ): Promise<KioskReportAttendanceConsent> => {
    const { token, deviceId } = requireSession();
    const response = await request(`${baseUrl}/report-attendance-checkin`, {
      method: "POST",
      headers: {
        ...baseHeaders(),
        "Content-Type": "application/json",
        "x-report-session": token,
        "x-payslip-device": deviceId,
      },
      body: JSON.stringify(payload),
    });
    const result = await parse(response);
    handleUnauthorized(result);
    if (!result.ok) {
      throw new Error(
        kioskAttendanceErrorMessage(serverReasonCode(result.data), serverMessage(result.data)),
      );
    }
    return asConsent(result.data?.consent);
  };

  return {
    async getToday(): Promise<KioskReportAttendanceTodayPayload> {
      const { token, deviceId } = requireSession();
      const response = await request(`${baseUrl}/report-attendance-today`, {
        method: "GET",
        headers: {
          ...baseHeaders(),
          "x-report-session": token,
          "x-payslip-device": deviceId,
        },
      });
      const result = await parse(response);
      handleUnauthorized(result);
      if (!result.ok) {
        throw new Error(
          kioskAttendanceErrorMessage(serverReasonCode(result.data), serverMessage(result.data)),
        );
      }
      return normalizeKioskAttendanceToday(result.data);
    },

    async checkIn(
      input: KioskReportAttendanceCheckinInput,
    ): Promise<KioskReportAttendanceCheckinResult> {
      const { token, deviceId } = requireSession();
      const form = new FormData();
      form.append("kind", input.kind);
      if (input.latitude !== null && Number.isFinite(input.latitude)) {
        form.append("lat", String(input.latitude));
      }
      if (input.longitude !== null && Number.isFinite(input.longitude)) {
        form.append("lng", String(input.longitude));
      }
      if (input.accuracyM !== null && Number.isFinite(input.accuracyM)) {
        form.append("accuracy", String(input.accuracyM));
      }
      form.append("captured_at", input.capturedAt);
      form.append(
        "selfie",
        input.selfie,
        input.selfieFileName ?? (input.selfie.type === "image/webp" ? "selfie.webp" : "selfie.jpg"),
      );

      const response = await request(`${baseUrl}/report-attendance-checkin`, {
        method: "POST",
        headers: {
          ...baseHeaders(),
          "x-report-session": token,
          "x-payslip-device": deviceId,
        },
        body: form,
      });
      const result = await parse(response);
      handleUnauthorized(result);
      if (!result.ok) {
        throw new Error(
          kioskAttendanceErrorMessage(serverReasonCode(result.data), serverMessage(result.data)),
        );
      }

      const decision = result.data?.decision === "accepted" ? "accepted" : "rejected";
      const reasonCode = typeof result.data?.reason_code === "string"
        ? result.data.reason_code
        : null;
      return {
        decision,
        reasonCode,
        message: kioskAttendanceErrorMessage(
          decision === "accepted" ? null : reasonCode,
          typeof result.data?.message === "string" ? result.data.message : null,
        ),
        suspectedProxy: result.data?.suspected_proxy === true,
        workDate: typeof result.data?.work_date === "string" ? result.data.work_date : null,
        distanceM: asNumber(result.data?.distance_m),
        eventId: typeof result.data?.event_id === "string" ? result.data.event_id : null,
      };
    },

    async acceptConsent(version: string): Promise<KioskReportAttendanceConsent> {
      return submitConsent({ action: "accept_consent", version });
    },

    async withdrawConsent(): Promise<KioskReportAttendanceConsent> {
      return submitConsent({ action: "withdraw_consent" });
    },
  };
}

export type KioskReportAttendanceSource = ReturnType<typeof createKioskReportAttendanceApi>;

export default createKioskReportAttendanceApi;
