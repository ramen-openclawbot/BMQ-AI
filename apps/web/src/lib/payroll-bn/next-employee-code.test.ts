import assert from "node:assert/strict";
import test from "node:test";

import { nextEmployeeCode } from "./next-employee-code.ts";

const used = ["00001", "00038", "000011", "GH01", "GH04", "Bếp fulltime", "TEST-GPS-01"];

test("kitchen and office get the next five-digit code after the highest number", () => {
  assert.equal(nextEmployeeCode("Bếp bánh", used), "00039");
  assert.equal(nextEmployeeCode("Kho BN", used), "00039");
  assert.equal(nextEmployeeCode("Văn phòng", []), "00001");
});

test("drivers get the next GH code", () => {
  assert.equal(nextEmployeeCode("Giao hàng", used), "GH05");
  assert.equal(nextEmployeeCode("Giao hàng", []), "GH01");
  assert.equal(nextEmployeeCode("Giao hàng", ["gh09"]), "GH10");
});
