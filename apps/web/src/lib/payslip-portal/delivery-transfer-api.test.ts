import assert from "node:assert/strict";
import test from "node:test";

import {
  createPayrollDeliveryTransferApi,
  normalizeDeliveryTransfer,
} from "./delivery-transfer-api.ts";
import { PAYSLIP_SESSION_STORAGE_KEY } from "./api.ts";
import { PAYSLIP_DEVICE_ID_STORAGE_KEY } from "./device-id.ts";
import type { PayslipStorage } from "./api.ts";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: BodyInit | null;
}

interface FakeResponse {
  status?: number;
  body?: unknown;
}

function createFakeFetch(responses: FakeResponse[]) {
  const calls: RecordedCall[] = [];
  let index = 0;

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? {}).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    calls.push({
      url: String(input),
      method: String(init?.method ?? "GET"),
      headers,
      body: (init?.body as BodyInit | null | undefined) ?? null,
    });
    const spec = responses[Math.min(index, responses.length - 1)] ?? {};
    index += 1;
    return new Response(JSON.stringify(spec.body ?? {}), {
      status: spec.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

function memoryStorage(): PayslipStorage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

function signedInStorage(): PayslipStorage {
  const storage = memoryStorage();
  storage.setItem(PAYSLIP_SESSION_STORAGE_KEY, "psp_abc");
  storage.setItem(PAYSLIP_DEVICE_ID_STORAGE_KEY, "00000000-0000-4000-8000-000000000000");
  return storage;
}

const BASE = "https://ref.supabase.co/functions/v1";
const TRANSFER_ID = "11111111-1111-4111-8111-111111111111";

function transferPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: TRANSFER_ID,
    delivery_date: "2026-12-05",
    from_employee_code: "DRV01",
    from_name: "Nguyễn Văn A",
    to_employee_code: "DRV02",
    to_name: "Trần Thị B",
    status: "pending",
    points: 2,
    quantity: 5,
    units: 3,
    requested_at: "2026-12-05T01:00:00.000Z",
    responded_at: null,
    note: "giao buổi chiều",
    tasks: [
      { destination_name: "Khách X", quantity: 2, units: 1 },
      { destination_name: "Khách Y", quantity: 3, units: 2 },
    ],
    ...overrides,
  };
}

test("normalizeDeliveryTransfer maps names, tasks and totals", () => {
  const transfer = normalizeDeliveryTransfer(transferPayload());
  assert.equal(transfer.fromName, "Nguyễn Văn A");
  assert.equal(transfer.toName, "Trần Thị B");
  assert.equal(transfer.deliveryDate, "2026-12-05");
  assert.equal(transfer.status, "pending");
  assert.equal(transfer.points, 2);
  assert.equal(transfer.quantity, 5);
  assert.equal(transfer.units, 3);
  assert.equal(transfer.tasks.length, 2);
  assert.equal(transfer.tasks[0].destinationName, "Khách X");
  assert.equal(transfer.tasks[1].units, 2);
});

test("normalizeDeliveryTransfer derives totals and accepts units_moved", () => {
  const transfer = normalizeDeliveryTransfer({
    id: TRANSFER_ID,
    status: "accepted",
    units_moved: 4,
    tasks: [{ destination_name: "Khách X", quantity: 2, units: 1 }],
  });
  assert.equal(transfer.points, 1);
  assert.equal(transfer.movedPoints, 0);
  assert.equal(transfer.quantity, 2);
  assert.equal(transfer.units, 4);
  assert.equal(transfer.status, "accepted");
});

test("getTransfers sends the session/device headers and maps the board", async () => {
  const { fetchImpl, calls } = createFakeFetch([
    {
      body: {
        success: true,
        incoming: [transferPayload()],
        outgoing: [transferPayload({ id: "22222222-2222-4222-8222-222222222222", status: "accepted" })],
        drivers: [
          { code: "DRV03", name: "Lê Văn C", today_pending_points: 2, tomorrow_pending_points: 1 },
        ],
      },
    },
  ]);
  const api = createPayrollDeliveryTransferApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage: signedInStorage(),
  });

  const board = await api.getTransfers();

  assert.equal(calls[0].url, `${BASE}/payslip-delivery-transfer`);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].headers["x-payslip-session"], "psp_abc");
  assert.equal(calls[0].headers["x-payslip-device"], "00000000-0000-4000-8000-000000000000");
  assert.equal(board.incoming.length, 1);
  assert.equal(board.incoming[0].fromName, "Nguyễn Văn A");
  assert.equal(board.outgoing[0].status, "accepted");
  assert.equal(board.drivers[0].todayPendingPoints, 2);
  assert.equal(board.drivers[0].tomorrowPendingPoints, 1);
});

test("requestTransfer posts the snake_case body and maps the result", async () => {
  const { fetchImpl, calls } = createFakeFetch([
    {
      body: {
        success: true,
        transfer: transferPayload(),
        from_name: "Nguyễn Văn A",
        to_name: "Trần Thị B",
        tasks: [{ destination_name: "Khách X", quantity: 2, units: 1 }],
        points: 2,
        quantity: 5,
        units_moved: 3,
      },
    },
  ]);
  const api = createPayrollDeliveryTransferApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage: signedInStorage(),
  });

  const result = await api.requestTransfer({
    toEmployeeCode: "DRV02",
    deliveryDate: "2026-12-05",
    note: "  giao buổi chiều  ",
  });

  assert.equal(calls[0].method, "POST");
  const body = JSON.parse(String(calls[0].body)) as Record<string, unknown>;
  assert.deepEqual(body, {
    action: "request",
    to_employee_code: "DRV02",
    delivery_date: "2026-12-05",
    note: "giao buổi chiều",
  });
  assert.equal("employee_code" in body, false);
  assert.equal("from_employee_code" in body, false);
  assert.equal(result.transfer.fromName, "Nguyễn Văn A");
  assert.equal(result.transfer.toName, "Trần Thị B");
  assert.equal(result.points, 2);
  assert.equal(result.quantity, 5);
  assert.equal(result.unitsMoved, 3);
});

test("requestTransfer omits the note field when the note is empty", async () => {
  const { fetchImpl, calls } = createFakeFetch([
    { body: { success: true, transfer: transferPayload(), points: 2, quantity: 5, units_moved: 3 } },
  ]);
  const api = createPayrollDeliveryTransferApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage: signedInStorage(),
  });

  await api.requestTransfer({
    toEmployeeCode: "DRV02",
    deliveryDate: "2026-12-05",
    note: "   ",
  });

  const body = JSON.parse(String(calls[0].body)) as Record<string, unknown>;
  assert.equal("note" in body, false);
});

test("respondTransfer sends accept and maps moved_points", async () => {
  const { fetchImpl, calls } = createFakeFetch([
    {
      body: {
        success: true,
        transfer: transferPayload({ status: "accepted", moved_points: 2 }),
        moved_points: 2,
        from_name: "Nguyễn Văn A",
        to_name: "Trần Thị B",
      },
    },
  ]);
  const api = createPayrollDeliveryTransferApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage: signedInStorage(),
  });

  const result = await api.respondTransfer(TRANSFER_ID, true);

  const body = JSON.parse(String(calls[0].body)) as Record<string, unknown>;
  assert.deepEqual(body, {
    action: "respond",
    transfer_id: TRANSFER_ID,
    accept: true,
  });
  assert.equal(result.transfer.status, "accepted");
  assert.equal(result.transfer.points, 2);
  assert.equal(result.transfer.movedPoints, 2);
  assert.equal(result.transfer.quantity, 5);
  assert.equal(result.transfer.units, 3);
  assert.equal(result.movedPoints, 2);
});

test("cancelTransfer posts the transfer id and returns the cancelled transfer", async () => {
  const { fetchImpl, calls } = createFakeFetch([
    {
      body: {
        success: true,
        transfer: transferPayload({ status: "cancelled", responded_at: "2026-12-05T02:00:00.000Z" }),
        from_name: "Nguyễn Văn A",
        to_name: "Trần Thị B",
      },
    },
  ]);
  const api = createPayrollDeliveryTransferApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage: signedInStorage(),
  });

  const transfer = await api.cancelTransfer(TRANSFER_ID);

  const body = JSON.parse(String(calls[0].body)) as Record<string, unknown>;
  assert.deepEqual(body, { action: "cancel", transfer_id: TRANSFER_ID });
  assert.equal(transfer.status, "cancelled");
  assert.equal(transfer.points, 2);
  assert.equal(transfer.quantity, 5);
  assert.equal(transfer.units, 3);
  assert.equal(transfer.respondedAt, "2026-12-05T02:00:00.000Z");
});

test("the stable error code maps to the Vietnamese recipient message", async () => {
  const { fetchImpl } = createFakeFetch([
    {
      status: 403,
      body: { success: false, error: "delivery_transfer_not_recipient" },
    },
  ]);
  const api = createPayrollDeliveryTransferApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage: signedInStorage(),
  });

  await assert.rejects(
    () => api.respondTransfer(TRANSFER_ID, true),
    (failure: Error) => failure.message === "Bạn không phải người nhận yêu cầu này.",
  );
});

test("a 401 clears the stored session and throws the session-expired error", async () => {
  const storage = signedInStorage();
  const { fetchImpl } = createFakeFetch([
    { status: 401, body: { success: false, error: "session_invalid" } },
  ]);
  const api = createPayrollDeliveryTransferApi({
    baseUrl: BASE,
    anonKey: "anon",
    fetch: fetchImpl,
    storage,
  });

  await assert.rejects(
    () => api.getTransfers(),
    (failure: Error) => failure.name === "PayslipSessionExpiredError",
  );
  assert.equal(storage.getItem(PAYSLIP_SESSION_STORAGE_KEY), null);
});
