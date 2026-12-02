import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { corsPreflightResponse } from "../_shared/cors.ts";
import {
  createServiceClient,
  errorResponse,
  hashReportSessionToken,
  jsonResponse,
  readJsonBody,
} from "../_shared/report.ts";
import {
  hashPayslipDeviceId,
  normalizePayslipDeviceId,
  PAYSLIP_SESSION_TOKEN_PREFIX,
} from "../_shared/payslip-portal.ts";
import {
  mapShiftManagerError,
  mapShiftRequestError,
  validateDayOffInput,
  validateManagerBoardInput,
  validateManagerDecideDayOffInput,
  validateManagerDecideRequestInput,
  validateManagerPublishInput,
  validateManagerSetEntryInput,
  validateShiftRequestInput,
} from "../_shared/payroll-shifts.ts";

// Employee-facing weekly shift registration endpoint.
//
// Authentication is identical to payslip-mission: a live psp_ session bound to
// the x-payslip-device hash. Only the session employee_code is ever used, so a
// caller can never read or submit another employee's schedule. Shift types,
// needed headcount, opening day, deadline and limits all come from SQL data.

interface SessionRow {
  id: string;
  employee_code: string;
  device_hash: string | null;
}

interface ShiftError {
  status: number;
  code: string;
  message: string;
}

const GENERIC_SHIFT_ERROR = "Không thể tải hoặc đăng ký ca. Vui lòng thử lại.";

function extractSessionToken(body: Record<string, unknown>, req: Request): string | null {
  const raw = body.session_token || body.payslip_token || req.headers.get("x-payslip-session");
  const token = typeof raw === "string" ? raw.trim() : "";
  return token.startsWith(PAYSLIP_SESSION_TOKEN_PREFIX) ? token : null;
}

function extractDeviceId(body: Record<string, unknown>, req: Request): string | null {
  const raw = body.device_id ?? req.headers.get("x-payslip-device");
  return normalizePayslipDeviceId(raw);
}

function isYmd(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

function isUuid(value: unknown): value is string {
  return typeof value === "string"
    && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(value.trim());
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Map the SQL error codes/messages to employee-facing Vietnamese text. */
function mapShiftError(raw: unknown): ShiftError {
  const message = typeof raw === "string"
    ? raw
    : raw && typeof raw === "object" && typeof (raw as { message?: unknown }).message === "string"
      ? String((raw as { message: string }).message)
      : "";
  const lowered = message.toLowerCase();

  if (lowered.includes("shift_registration_closed")) {
    return {
      status: 409,
      code: "shift_registration_closed",
      message: "Đã hết hạn đăng ký ca tuần này. Vui lòng liên hệ quản lý.",
    };
  }
  if (lowered.includes("shift_not_eligible")) {
    return {
      status: 403,
      code: "shift_not_eligible",
      message: "Bạn không thuộc nhóm nhân viên được đăng ký ca.",
    };
  }
  if (lowered.includes("shift_day_off_required")) {
    return {
      status: 400,
      code: "shift_day_off_required",
      message: "Cần đăng ký tối thiểu số ngày nghỉ trong tuần.",
    };
  }
  if (lowered.includes("shift_invalid_shift")) {
    return {
      status: 400,
      code: "shift_invalid_shift",
      message: "Ca làm không hợp lệ hoặc đã ngừng sử dụng.",
    };
  }
  if (lowered.includes("shift_incomplete_week")) {
    return {
      status: 400,
      code: "shift_incomplete_week",
      message: "Vui lòng chọn đủ mỗi ngày một ca hoặc một ngày nghỉ cho cả tuần.",
    };
  }
  return { status: 500, code: "payslip_shift_failed", message: GENERIC_SHIFT_ERROR };
}

async function authenticate(
  req: Request,
  body: Record<string, unknown>,
): Promise<
  | { ok: true; supabase: ReturnType<typeof createServiceClient>; session: SessionRow }
  | { ok: false; response: Response }
> {
  const token = extractSessionToken(body, req);
  const deviceId = extractDeviceId(body, req);
  if (!token) {
    return {
      ok: false,
      response: errorResponse(req, "Phiên đăng nhập không hợp lệ. Vui lòng đăng nhập lại.", 401, "session_required"),
    };
  }
  if (!deviceId) {
    return {
      ok: false,
      response: errorResponse(req, "Thiết bị chưa được xác thực. Vui lòng đăng nhập lại.", 401, "device_required"),
    };
  }

  const supabase = createServiceClient();
  const tokenHash = await hashReportSessionToken(token);
  const deviceHash = await hashPayslipDeviceId(deviceId);
  const now = new Date().toISOString();

  const sessionResult = await supabase
    .from("payroll_bn_payslip_sessions")
    .select("id, employee_code, device_hash, expires_at")
    .eq("token_hash", tokenHash)
    .is("revoked_at", null)
    .gt("expires_at", now)
    .maybeSingle();
  if (sessionResult.error) throw sessionResult.error;

  const session = sessionResult.data as SessionRow | null;
  if (!session) {
    return {
      ok: false,
      response: errorResponse(req, "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.", 401, "session_invalid"),
    };
  }
  if (!session.device_hash) {
    return {
      ok: false,
      response: errorResponse(req, "Phiên này chưa gắn thiết bị. Vui lòng đăng nhập lại.", 401, "device_not_bound"),
    };
  }
  if (!deviceHash || session.device_hash !== deviceHash) {
    return {
      ok: false,
      response: errorResponse(req, "Phiên đăng nhập không khớp thiết bị. Vui lòng đăng nhập lại.", 401, "device_mismatch"),
    };
  }

  // Turning a phone off in the Nhân viên tab cuts access immediately.
  const contactResult = await supabase
    .from("payroll_bn_employee_contacts")
    .select("employee_code")
    .eq("employee_code", session.employee_code)
    .eq("active", true)
    .maybeSingle();
  if (contactResult.error) throw contactResult.error;
  if (!contactResult.data) {
    await supabase
      .from("payroll_bn_payslip_sessions")
      .update({ revoked_at: now })
      .eq("id", session.id);
    return {
      ok: false,
      response: errorResponse(req, "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.", 401, "session_invalid"),
    };
  }

  await supabase
    .from("payroll_bn_payslip_sessions")
    .update({ last_seen_at: now })
    .eq("id", session.id);

  return { ok: true, supabase, session };
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return corsPreflightResponse(req);
  }

  if (req.method !== "POST") {
    return errorResponse(req, "Method not allowed", 405, "method_not_allowed");
  }

  try {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody<Record<string, unknown>>(req);
    } catch {
      return errorResponse(req, "Dữ liệu đăng ký ca không hợp lệ.", 400, "invalid_json");
    }

    const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
    if (
      action !== "get"
      && action !== "submit"
      && action !== "request"
      && action !== "cancel_request"
      && action !== "choose_day_off"
      && action !== "manager_board"
      && action !== "manager_set_entry"
      && action !== "manager_copy_week"
      && action !== "manager_publish"
      && action !== "manager_decide_request"
      && action !== "manager_decide_day_off"
    ) {
      return errorResponse(req, "Thao tác đăng ký ca không hợp lệ.", 400, "invalid_action");
    }

    const weekStart = typeof body.week_start === "string" ? body.week_start.trim() : "";
    if (weekStart !== "" && !isYmd(weekStart)) {
      return errorResponse(req, "Tuần đăng ký không hợp lệ.", 400, "invalid_week_start");
    }

    const authenticated = await authenticate(req, body);
    if (!authenticated.ok) return authenticated.response;
    const { supabase, session } = authenticated;

    if (action === "get") {
      const { data, error } = await supabase.rpc("get_payroll_bn_shift_week", {
        p_employee_code: session.employee_code,
        p_week_start: weekStart === "" ? null : weekStart,
      });
      if (error) {
        const mapped = mapShiftError(error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }
      return jsonResponse(req, { success: true, week: data ?? null });
    }

    if (action === "request") {
      const validation = validateShiftRequestInput({
        work_date: body.work_date,
        kind: body.kind,
        to_shift_code: body.to_shift_code,
        reason: body.reason,
      });
      if (!validation.ok) {
        const mapped = mapShiftRequestError(validation.error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }

      const { data, error } = await supabase.rpc("submit_payroll_bn_shift_request", {
        p_employee_code: session.employee_code,
        p_work_date: validation.workDate,
        p_kind: validation.kind,
        p_to_shift_code: validation.toShiftCode,
        p_reason: validation.reason,
      });
      if (error) {
        const mapped = mapShiftRequestError(error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }
      const result = asObject(data);
      return jsonResponse(req, {
        success: true,
        request: result.request ?? null,
        coverage: result.coverage ?? null,
      });
    }

    if (action === "cancel_request") {
      const requestId = typeof body.request_id === "string" ? body.request_id.trim() : "";
      if (!isUuid(requestId)) {
        const mapped = mapShiftRequestError("shift_request_not_found");
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }

      const { data, error } = await supabase.rpc("cancel_payroll_bn_shift_request", {
        p_employee_code: session.employee_code,
        p_request_id: requestId,
      });
      if (error) {
        const mapped = mapShiftRequestError(error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }
      const result = asObject(data);
      return jsonResponse(req, { success: true, request: result.request ?? null });
    }

    if (action === "choose_day_off") {
      const validation = validateDayOffInput({ iso_dow: body.iso_dow });
      if (!validation.ok) {
        const mapped = mapShiftManagerError(validation.error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }

      const { data, error } = await supabase.rpc("submit_payroll_bn_day_off", {
        p_employee_code: session.employee_code,
        p_iso_dow: validation.isoDow,
      });
      if (error) {
        const mapped = mapShiftManagerError(error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }
      const result = asObject(data);
      return jsonResponse(req, { success: true, day_off: result.day_off ?? null });
    }

    if (action === "manager_board") {
      const validation = validateManagerBoardInput({
        week_start: body.week_start,
        group: body.group,
      });
      if (!validation.ok) {
        const mapped = mapShiftManagerError(validation.error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }

      const { data, error } = await supabase.rpc("get_payroll_bn_shift_manager_board", {
        p_manager_code: session.employee_code,
        p_week_start: validation.weekStart,
        p_group: validation.group,
      });
      if (error) {
        const mapped = mapShiftManagerError(error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }
      return jsonResponse(req, { success: true, board: data ?? null });
    }

    if (action === "manager_set_entry") {
      const validation = validateManagerSetEntryInput({
        employee_code: body["employee_code"],
        work_date: body.work_date,
        shift_code: body.shift_code,
      });
      if (!validation.ok) {
        const mapped = mapShiftManagerError(validation.error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }

      const { data, error } = await supabase.rpc("manager_set_payroll_bn_shift_entry", {
        p_manager_code: session.employee_code,
        p_employee_code: validation.employeeCode,
        p_work_date: validation.workDate,
        p_shift_code: validation.shiftCode,
      });
      if (error) {
        const mapped = mapShiftManagerError(error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }
      const result = asObject(data);
      return jsonResponse(req, { success: true, entry: result.entry ?? null });
    }

    if (action === "manager_copy_week") {
      const validation = validateManagerBoardInput({
        week_start: body.week_start,
        group: body.group,
      });
      if (!validation.ok) {
        const mapped = mapShiftManagerError(validation.error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }

      const { data, error } = await supabase.rpc("manager_copy_payroll_bn_shift_week", {
        p_manager_code: session.employee_code,
        p_week_start: validation.weekStart,
        p_group: validation.group,
      });
      if (error) {
        const mapped = mapShiftManagerError(error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }
      return jsonResponse(req, { success: true, result: data ?? null });
    }

    if (action === "manager_publish") {
      const validation = validateManagerPublishInput({ week_start: body.week_start });
      if (!validation.ok) {
        const mapped = mapShiftManagerError(validation.error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }

      const { data, error } = await supabase.rpc("manager_publish_payroll_bn_shift_week", {
        p_manager_code: session.employee_code,
        p_week_start: validation.weekStart,
      });
      if (error) {
        const mapped = mapShiftManagerError(error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }
      const result = asObject(data);
      return jsonResponse(req, { success: true, week: result.week ?? null });
    }

    if (action === "manager_decide_request") {
      const validation = validateManagerDecideRequestInput({
        request_id: body.request_id,
        approve: body.approve,
        note: body.note,
      });
      if (!validation.ok) {
        const mapped = mapShiftManagerError(validation.error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }

      const { data, error } = await supabase.rpc("manager_decide_payroll_bn_shift_request", {
        p_manager_code: session.employee_code,
        p_request_id: validation.requestId,
        p_approve: validation.approve,
        p_note: validation.note,
      });
      if (error) {
        const mapped = mapShiftManagerError(error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }
      const result = asObject(data);
      return jsonResponse(req, {
        success: true,
        request: result.request ?? null,
        coverage: result.coverage ?? null,
        warnings: result.warnings ?? null,
      });
    }

    if (action === "manager_decide_day_off") {
      const validation = validateManagerDecideDayOffInput({
        employee_code: body["employee_code"],
        approve: body.approve,
        note: body.note,
      });
      if (!validation.ok) {
        const mapped = mapShiftManagerError(validation.error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }

      const { data, error } = await supabase.rpc("manager_decide_payroll_bn_day_off", {
        p_manager_code: session.employee_code,
        p_employee_code: validation.employeeCode,
        p_approve: validation.approve,
        p_note: validation.note,
      });
      if (error) {
        const mapped = mapShiftManagerError(error);
        return errorResponse(req, mapped.message, mapped.status, mapped.code);
      }
      const result = asObject(data);
      return jsonResponse(req, {
        success: true,
        day_off: result.day_off ?? null,
        cells_updated: result.cells_updated ?? 0,
        cells_created: result.cells_created ?? 0,
        cells_removed: result.cells_removed ?? 0,
        cells_skipped_pending: result.cells_skipped_pending ?? 0,
        cells_skipped_waitlist: result.cells_skipped_waitlist ?? 0,
      });
    }

    if (!Array.isArray(body.entries)) {
      return errorResponse(
        req,
        "Vui lòng chọn đủ mỗi ngày một ca hoặc một ngày nghỉ cho cả tuần.",
        400,
        "shift_incomplete_week",
      );
    }
    if (weekStart === "") {
      return errorResponse(req, "Tuần đăng ký không hợp lệ.", 400, "invalid_week_start");
    }

    const { data, error } = await supabase.rpc("submit_payroll_bn_shift_registration", {
      p_employee_code: session.employee_code,
      p_week_start: weekStart,
      p_entries: body.entries,
    });
    if (error) {
      const mapped = mapShiftError(error);
      return errorResponse(req, mapped.message, mapped.status, mapped.code);
    }

    return jsonResponse(req, { success: true, week: data ?? null });
  } catch (error) {
    console.error("[payslip-shifts] Unexpected error", error);
    return errorResponse(
      req,
      "Không thể tải hoặc đăng ký ca. Vui lòng thử lại sau.",
      500,
      "payslip_shift_failed",
    );
  }
});
