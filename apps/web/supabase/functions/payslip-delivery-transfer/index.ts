import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  createServiceClient,
  hashReportSessionToken,
} from "../_shared/report.ts";
import {
  hashPayslipDeviceId,
  normalizePayslipDeviceId,
  PAYSLIP_SESSION_TOKEN_PREFIX,
} from "../_shared/payslip-portal.ts";
import {
  deliveryTransferErrorBody,
  deliveryTransferErrorCode,
  deliveryTransferErrorStatus,
  parseDeliveryTransferBody,
} from "../_shared/delivery-transfer.ts";

// Employee-facing handover (chuyển đơn giao hàng) endpoint.
//
// Authentication is identical to payslip-delivery-today: a live psp_ session
// bound to the x-payslip-device hash and an active employee contact. The
// employee code always comes from that session, never from the request body.
// All writes go through the service-role-only SQL RPCs.
//
// Deployment requirement: supabase/config.toml must declare
//   [functions.payslip-delivery-transfer]
//   verify_jwt = false
// like the other payslip endpoints, because the psp_ session is not a JWT.

const PORTAL_ORIGIN = "https://luong.banhmique.vn";

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  return {
    "Access-Control-Allow-Origin": origin === PORTAL_ORIGIN ? origin : PORTAL_ORIGIN,
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type, x-payslip-session, x-payslip-device",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
  };
}

function json(req: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), "Content-Type": "application/json" },
  });
}

function error(req: Request, code: string): Response {
  return json(req, deliveryTransferErrorBody(code), deliveryTransferErrorStatus(code));
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

interface SessionRow {
  id: string;
  employee_code: string;
  device_hash: string | null;
}

type AuthResult =
  | {
    ok: true;
    supabase: ReturnType<typeof createServiceClient>;
    employeeCode: string;
  }
  | { ok: false; response: Response };

async function authenticate(req: Request): Promise<AuthResult> {
  const rawToken = text(req.headers.get("x-payslip-session"));
  const token = rawToken && rawToken.startsWith(PAYSLIP_SESSION_TOKEN_PREFIX) ? rawToken : null;
  const deviceId = normalizePayslipDeviceId(text(req.headers.get("x-payslip-device")));
  if (!token) return { ok: false, response: error(req, "session_required") };
  if (!deviceId) return { ok: false, response: error(req, "device_required") };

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
  if (!session) return { ok: false, response: error(req, "session_invalid") };
  if (!session.device_hash || !deviceHash || session.device_hash !== deviceHash) {
    return { ok: false, response: error(req, "device_mismatch") };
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
    return { ok: false, response: error(req, "session_invalid") };
  }

  // Only a delivery employee may use the handover screen, even if the session
  // belongs to another active employee.
  const deliveryResult = await supabase.rpc("payroll_bn_is_delivery_employee", {
    p_employee_code: session.employee_code,
  });
  if (deliveryResult.error) throw deliveryResult.error;
  if (deliveryResult.data !== true) {
    return { ok: false, response: error(req, "delivery_employee_required") };
  }

  const lastSeenResult = await supabase
    .from("payroll_bn_payslip_sessions")
    .update({ last_seen_at: now })
    .eq("id", session.id);
  if (lastSeenResult.error) throw lastSeenResult.error;

  return { ok: true, supabase, employeeCode: session.employee_code };
}

function rpcError(req: Request, failure: unknown): Response {
  const code = deliveryTransferErrorCode(failure);
  if (code === "delivery_transfer_failed") {
    // Do not leak the database error to the browser, but keep a diagnostic
    // trace for deadlocks, missing functions, permission or constraint errors.
    console.error("[payslip-delivery-transfer] RPC error", failure);
  }
  return error(req, code);
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders(req) });
  }
  if (req.method !== "GET" && req.method !== "POST") {
    return error(req, "method_not_allowed");
  }

  try {
    const auth = await authenticate(req);
    if (!auth.ok) return auth.response;
    const { supabase, employeeCode } = auth;

    if (req.method === "GET") {
      const result = await supabase.rpc("list_my_delivery_transfers", {
        p_employee_code: employeeCode,
      });
      if (result.error) return rpcError(req, result.error);
      const data = (result.data ?? {}) as Record<string, unknown>;
      return json(req, {
        success: true,
        incoming: data.incoming ?? [],
        outgoing: data.outgoing ?? [],
        drivers: data.drivers ?? [],
      });
    }

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return error(req, "invalid_body");
    }

    const parsed = parseDeliveryTransferBody(rawBody);
    if (!parsed.ok) return error(req, parsed.code);

    if (parsed.value.action === "request") {
      const result = await supabase.rpc("request_delivery_transfer", {
        p_from: employeeCode,
        p_to: parsed.value.toEmployeeCode,
        p_date: parsed.value.deliveryDate,
        p_note: parsed.value.note,
      });
      if (result.error) return rpcError(req, result.error);
      return json(req, { success: true, ...(result.data as Record<string, unknown>) });
    }

    if (parsed.value.action === "respond") {
      const result = await supabase.rpc("respond_delivery_transfer", {
        p_transfer_id: parsed.value.transferId,
        p_employee_code: employeeCode,
        p_accept: parsed.value.accept,
      });
      if (result.error) return rpcError(req, result.error);
      return json(req, { success: true, ...(result.data as Record<string, unknown>) });
    }

    const result = await supabase.rpc("cancel_delivery_transfer", {
      p_transfer_id: parsed.value.transferId,
      p_employee_code: employeeCode,
    });
    if (result.error) return rpcError(req, result.error);
    return json(req, { success: true, ...(result.data as Record<string, unknown>) });
  } catch (failure) {
    console.error("[payslip-delivery-transfer] Unexpected error", failure);
    return error(req, "delivery_transfer_failed");
  }
});
