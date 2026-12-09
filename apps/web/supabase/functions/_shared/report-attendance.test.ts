import assert from "node:assert/strict";
import test from "node:test";

import {
  buildReportAttendanceToday,
  evaluateReportAttendanceCheckin,
  REPORT_ATTENDANCE_EMPLOYEE_NOT_MAPPED_MESSAGE,
  REPORT_ATTENDANCE_OUTSIDE_SITE_MESSAGE,
  reportAttendanceMessage,
  resolveReportAttendanceEmployee,
  type ReportAttendanceEmployee,
  type ReportAttendanceEventInput,
  type ReportAttendanceSite,
  type ReportSessionRow,
  type ReportStaffRow,
} from "./report-attendance.ts";

const WORK_DATE = "2026-12-09";
const SITE: ReportAttendanceSite = {
  name: "Điểm bán 91 Bùi Viện",
  latitude: 10.766874,
  longitude: 106.692794,
  radius_m: 70,
  active: true,
};

const SESSION: ReportSessionRow = {
  id: "report-session-1",
  actor_type: "report_staff",
  staff_id: "staff-1",
  location_id: "location-1",
};

function staff(overrides: Partial<ReportStaffRow> = {}): ReportStaffRow {
  return {
    id: "staff-1",
    full_name: "Nguyễn Văn Bán Hàng",
    active: true,
    location_id: "location-1",
    payroll_employee_code: "BN001",
    ...overrides,
  };
}

function employee(overrides: Partial<ReportAttendanceEmployee> = {}): ReportAttendanceEmployee {
  return {
    code: "BN001",
    name: "Nguyễn Văn Bán Hàng",
    mapped: true,
    report_staff_id: "staff-1",
    ...overrides,
  };
}

function event(overrides: Partial<ReportAttendanceEventInput> = {}): ReportAttendanceEventInput {
  return {
    employee_code: "BN001",
    event_kind: "in",
    work_date: WORK_DATE,
    decision: "accepted",
    reject_reason: null,
    distance_m: 12.5,
    suspected_proxy: false,
    server_received_at: "2026-12-09T01:00:00.000Z",
    ...overrides,
  };
}

/** Latitude offset that is exactly `metres` from SITE (same longitude). */
function latitudeAt(metres: number): number {
  return SITE.latitude! + (metres / 6371008.8) * (180 / Math.PI);
}

test("unmapped staff is refused with a clear Vietnamese reason and no events", () => {
  const resolved = resolveReportAttendanceEmployee(
    SESSION,
    staff({ payroll_employee_code: null }),
  );
  assert.equal(resolved.ok, false);
  if (resolved.ok) throw new Error("expected an unmapped refusal");
  assert.equal(resolved.reasonCode, "employee_not_mapped");
  assert.equal(resolved.message, REPORT_ATTENDANCE_EMPLOYEE_NOT_MAPPED_MESSAGE);

  const payload = buildReportAttendanceToday({
    employee: employee({ code: null, mapped: false }),
    gateEnabled: true,
    site: SITE,
    workDate: WORK_DATE,
    events: [event()],
    salary: { amount_vnd: 1_000_000, provisional: true, kind: "official", breakdown: {}, reason: null },
  });
  assert.equal(payload.reason_code, "employee_not_mapped");
  assert.equal(payload.message, REPORT_ATTENDANCE_EMPLOYEE_NOT_MAPPED_MESSAGE);
  assert.equal(payload.gate_enabled, false);
  assert.equal(payload.today.events.length, 0);
  assert.equal(payload.month_work_days, 0);
  assert.equal(payload.salary, null);
  assert.equal(payload.consent.accepted, false);
  assert.equal(payload.consent.required_version, "2026-11-09");
});

test("delivery staff or a staff/session mismatch is forbidden", () => {
  const delivery = resolveReportAttendanceEmployee(
    { ...SESSION, actor_type: "delivery_staff", staff_id: null },
    staff(),
  );
  assert.equal(delivery.ok, false);
  if (delivery.ok) throw new Error("expected a forbidden refusal");
  assert.equal(delivery.reasonCode, "report_staff_forbidden");

  const mismatch = resolveReportAttendanceEmployee(SESSION, staff({ id: "staff-2" }));
  assert.equal(mismatch.ok, false);
  if (mismatch.ok) throw new Error("expected a forbidden refusal");
  assert.equal(mismatch.reasonCode, "report_staff_forbidden");
});

test("a disabled gate is refused before any location decision", () => {
  const payload = buildReportAttendanceToday({
    employee: employee(),
    gateEnabled: false,
    site: SITE,
    workDate: WORK_DATE,
  });
  assert.equal(payload.gate_enabled, false);
  assert.equal(payload.site_configured, true);
  assert.equal(payload.reason_code, "gate_disabled");
  assert.match(payload.message, /chưa được bật/);

  const decision = evaluateReportAttendanceCheckin({
    employee: employee(),
    gateEnabled: false,
    site: SITE,
    eventKind: "in",
    consentAccepted: true,
    deviceMatchesSession: true,
    latitude: SITE.latitude,
    longitude: SITE.longitude,
    accuracyM: 8,
  });
  assert.equal(decision.decision, "rejected");
  assert.equal(decision.reasonCode, "gate_disabled");
});

test("consent and device inputs drive the evaluator", () => {
  const base = {
    employee: employee(),
    gateEnabled: true,
    site: SITE,
    eventKind: "in" as const,
    latitude: latitudeAt(10),
    longitude: SITE.longitude,
    accuracyM: 8,
  };

  const noConsent = evaluateReportAttendanceCheckin({
    ...base,
    consentAccepted: false,
    deviceMatchesSession: true,
  });
  assert.equal(noConsent.decision, "rejected");
  assert.equal(noConsent.reasonCode, "consent_required");

  const noConsentGateOff = evaluateReportAttendanceCheckin({
    ...base,
    gateEnabled: false,
    consentAccepted: false,
  });
  assert.equal(noConsentGateOff.reasonCode, "consent_required");

  const mismatchedDevice = evaluateReportAttendanceCheckin({
    ...base,
    consentAccepted: true,
    deviceMatchesSession: false,
  });
  assert.equal(mismatchedDevice.decision, "rejected");
  assert.equal(mismatchedDevice.reasonCode, "device_mismatch");
});

test("inside 70 m is accepted and outside is rejected with the computed distance", () => {
  const inside = evaluateReportAttendanceCheckin({
    employee: employee(),
    gateEnabled: true,
    site: SITE,
    eventKind: "in",
    consentAccepted: true,
    deviceMatchesSession: true,
    latitude: latitudeAt(69),
    longitude: SITE.longitude,
    accuracyM: 8,
  });
  assert.equal(inside.decision, "accepted");
  assert.equal(inside.reasonCode, null);
  assert.ok(inside.distanceM !== null && inside.distanceM <= 70);

  const outside = evaluateReportAttendanceCheckin({
    employee: employee(),
    gateEnabled: true,
    site: SITE,
    eventKind: "in",
    consentAccepted: true,
    deviceMatchesSession: true,
    latitude: latitudeAt(71),
    longitude: SITE.longitude,
    accuracyM: 8,
  });
  assert.equal(outside.decision, "rejected");
  assert.equal(outside.reasonCode, "outside_geofence");
  assert.equal(outside.message, REPORT_ATTENDANCE_OUTSIDE_SITE_MESSAGE);
  assert.ok(outside.distanceM !== null && outside.distanceM > 70);
});

test("a second check-in the same day is already_recorded, never a duplicate", () => {
  const base = {
    employee: employee(),
    gateEnabled: true,
    site: SITE,
    eventKind: "in" as const,
    consentAccepted: true,
    deviceMatchesSession: true,
    latitude: latitudeAt(10),
    longitude: SITE.longitude,
    accuracyM: 8,
  };
  const first = evaluateReportAttendanceCheckin({ ...base, todayEvents: [] });
  assert.equal(first.decision, "accepted");

  const second = evaluateReportAttendanceCheckin({
    ...base,
    todayEvents: [event({ event_kind: "in" })],
  });
  assert.equal(second.decision, "rejected");
  assert.equal(second.reasonCode, "already_recorded");
  assert.equal(reportAttendanceMessage(second.reasonCode), "Hôm nay bạn đã chấm công mục này rồi.");

  const checkoutBeforeIn = evaluateReportAttendanceCheckin({
    ...base,
    eventKind: "out",
    todayEvents: [],
  });
  assert.equal(checkoutBeforeIn.reasonCode, "checkout_before_checkin");
});

test("month work days counts only complete or approved days", () => {
  const payload = buildReportAttendanceToday({
    employee: employee(),
    gateEnabled: true,
    site: SITE,
    workDate: "2026-12-06",
    events: [
      event({ work_date: "2026-12-01", event_kind: "in" }),
      event({ work_date: "2026-12-01", event_kind: "out" }),
      event({ work_date: "2026-12-02", event_kind: "in" }),
      event({ work_date: "2026-12-03", event_kind: "in" }),
    ],
    overrideDates: ["2026-12-03", "2026-12-05"],
  });

  assert.equal(payload.month_work_days, 3);
});

test("today events are returned in in/out order", () => {
  const payload = buildReportAttendanceToday({
    employee: employee(),
    gateEnabled: true,
    site: SITE,
    workDate: WORK_DATE,
    events: [
      event({
        event_kind: "out",
        server_received_at: "2026-12-09T10:00:00.000Z",
      }),
      event({
        event_kind: "in",
        server_received_at: "2026-12-09T01:00:00.000Z",
      }),
    ],
  });

  assert.deepEqual(
    payload.today.events.map((row) => row.event_kind),
    ["in", "out"],
  );
});

test("another employee's events are never returned or counted", () => {
  const other = event({
    employee_code: "BN999",
    server_received_at: "2026-12-09T02:00:00.000Z",
    distance_m: 5,
  });
  const payload = buildReportAttendanceToday({
    employee: employee(),
    gateEnabled: true,
    site: SITE,
    workDate: WORK_DATE,
    events: [event({ event_kind: "in" }), other],
    salary: { amount_vnd: 500_000, provisional: true, kind: "official", breakdown: { work_days: 1 }, reason: null },
  });

  assert.equal(payload.today.events.length, 1);
  assert.equal(payload.today.events[0].event_kind, "in");
  assert.equal(payload.month_work_days, 0);
  assert.equal(payload.today.status, "missing_out");
  assert.equal(payload.reason_code, null);
  assert.equal(payload.salary?.amount_vnd, 500_000);
});
