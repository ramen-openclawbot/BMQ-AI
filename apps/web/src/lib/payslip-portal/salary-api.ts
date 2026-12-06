// Browser-side salary-to-date client for the luong.banhmique.vn portal.
//
// Talks only to payslip-salary-to-date. The server owns the payroll engine and
// returns the signed-in employee's provisional figure; this module maps the
// transport payload to camelCase and keeps the psp_ session + device headers
// consistent with attendance-api.ts / delivery-api.ts.

import { PayslipSessionExpiredError } from "./types.ts";
import type { PayslipStorage } from "./api.ts";
import { PAYSLIP_SESSION_STORAGE_KEY } from "./api.ts";
import { getOrCreateDeviceId } from "./device-id.ts";

export type SalaryToDateKind =
  | "official"
  | "part_time"
  | "delivery_units"
  | "fixed_monthly";

export interface SalaryToDateBreakdown {
  workDays?: number;
  standardDays?: number;
  monthlySalary?: number;
  monthlySalaryToDate?: number;
  hours?: number;
  hourlyRate?: number;
  units?: number;
  unitRate?: number;
  todayUnits?: number;
  elapsedDays?: number;
  daysInMonth?: number;
  lateMinutes?: number;
  lateDeductionVnd?: number;
  missionBonusVnd?: number;
}

export interface SalaryToDatePeriod {
  id: string;
  dateFrom: string;
  dateTo: string;
  status: string;
}

export interface SalaryToDateEmployee {
  code: string;
  name: string;
  employmentType: string;
}

export interface SalaryToDate {
  period: SalaryToDatePeriod;
  asOf: string;
  employee: SalaryToDateEmployee;
  kind: SalaryToDateKind;
  /** Provisional amount in VND; null when the employee is not in the period. */
  amountVnd: number | null;
  breakdown: SalaryToDateBreakdown;
  provisional: boolean;
  reason: string | null;
}

export interface PayrollSalarySource {
  getSalaryToDate(): Promise<SalaryToDate>;
}

export interface PayrollSalaryApiOptions {
  baseUrl?: string;
  anonKey?: string;
  fetch?: typeof fetch;
  storage?: PayslipStorage;
  sessionKey?: string;
}

interface FunctionResult {
  ok: boolean;
  status: number;
  data: Record<string, unknown> | null;
}

const BREAKDOWN_KEYS: ReadonlyArray<[string, keyof SalaryToDateBreakdown]> = [
  ["work_days", "workDays"],
  ["standard_days", "standardDays"],
  ["monthly_salary", "monthlySalary"],
  ["monthly_salary_to_date", "monthlySalaryToDate"],
  ["hours", "hours"],
  ["hourly_rate", "hourlyRate"],
  ["units", "units"],
  ["unit_rate", "unitRate"],
  ["today_units", "todayUnits"],
  ["elapsed_days", "elapsedDays"],
  ["days_in_month", "daysInMonth"],
  ["late_minutes", "lateMinutes"],
  ["late_deduction_vnd", "lateDeductionVnd"],
  ["mission_bonus_vnd", "missionBonusVnd"],
];

const SALARY_KINDS: readonly SalaryToDateKind[] = [
  "official",
  "part_time",
  "delivery_units",
  "fixed_monthly",
];

const SALARY_ERRORS: Record<string, string> = {
  period_not_found: "Chưa mở kỳ lương tháng này.",
};

const LOAD_ERROR = "Không tải được lương tạm tính. Vui lòng thử lại.";

function readEnv(): Record<string, string | undefined> {
  return (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
}

function defaultBaseUrl(): string {
  const url = readEnv().VITE_SUPABASE_URL ?? "";
  return url ? `${url.replace(/\/+$/, "")}/functions/v1` : "";
}

function defaultStorage(): PayslipStorage {
  const candidate = (globalThis as { localStorage?: PayslipStorage }).localStorage;
  if (candidate && typeof candidate.getItem === "function") return candidate;
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: (key) => void store.delete(key),
  };
}

function messageFor(data: Record<string, unknown> | null, fallback: string): string {
  const code = typeof data?.code === "string" ? data.code : "";
  if (code && SALARY_ERRORS[code]) return SALARY_ERRORS[code];
  if (typeof data?.error === "string" && data.error.trim() !== "") return data.error;
  if (typeof data?.message === "string" && data.message.trim() !== "") return data.message;
  return fallback;
}

const num = (value: unknown, fallback = 0): number => {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const strOrNull = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function normalizeKind(value: unknown): SalaryToDateKind {
  return typeof value === "string" && (SALARY_KINDS as readonly string[]).includes(value)
    ? (value as SalaryToDateKind)
    : "official";
}

function normalizeBreakdown(value: unknown): SalaryToDateBreakdown {
  const source = isRecord(value) ? value : {};
  const breakdown: SalaryToDateBreakdown = {};
  for (const [key, camelKey] of BREAKDOWN_KEYS) {
    const raw = source[key];
    if (raw === null || raw === undefined || raw === "") continue;
    const parsed = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(parsed)) continue;
    (breakdown as Record<string, number>)[camelKey] = parsed;
  }
  return breakdown;
}

/**
 * Map the edge payload to camelCase. Missing numeric fields stay absent rather
 * than becoming a misleading 0; amount_vnd keeps its explicit null for an
 * employee outside the period.
 */
export function normalizeSalaryToDate(data: Record<string, unknown> | null): SalaryToDate {
  const period = isRecord(data?.period) ? data.period : {};
  const employee = isRecord(data?.employee) ? data.employee : {};
  const rawAmount = data?.amount_vnd;
  return {
    period: {
      id: str(period.id),
      dateFrom: str(period.date_from),
      dateTo: str(period.date_to),
      status: str(period.status),
    },
    asOf: str(data?.as_of),
    employee: {
      code: str(employee.code),
      name: str(employee.name),
      employmentType: str(employee.employment_type),
    },
    kind: normalizeKind(data?.kind),
    amountVnd: rawAmount === null || rawAmount === undefined ? null : num(rawAmount),
    breakdown: normalizeBreakdown(data?.breakdown),
    provisional: data?.provisional === true,
    reason: strOrNull(data?.reason),
  };
}

export function createPayrollSalaryApi(
  options: PayrollSalaryApiOptions = {},
): PayrollSalarySource {
  const env = readEnv();
  const baseUrl = (options.baseUrl ?? defaultBaseUrl()).replace(/\/+$/, "");
  const anonKey = options.anonKey ?? env.VITE_SUPABASE_PUBLISHABLE_KEY ?? "";
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const storage = options.storage ?? defaultStorage();
  const sessionKey = options.sessionKey ?? PAYSLIP_SESSION_STORAGE_KEY;

  const headers = (): Record<string, string> => {
    const token = storage.getItem(sessionKey);
    if (!token) throw new PayslipSessionExpiredError();
    const result: Record<string, string> = {
      "x-payslip-session": token,
      "x-payslip-device": getOrCreateDeviceId(storage),
    };
    if (anonKey) {
      result.apikey = anonKey;
      result.Authorization = `Bearer ${anonKey}`;
    }
    return result;
  };

  return {
    async getSalaryToDate() {
      // Resolving the session/device headers throws before any network call when
      // the employee is signed out, and must not be reported as a network error.
      const requestHeaders = headers();
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/payslip-salary-to-date`, {
          method: "GET",
          headers: requestHeaders,
        });
      } catch {
        throw new Error("Không thể kết nối máy chủ. Vui lòng kiểm tra mạng và thử lại.");
      }
      let data: Record<string, unknown> | null = null;
      try {
        data = (await response.json()) as Record<string, unknown>;
      } catch {
        data = null;
      }
      if (response.status === 401) {
        storage.removeItem(sessionKey);
        throw new PayslipSessionExpiredError();
      }
      if (!response.ok) throw new Error(messageFor(data, LOAD_ERROR));
      return normalizeSalaryToDate(data);
    },
  };
}
