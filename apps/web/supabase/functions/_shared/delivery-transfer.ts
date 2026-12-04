// Pure helpers for the payslip delivery-transfer endpoint.
//
// No Deno-only imports and no DOM globals: the Deno test runs this file
// directly. The Edge Function still owns the session/device/role gate; this
// module only validates the POST body and maps SQL error codes to stable JSON.

export const DELIVERY_TRANSFER_NOTE_MAX_LENGTH = 300;

const TRANSFER_ACTIONS = ["request", "respond", "cancel"] as const;
export type DeliveryTransferAction = (typeof TRANSFER_ACTIONS)[number];

export interface DeliveryTransferRequestAction {
  action: "request";
  toEmployeeCode: string;
  deliveryDate: string;
  note: string | null;
}

export interface DeliveryTransferRespondAction {
  action: "respond";
  transferId: string;
  accept: boolean;
}

export interface DeliveryTransferCancelAction {
  action: "cancel";
  transferId: string;
}

export type DeliveryTransferActionInput =
  | DeliveryTransferRequestAction
  | DeliveryTransferRespondAction
  | DeliveryTransferCancelAction;

export type DeliveryTransferBodyResult =
  | { ok: true; value: DeliveryTransferActionInput }
  | { ok: false; code: string };

/**
 * Every error the endpoint can return, with the HTTP status the Edge Function
 * uses. Unknown codes fall back to 400; the generic failure is 500.
 */
export const DELIVERY_TRANSFER_ERROR_STATUS: Record<string, number> = {
  method_not_allowed: 405,
  invalid_body: 400,
  invalid_action: 400,
  invalid_to_employee_code: 400,
  invalid_delivery_date: 400,
  invalid_transfer_id: 400,
  invalid_accept: 400,
  invalid_note: 400,
  delivery_transfer_employee_required: 400,
  delivery_transfer_employee_invalid: 403,
  delivery_transfer_same_employee: 400,
  delivery_transfer_recipient_unavailable: 409,
  delivery_transfer_date_invalid: 400,
  delivery_transfer_note_too_long: 400,
  delivery_transfer_nothing_pending: 409,
  delivery_transfer_pending_exists: 409,
  delivery_transfer_not_found: 404,
  delivery_transfer_not_pending: 409,
  delivery_transfer_not_recipient: 403,
  delivery_transfer_not_requester: 403,
  delivery_transfer_expired: 410,
  delivery_transfer_accept_required: 400,
  delivery_transfer_failed: 500,
  session_required: 401,
  device_required: 401,
  session_invalid: 401,
  device_mismatch: 401,
  delivery_employee_required: 403,
};

const KNOWN_ERROR_CODES = Object.keys(DELIVERY_TRANSFER_ERROR_STATUS);

export function deliveryTransferErrorStatus(code: string): number {
  return DELIVERY_TRANSFER_ERROR_STATUS[code] ?? 400;
}

/** Stable error envelope: the browser maps `error` to Vietnamese text. */
export function deliveryTransferErrorBody(code: string): { success: false; error: string } {
  return { success: false, error: code };
}

function errorText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    if (typeof record.message === "string") return record.message;
    if (typeof record.error === "string") return record.error;
  }
  return "";
}

/**
 * Extract one of the stable SQL codes from an RPC error. PostgREST returns the
 * `RAISE EXCEPTION` text as the message; the known code is the stable contract.
 */
export function deliveryTransferErrorCode(raw: unknown): string {
  const text = errorText(raw);
  return KNOWN_ERROR_CODES.find((code) => text.includes(code)) ?? "delivery_transfer_failed";
}

function asObject(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** Strict YYYY-MM-DD; rejects 2026-02-30 and timezone-shifted values. */
export function isDeliveryTransferDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function parseRequest(body: Record<string, unknown>): DeliveryTransferBodyResult {
  const toEmployeeCode = trimmedString(body.to_employee_code);
  if (toEmployeeCode === "") return { ok: false, code: "invalid_to_employee_code" };

  const deliveryDate = trimmedString(body.delivery_date);
  if (!isDeliveryTransferDate(deliveryDate)) {
    return { ok: false, code: "invalid_delivery_date" };
  }

  let note: string | null = null;
  if (body.note !== undefined && body.note !== null) {
    if (typeof body.note !== "string") return { ok: false, code: "invalid_note" };
    const trimmed = body.note.trim();
    if (trimmed !== "") {
      if ([...trimmed].length > DELIVERY_TRANSFER_NOTE_MAX_LENGTH) {
        return { ok: false, code: "delivery_transfer_note_too_long" };
      }
      note = trimmed;
    }
  }

  return {
    ok: true,
    value: { action: "request", toEmployeeCode, deliveryDate, note },
  };
}

function parseRespond(body: Record<string, unknown>): DeliveryTransferBodyResult {
  const transferId = trimmedString(body.transfer_id);
  if (!isUuid(transferId)) return { ok: false, code: "invalid_transfer_id" };
  if (typeof body.accept !== "boolean") return { ok: false, code: "invalid_accept" };
  return {
    ok: true,
    value: { action: "respond", transferId, accept: body.accept },
  };
}

function parseCancel(body: Record<string, unknown>): DeliveryTransferBodyResult {
  const transferId = trimmedString(body.transfer_id);
  if (!isUuid(transferId)) return { ok: false, code: "invalid_transfer_id" };
  return { ok: true, value: { action: "cancel", transferId } };
}

/**
 * Validate a POST body. The caller's own employee code is deliberately absent:
 * the Edge Function always takes it from the verified payslip session.
 */
export function parseDeliveryTransferBody(raw: unknown): DeliveryTransferBodyResult {
  const body = asObject(raw);
  if (!body) return { ok: false, code: "invalid_body" };

  const action = trimmedString(body.action).toLowerCase();
  if (!(TRANSFER_ACTIONS as readonly string[]).includes(action)) {
    return { ok: false, code: "invalid_action" };
  }

  switch (action as DeliveryTransferAction) {
    case "request":
      return parseRequest(body);
    case "respond":
      return parseRespond(body);
    case "cancel":
      return parseCancel(body);
  }
  return { ok: false, code: "invalid_action" };
}
