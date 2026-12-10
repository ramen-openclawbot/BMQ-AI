import assert from "node:assert/strict";
import test from "node:test";

import {
  clearPendingOtp,
  clearPendingOtpForPhoneChange,
  loadPendingOtp,
  PAYSLIP_PENDING_OTP_STORAGE_KEY,
  PAYSLIP_RECENT_OTP_SENDS_STORAGE_KEY,
  savePendingOtp,
} from "./pending-otp.ts";

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    raw: () => store.get(PAYSLIP_PENDING_OTP_STORAGE_KEY) ?? null,
    recentRaw: () => store.get(PAYSLIP_RECENT_OTP_SENDS_STORAGE_KEY) ?? null,
  };
}

function installStorage(storage: unknown) {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
}

const NOW = new Date("2026-12-10T09:00:00.000Z");

test("savePendingOtp stores only the phone and sentAt, and load returns it inside 10 minutes", () => {
  const storage = createMemoryStorage();
  installStorage(storage);

  savePendingOtp("0901234567", NOW);

  const raw = storage.raw();
  assert.ok(raw);
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), ["phone", "sentAt"]);
  assert.equal(parsed.phone, "0901234567");
  assert.equal(parsed.sentAt, NOW.toISOString());
  assert.equal("otp" in parsed, false);

  const justBeforeExpiry = new Date(NOW.getTime() + 10 * 60 * 1000 - 1);
  assert.deepEqual(loadPendingOtp(justBeforeExpiry), {
    phone: "0901234567",
    sentAt: NOW.toISOString(),
  });
});

test("loadPendingOtp returns null once the 10 minutes are over and forgets the record", () => {
  const storage = createMemoryStorage();
  installStorage(storage);
  savePendingOtp("0901234567", NOW);

  assert.equal(loadPendingOtp(new Date(NOW.getTime() + 10 * 60 * 1000)), null);
  assert.equal(storage.raw(), null);
  assert.equal(loadPendingOtp(new Date(NOW.getTime() + 11 * 60 * 1000)), null);
});

test("loadPendingOtp returns null for malformed JSON and malformed records and removes them", () => {
  const storage = createMemoryStorage();
  installStorage(storage);
  const key = PAYSLIP_PENDING_OTP_STORAGE_KEY;

  storage.setItem(key, "{not-json");
  assert.equal(loadPendingOtp(NOW), null);
  assert.equal(storage.raw(), null);

  storage.setItem(key, JSON.stringify({ phone: "0901234567", sentAt: "not-a-date" }));
  assert.equal(loadPendingOtp(NOW), null);
  assert.equal(storage.raw(), null);

  storage.setItem(key, JSON.stringify({ phone: "", sentAt: NOW.toISOString() }));
  assert.equal(loadPendingOtp(NOW), null);

  storage.setItem(key, JSON.stringify(null));
  assert.equal(loadPendingOtp(NOW), null);

  storage.setItem(key, JSON.stringify({
    phone: "0901234567",
    sentAt: new Date(NOW.getTime() + 1000).toISOString(),
  }));
  assert.equal(loadPendingOtp(NOW), null);
  assert.equal(storage.raw(), null);
});

test("a repeat request for the same phone within 60s keeps the original sentAt", () => {
  const storage = createMemoryStorage();
  installStorage(storage);
  savePendingOtp("0901234567", NOW);

  const retry = new Date(NOW.getTime() + 50 * 1000);
  savePendingOtp("0901234567", retry);

  assert.deepEqual(loadPendingOtp(retry), {
    phone: "0901234567",
    sentAt: NOW.toISOString(),
  });
  // The server's cooldown reused the first code, so the window must not slide.
  assert.equal(loadPendingOtp(new Date(NOW.getTime() + 10 * 60 * 1000)), null);
  assert.equal(storage.raw(), null);
});

test("a request for a different phone inside 60s starts a fresh window", () => {
  installStorage(createMemoryStorage());
  savePendingOtp("0901234567", NOW);

  const retry = new Date(NOW.getTime() + 50 * 1000);
  savePendingOtp("0987654321", retry);

  assert.deepEqual(loadPendingOtp(retry), {
    phone: "0987654321",
    sentAt: retry.toISOString(),
  });
});

test("changing the phone then re-requesting in another format keeps the original sentAt", () => {
  const storage = createMemoryStorage();
  installStorage(storage);
  savePendingOtp("0901234567", NOW);

  clearPendingOtpForPhoneChange();
  assert.equal(loadPendingOtp(NOW), null);
  assert.ok(storage.recentRaw());

  const retry = new Date(NOW.getTime() + 50 * 1000);
  savePendingOtp("0901 234 567", retry);

  assert.deepEqual(loadPendingOtp(retry), {
    phone: "0901 234 567",
    sentAt: NOW.toISOString(),
  });
  assert.equal(loadPendingOtp(new Date(NOW.getTime() + 10 * 60 * 1000)), null);
});

test("interleaving another number does not reset the first number's cooldown", () => {
  installStorage(createMemoryStorage());
  savePendingOtp("0901234567", NOW);
  savePendingOtp("0987654321", new Date(NOW.getTime() + 10 * 1000));

  const retry = new Date(NOW.getTime() + 20 * 1000);
  savePendingOtp("+84 90 123 4567", retry);

  assert.deepEqual(loadPendingOtp(retry), {
    phone: "+84 90 123 4567",
    sentAt: NOW.toISOString(),
  });
});

test("a request at the 60s cooldown boundary starts a fresh window", () => {
  installStorage(createMemoryStorage());
  savePendingOtp("0901234567", NOW);
  clearPendingOtpForPhoneChange();

  const retry = new Date(NOW.getTime() + 60 * 1000);
  savePendingOtp("0901234567", retry);

  assert.deepEqual(loadPendingOtp(retry), {
    phone: "0901234567",
    sentAt: retry.toISOString(),
  });
});

test("clearPendingOtp removes both the request and the cooldown hint", () => {
  const storage = createMemoryStorage();
  installStorage(storage);
  savePendingOtp("0901234567", NOW);
  assert.ok(loadPendingOtp(NOW));

  clearPendingOtp();

  assert.equal(loadPendingOtp(NOW), null);
  assert.equal(storage.raw(), null);
  assert.equal(storage.recentRaw(), null);
});

test("a throwing storage never crashes save, load or clear", () => {
  installStorage({
    getItem: () => {
      throw new Error("storage blocked");
    },
    setItem: () => {
      throw new Error("storage blocked");
    },
    removeItem: () => {
      throw new Error("storage blocked");
    },
  });

  assert.doesNotThrow(() => savePendingOtp("0901234567", NOW));
  assert.equal(loadPendingOtp(NOW), null);
  assert.doesNotThrow(() => clearPendingOtp());
});

test("an unavailable storage behaves as nothing pending", () => {
  installStorage(undefined);

  assert.doesNotThrow(() => savePendingOtp("0901234567", NOW));
  assert.equal(loadPendingOtp(NOW), null);
  assert.doesNotThrow(() => clearPendingOtp());
});
