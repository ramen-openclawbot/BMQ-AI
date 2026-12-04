import assert from "node:assert/strict";
import test from "node:test";

import {
  amountIncludesVat,
  calculateVatAmount,
  displayNetRevenue,
  lineVatPatch,
  effectiveVatRate,
  normalizeVatRate,
  revenueLineVat,
  roundVatMoney,
  sumRevenueAndReceivable,
  totalWithVat,
} from "./revenue-vat.ts";

test("a customer without VAT keeps revenue and receivable equal", () => {
  assert.equal(calculateVatAmount(125000, null), 0);
  assert.equal(totalWithVat(125000, null), 125000);
  assert.deepEqual(revenueLineVat({ gross_revenue: 125000, vat_rate: null }), {
    grossRevenue: 125000,
    vatRate: null,
    vatAmount: 0,
    totalWithVat: 125000,
  });
});

test("VAT is derived from the VAT-exclusive gross revenue", () => {
  assert.equal(calculateVatAmount(100000, 10), 10000);
  assert.equal(calculateVatAmount(12345, 8), 987.6);
  assert.equal(totalWithVat(100000, 10), 110000);
  assert.equal(totalWithVat(12345, 8), 13332.6);
});

test("VAT rounds to two decimals like the numeric(16,2) columns", () => {
  assert.equal(calculateVatAmount(100001, 7.5), 7500.08);
  assert.equal(roundVatMoney(1000.005), 1000.01);
  assert.equal(roundVatMoney(1000.004), 1000);
});

test("rate 0 is a real rate, not a missing rate", () => {
  assert.equal(normalizeVatRate(0), 0);
  assert.equal(normalizeVatRate("0"), 0);
  assert.equal(calculateVatAmount(50000, "0"), 0);
  assert.equal(totalWithVat(50000, 0), 50000);
});

test("invalid or missing rates mean no VAT", () => {
  for (const value of [null, undefined, "", "abc", -1, 101, NaN]) {
    assert.equal(normalizeVatRate(value), null);
  }
  assert.equal(calculateVatAmount(50000, 101), 0);
});

test("customer VAT only applies on or after the effective date", () => {
  assert.equal(effectiveVatRate(10, "2026-12-10", "2026-12-09"), null);
  assert.equal(effectiveVatRate(10, "2026-12-10", "2026-12-10"), 10);
  assert.equal(effectiveVatRate(10, "2026-12-10", "2026-12-11"), 10);
  assert.equal(effectiveVatRate(10, null, "2026-12-11"), null);
  assert.equal(effectiveVatRate(null, "2026-12-10", "2026-12-11"), null);
});

test("stored generated values are used when the row has them", () => {
  assert.deepEqual(
    revenueLineVat({
      gross_revenue: "100000",
      vat_rate: "10.00",
      vat_amount: "10000.00",
      total_with_vat: "110000.00",
    }),
    { grossRevenue: 100000, vatRate: 10, vatAmount: 10000, totalWithVat: 110000 },
  );
});

test("a row without generated values falls back to the same math", () => {
  assert.deepEqual(revenueLineVat({ gross_revenue: 200000, vat_rate: 10 }), {
    grossRevenue: 200000,
    vatRate: 10,
    vatAmount: 20000,
    totalWithVat: 220000,
  });
});

test("receivable sums use total with VAT while revenue stays gross", () => {
  const totals = sumRevenueAndReceivable([
    { gross_revenue: 100000, vat_rate: 10, vat_amount: 10000, total_with_vat: 110000 },
    { gross_revenue: 50000, vat_rate: null, vat_amount: 0, total_with_vat: 50000 },
  ]);
  assert.deepEqual(totals, { grossRevenue: 150000, vatAmount: 10000, receivable: 160000 });
});

test("a manual override on a line is visible through its own vat_rate", () => {
  assert.deepEqual(revenueLineVat({ gross_revenue: 100000, vat_rate: 5 }), {
    grossRevenue: 100000,
    vatRate: 5,
    vatAmount: 5000,
    totalWithVat: 105000,
  });
});

test("amounts that already include VAT are detected", () => {
  assert.equal(amountIncludesVat({ amount_includes_vat: true }), true);
  assert.equal(amountIncludesVat({ vat_handling: "no_extra_multiplier" }), true);
  assert.equal(amountIncludesVat({}), false);
  assert.equal(amountIncludesVat(null), false);
});

test("line VAT patch only changes what the user changed", () => {
  assert.deepEqual(lineVatPatch({ mode: "keep", input: "" }), {});
  assert.deepEqual(lineVatPatch({ mode: "reset", input: "" }), { reset_vat_override: true });
  assert.deepEqual(lineVatPatch({ mode: "set", input: "" }), { vat_rate: null });
  assert.deepEqual(lineVatPatch({ mode: "set", input: "7,5" }), { vat_rate: 7.5 });
  assert.equal(lineVatPatch({ mode: "set", input: "101" }), null);
});

test("displayNetRevenue splits VAT out of VAT-inclusive Kingfoodmart lines only", () => {
  const kf = { amount_includes_vat: true, vat_handling: "no_extra_multiplier" };
  assert.deepEqual(displayNetRevenue({ gross_revenue: "41040.00", vat_rate: null, raw_payload: kf }), { net: 38000, includedVat: 3040, includedRate: 8 });
  assert.deepEqual(displayNetRevenue({ gross_revenue: 1738800, raw_payload: kf }), { net: 1610000, includedVat: 128800, includedRate: 8 });
  assert.equal(displayNetRevenue({ gross_revenue: 110000, vat_rate: 10, raw_payload: kf }).net, 100000);
  assert.deepEqual(displayNetRevenue({ gross_revenue: 50000, vat_rate: 8, raw_payload: {} }), { net: 50000, includedVat: 0, includedRate: null });
});
