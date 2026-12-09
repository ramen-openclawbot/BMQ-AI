// Pure helpers for GPS attendance on the baocao.banhmique.vn report portal.
//
// The Edge Functions resolve the payroll employee from the report session and
// the server-side kiosk_report_staff mapping; this module never trusts a
// client-supplied employee code. The decision rules mirror
// _shared/payroll-attendance.ts (and therefore the SQL RPC used by
// luong.banhmique.vn): gate, site, accuracy, ordering, duplicates and radius.
//
// No Deno-only imports and no DOM globals, so `deno test` can run it directly.

import {
  attendanceMessage,
  dayStatus,
  haversineMeters,
  INCOMPLETE_DAY_MESSAGE,
  PAYROLL_ATTENDANCE_CONSENT_VERSION,
  PAYROLL_ATTENDANCE_MAX_ACCURACY_M,
  type AttendanceDayEvent,
  type AttendanceDayStatus,
  type AttendanceEventKind,
} from "./payroll-attendance.ts";

export type ReportAttendanceReasonCode =
  | "employee_not_mapped"
  | "report_staff_forbidden"
  | "consent_required"
  | "gate_disabled"
  | "site_not_configured"
  | "no_location"
  | "low_accuracy"
  | "outside_geofence"
  | "device_mismatch"
  | "device_used_by_other"
  | "already_recorded"
  | "checkout_before_checkin"
  | "session_invalid";

export const REPORT_ATTENDANCE_EMPLOYEE_NOT_MAPPED_MESSAGE =
  "Tài khoản báo cáo chưa được gắn mã nhân viên lương. Vui lòng liên hệ quản lý.";
export const REPORT_ATTENDANCE_REPORT_STAFF_FORBIDDEN_MESSAGE =
  "Chỉ nhân viên báo cáo điểm bán mới được chấm công.";
export const REPORT_ATTENDANCE_OUTSIDE_SITE_MESSAGE =
  "Bạn đang ở ngoài phạm vi điểm bán. Vui lòng đến đúng vị trí và thử lại.";
export const REPORT_ATTENDANCE_SITE_NOT_CONFIGURED_MESSAGE =
  "Điểm bán chưa được cấu hình vị trí chấm công. Vui lòng liên hệ quản lý.";

export interface ReportSessionRow {
  id: string;
  actor_type: string;
  staff_id: string | null;
  location_id: string | null;
}

export interface ReportStaffRow {
  id: string;
  full_name: string | null;
  phone_normalized?: string | null;
  active: boolean | null;
  location_id?: string | null;
  payroll_employee_code: string | null;
}

export interface ReportAttendanceEmployee {
  /** Payroll_bn employee code resolved from the session, never from the client. */
  code: string | null;
  name: string | null;
  mapped: boolean;
  report_staff_id: string | null;
}

export type ResolveReportAttendanceEmployeeResult =
  | { ok: true; employee: ReportAttendanceEmployee }
  | {
    ok: false;
    reasonCode: "employee_not_mapped" | "report_staff_forbidden";
    message: string;
  };

function nonBlank(value: string | null | undefined): string | null {
  const text = String(value ?? "").trim();
  return text === "" ? null : text;
}

/**
 * Resolve the payroll employee of a report session. The session's staff id and
 * the mapping row must agree; delivery staff and any other actor are refused.
 */
export function resolveReportAttendanceEmployee(
  session: ReportSessionRow,
  staff: ReportStaffRow | null | undefined,
): ResolveReportAttendanceEmployeeResult {
  if (
    session.actor_type !== "report_staff" ||
    !session.staff_id ||
    !staff ||
    staff.id !== session.staff_id ||
    staff.active !== true
  ) {
    return {
      ok: false,
      reasonCode: "report_staff_forbidden",
      message: REPORT_ATTENDANCE_REPORT_STAFF_FORBIDDEN_MESSAGE,
    };
  }

  const code = nonBlank(staff.payroll_employee_code);
  if (!code) {
    return {
      ok: false,
      reasonCode: "employee_not_mapped",
      message: REPORT_ATTENDANCE_EMPLOYEE_NOT_MAPPED_MESSAGE,
    };
  }

  return {
    ok: true,
    employee: {
      code,
      name: nonBlank(staff.full_name),
      mapped: true,
      report_staff_id: staff.id,
    },
  };
}

export interface ReportAttendanceSite {
  name: string | null;
  latitude: number | null;
  longitude: number | null;
  radius_m: number | null;
  active: boolean | null;
}

export interface ReportAttendanceEventInput {
  employee_code: string;
  event_kind: string;
  work_date: string;
  decision: string;
  reject_reason: string | null;
  distance_m: number | string | null;
  suspected_proxy: boolean | null;
  server_received_at: string;
}

export interface PublicReportAttendanceEvent {
  event_kind: AttendanceEventKind;
  decision: "accepted" | "rejected";
  reason_code: string | null;
  message: string;
  work_date: string;
  server_received_at: string;
  distance_m: number | null;
  suspected_proxy: boolean;
}

export interface ReportSalarySummary {
  amount_vnd: number | null;
  provisional: boolean;
  kind: string | null;
  breakdown: Record<string, number | undefined>;
  reason: string | null;
}

export interface ReportAttendanceConsent {
  required_version: string;
  accepted: boolean;
  accepted_at: string | null;
  withdrawn_at: string | null;
}

export interface ReportAttendanceTodayPayload {
  employee: ReportAttendanceEmployee;
  gate_enabled: boolean;
  site_configured: boolean;
  site_name: string | null;
  site_radius_m: number | null;
  site: (ReportAttendanceSite & { configured: boolean }) | null;
  today: {
    work_date: string;
    status: AttendanceDayStatus;
    message: string;
    events: PublicReportAttendanceEvent[];
  };
  month_work_days: number;
  salary: ReportSalarySummary | null;
  consent: ReportAttendanceConsent;
  reason_code: ReportAttendanceReasonCode | null;
  message: string;
}

export interface BuildReportAttendanceTodayInput {
  employee: ReportAttendanceEmployee;
  gateEnabled: boolean;
  site: ReportAttendanceSite | null;
  workDate: string;
  /** Every event of the current month (already scoped to the employee server-side). */
  events?: readonly ReportAttendanceEventInput[];
  overrideDates?: readonly string[];
  salary?: ReportSalarySummary | null;
  consent?: ReportAttendanceConsent | null;
}

/** Employee-facing Vietnamese reason, preferring report-portal wording. */
export function reportAttendanceMessage(reasonCode: string | null | undefined): string {
  switch (reasonCode) {
    case "employee_not_mapped":
      return REPORT_ATTENDANCE_EMPLOYEE_NOT_MAPPED_MESSAGE;
    case "report_staff_forbidden":
      return REPORT_ATTENDANCE_REPORT_STAFF_FORBIDDEN_MESSAGE;
    case "site_not_configured":
      return REPORT_ATTENDANCE_SITE_NOT_CONFIGURED_MESSAGE;
    case "outside_geofence":
      return REPORT_ATTENDANCE_OUTSIDE_SITE_MESSAGE;
    case "device_mismatch":
      return "Thiết bị không khớp phiên chấm công. Vui lòng đăng nhập lại.";
    case "session_invalid":
      return "Phiên báo cáo đã hết hạn. Vui lòng đăng nhập lại.";
    default:
      return attendanceMessage(reasonCode);
  }
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function siteConfigured(site: ReportAttendanceSite | null): boolean {
  if (!site || site.active !== true) return false;
  const latitude = finiteNumber(site.latitude);
  const longitude = finiteNumber(site.longitude);
  const radius = finiteNumber(site.radius_m);
  return (
    latitude !== null && latitude >= -90 && latitude <= 90 &&
    longitude !== null && longitude >= -180 && longitude <= 180 &&
    radius !== null && radius > 0
  );
}

function publicEvent(row: ReportAttendanceEventInput): PublicReportAttendanceEvent {
  const decision = row.decision === "accepted" ? "accepted" : "rejected";
  const reasonCode = decision === "accepted"
    ? null
    : nonBlank(row.reject_reason) ?? "unknown";
  return {
    event_kind: row.event_kind === "out" ? "out" : "in",
    decision,
    reason_code: reasonCode,
    message: reportAttendanceMessage(reasonCode),
    work_date: row.work_date,
    server_received_at: row.server_received_at,
    distance_m: finiteNumber(row.distance_m),
    suspected_proxy: row.suspected_proxy === true,
  };
}

function toDayEvents(rows: readonly ReportAttendanceEventInput[]): AttendanceDayEvent[] {
  return rows.map((row) => ({
    eventKind: row.event_kind === "out" ? "out" : "in",
    decision: row.decision === "accepted" ? "accepted" : "rejected",
  })) as AttendanceDayEvent[];
}

/** The current month of a YYYY-MM-DD work date. */
export function monthPrefix(workDate: string): string {
  return workDate.slice(0, 7);
}

/**
 * Build the read payload of one report staff member. Rows for another employee
 * code are dropped before anything is returned, so a browser that changes
 * accounts can never display a colleague's punches.
 */
export function buildReportAttendanceToday(
  input: BuildReportAttendanceTodayInput,
): ReportAttendanceTodayPayload {
  const employee = input.employee;
  const site = input.site;
  const configured = siteConfigured(site);
  const consent: ReportAttendanceConsent = input.consent ?? {
    required_version: PAYROLL_ATTENDANCE_CONSENT_VERSION,
    accepted: false,
    accepted_at: null,
    withdrawn_at: null,
  };
  const emptyToday: ReportAttendanceTodayPayload["today"] = {
    work_date: input.workDate,
    status: "missing_in",
    message: INCOMPLETE_DAY_MESSAGE,
    events: [],
  };

  if (!employee.mapped || !employee.code) {
    return {
      employee,
      gate_enabled: false,
      site_configured: false,
      site_name: site?.name ?? null,
      site_radius_m: finiteNumber(site?.radius_m ?? null),
      site: site ? { ...site, configured: false } : null,
      today: emptyToday,
      month_work_days: 0,
      salary: null,
      consent,
      reason_code: "employee_not_mapped",
      message: REPORT_ATTENDANCE_EMPLOYEE_NOT_MAPPED_MESSAGE,
    };
  }

  const ownEvents = (input.events ?? []).filter((row) =>
    row.employee_code === employee.code && row.work_date.startsWith(monthPrefix(input.workDate))
  );
  const todayRows = ownEvents
    .filter((row) => row.work_date === input.workDate)
    .slice()
    .sort((left, right) => left.server_received_at.localeCompare(right.server_received_at));
  const overrideDates = new Set(input.overrideDates ?? []);
  const todayEvents = todayRows.map(publicEvent);

  const status = dayStatus(toDayEvents(todayRows), overrideDates.has(input.workDate));

  // Month work days only count complete in/out pairs or manager-approved days;
  // a lone check-in or check-out is not a paid work day.
  const eventsByDay = new Map<string, ReportAttendanceEventInput[]>();
  for (const row of ownEvents) {
    if (row.work_date > input.workDate) continue;
    const list = eventsByDay.get(row.work_date) ?? [];
    list.push(row);
    eventsByDay.set(row.work_date, list);
  }
  const monthDates = new Set<string>(eventsByDay.keys());
  for (const date of overrideDates) {
    if (date.startsWith(monthPrefix(input.workDate)) && date <= input.workDate) {
      monthDates.add(date);
    }
  }
  let monthWorkDays = 0;
  for (const workDate of monthDates) {
    const day = dayStatus(
      toDayEvents(eventsByDay.get(workDate) ?? []),
      overrideDates.has(workDate),
    );
    if (day === "complete" || day === "approved_override") monthWorkDays += 1;
  }

  let reasonCode: ReportAttendanceReasonCode | null = null;
  if (!input.gateEnabled) reasonCode = "gate_disabled";
  else if (!configured) reasonCode = "site_not_configured";

  return {
    employee,
    gate_enabled: input.gateEnabled === true,
    site_configured: configured,
    site_name: site?.name ?? null,
    site_radius_m: finiteNumber(site?.radius_m ?? null),
    site: site ? { ...site, configured } : null,
    today: {
      work_date: input.workDate,
      status,
      message: status === "complete" || status === "approved_override"
        ? ""
        : INCOMPLETE_DAY_MESSAGE,
      events: todayEvents,
    },
    month_work_days: monthWorkDays,
    salary: input.salary ?? null,
    consent,
    reason_code: reasonCode,
    message: reasonCode ? reportAttendanceMessage(reasonCode) : "",
  };
}

export interface EvaluateReportAttendanceCheckinInput {
  employee: ReportAttendanceEmployee;
  gateEnabled: boolean;
  site: ReportAttendanceSite | null;
  eventKind: AttendanceEventKind;
  latitude: number | null;
  longitude: number | null;
  accuracyM: number | null;
  /** Current versioned consent state of the mapped payroll employee. */
  consentAccepted: boolean;
  /** Report session proof is always required by the RPC. */
  sessionValid?: boolean;
  /** False when the session is bound to a different device hash. */
  deviceMatchesSession?: boolean;
  deviceUsedByOtherEmployeeToday?: boolean;
  /** Today's events of this employee (callers pass the filtered list). */
  todayEvents?: readonly ReportAttendanceEventInput[];
}

export interface EvaluateReportAttendanceCheckinResult {
  decision: "accepted" | "rejected";
  reasonCode: ReportAttendanceReasonCode | null;
  message: string;
  distanceM: number | null;
  suspectedProxy: boolean;
}

/**
 * Pure mirror of record_kiosk_report_attendance_event. The SQL function remains
 * the authority; this keeps the same order and reason codes:
 * session, device mismatch, consent, gate, site, location, accuracy,
 * same-day device sharing, in/out ordering, duplicates, then radius.
 */
export function evaluateReportAttendanceCheckin(
  input: EvaluateReportAttendanceCheckinInput,
): EvaluateReportAttendanceCheckinResult {
  const reject = (
    reasonCode: ReportAttendanceReasonCode,
    distanceM: number | null = null,
    suspectedProxy = false,
  ): EvaluateReportAttendanceCheckinResult => ({
    decision: "rejected",
    reasonCode,
    message: reportAttendanceMessage(reasonCode),
    distanceM,
    suspectedProxy,
  });

  if (!input.employee.mapped || !input.employee.code) {
    return reject("employee_not_mapped");
  }
  if (input.sessionValid === false) return reject("session_invalid");
  if (input.deviceMatchesSession === false) return reject("device_mismatch");
  if (!input.consentAccepted) return reject("consent_required");
  if (!input.gateEnabled) return reject("gate_disabled");
  if (!siteConfigured(input.site)) return reject("site_not_configured");

  const latitude = finiteNumber(input.latitude);
  const longitude = finiteNumber(input.longitude);
  if (latitude === null || longitude === null) return reject("no_location");

  const accuracy = finiteNumber(input.accuracyM);
  if (
    accuracy === null ||
    accuracy < 0 ||
    accuracy > PAYROLL_ATTENDANCE_MAX_ACCURACY_M
  ) {
    return reject("low_accuracy");
  }

  if (input.deviceUsedByOtherEmployeeToday === true) {
    return reject("device_used_by_other", null, true);
  }

  const events = (input.todayEvents ?? []).filter((row) =>
    row.employee_code === input.employee.code &&
    row.decision === "accepted"
  );
  const hasAcceptedIn = events.some((row) => row.event_kind === "in");
  const hasAcceptedOut = events.some((row) => row.event_kind === "out");

  if (input.eventKind === "out" && !hasAcceptedIn) {
    return reject("checkout_before_checkin");
  }
  if (
    (input.eventKind === "in" && hasAcceptedIn) ||
    (input.eventKind === "out" && hasAcceptedOut)
  ) {
    return reject("already_recorded");
  }

  const siteLatitude = finiteNumber(input.site?.latitude ?? null);
  const siteLongitude = finiteNumber(input.site?.longitude ?? null);
  const radiusM = finiteNumber(input.site?.radius_m ?? null);
  const distanceM = haversineMeters(
    latitude,
    longitude,
    siteLatitude as number,
    siteLongitude as number,
  );
  if (!Number.isFinite(distanceM) || distanceM > (radiusM as number)) {
    return reject(
      "outside_geofence",
      Number.isFinite(distanceM) ? distanceM : null,
    );
  }

  return {
    decision: "accepted",
    reasonCode: null,
    message: reportAttendanceMessage(null),
    distanceM,
    suspectedProxy: false,
  };
}

