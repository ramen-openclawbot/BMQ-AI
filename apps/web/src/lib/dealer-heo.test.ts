import assert from "node:assert/strict";
import test from "node:test";

import {
  formatHeoVnd,
  HEO_WEEKLY_FROM,
  previewOrderExtra,
  type DealerHeoSummary,
  type PreviewOrderExtraInput,
} from "./dealer-heo.ts";
import {
  HEO_WEEKLY_FROM as SHARED_HEO_WEEKLY_FROM,
  previewOrderExtra as sharedPreviewOrderExtra,
} from "../../supabase/functions/_shared/dealer-heo.ts";

test("formatHeoVnd groups Vietnamese thousands and appends the dong sign", () => {
  assert.equal(formatHeoVnd(0), "0đ");
  assert.equal(formatHeoVnd(5000), "5.000đ");
  assert.equal(formatHeoVnd("1234567"), "1.234.567đ");
  assert.equal(formatHeoVnd(-5000), "-5.000đ");
  assert.equal(formatHeoVnd(Number.NaN), "0đ");
});

test("previewOrderExtra only prices the part crossing the baseline", () => {
  assert.deepEqual(
    previewOrderExtra({
      baselineAvgPerDay: 4,
      existingDayQuantity: 3,
      orderQuantity: 2,
      ratePerExtraQue: 500,
    }),
    { extra_que: 1, extra_vnd: 500, spin_eligible: false },
  );

  assert.deepEqual(
    previewOrderExtra({
      baselineAvgPerDay: 4,
      existingDayQuantity: 6,
      orderQuantity: 3,
      ratePerExtraQue: 500,
    }),
    { extra_que: 3, extra_vnd: 1500, spin_eligible: false },
  );
});

test("previewOrderExtra treats a missing or zero baseline as one required que", () => {
  assert.deepEqual(
    previewOrderExtra({
      baselineAvgPerDay: 0,
      existingDayQuantity: 5,
      orderQuantity: 1,
      ratePerExtraQue: 500,
    }),
    { extra_que: 1, extra_vnd: 500, spin_eligible: true },
  );

  assert.deepEqual(
    previewOrderExtra({
      baselineAvgPerDay: 0,
      existingDayQuantity: 0,
      orderQuantity: 0,
      ratePerExtraQue: 500,
    }),
    { extra_que: 0, extra_vnd: 0, spin_eligible: false },
  );

  assert.equal(
    previewOrderExtra({
      baselineAvgPerDay: 2,
      existingDayQuantity: 0,
      orderQuantity: 2,
      ratePerExtraQue: 500,
    }).spin_eligible,
    true,
  );
});

test("previewOrderExtra never returns a negative extra for a day below baseline", () => {
  assert.deepEqual(
    previewOrderExtra({
      baselineAvgPerDay: 10,
      existingDayQuantity: 2,
      orderQuantity: 3,
      ratePerExtraQue: 500,
    }),
    { extra_que: 0, extra_vnd: 0, spin_eligible: false },
  );
});

test("previewOrderExtra prices a weekly delivery against the whole block target", () => {
  assert.equal(HEO_WEEKLY_FROM, "2026-12-08");

  // 65 already ordered in the block, target 70, new order 10 -> only 5 extra.
  assert.deepEqual(
    previewOrderExtra({
      baselineAvgPerDay: 10,
      existingDayQuantity: 0,
      orderQuantity: 10,
      ratePerExtraQue: 500,
      deliveryDate: "2026-12-10",
      weekly: { targetQuantity: 70, existingBlockQuantity: 65 },
    }),
    { extra_que: 5, extra_vnd: 2500, spin_eligible: true },
  );

  // Already above target: the whole new order is extra.
  assert.equal(
    previewOrderExtra({
      baselineAvgPerDay: 10,
      existingDayQuantity: 0,
      orderQuantity: 5,
      ratePerExtraQue: 500,
      deliveryDate: "2026-12-10",
      weekly: { targetQuantity: 70, existingBlockQuantity: 80 },
    }).extra_que,
    5,
  );

  // Zero baseline: the block target is 0, so every que is extra.
  assert.equal(
    previewOrderExtra({
      baselineAvgPerDay: 0,
      existingDayQuantity: 0,
      orderQuantity: 3,
      ratePerExtraQue: 500,
      deliveryDate: "2026-12-10",
      weekly: { targetQuantity: 0, existingBlockQuantity: 0 },
    }).extra_que,
    3,
  );
});

test("previewOrderExtra keeps the per-day rule before 08/12", () => {
  assert.deepEqual(
    previewOrderExtra({
      baselineAvgPerDay: 4,
      existingDayQuantity: 3,
      orderQuantity: 2,
      ratePerExtraQue: 500,
      deliveryDate: "2026-12-05",
      weekly: { targetQuantity: 28, existingBlockQuantity: 3 },
    }),
    { extra_que: 1, extra_vnd: 500, spin_eligible: false },
  );
});

test("previewOrderExtra pays nothing for a weekly date without block context", () => {
  assert.deepEqual(
    previewOrderExtra({
      baselineAvgPerDay: 10,
      existingDayQuantity: 0,
      orderQuantity: 30,
      ratePerExtraQue: 1000,
      deliveryDate: "2026-12-10",
    }),
    { extra_que: 0, extra_vnd: 0, spin_eligible: true },
  );
});

test("summary response type carries the current weekly block", () => {
  const summary: DealerHeoSummary = {
    extra_que: 10,
    from_extra_vnd: 5000,
    from_spins_vnd: 0,
    bread_qty: 0,
    total_vnd: 5000,
    spin_count: 0,
    days_to_break: 15,
    recent_spins: [],
    current_week: {
      start: "2026-12-29",
      end: "2026-12-31",
      target_que: 30,
      quantity: 40,
      missing_que: 0,
      extra_que: 10,
    },
  };

  assert.equal(summary.current_week?.target_que, 30);
  assert.equal(summary.current_week?.extra_que, 10);
});

test("portal and Edge preview logic stay in sync", () => {
  assert.equal(HEO_WEEKLY_FROM, SHARED_HEO_WEEKLY_FROM);

  const cases: PreviewOrderExtraInput[] = [
    {
      baselineAvgPerDay: 4,
      existingDayQuantity: 3,
      orderQuantity: 2,
      ratePerExtraQue: 500,
    },
    {
      baselineAvgPerDay: 10,
      existingDayQuantity: 0,
      orderQuantity: 10,
      ratePerExtraQue: 500,
      deliveryDate: "2026-12-10",
      weekly: { targetQuantity: 70, existingBlockQuantity: 65 },
    },
    {
      baselineAvgPerDay: 10,
      existingDayQuantity: 0,
      orderQuantity: 5,
      ratePerExtraQue: 500,
      deliveryDate: "2026-12-10",
      weekly: { targetQuantity: 70, existingBlockQuantity: 80 },
    },
    {
      baselineAvgPerDay: 829.43,
      existingDayQuantity: 0,
      orderQuantity: 10,
      ratePerExtraQue: 500,
      deliveryDate: "2026-12-10",
      weekly: { targetQuantity: 5806.01, existingBlockQuantity: 5800 },
    },
    {
      baselineAvgPerDay: 10,
      existingDayQuantity: 0,
      orderQuantity: 30,
      ratePerExtraQue: 1000,
      deliveryDate: "2026-12-10",
    },
  ];

  for (const input of cases) {
    assert.deepEqual(previewOrderExtra(input), sharedPreviewOrderExtra(input));
  }
});
