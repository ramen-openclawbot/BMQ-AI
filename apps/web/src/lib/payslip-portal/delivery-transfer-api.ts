// Browser-side delivery handover (chuyển đơn giao hàng) client for the
// luong.banhmique.vn portal.
//
// Talks only to payslip-delivery-transfer. The server owns every rule (today or
// tomorrow only, active recipient, pending-point collection, the actual task
// move); this module maps the transport payload to camelCase and keeps the
// psp_ session + device headers consistent with delivery-api.ts.

import { PayslipSessionExpiredError } from "./types.ts";
import type { PayslipStorage } from "./api.ts";
import { PAYSLIP_SESSION_STORAGE_KEY } from "./api.ts";
import { getOrCreateDeviceId } from "./device-id.ts";

export type DeliveryTransferStatus =
  | "pending"
  | "accepted"
  | "declined"
  | "cancelled"
  | "expired";

export interface DeliveryTransferTaskSummary {
  destinationName: string;
  quantity: number;
  units: number;
}

export interface DeliveryTransfer {
  id: string;
  deliveryDate: string;
  fromEmployeeCode: string;
  fromName: string;
  toEmployeeCode: string;
  toName: string;
  status: DeliveryTransferStatus;
  points: number;
  movedPoints: number;
  quantity: number;
  units: number;
  requestedAt: string | null;
  respondedAt: string | null;
  note: string | null;
  tasks: DeliveryTransferTaskSummary[];
}

export interface DeliveryTransferDriver {
  code: string;
  name: string;
  todayPendingPoints: number;
  tomorrowPendingPoints: number;
}

export interface DeliveryTransferBoard {
  incoming: DeliveryTransfer[];
  outgoing: DeliveryTransfer[];
  drivers: DeliveryTransferDriver[];
}

export interface RequestDeliveryTransferInput {
  toEmployeeCode: string;
  deliveryDate: string;
  note?: string;
}

export interface RequestDeliveryTransferResult {
  transfer: DeliveryTransfer;
  points: number;
  quantity: number;
  unitsMoved: number;
}

export interface RespondDeliveryTransferResult {
  transfer: DeliveryTransfer;
  movedPoints: number;
}

export interface PayrollDeliveryTransferSource {
  getTransfers(): Promise<DeliveryTransferBoard>;
  requestTransfer(input: RequestDeliveryTransferInput): Promise<RequestDeliveryTransferResult>;
  respondTransfer(transferId: string, accept: boolean): Promise<RespondDeliveryTransferResult>;
  cancelTransfer(transferId: string): Promise<DeliveryTransfer>;
}

export interface PayrollDeliveryTransferApiOptions {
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

const TRANSFER_ERRORS: Record<string, string> = {
  session_required: "Phiên đăng nhập không hợp lệ. Vui lòng đăng nhập lại.",
  device_required: "Thiết bị chưa được xác thực. Vui lòng đăng nhập lại.",
  session_invalid: "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.",
  device_mismatch: "Phiên đăng nhập không khớp thiết bị. Vui lòng đăng nhập lại.",
  delivery_employee_required: "Tài khoản này không thuộc bộ phận giao hàng.",
  delivery_transfer_employee_required: "Thiếu thông tin nhân viên giao hàng.",
  delivery_transfer_employee_invalid: "Chỉ chuyển được cho nhân viên giao hàng.",
  delivery_transfer_same_employee: "Không thể chuyển điểm cho chính mình.",
  delivery_transfer_recipient_unavailable: "Nhân viên này chưa bật nhận giao hàng.",
  delivery_transfer_date_invalid: "Chỉ chuyển được điểm của hôm nay hoặc ngày mai.",
  delivery_transfer_note_too_long: "Ghi chú tối đa 300 ký tự.",
  delivery_transfer_nothing_pending: "Không còn điểm nào chưa giao để chuyển.",
  delivery_transfer_pending_exists: "Đã có yêu cầu chuyển đang chờ cho ngày này.",
  delivery_transfer_not_found: "Không tìm thấy yêu cầu chuyển.",
  delivery_transfer_not_pending: "Yêu cầu này đã được xử lý.",
  delivery_transfer_not_recipient: "Bạn không phải người nhận yêu cầu này.",
  delivery_transfer_not_requester: "Chỉ người gửi mới huỷ được yêu cầu này.",
  delivery_transfer_expired: "Yêu cầu đã hết hạn.",
  delivery_transfer_accept_required: "Vui lòng chọn đồng ý hoặc không đồng ý.",
  delivery_transfer_failed: "Không xử lý được yêu cầu chuyển. Vui lòng thử lại.",
  invalid_body: "Dữ liệu gửi lên không hợp lệ.",
  invalid_action: "Thao tác không hợp lệ.",
  invalid_to_employee_code: "Vui lòng chọn người nhận.",
  invalid_delivery_date: "Ngày giao không hợp lệ.",
  invalid_transfer_id: "Yêu cầu chuyển không hợp lệ.",
  invalid_accept: "Lựa chọn không hợp lệ.",
  invalid_note: "Ghi chú không hợp lệ.",
  method_not_allowed: "Thao tác không hợp lệ.",
};

const LOAD_ERROR = "Không tải được yêu cầu chuyển đơn. Vui lòng thử lại.";
const REQUEST_ERROR = "Không gửi được yêu cầu chuyển đơn. Vui lòng thử lại.";
const RESPOND_ERROR = "Không trả lời được yêu cầu chuyển đơn. Vui lòng thử lại.";
const CANCEL_ERROR = "Không huỷ được yêu cầu chuyển đơn. Vui lòng thử lại.";

function messageFor(data: Record<string, unknown> | null, fallback: string): string {
  const code = typeof data?.error === "string"
    ? data.error
    : typeof data?.code === "string"
    ? data.code
    : "";
  if (code && TRANSFER_ERRORS[code]) return TRANSFER_ERRORS[code];
  if (code) return fallback;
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

const TRANSFER_STATUSES: DeliveryTransferStatus[] = [
  "pending",
  "accepted",
  "declined",
  "cancelled",
  "expired",
];

function statusOf(value: unknown): DeliveryTransferStatus {
  return typeof value === "string" && (TRANSFER_STATUSES as string[]).includes(value)
    ? value as DeliveryTransferStatus
    : "pending";
}

export function normalizeDeliveryTransferTask(
  raw: Record<string, unknown>,
): DeliveryTransferTaskSummary {
  return {
    destinationName: str(raw.destination_name),
    quantity: num(raw.quantity),
    units: num(raw.units),
  };
}

export function normalizeDeliveryTransfer(
  raw: Record<string, unknown> | null | undefined,
): DeliveryTransfer {
  const source = raw ?? {};
  const tasks = Array.isArray(source.tasks)
    ? (source.tasks as Record<string, unknown>[]).map(normalizeDeliveryTransferTask)
    : [];
  const taskQuantity = tasks.reduce((total, task) => total + task.quantity, 0);
  const taskUnits = tasks.reduce((total, task) => total + task.units, 0);
  return {
    id: str(source.id),
    deliveryDate: str(source.delivery_date),
    fromEmployeeCode: str(source.from_employee_code),
    fromName: str(source.from_name),
    toEmployeeCode: str(source.to_employee_code),
    toName: str(source.to_name),
    status: statusOf(source.status),
    points: num(source.points, tasks.length),
    movedPoints: num(source.moved_points),
    quantity: source.quantity === undefined ? taskQuantity : num(source.quantity),
    units: source.units === undefined
      ? (source.units_moved === undefined ? taskUnits : num(source.units_moved))
      : num(source.units),
    requestedAt: strOrNull(source.requested_at),
    respondedAt: strOrNull(source.responded_at),
    note: strOrNull(source.note),
    tasks,
  };
}

export function normalizeDeliveryTransferBoard(
  data: Record<string, unknown> | null | undefined,
): DeliveryTransferBoard {
  const incoming = Array.isArray(data?.incoming)
    ? (data?.incoming as Record<string, unknown>[]).map(normalizeDeliveryTransfer)
    : [];
  const outgoing = Array.isArray(data?.outgoing)
    ? (data?.outgoing as Record<string, unknown>[]).map(normalizeDeliveryTransfer)
    : [];
  const drivers = Array.isArray(data?.drivers)
    ? (data?.drivers as Record<string, unknown>[]).map((raw) => ({
      code: str(raw.code),
      name: str(raw.name),
      todayPendingPoints: num(raw.today_pending_points),
      tomorrowPendingPoints: num(raw.tomorrow_pending_points),
    })).filter((driver) => driver.code !== "")
    : [];
  return {
    incoming: incoming.filter((transfer) => transfer.id !== ""),
    outgoing: outgoing.filter((transfer) => transfer.id !== ""),
    drivers,
  };
}

export function createPayrollDeliveryTransferApi(
  options: PayrollDeliveryTransferApiOptions = {},
): PayrollDeliveryTransferSource {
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

  const post = (body: Record<string, unknown>): RequestInit => ({
    method: "POST",
    headers: { ...headers(), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const call = async (path: string, init: RequestInit): Promise<FunctionResult> => {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/${path}`, init);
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
    return { ok: response.ok, status: response.status, data };
  };

  const transferFrom = (raw: Record<string, unknown>): DeliveryTransfer => {
    const nested = raw.transfer && typeof raw.transfer === "object"
      ? raw.transfer as Record<string, unknown>
      : {};
    return normalizeDeliveryTransfer({
      ...nested,
      from_name: nested.from_name ?? raw.from_name,
      to_name: nested.to_name ?? raw.to_name,
      tasks: nested.tasks ?? raw.tasks,
      points: nested.points ?? raw.points,
      quantity: nested.quantity ?? raw.quantity,
      units: nested.units ?? raw.units_moved,
    });
  };

  return {
    async getTransfers() {
      const result = await call("payslip-delivery-transfer", {
        method: "GET",
        headers: headers(),
      });
      if (!result.ok) throw new Error(messageFor(result.data, LOAD_ERROR));
      return normalizeDeliveryTransferBoard(result.data);
    },

    async requestTransfer(input) {
      const body: Record<string, unknown> = {
        action: "request",
        to_employee_code: input.toEmployeeCode,
        delivery_date: input.deliveryDate,
      };
      const note = input.note?.trim();
      if (note) body.note = note;
      const result = await call("payslip-delivery-transfer", post(body));
      if (!result.ok) throw new Error(messageFor(result.data, REQUEST_ERROR));
      const raw = result.data ?? {};
      return {
        transfer: transferFrom(raw),
        points: num(raw.points),
        quantity: num(raw.quantity),
        unitsMoved: num(raw.units_moved),
      };
    },

    async respondTransfer(transferId, accept) {
      const result = await call("payslip-delivery-transfer", post({
        action: "respond",
        transfer_id: transferId,
        accept,
      }));
      if (!result.ok) throw new Error(messageFor(result.data, RESPOND_ERROR));
      const raw = result.data ?? {};
      return {
        transfer: transferFrom(raw),
        movedPoints: num(raw.moved_points),
      };
    },

    async cancelTransfer(transferId) {
      const result = await call("payslip-delivery-transfer", post({
        action: "cancel",
        transfer_id: transferId,
      }));
      if (!result.ok) throw new Error(messageFor(result.data, CANCEL_ERROR));
      return transferFrom(result.data ?? {});
    },
  };
}
