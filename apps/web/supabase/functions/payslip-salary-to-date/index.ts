import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createServiceClient, hashReportSessionToken } from "../_shared/report.ts";
import {
  hashPayslipDeviceId,
  normalizePayslipDeviceId,
  PAYSLIP_SESSION_TOKEN_PREFIX,
} from "../_shared/payslip-portal.ts";
import { vietnamWorkDate } from "../_shared/payroll-attendance.ts";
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

// Mirrors payslip-delivery-today / payslip-delivery-complete: the production
// portal origin only. Preview/local origins are deliberately not echoed; add
// them here if the portal is ever tested from one.
const PORTAL_ORIGIN = "https://luong.banhmique.vn";

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  return {
    "Access-Control-Allow-Origin": origin === PORTAL_ORIGIN ? origin : PORTAL_ORIGIN,
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type, x-payslip-session, x-payslip-device",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Max-Age": "86400",
  };
}

function json(req: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), "Content-Type": "application/json" },
  });
}

function error(req: Request, message: string, status: number, code: string): Response {
  return json(req, { success: false, error: message, code }, status);
}

function extractSessionToken(req: Request): string | null {
  const raw = req.headers.get("x-payslip-session");
  const token = typeof raw === "string" ? raw.trim() : "";
  return token.startsWith(PAYSLIP_SESSION_TOKEN_PREFIX) ? token : null;
}

function extractDeviceId(req: Request): string | null {
  return normalizePayslipDeviceId(req.headers.get("x-payslip-device"));
}

interface SessionRow {
  id: string;
  employee_code: string;
  device_hash: string | null;
}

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

type ServiceClient = ReturnType<typeof createServiceClient>;

function asRows<T>(data: unknown): T[] {
  return Array.isArray(data) ? (data as T[]) : [];
}

function finiteNumber(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function optionalNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Secondary sources must not turn a good salary into a 500. Log the source and
 * fall back to an empty/neutral value; core payroll reads stay strict.
 */
async function optionalLoad<T>(
  label: string,
  load: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await load();
  } catch {
    console.error(`[payslip-salary-to-date] ${label} unavailable`);
    return fallback;
  }
}

/**
 * Same aggregation as public.delivery_units_by_day, scoped to one employee.
 *
 * Reading the table directly avoids PostgREST's max-rows cap silently cutting
 * a multi-driver RPC response (the filter would then see zero units for the
 * employees after the cap). Pages request an exact count, so the loop keeps
 * going even when the server cap is lower than the page size.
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
      // employee_code is the primary key today, but a deterministic pick keeps
      // a future data anomaly from turning the whole request into a 500.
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
      // delivery_date alone is not unique; id is the stable tiebreaker so a
      // tied page boundary can never skip or duplicate a task.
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

/**
 * Accepted GPS/app events of this employee up to today. Pages use an exact
 * count and a unique tiebreaker so a busy day cannot be truncated by the
 * PostgREST max-rows setting.
 */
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
 * Published registered shift starts per work date, the same join the GPS
 * preview SQL uses (`state = 'registered'`, published week, shift start_time).
 */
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

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders(req) });
  }
  if (req.method !== "GET") {
    return error(req, "Method not allowed", 405, "method_not_allowed");
  }

  try {
    const token = extractSessionToken(req);
    const deviceId = extractDeviceId(req);
    if (!token) {
      return error(
        req,
        "Phiên đăng nhập không hợp lệ. Vui lòng đăng nhập lại.",
        401,
        "session_required",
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
    const tokenHash = await hashReportSessionToken(token);
    const deviceHash = await hashPayslipDeviceId(deviceId);
    const now = new Date().toISOString();

    const sessionResult = await supabase
      .from("payroll_bn_payslip_sessions")
      .select("id, employee_code, device_hash")
      .eq("token_hash", tokenHash)
      .is("revoked_at", null)
      .gt("expires_at", now)
      .maybeSingle();
    if (sessionResult.error) throw sessionResult.error;

    const session = sessionResult.data as SessionRow | null;
    if (!session) {
      return error(
        req,
        "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.",
        401,
        "session_invalid",
      );
    }
    if (!session.device_hash) {
      return error(
        req,
        "Phiên này chưa gắn thiết bị. Vui lòng đăng nhập lại.",
        401,
        "device_not_bound",
      );
    }
    if (!deviceHash || session.device_hash !== deviceHash) {
      return error(
        req,
        "Phiên đăng nhập không khớp thiết bị. Vui lòng đăng nhập lại.",
        401,
        "device_mismatch",
      );
    }

    const today = vietnamWorkDate(new Date());
    const employeeCode = session.employee_code;

    const [contactResult, periodsResult] = await Promise.all([
      // Turning a phone off in the Nhân viên tab cuts access immediately.
      supabase
        .from("payroll_bn_employee_contacts")
        .select("employee_code")
        .eq("employee_code", employeeCode)
        .eq("active", true)
        .maybeSingle(),
      // A month normally has one period; prefer the open one when two overlap.
      supabase
        .from("payroll_bn_periods")
        .select(
          "id, period_code, period_name, date_from, date_to, default_standard_days, standard_days_by_group, holidays, rules_config, status",
        )
        .lte("date_from", today)
        .gte("date_to", today)
        .order("date_from", { ascending: false }),
    ]);

    if (contactResult.error) throw contactResult.error;
    if (!contactResult.data) {
      const revokeResult = await supabase
        .from("payroll_bn_payslip_sessions")
        .update({ revoked_at: now })
        .eq("id", session.id);
      if (revokeResult.error) {
        console.error("[payslip-salary-to-date] revoke session failed");
      }
      return error(
        req,
        "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.",
        401,
        "session_invalid",
      );
    }
    if (periodsResult.error) throw periodsResult.error;

    const containing = asRows<PayrollBnPeriodRow>(periodsResult.data);
    const periodRow = containing.find(isOpenPeriod) ?? containing[0];
    if (!periodRow) {
      return error(req, "Chưa mở kỳ lương tháng này.", 404, "period_not_found");
    }
    const periodId = periodRow.id;

    const [
      employeeResult,
      attendanceResult,
      adjustmentsResult,
      deliveryUnitsByDay,
      deliveryExtrasResult,
      missionBonusRows,
      gpsEvents,
      gpsScheduledShifts,
      lateGraceMinutes,
    ] = await Promise.all([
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
        // Oldest first: the engine lets the latest adjustment of a field win.
        .order("created_at", { ascending: true }),
      // Only this employee's completed tasks are read, so PostgREST's max-rows
      // cap can never hide a later driver's units.
      loadDeliveryUnitsByDay(supabase, employeeCode, periodRow.date_from, today),
      supabase
        .from("payroll_bn_delivery_extras")
        .select("employee_code, amount, work_date")
        .eq("period_id", periodId)
        .eq("employee_code", employeeCode)
        // Extras dated after today are not earned yet; undated rows count.
        .or(`work_date.is.null,work_date.lte.${today}`),
      // Period-scoped confirmed rewards; optional so a mission outage cannot
      // hide the core salary. The amount is exposed separately in breakdown.
      optionalLoad(
        "mission bonus",
        () => loadMissionBonusRows(supabase, periodId),
        [] as MissionBonusRow[],
      ),
      // App/GPS attendance for days the accountant has not imported yet.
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

    // Imported rows win for a date they cover; GPS only fills the remaining
    // days, so one work date never feeds the engine twice.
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

    // last_seen_at is bookkeeping only: a transient write failure must not hide
    // a correctly computed salary.
    const lastSeenResult = await supabase
      .from("payroll_bn_payslip_sessions")
      .update({ last_seen_at: now })
      .eq("id", session.id);
    if (lastSeenResult.error) {
      console.error("[payslip-salary-to-date] last_seen update failed");
    }

    return json(req, {
      success: true,
      period: result.period,
      as_of: result.as_of,
      employee: result.employee,
      kind: result.kind,
      amount_vnd: result.amount_vnd,
      breakdown: result.breakdown,
      // A locked/closed fallback is a final period, not an in-progress month.
      provisional: isOpenPeriod(periodRow),
      ...(result.reason ? { reason: result.reason } : {}),
    });
  } catch (failure) {
    // Never log the payload or any amount; only the failure class.
    console.error(
      "[payslip-salary-to-date] request failed",
      failure instanceof Error ? failure.name : "unknown",
    );
    return error(
      req,
      "Không tải được lương tạm tính. Vui lòng thử lại sau.",
      500,
      "payslip_salary_to_date_failed",
    );
  }
});
