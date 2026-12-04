import {
  DELIVERY_TRANSFER_NOTE_MAX_LENGTH,
  deliveryTransferErrorBody,
  deliveryTransferErrorCode,
  deliveryTransferErrorStatus,
  isDeliveryTransferDate,
  parseDeliveryTransferBody,
} from "./delivery-transfer.ts";

// Self-contained assertions keep this test runnable with only the Deno binary:
// no @types/node or remote import is required.
function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null) return false;
  if (typeof left !== typeof right) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => deepEqual(value, right[index]));
  }
  if (typeof left === "object" && typeof right === "object") {
    const leftKeys = Object.keys(left as Record<string, unknown>).sort();
    const rightKeys = Object.keys(right as Record<string, unknown>).sort();
    if (leftKeys.length !== rightKeys.length) return false;
    if (leftKeys.some((key, index) => key !== rightKeys[index])) return false;
    return leftKeys.every((key) =>
      deepEqual(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
      )
    );
  }
  return false;
}

function assertEquals(actual: unknown, expected: unknown, label = "value"): void {
  if (!deepEqual(actual, expected)) {
    throw new Error(
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertEqual(actual: unknown, expected: unknown, label = "value"): void {
  if (!Object.is(actual, expected)) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

const TRANSFER_ID = "11111111-1111-4111-8111-111111111111";

Deno.test("a request body is trimmed and the session employee fields are ignored", () => {
  const parsed = parseDeliveryTransferBody({
    action: "REQUEST",
    to_employee_code: "  DRV02  ",
    delivery_date: "2026-12-05",
    note: "  giao buổi chiều  ",
    employee_code: "HACKER",
    from_employee_code: "HACKER",
  });
  assertEquals(parsed, {
    ok: true,
    value: {
      action: "request",
      toEmployeeCode: "DRV02",
      deliveryDate: "2026-12-05",
      note: "giao buổi chiều",
    },
  });
});

Deno.test("a blank note becomes null and a long note is rejected", () => {
  const blank = parseDeliveryTransferBody({
    action: "request",
    to_employee_code: "DRV02",
    delivery_date: "2026-12-05",
    note: "   ",
  });
  assertEqual(blank.ok, true);
  assertEqual(
    blank.ok && blank.value.action === "request" ? blank.value.note : "unexpected",
    null,
  );

  const long = parseDeliveryTransferBody({
    action: "request",
    to_employee_code: "DRV02",
    delivery_date: "2026-12-05",
    note: "a".repeat(DELIVERY_TRANSFER_NOTE_MAX_LENGTH + 1),
  });
  assertEquals(long, { ok: false, code: "delivery_transfer_note_too_long" });
});

Deno.test("request validation rejects malformed input", () => {
  assertEquals(parseDeliveryTransferBody(null), { ok: false, code: "invalid_body" });
  assertEquals(parseDeliveryTransferBody([]), { ok: false, code: "invalid_body" });
  assertEquals(parseDeliveryTransferBody({ action: "other" }), {
    ok: false,
    code: "invalid_action",
  });
  assertEquals(
    parseDeliveryTransferBody({
      action: "request",
      to_employee_code: " ",
      delivery_date: "2026-12-05",
    }),
    { ok: false, code: "invalid_to_employee_code" },
  );
  assertEquals(
    parseDeliveryTransferBody({
      action: "request",
      to_employee_code: "DRV02",
      delivery_date: "2026-02-30",
    }),
    { ok: false, code: "invalid_delivery_date" },
  );
  assertEquals(
    parseDeliveryTransferBody({
      action: "request",
      to_employee_code: "DRV02",
      delivery_date: "05/12/2026",
    }),
    { ok: false, code: "invalid_delivery_date" },
  );
  assertEquals(
    parseDeliveryTransferBody({
      action: "request",
      to_employee_code: "DRV02",
      delivery_date: "2026-12-05",
      note: 42,
    }),
    { ok: false, code: "invalid_note" },
  );
});

Deno.test("respond and cancel require a valid transfer id and boolean accept", () => {
  assertEquals(
    parseDeliveryTransferBody({ action: "respond", transfer_id: TRANSFER_ID, accept: true }),
    { ok: true, value: { action: "respond", transferId: TRANSFER_ID, accept: true } },
  );
  assertEquals(
    parseDeliveryTransferBody({ action: "respond", transfer_id: "not-a-uuid", accept: true }),
    { ok: false, code: "invalid_transfer_id" },
  );
  assertEquals(
    parseDeliveryTransferBody({ action: "respond", transfer_id: TRANSFER_ID, accept: "yes" }),
    { ok: false, code: "invalid_accept" },
  );
  assertEquals(
    parseDeliveryTransferBody({ action: "cancel", transfer_id: TRANSFER_ID }),
    { ok: true, value: { action: "cancel", transferId: TRANSFER_ID } },
  );
  assertEquals(
    parseDeliveryTransferBody({ action: "cancel" }),
    { ok: false, code: "invalid_transfer_id" },
  );
});

Deno.test("only real calendar dates are accepted", () => {
  assertEqual(isDeliveryTransferDate("2026-12-05"), true);
  assertEqual(isDeliveryTransferDate("2024-02-29"), true);
  assertEqual(isDeliveryTransferDate("2026-02-29"), false);
  assertEqual(isDeliveryTransferDate("2026-13-01"), false);
  assertEqual(isDeliveryTransferDate("2026-1-1"), false);
});

Deno.test("SQL error messages map to stable codes and HTTP statuses", () => {
  assertEqual(
    deliveryTransferErrorCode("P0001: delivery_transfer_not_recipient"),
    "delivery_transfer_not_recipient",
  );
  assertEqual(
    deliveryTransferErrorCode({ message: "delivery_transfer_expired" }),
    "delivery_transfer_expired",
  );
  assertEqual(
    deliveryTransferErrorCode("some unexpected database failure"),
    "delivery_transfer_failed",
  );
  assertEqual(deliveryTransferErrorStatus("delivery_transfer_not_recipient"), 403);
  assertEqual(deliveryTransferErrorStatus("delivery_transfer_expired"), 410);
  assertEqual(deliveryTransferErrorStatus("delivery_transfer_not_found"), 404);
  assertEqual(deliveryTransferErrorStatus("delivery_transfer_failed"), 500);
  assertEqual(deliveryTransferErrorStatus("unknown_code"), 400);
  assertEquals(deliveryTransferErrorBody("delivery_transfer_not_pending"), {
    success: false,
    error: "delivery_transfer_not_pending",
  });
});
