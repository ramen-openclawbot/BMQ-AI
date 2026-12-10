import { test } from "node:test";
import assert from "node:assert/strict";

import { suggestPayerKey } from "./dealer-receipts.ts";

test("counterparty name wins when it is long enough", () => {
  assert.equal(
    suggestPayerKey("MBVCB.123456789.NGUYEN VAN A.CT tu 0123456789", "Công ty TNHH Bánh Mì ABC"),
    "Công ty TNHH Bánh Mì ABC",
  );
});

test("short counterparty is ignored so the description can be parsed", () => {
  const key = suggestPayerKey("CT TU 0123456789 NGUYEN VAN A TOI 123456", "VCB");
  assert.equal(key, "NGUYEN VAN A");
});

test("CT TU payer name wins over the receiver phone after TOI", () => {
  assert.equal(
    suggestPayerKey("CT TU 0123456789 NGUYEN VAN A TOI 0912345678", null),
    "NGUYEN VAN A",
  );
});

test("receiver phone/account after TOI is never the remembered key", () => {
  assert.equal(
    suggestPayerKey("CT TU 0123456789 NGUYEN VAN A TOI TK 0999888777", null),
    "NGUYEN VAN A",
  );
});

test("payer phone in the description", () => {
  assert.equal(
    suggestPayerKey("Chuyen tien cho chi Lan 0912345678 cam on", null),
    "0912345678",
  );
});

test("phone formatted with separators is kept as one stable phrase", () => {
  assert.equal(
    suggestPayerKey("Chuyen tien cho chi Lan 0912 345 678 cam on", null),
    "0912 345 678",
  );
});

test("explicitly labelled payer account", () => {
  assert.equal(suggestPayerKey("TK: 0123456789 NGUYEN VAN A", null), "0123456789");
});

test("labelled payer account keeps its separators", () => {
  assert.equal(suggestPayerKey("TK: 0123 456 789", null), "0123 456 789");
});

test("CT TU account and payer name", () => {
  assert.equal(
    suggestPayerKey("CT TU 0123456789 NGUYEN VAN A TOI 123456", null),
    "NGUYEN VAN A",
  );
});

test("MBVCB reference and content", () => {
  const key = suggestPayerKey(
    "MBVCB.123456789.NGUYEN VAN A CHUYEN TIEN.CT tu 0123456789",
    null,
  );
  assert.ok(key);
  assert.match(key!, /NGUYEN VAN A/);
  assert.doesNotMatch(key!, /123456789/);
});

test("ND content", () => {
  const key = suggestPayerKey("ND: TRAN THI B THANH TOAN TIEN HANG", null);
  assert.ok(key);
  assert.match(key!, /TRAN THI B/);
});

test("removed date leaves a contiguous remembered key", () => {
  const description = "ND: TRAN THI B 10/12/2026 TIEN BANH";
  const key = suggestPayerKey(description, null);
  assert.equal(key, "TRAN THI B");
  assert.ok(description.includes(key!));
});

test("CT TU account is a fallback when there is no payer name", () => {
  assert.equal(suggestPayerKey("CT TU 0123456789", null), "0123456789");
});

test("CT TU account fallback keeps its separators", () => {
  assert.equal(suggestPayerKey("CT TU 0123 456 789", null), "0123 456 789");
});

test("fallback keeps a payer name after a bank prefix", () => {
  assert.equal(
    suggestPayerKey("VCB 0123456789 PHAM MINH CHAU chuyen tien", null),
    "PHAM MINH CHAU chuyen tien",
  );
});

test("bare transaction references, dates and amounts return null", () => {
  assert.equal(suggestPayerKey("GD 20261210 so tien 5.000.000", null), null);
  assert.equal(suggestPayerKey("123456", null), null);
  assert.equal(suggestPayerKey("MBVCB.999999999", null), null);
  assert.equal(suggestPayerKey("FT20261210001", null), null);
});

test("generic transfer wording returns null", () => {
  assert.equal(suggestPayerKey("Chuyen khoan", null), null);
  assert.equal(suggestPayerKey("phi giao dich thang 12", null), null);
  assert.equal(suggestPayerKey("thanh toan tien hang", null), null);
  assert.equal(suggestPayerKey("ND: chuyen tien banh mi", null), null);
});

test("empty input returns null", () => {
  assert.equal(suggestPayerKey("", ""), null);
  assert.equal(suggestPayerKey(null, null), null);
});

test("company boilerplate alone is not a payer key", () => {
  assert.equal(suggestPayerKey("ND: CONG TY TNHH", null), null);
  assert.equal(suggestPayerKey("ND: CONG TY CO PHAN", null), null);
  assert.equal(suggestPayerKey("ND: NGAN HANG", null), null);
});

test("product-only and transfer-only wording is not a payer key", () => {
  assert.equal(suggestPayerKey("ND: BANH MI", null), null);
  assert.equal(suggestPayerKey("ND: THANH TOAN TIEN HANG", null), null);
});

test("a real name survives product words like trung/duong", () => {
  assert.equal(suggestPayerKey("ND: TRAN TRUNG DUONG", null), "TRAN TRUNG DUONG");
  assert.equal(suggestPayerKey("ND: NGUYEN VAN A", null), "NGUYEN VAN A");
});

test("company boilerplate plus a real name is accepted", () => {
  assert.equal(
    suggestPayerKey("ND: CONG TY TNHH KINGFOODMART VIET NAM", null),
    "CONG TY TNHH KINGFOODMART VIET NAM",
  );
});

test("accented company boilerplate is rejected; accented real name accepted", () => {
  assert.equal(suggestPayerKey("ND: Công ty TNHH", null), null);
  assert.equal(suggestPayerKey("ND: Trần Trung Dương", null), "Trần Trung Dương");
});


test("memo wording thanh toan don hang is not a payer key", () => {
  assert.equal(suggestPayerKey("ND: THANH TOAN DON HANG", null), null);
  assert.equal(
    suggestPayerKey("MBVCB.123.thanh toan don hang.CT tu 0123456789 NGUYEN VAN A", null),
    "NGUYEN VAN A",
  );
});

test("date and amount shaped numeric keys are not suggested", () => {
  assert.equal(suggestPayerKey("TK: 20261210", null), null);
  assert.equal(suggestPayerKey("TK: 1000000", null), null);
  assert.equal(suggestPayerKey("TK: 0123456789", null), "0123456789");
});

test("accent-stripped Vietnamese names are still names", () => {
  assert.equal(suggestPayerKey("ND: ANH THANH", null), "ANH THANH");
  assert.equal(suggestPayerKey("ND: LE QUOC DUNG", null), "LE QUOC DUNG");
  assert.equal(suggestPayerKey("ND: THANH TOAN DON HANG", null), null);
});

test("the payer name after CT TU beats the free-text memo", () => {
  assert.equal(
    suggestPayerKey("MBVCB.123456.gui anh nhe.CT tu 0123456789 NGUYEN VAN A toi 0999888777", null),
    "NGUYEN VAN A",
  );
});

test("several MBVCB references never cut the payer's surname", () => {
  const key = suggestPayerKey("MBVCB.1234567.987654.TRAN VAN HUNG chuyen tien.CT tu 0123456789", null);
  assert.match(key ?? "", /^TRAN VAN HUNG/);
});
