import assert from "node:assert/strict";
import test from "node:test";

import {
  GEOLOCATION_TIMEOUT_MS,
  getCurrentLocation,
  getGeolocationGuidance,
  isSecureGeolocationContext,
  mapGeolocationErrorCode,
  type GeolocationDeps,
} from "./geolocation.ts";

test("secure context detection requires HTTPS or localhost", () => {
  assert.equal(isSecureGeolocationContext({ isSecureContext: true, protocol: "https:" }), true);
  assert.equal(isSecureGeolocationContext({ isSecureContext: true, protocol: "http:", hostname: "localhost" }), true);
  assert.equal(isSecureGeolocationContext({ isSecureContext: true, protocol: "http:", hostname: "127.0.0.1" }), true);
  assert.equal(isSecureGeolocationContext({ isSecureContext: false, protocol: "http:", hostname: "luong.banhmique.vn" }), false);
  assert.equal(isSecureGeolocationContext({ isSecureContext: false, protocol: "https:" }), false);
});

test("insecure context fails closed before calling the browser API", async () => {
  let called = false;
  const result = await getCurrentLocation({
    isSecureContext: false,
    protocol: "http:",
    hostname: "luong.banhmique.vn",
    geolocation: {
      getCurrentPosition: () => {
        called = true;
      },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok ? null : result.reasonCode, "insecure_context");
  assert.equal(called, false);
});

test("missing geolocation support maps to geolocation_unsupported", async () => {
  const result = await getCurrentLocation({ isSecureContext: true, protocol: "https:", geolocation: null });
  assert.equal(result.ok, false);
  assert.equal(result.ok ? null : result.reasonCode, "geolocation_unsupported");
});

test("success uses high accuracy, 15s timeout and maximumAge 0", async () => {
  let options: PositionOptions | undefined;
  const deps: GeolocationDeps = {
    isSecureContext: true,
    protocol: "https:",
    geolocation: {
      getCurrentPosition: (success, _error, given) => {
        options = given;
        success({ coords: { latitude: 10.75, longitude: 106.65, accuracy: 8 } });
      },
    },
  };
  const result = await getCurrentLocation(deps);
  assert.equal(result.ok, true);
  assert.deepEqual(result.ok ? result.point : null, { latitude: 10.75, longitude: 106.65, accuracyM: 8 });
  assert.deepEqual(options, {
    enableHighAccuracy: true,
    timeout: GEOLOCATION_TIMEOUT_MS,
    maximumAge: 0,
  });
});

test("browser error codes map to permission_denied, position_unavailable and timeout", async () => {
  assert.equal(mapGeolocationErrorCode(1), "permission_denied");
  assert.equal(mapGeolocationErrorCode(2), "position_unavailable");
  assert.equal(mapGeolocationErrorCode(3), "timeout");

  for (const [code, expected] of [
    [1, "permission_denied"],
    [2, "position_unavailable"],
    [3, "timeout"],
  ] as const) {
    const result = await getCurrentLocation({
      isSecureContext: true,
      protocol: "https:",
      geolocation: {
        getCurrentPosition: (_success, error) => error({ code }),
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok ? null : result.reasonCode, expected);
    assert.ok((result.ok ? "" : result.guidance).length > 0);
  }
});

test("Chrome desktop and Chrome Android get distinct guidance", () => {
  const desktop = getGeolocationGuidance(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0 Safari/537.36",
  );
  const android = getGeolocationGuidance(
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36",
  );
  assert.match(desktop, /Chrome máy tính/);
  assert.match(desktop, /ổ khóa/);
  assert.match(android, /Chrome Android/);
  assert.match(android, /Cài đặt trang/);
  assert.notEqual(desktop, android);
});

test("watch mode waits past a coarse first fix and stops at a precise one", async () => {
  const cleared: number[] = [];
  const deps: GeolocationDeps = {
    isSecureContext: true,
    protocol: "https:",
    geolocation: {
      getCurrentPosition: () => assert.fail("watchPosition must be preferred"),
      watchPosition: (success) => {
        success({ coords: { latitude: 10.7, longitude: 106.6, accuracy: 900 } });
        setTimeout(() => success({ coords: { latitude: 10.75, longitude: 106.65, accuracy: 12 } }), 5);
        return 7;
      },
      clearWatch: (id) => cleared.push(id),
    },
  };
  const result = await getCurrentLocation(deps);
  assert.deepEqual(result.ok ? result.point : null, { latitude: 10.75, longitude: 106.65, accuracyM: 12 });
  assert.deepEqual(cleared, [7]);
});

test("watch mode fails at once when permission is denied", async () => {
  const result = await getCurrentLocation({
    isSecureContext: true,
    protocol: "https:",
    geolocation: {
      getCurrentPosition: () => undefined,
      watchPosition: (_success, error) => {
        error({ code: 1 });
        return 3;
      },
      clearWatch: () => undefined,
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false ? (result as Extract<typeof result, { ok: false }>).reasonCode : null, "permission_denied");
});
