import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  createServiceClient,
  extractReportSessionToken,
  requireKioskReportStaffSession,
  resolveReportSession,
} from "../_shared/report.ts";
import {
  hashPayslipDeviceId,
  normalizePayslipDeviceId,
} from "../_shared/payslip-portal.ts";
import {
  attendanceConsentState,
  PAYROLL_ATTENDANCE_CONSENT_VERSION,
  vietnamWorkDate,
  type AttendanceConsentState,
} from "../_shared/payroll-attendance.ts";
import {
  buildReportAttendanceToday,
  resolveReportAttendanceEmployee,
  type ReportAttendanceEmployee,
  type ReportAttendanceEventInput,
  type ReportSalarySummary,
} from "../_shared/report-attendance.ts";
import {
  buildDeliveryUnitsByDay,
  buildGpsAttendanceRows,
  buildSalaryToDate,
  mergeAttendanceRows,
  type DeliverySettingHistoryInput,
  type DeliveryTaskUnitInput,
  type GpsAttendanceEventInput,
  type GpsScheduledShiftInput,
  type SalaryDeliveryUnitDay,
} from "../_shared/salary-to-date.ts";
import type {
  PayrollBnAdjustmentRow,
  PayrollBnAttendanceRow,
  PayrollBnEmployeeRow,
  PayrollBnPeriodRow,
} from "../../../src/lib/payroll-bn/db-mapping.ts";

// Only the baocao report portal may call this function.
const PORTAL_ORIGIN = "https://baocao.banhmique.vn";

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  return {
    "Access-Control-Allow-Origin": origin === PORTAL_ORIGIN ? origin : PORTAL_ORIGIN,
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type, x-report-session, x-payslip-device",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Max-Age": "86400",
  };
}

function json(req: Request, body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), "Content-Type": "application/json" },
  });
}

function error(req: Request, message: string, status: number, code: string): Response {
  return json(req, { success: false, error: message, code }, status);
}

type ServiceClient = ReturnType<typeof createServiceClient>;

interface DeliveryTaskUnitRow {
  id?: string;
  delivery_date: string;
  units: number | string | null;
}

interface DriverSettingHistoryRow {
  effective_from: string;
  base_units_per_day: number | string | null;
}

interface DriverSettingRow {
  base_units_per_day: number | string | null;
}

interface MissionBonusRow {
  employee_code: string;
  amount_vnd: number | string | null;
}

interface DeliveryExtraRow {
  amount: number | string | null;
}

interface AttendanceEventRow {
  id?: string;
  employee_code: string;
  work_date: string;
  event_kind: string;
  decision: string;
  server_received_at: string;
}

interface ShiftEntryRow {
  work_date: string;
  shift_code: string | null;
  week_start: string;
}

interface ShiftWeekRow {
  week_start: string;
  status: string | null;
}

interface ShiftTypeRow {
  code: string;
  start_time: string | null;
}

interface ShiftSettingsRow {
  late_grace_minutes: number | string | null;
}

function asRows<T>(data: unknown): T[] {
  return Array.isArray(data) ? (data as T[]) : [];
}

function optionalNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function finiteNumber(value: unknown): number {
  const parsed = optionalNumber(value);
  return parsed === null ? 0 : parsed;
}

/**
 * Secondary salary sources must not turn a good attendance response into a 500.
 * The core period/employee/attendance reads stay strict.
 */
async function optionalLoad<T>(
  label: string,
  load: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await load();
  } catch {
    console.error(`[report-attendance-today] ${label} unavailable`);
    return fallback;
  }
}

/**
 * Same aggregation as public.delivery_units_by_day, scoped to one employee.
 */
async function loadDeliveryUnitsByDay(
  supabase: ServiceClient,
  employeeCode: string,
  from: string,
  to: string,
): Promise<SalaryDeliveryUnitDay[]> {
  const [historyResult, settingResult] = await Promise.all([
    supabase
      .from("delivery_driver_setting_history")
      .select("effective_from, base_units_per_day")
      .eq("employee_code", employeeCode)
      .order("effective_from", { ascending: true }),
    supabase
      .from("delivery_driver_settings")
      .select("base_units_per_day")
      .eq("employee_code", employeeCode)
      .eq("active", true)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  if (historyResult.error) throw historyResult.error;
  if (settingResult.error) throw settingResult.error;

  const history: DeliverySettingHistoryInput[] = asRows<DriverSettingHistoryRow>(
    historyResult.data,
  ).map((row) => ({
    effective_from: String(row.effective_from ?? ""),
    base_units_per_day: optionalNumber(row.base_units_per_day),
  }));
  const currentBase = optionalNumber(
    (settingResult.data as DriverSettingRow | null)?.base_units_per_day,
  );

  const tasks: DeliveryTaskUnitInput[] = [];
  const pageSize = 500;
  let offset = 0;
  let total: number | null = null;
  while (true) {
    const page = await supabase
      .from("delivery_tasks")
      .select("id, delivery_date, units", { count: "exact" })
      .eq("employee_code", employeeCode)
      .gte("delivery_date", from)
      .lte("delivery_date", to)
      .eq("status", "completed")
      .order("delivery_date", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (page.error) throw page.error;
    const rows = asRows<DeliveryTaskUnitRow>(page.data);
    for (const item of rows) {
      const date = String(item.delivery_date ?? "");
      if (date === "") continue;
      tasks.push({
        delivery_date: date,
        units: optionalNumber(item.units) ?? 0,
      });
    }
    if (total === null && typeof page.count === "number") total = page.count;
    offset += rows.length;
    if (rows.length === 0) break;
    if (total !== null) {
      if (offset >= total) break;
    } else if (rows.length < pageSize) {
      break;
    }
  }

  return buildDeliveryUnitsByDay(employeeCode, tasks, history, currentBase);
}

async function loadAcceptedAttendanceEvents(
  supabase: ServiceClient,
  employeeCode: string,
  from: string,
  to: string,
): Promise<GpsAttendanceEventInput[]> {
  const events: GpsAttendanceEventInput[] = [];
  const pageSize = 500;
  let offset = 0;
  let total: number | null = null;
  while (true) {
    const page = await supabase
      .from("payroll_bn_attendance_events")
      .select(
        "id, employee_code, work_date, event_kind, decision, server_received_at",
        { count: "exact" },
      )
      .eq("employee_code", employeeCode)
      .eq("decision", "accepted")
      .gte("work_date", from)
      .lte("work_date", to)
      .order("work_date", { ascending: true })
      .order("server_received_at", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (page.error) throw page.error;
    const rows = asRows<AttendanceEventRow>(page.data);
    for (const row of rows) {
      events.push({
        employee_code: row.employee_code,
        work_date: row.work_date,
        event_kind: row.event_kind,
        decision: row.decision,
        server_received_at: row.server_received_at,
      });
    }
    if (total === null && typeof page.count === "number") total = page.count;
    offset += rows.length;
    if (rows.length === 0) break;
    if (total !== null) {
      if (offset >= total) break;
    } else if (rows.length < pageSize) {
      break;
    }
  }
  return events;
}

/**
 * Every event of the month, including rejected attempts, paged so a noisy month
 * cannot be truncated by the PostgREST max-rows cap.
 */
async function loadMonthAttendanceEvents(
  supabase: ServiceClient,
  employeeCode: string,
  from: string,
  to: string,
): Promise<ReportAttendanceEventInput[]> {
  const events: ReportAttendanceEventInput[] = [];
  const pageSize = 500;
  let offset = 0;
  let total: number | null = null;
  while (true) {
    const page = await supabase
      .from("payroll_bn_attendance_events")
      .select(
        "id, employee_code, event_kind, work_date, decision, reject_reason, distance_m, suspected_proxy, server_received_at",
        { count: "exact" },
      )
      .eq("employee_code", employeeCode)
      .gte("work_date", from)
      .lte("work_date", to)
      .order("work_date", { ascending: false })
      .order("server_received_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, offset + pageSize - 1);
    if (page.error) throw page.error;
    const rows = asRows<ReportAttendanceEventInput>(page.data);
    events.push(...rows);
    if (total === null && typeof page.count === "number") total = page.count;
    offset += rows.length;
    if (rows.length === 0) break;
    if (total !== null) {
      if (offset >= total) break;
    } else if (rows.length < pageSize) {
      break;
    }
  }
  return events;
}

async function loadPublishedShiftStarts(
  supabase: ServiceClient,
  employeeCode: string,
  from: string,
  to: string,
): Promise<GpsScheduledShiftInput[]> {
  const entriesResult = await supabase
    .from("payroll_bn_shift_entries")
    .select("work_date, shift_code, week_start")
    .eq("employee_code", employeeCode)
    .eq("state", "registered")
    .gte("work_date", from)
    .lte("work_date", to)
    .not("shift_code", "is", null);
  if (entriesResult.error) throw entriesResult.error;

  const entries = asRows<ShiftEntryRow>(entriesResult.data)
    .filter((row) => row.work_date !== "" && typeof row.shift_code === "string" && row.shift_code !== "");
  if (entries.length === 0) return [];

  const weekStarts = [...new Set(entries.map((row) => row.week_start))];
  const shiftCodes = [...new Set(entries.map((row) => row.shift_code as string))];
  const [weeksResult, typesResult] = await Promise.all([
    supabase
      .from("payroll_bn_shift_weeks")
      .select("week_start, status")
      .in("week_start", weekStarts),
    supabase
      .from("payroll_bn_shift_types")
      .select("code, start_time")
      .in("code", shiftCodes),
  ]);
  if (weeksResult.error) throw weeksResult.error;
  if (typesResult.error) throw typesResult.error;

  const publishedWeeks = new Set(
    asRows<ShiftWeekRow>(weeksResult.data)
      .filter((row) => row.status === "published")
      .map((row) => row.week_start),
  );
  const startByCode = new Map(
    asRows<ShiftTypeRow>(typesResult.data).map((row) => [row.code, row.start_time]),
  );

  return entries
    .filter((row) => publishedWeeks.has(row.week_start))
    .filter((row) => startByCode.has(row.shift_code as string))
    .map((row) => ({
      work_date: row.work_date,
      start_time: startByCode.get(row.shift_code as string) ?? null,
    }));
}

async function loadLateGraceMinutes(supabase: ServiceClient): Promise<number> {
  const result = await supabase
    .from("payroll_bn_shift_settings")
    .select("late_grace_minutes")
    .eq("id", true)
    .maybeSingle();
  if (result.error) throw result.error;
  const value = optionalNumber((result.data as ShiftSettingsRow | null)?.late_grace_minutes);
  return value !== null ? Math.max(0, Math.trunc(value)) : 0;
}

async function loadMissionBonusRows(
  supabase: ServiceClient,
  periodId: string,
): Promise<MissionBonusRow[]> {
  const result = await supabase.rpc("list_payroll_mission_bonus_for_period", {
    p_period_id: periodId,
  });
  if (result.error) throw result.error;
  return asRows<MissionBonusRow>(result.data);
}

/** An open period is anything that has not been locked/closed. */
function isOpenPeriod(row: PayrollBnPeriodRow): boolean {
  return row.status !== "locked" && row.status !== "closed";
}

interface SalaryForDay {
  summary: ReportSalarySummary;
}

async function loadSalaryForDay(
  supabase: ServiceClient,
  employeeCode: string,
  periodRow: PayrollBnPeriodRow,
  today: string,
): Promise<SalaryForDay | null> {
  const periodId = periodRow.id;
  const [employeeResult, attendanceResult, adjustmentsResult, deliveryUnitsByDay, deliveryExtrasResult, missionBonusRows, gpsEvents, gpsScheduledShifts, lateGraceMinutes] =
    await Promise.all([
      supabase
        .from("payroll_bn_period_employees")
        .select("*")
        .eq("period_id", periodId)
        .eq("employee_code", employeeCode)
        .maybeSingle(),
      supabase
        .from("payroll_bn_attendance_rows")
        .select(
          "employee_code, employee_name, work_date, check_in, check_out, department, shift, late_minutes, early_minutes",
        )
        .eq("period_id", periodId)
        .eq("employee_code", employeeCode)
        .lte("work_date", today)
        .order("work_date", { ascending: true }),
      supabase
        .from("payroll_bn_adjustments")
        .select("employee_code, field, old_value, new_value, reason, actor, created_at")
        .eq("period_id", periodId)
        .eq("employee_code", employeeCode)
        .order("created_at", { ascending: true }),
      loadDeliveryUnitsByDay(supabase, employeeCode, periodRow.date_from, today),
      supabase
        .from("payroll_bn_delivery_extras")
        .select("employee_code, amount, work_date")
        .eq("period_id", periodId)
        .eq("employee_code", employeeCode)
        .or(`work_date.is.null,work_date.lte.${today}`),
      optionalLoad(
        "mission bonus",
        () => loadMissionBonusRows(supabase, periodId),
        [] as MissionBonusRow[],
      ),
      optionalLoad(
        "gps events",
        () => loadAcceptedAttendanceEvents(supabase, employeeCode, periodRow.date_from, today),
        [] as GpsAttendanceEventInput[],
      ),
      optionalLoad(
        "published shifts",
        () => loadPublishedShiftStarts(supabase, employeeCode, periodRow.date_from, today),
        [] as GpsScheduledShiftInput[],
      ),
      optionalLoad(
        "shift settings",
        () => loadLateGraceMinutes(supabase),
        0,
      ),
    ]);

  if (employeeResult.error) throw employeeResult.error;
  if (attendanceResult.error) throw attendanceResult.error;
  if (adjustmentsResult.error) throw adjustmentsResult.error;
  if (deliveryExtrasResult.error) throw deliveryExtrasResult.error;

  const employeeRow = employeeResult.data as PayrollBnEmployeeRow | null;
  const importedAttendanceRows = asRows<PayrollBnAttendanceRow>(attendanceResult.data);
  const adjustments = asRows<PayrollBnAdjustmentRow>(adjustmentsResult.data);

  const gpsAttendanceRows = buildGpsAttendanceRows({
    periodId,
    employeeCode,
    employeeName: employeeRow?.employee_name ?? "",
    department: employeeRow?.group_name ?? null,
    from: periodRow.date_from,
    to: today,
    events: gpsEvents,
    scheduledShifts: gpsScheduledShifts,
    lateGraceMinutes,
  });
  const attendanceRows = mergeAttendanceRows(
    employeeCode,
    importedAttendanceRows,
    gpsAttendanceRows,
  );

  const deliveryExtras = asRows<DeliveryExtraRow>(deliveryExtrasResult.data)
    .reduce((total, row) => total + finiteNumber(row.amount), 0);

  const bonusRow = missionBonusRows.find((row) => row.employee_code === employeeCode);
  const result = buildSalaryToDate({
    employeeCode,
    asOf: today,
    period: periodRow,
    employee: employeeRow,
    attendanceRows,
    adjustments,
    deliveryUnitsByDay,
    deliveryExtras,
    missionBonus: bonusRow ? finiteNumber(bonusRow.amount_vnd) : 0,
  });

  return {
    summary: {
      amount_vnd: result.amount_vnd,
      provisional: isOpenPeriod(periodRow),
      kind: result.kind,
      breakdown: result.breakdown as Record<string, number | undefined>,
      reason: result.reason ?? null,
    },
  };
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders(req) });
  }

  if (req.method !== "GET") {
    return error(req, "Method not allowed", 405, "method_not_allowed");
  }

  try {
    const token = extractReportSessionToken({}, req);
    const deviceId = normalizePayslipDeviceId(req.headers.get("x-payslip-device"));
    if (!token) {
      return error(
        req,
        "Phiên báo cáo không hợp lệ. Vui lòng đăng nhập lại.",
        401,
        "report_session_required",
      );
    }
    if (!deviceId) {
      return error(
        req,
        "Thiết bị chưa được xác thực. Vui lòng đăng nhập lại.",
        401,
        "device_required",
      );
    }

    const supabase = createServiceClient();
    const deviceHash = await hashPayslipDeviceId(deviceId);
    if (!deviceHash) {
      return error(
        req,
        "Thiết bị chưa được xác thực. Vui lòng đăng nhập lại.",
        401,
        "device_required",
      );
    }

    const sessionContext = await resolveReportSession(supabase, token);
    if (!sessionContext) {
      return error(
        req,
        "Phiên báo cáo đã hết hạn. Vui lòng đăng nhập lại.",
        401,
        "report_session_invalid",
      );
    }
    const reportSession = requireKioskReportStaffSession(sessionContext);
    if (!reportSession) {
      return error(
        req,
        "Chỉ nhân viên báo cáo điểm bán mới được chấm công.",
        403,
        "report_staff_forbidden",
      );
    }

    // A session that already bound an attendance device must keep using it.
    // Unbound sessions may read today; the first check-in binds the device.
    const sessionDeviceResult = await supabase
      .from("kiosk_report_sessions")
      .select("device_hash")
      .eq("id", reportSession.session.id)
      .maybeSingle();
    if (sessionDeviceResult.error) throw sessionDeviceResult.error;
    const boundDeviceHash = typeof sessionDeviceResult.data?.device_hash === "string"
      ? sessionDeviceResult.data.device_hash
      : null;
    if (boundDeviceHash && boundDeviceHash !== deviceHash) {
      return error(
        req,
        "Phiên báo cáo không khớp thiết bị. Vui lòng đăng nhập lại.",
        401,
        "device_mismatch",
      );
    }

    const today = vietnamWorkDate(new Date());
    const monthStart = `${today.slice(0, 7)}-01`;

    const staffResult = await supabase
      .from("kiosk_report_staff")
      .select("id, full_name, active, location_id, payroll_employee_code")
      .eq("id", reportSession.session.staff_id)
      .maybeSingle();
    if (staffResult.error) throw staffResult.error;
    // resolveReportSession already rejects a moved staff member; keep the
    // explicit location check so the read endpoint never reports "ready" for a
    // stale location session.
    if (
      !staffResult.data ||
      staffResult.data.location_id !== reportSession.session.location_id
    ) {
      return error(
        req,
        "Điểm bán của bạn đã thay đổi. Vui lòng đăng nhập lại.",
        401,
        "report_session_invalid",
      );
    }

    const resolved = resolveReportAttendanceEmployee(
      {
        id: reportSession.session.id,
        actor_type: reportSession.actor_type,
        staff_id: reportSession.session.staff_id,
        location_id: reportSession.session.location_id,
      },
      staffResult.data as {
        id: string;
        full_name: string | null;
        active: boolean | null;
        location_id: string | null;
        payroll_employee_code: string | null;
      } | null,
    );

    if (!resolved.ok) {
      return json(req, {
        ...buildReportAttendanceToday({
          employee: {
            code: null,
            name: (staffResult.data as { full_name: string | null } | null)?.full_name ?? null,
            mapped: false,
            report_staff_id: reportSession.session.staff_id,
          },
          gateEnabled: false,
          site: null,
          workDate: today,
          events: [],
          salary: null,
        }),
        success: true,
        reason_code: resolved.reasonCode,
        message: resolved.message,
      });
    }

    const employee: ReportAttendanceEmployee = resolved.employee;
    const employeeCode = employee.code as string;

    const [gateResult, events, overrideResult, periodsResult, consentConfigResult, consentResult] =
      await Promise.all([
        supabase
          .from("payroll_bn_attendance_gates")
          .select("enabled, geofence_location_id")
          .eq("employee_code", employeeCode)
          .maybeSingle(),
        loadMonthAttendanceEvents(supabase, employeeCode, monthStart, today),
        supabase
          .from("payroll_bn_attendance_day_overrides")
          .select("work_date")
          .eq("employee_code", employeeCode)
          .gte("work_date", monthStart)
          .lte("work_date", today),
        supabase
          .from("payroll_bn_periods")
          .select(
            "id, period_code, period_name, date_from, date_to, default_standard_days, standard_days_by_group, holidays, rules_config, status",
          )
          .lte("date_from", today)
          .gte("date_to", today)
          .order("date_from", { ascending: false }),
        supabase
          .from("payroll_bn_attendance_consent_config")
          .select("current_version")
          .eq("id", true)
          .maybeSingle(),
        supabase
          .from("payroll_bn_attendance_consents")
          .select("consent_version, accepted_at, withdrawn_at")
          .eq("employee_code", employeeCode)
          .order("accepted_at", { ascending: false })
          .order("id", { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);

    if (gateResult.error) throw gateResult.error;
    if (overrideResult.error) throw overrideResult.error;
    if (periodsResult.error) throw periodsResult.error;
    if (consentConfigResult.error) throw consentConfigResult.error;
    if (consentResult.error) throw consentResult.error;

    const requiredConsentVersion =
      typeof consentConfigResult.data?.current_version === "string" &&
        consentConfigResult.data.current_version.trim() !== ""
        ? consentConfigResult.data.current_version
        : PAYROLL_ATTENDANCE_CONSENT_VERSION;
    const consentRow = consentResult.data
      ? {
        consentVersion: String(consentResult.data.consent_version ?? ""),
        acceptedAt: typeof consentResult.data.accepted_at === "string"
          ? consentResult.data.accepted_at
          : null,
        withdrawnAt: typeof consentResult.data.withdrawn_at === "string"
          ? consentResult.data.withdrawn_at
          : null,
      }
      : null;
    const consent: AttendanceConsentState = attendanceConsentState(
      requiredConsentVersion,
      consentRow,
    );

    const gate = gateResult.data as {
      enabled: boolean | null;
      geofence_location_id: string | null;
    } | null;
    const gateEnabled = gate?.enabled === true;

    const siteResult = gate?.geofence_location_id
      ? await supabase
        .from("attendance_geofence_locations")
        .select("name, latitude, longitude, accepted_radius_m, active")
        .eq("id", gate.geofence_location_id)
        .maybeSingle()
      : { data: null, error: null };
    if (siteResult.error) throw siteResult.error;

    const site = siteResult.data as {
      name: string | null;
      latitude: number | string | null;
      longitude: number | string | null;
      accepted_radius_m: number | null;
      active: boolean | null;
    } | null;

    const containing = asRows<PayrollBnPeriodRow>(periodsResult.data);
    const periodRow = containing.find(isOpenPeriod) ?? containing[0] ?? null;

    let salary: ReportSalarySummary | null = null;
    if (periodRow) {
      try {
        const loaded = await loadSalaryForDay(supabase, employeeCode, periodRow, today);
        salary = loaded?.summary ?? null;
      } catch {
        // Salary is secondary here; a payroll-source outage must not hide
        // whether today's check-in/out succeeded.
        console.error("[report-attendance-today] salary-to-date unavailable");
        salary = null;
      }
    }

    const payload = buildReportAttendanceToday({
      employee,
      gateEnabled,
      site: site
        ? {
          name: site.name,
          latitude: optionalNumber(site.latitude),
          longitude: optionalNumber(site.longitude),
          radius_m: optionalNumber(site.accepted_radius_m),
          active: site.active,
        }
        : null,
      workDate: today,
      events,
      overrideDates: asRows<{ work_date: string }>(overrideResult.data).map((row) => row.work_date),
      salary,
      consent: {
        required_version: consent.requiredVersion,
        accepted: consent.accepted,
        accepted_at: consent.acceptedAt,
        withdrawn_at: consent.withdrawnAt,
      },
    });

    return json(req, { success: true, ...payload });
  } catch (failure) {
    console.error("[report-attendance-today] Unexpected error", failure);
    return error(
      req,
      "Không thể tải tình trạng chấm công. Vui lòng thử lại sau.",
      500,
      "report_attendance_today_failed",
    );
  }
});
