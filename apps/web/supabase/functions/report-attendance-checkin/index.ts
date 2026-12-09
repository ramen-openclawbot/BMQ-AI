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
  attendanceMessage,
  PAYROLL_ATTENDANCE_CONSENT_VERSION,
  validateSelfieUpload,
  vietnamWorkDate,
  type AttendanceConsentState,
} from "../_shared/payroll-attendance.ts";
import {
  reportAttendanceMessage,
  resolveReportAttendanceEmployee,
} from "../_shared/report-attendance.ts";

// POST multipart/form-data = attendance check-in/out (selfie + GPS).
// POST application/json {action: accept_consent|withdraw_consent} reuses the
// payslip consent RPCs with the report session's mapped employee code.
//
// Only the baocao report portal may call this function. Other origins get the
// same portal origin back so a browser never receives a wildcard.
const PORTAL_ORIGIN = "https://baocao.banhmique.vn";
const SELFIE_BUCKET = "payroll-attendance-selfies";

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  return {
    "Access-Control-Allow-Origin": origin === PORTAL_ORIGIN ? origin : PORTAL_ORIGIN,
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type, x-report-session, x-payslip-device",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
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

function textField(form: FormData, name: string): string | null {
  const value = form.get(name);
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function numericField(form: FormData, name: string): number | null {
  const value = textField(form, name);
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function extractFormDeviceId(form: FormData, req: Request): string | null {
  const raw = textField(form, "device_id") ?? req.headers.get("x-payslip-device");
  return normalizePayslipDeviceId(raw);
}

function extractJsonDeviceId(body: Record<string, unknown>, req: Request): string | null {
  return normalizePayslipDeviceId(body.device_id ?? req.headers.get("x-payslip-device"));
}

function userAgentFamily(userAgent: string | null): string | null {
  const ua = String(userAgent || "");
  if (!ua) return null;
  if (/Android/i.test(ua)) return "android";
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  if (/Windows/i.test(ua)) return "windows";
  if (/Macintosh|Mac OS X/i.test(ua)) return "macos";
  return "other";
}

function safeEmployeeSegment(employeeCode: string): string {
  return employeeCode.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "employee";
}

function publicConsent(consent: AttendanceConsentState) {
  return {
    required_version: consent.requiredVersion,
    accepted: consent.accepted,
    accepted_at: consent.acceptedAt,
    withdrawn_at: consent.withdrawnAt,
  };
}

async function loadConsent(
  supabase: ReturnType<typeof createServiceClient>,
  employeeCode: string,
): Promise<AttendanceConsentState> {
  const [configResult, consentResult] = await Promise.all([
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
  if (configResult.error) throw configResult.error;
  if (consentResult.error) throw consentResult.error;

  const requiredVersion = typeof configResult.data?.current_version === "string" &&
      configResult.data.current_version.trim() !== ""
    ? configResult.data.current_version
    : PAYROLL_ATTENDANCE_CONSENT_VERSION;
  const row = consentResult.data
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
  return attendanceConsentState(requiredVersion, row);
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders(req) });
  }

  if (req.method !== "POST") {
    return error(req, "Method not allowed", 405, "method_not_allowed");
  }

  let supabase: ReturnType<typeof createServiceClient> | null = null;
  let uploadedSelfiePath: string | null = null;
  let persistedEvent = false;

  const cleanupUploadedSelfie = async () => {
    if (!uploadedSelfiePath || !supabase) return;
    const path = uploadedSelfiePath;
    uploadedSelfiePath = null;
    try {
      const cleanup = await supabase.storage.from(SELFIE_BUCKET).remove([path]);
      if (cleanup.error) {
        console.error("[report-attendance-checkin] selfie cleanup failed");
      }
    } catch {
      console.error("[report-attendance-checkin] selfie cleanup failed");
    }
  };

  try {
    const contentType = req.headers.get("content-type") || "";
    const isJson = contentType.toLowerCase().includes("application/json");
    let jsonBody: Record<string, unknown> | null = null;
    let form: FormData | null = null;

    if (isJson) {
      try {
        jsonBody = (await req.json()) as Record<string, unknown>;
      } catch {
        return error(req, "Dữ liệu thoả thuận không hợp lệ.", 400, "invalid_json");
      }
    } else {
      try {
        form = await req.formData();
      } catch {
        return error(req, "Dữ liệu chấm công không hợp lệ.", 400, "invalid_form");
      }
    }

    const action = isJson && typeof jsonBody?.action === "string"
      ? jsonBody.action.trim().toLowerCase()
      : "";
    const consentAction = action === "accept_consent" || action === "accept" ||
      action === "withdraw_consent" || action === "withdraw";
    if (isJson && !consentAction) {
      return error(req, "Thao tác không hợp lệ.", 400, "invalid_action");
    }

    const token = isJson
      ? extractReportSessionToken(jsonBody ?? {}, req)
      : extractReportSessionToken({}, req) ??
        (textField(form as FormData, "report_token")?.startsWith("krp_")
          ? textField(form as FormData, "report_token")
          : null);
    const deviceId = isJson
      ? extractJsonDeviceId(jsonBody ?? {}, req)
      : extractFormDeviceId(form as FormData, req);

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

    let kind: "in" | "out" | null = null;
    let selfie: File | null = null;
    if (!consentAction) {
      kind = textField(form as FormData, "kind") as "in" | "out" | null;
      if (kind !== "in" && kind !== "out") {
        return error(req, "Loại chấm công không hợp lệ.", 400, "invalid_event_kind");
      }

      const selfieEntry = (form as FormData).get("selfie");
      selfie = selfieEntry && typeof selfieEntry === "object" && "size" in selfieEntry
        ? (selfieEntry as File)
        : null;
      const selfieCheck = validateSelfieUpload(selfie?.type ?? null, selfie?.size ?? 0);
      if (!selfie || !selfieCheck.ok) {
        return error(
          req,
          selfieCheck.ok ? "Vui lòng chụp ảnh selfie." : selfieCheck.message,
          400,
          selfieCheck.ok ? "selfie_required" : selfieCheck.reasonCode,
        );
      }
    }

    supabase = createServiceClient();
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

    // The employee code comes only from the server-side mapping; a client never
    // supplies it.
    const staffResult = await supabase
      .from("kiosk_report_staff")
      .select("id, full_name, active, location_id, payroll_employee_code")
      .eq("id", reportSession.session.staff_id)
      .maybeSingle();
    if (staffResult.error) throw staffResult.error;
    // resolveReportSession already rejects a moved staff member; keep the
    // explicit location check so a future refactor cannot silently rely on the
    // RPC's generic session_invalid response.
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
      const status = resolved.reasonCode === "employee_not_mapped" ? 409 : 403;
      return error(req, resolved.message, status, resolved.reasonCode);
    }
    const employeeCode = resolved.employee.code as string;

    if (consentAction) {
      // Consent never binds a device, but a session already bound to another
      // device must not accept/withdraw consent with a mismatched hash.
      const consentSessionDevice = await supabase
        .from("kiosk_report_sessions")
        .select("device_hash")
        .eq("id", reportSession.session.id)
        .maybeSingle();
      if (consentSessionDevice.error) throw consentSessionDevice.error;
      const boundConsentDevice = typeof consentSessionDevice.data?.device_hash === "string"
        ? consentSessionDevice.data.device_hash
        : null;
      if (boundConsentDevice && boundConsentDevice !== deviceHash) {
        return error(
          req,
          "Phiên báo cáo không khớp thiết bị. Vui lòng đăng nhập lại.",
          401,
          "device_mismatch",
        );
      }

      if (action === "accept_consent" || action === "accept") {
        const version = typeof jsonBody?.version === "string" ? jsonBody.version.trim() : "";
        if (version === "") {
          return error(
            req,
            "Phiên bản thoả thuận không hợp lệ.",
            400,
            "consent_version_required",
          );
        }

        const acceptResult = await supabase.rpc("accept_payroll_bn_attendance_consent", {
          p_employee_code: employeeCode,
          p_version: version,
          p_device_hash: deviceHash,
          // The consent table's session_id FK is payslip-only.
          p_session_id: null,
          p_user_agent_family: userAgentFamily(req.headers.get("user-agent")),
        });
        if (acceptResult.error) {
          const message = String(acceptResult.error.message ?? "");
          if (message.includes("consent_version_not_current")) {
            return error(
              req,
              "Phiên bản thoả thuận không còn hiệu lực. Vui lòng tải lại trang.",
              409,
              "consent_version_not_current",
            );
          }
          throw acceptResult.error;
        }
      } else {
        const withdrawResult = await supabase.rpc("withdraw_payroll_bn_attendance_consent", {
          p_employee_code: employeeCode,
        });
        if (withdrawResult.error) throw withdrawResult.error;
      }

      const consent = await loadConsent(supabase, employeeCode);
      return json(req, { success: true, consent: publicConsent(consent) });
    }

    // Consent actions never reach this point. The RPC binds the device only
    // for an accepted check-in, so a rejected consent/gate/site attempt does
    // not lock the report session to the device.

    const workDate = vietnamWorkDate(new Date());
    const extension = selfie!.type === "image/webp" ? "webp" : "jpg";
    const selfiePath = `${safeEmployeeSegment(employeeCode)}/${workDate}/${crypto.randomUUID()}.${extension}`;

    const uploadResult = await supabase.storage
      .from(SELFIE_BUCKET)
      .upload(selfiePath, selfie!, {
        contentType: selfie!.type,
        cacheControl: "3600",
        upsert: false,
      });
    if (uploadResult.error) throw uploadResult.error;
    uploadedSelfiePath = selfiePath;

    const capturedAtRaw = textField(form as FormData, "captured_at");
    const capturedAtDate = capturedAtRaw ? new Date(capturedAtRaw) : null;
    const capturedAt = capturedAtDate && Number.isFinite(capturedAtDate.getTime())
      ? capturedAtDate.toISOString()
      : null;

    const rpcResult = await supabase.rpc("record_kiosk_report_attendance_event", {
      p_employee_code: employeeCode,
      p_event_kind: kind,
      p_device_hash: deviceHash,
      p_report_session_id: reportSession.session.id,
      p_latitude: numericField(form as FormData, "lat"),
      p_longitude: numericField(form as FormData, "lng"),
      p_accuracy_m: numericField(form as FormData, "accuracy"),
      p_device_captured_at: capturedAt,
      p_selfie_path: selfiePath,
      p_user_agent_family: userAgentFamily(req.headers.get("user-agent")),
    });
    if (rpcResult.error) throw rpcResult.error;

    const result = (rpcResult.data || {}) as Record<string, unknown>;
    const eventId = typeof result.event_id === "string" ? result.event_id : null;
    persistedEvent = eventId !== null;
    if (!persistedEvent) {
      // The RPC's unique_violation branch (concurrent duplicate punch) returns
      // no event row, so the just-uploaded selfie has no retention anchor.
      await cleanupUploadedSelfie();
    }
    const decision = result.decision === "accepted" ? "accepted" : "rejected";
    const reasonCode = typeof result.reason_code === "string" ? result.reason_code : null;

    // A stale report session must force a fresh login, not a generic 200
    // rejection that leaves the client on the old token.
    if (reasonCode === "session_invalid") {
      return error(
        req,
        "Phiên báo cáo đã hết hạn. Vui lòng đăng nhập lại.",
        401,
        "report_session_invalid",
      );
    }
    if (reasonCode === "device_mismatch") {
      return error(
        req,
        "Phiên báo cáo không khớp thiết bị. Vui lòng đăng nhập lại.",
        401,
        "device_mismatch",
      );
    }

    return json(req, {
      success: true,
      decision,
      reason_code: reasonCode,
      message: decision === "accepted"
        ? attendanceMessage(null)
        : reportAttendanceMessage(reasonCode),
      suspected_proxy: result.suspected_proxy === true,
      work_date: typeof result.work_date === "string" ? result.work_date : workDate,
      distance_m: result.distance_m === null || result.distance_m === undefined
        ? null
        : Number(result.distance_m),
      event_id: typeof result.event_id === "string" ? result.event_id : null,
    });
  } catch (failure) {
    // A selfie without a ledger row would never be reached by event-based
    // retention cleanup.
    if (!persistedEvent) await cleanupUploadedSelfie();
    console.error("[report-attendance-checkin] Unexpected error", failure);
    return error(
      req,
      "Không thể chấm công. Vui lòng thử lại sau.",
      500,
      "report_attendance_checkin_failed",
    );
  }
});
