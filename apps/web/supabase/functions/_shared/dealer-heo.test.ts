import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  computeHeoSummary,
  HEO_WEEKLY_FROM,
  heoSpinShortfall,
  heoWeekBlock,
  heoWeekEligibleDays,
  type HeoSpinInput,
  previewOrderExtra,
} from "./dealer-heo.ts";

const spin = (overrides: Partial<HeoSpinInput> = {}): HeoSpinInput => ({
  amount_vnd: 0,
  bread_qty: 0,
  prize_kind: "none",
  is_jackpot: false,
  created_at: "2026-12-02T03:00:00.000Z",
  order_id: "00000000-0000-0000-0000-000000000001",
  ...overrides,
});

Deno.test("a day below the November baseline never produces a negative amount", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 5,
    dailyQuantities: [
      { date: "2026-12-01", quantity: 2 },
      { date: "2026-12-02", quantity: 4 },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-20",
  });

  assertEquals(summary.extra_que, 0);
  assertEquals(summary.from_extra_vnd, 0);
  assertEquals(summary.total_vnd, 0);
});

Deno.test("multiple orders on the same day are summed before subtracting the baseline", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 4,
    dailyQuantities: [
      { date: "2026-12-02", quantity: 2 },
      { date: "2026-12-02", quantity: "3" },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-02",
  });

  assertEquals(summary.extra_que, 1);
  assertEquals(summary.from_extra_vnd, 500);
});

Deno.test("only days inside the campaign window count", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 2,
    dailyQuantities: [
      { date: "2026-11-30", quantity: 100 },
      { date: "2026-12-01", quantity: 5 },
      { date: "2026-12-02", quantity: 4 },
      { date: "2027-01-01", quantity: 100 },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-02",
  });

  assertEquals(summary.extra_que, 5);
  assertEquals(summary.from_extra_vnd, 2500);
});

Deno.test("baseline zero makes every que extra and requires at least one que to spin", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 0,
    dailyQuantities: [{ date: "2026-12-01", quantity: 2 }],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-01",
  });

  assertEquals(summary.extra_que, 2);
  assertEquals(summary.from_extra_vnd, 1000);
  assertEquals(previewOrderExtra({
    baselineAvgPerDay: 0,
    existingDayQuantity: 0,
    orderQuantity: 0,
    ratePerExtraQue: 500,
  }).spin_eligible, false);
});

Deno.test("summary adds spin money and bread, keeps the 5 latest spins and clamps days to break", () => {
  const spins: HeoSpinInput[] = [
    spin({
      amount_vnd: 5000,
      bread_qty: 0,
      prize_kind: "coin",
      created_at: "2026-12-01T03:00:00.000Z",
      order_id: "00000000-0000-0000-0000-000000000001",
    }),
    spin({
      amount_vnd: 10000,
      bread_qty: 0,
      prize_kind: "coin",
      created_at: "2026-12-02T03:00:00.000Z",
      order_id: "00000000-0000-0000-0000-000000000002",
    }),
    spin({
      amount_vnd: 0,
      bread_qty: 10,
      prize_kind: "bread",
      created_at: "2026-12-03T03:00:00.000Z",
      order_id: "00000000-0000-0000-0000-000000000003",
    }),
    spin({
      amount_vnd: 500000,
      prize_kind: "coin",
      is_jackpot: true,
      created_at: "2026-12-04T03:00:00.000Z",
      order_id: "00000000-0000-0000-0000-000000000004",
    }),
    spin({
      amount_vnd: 0,
      prize_kind: "none",
      created_at: "2026-12-05T03:00:00.000Z",
      order_id: "00000000-0000-0000-0000-000000000005",
    }),
    spin({
      amount_vnd: 20000,
      prize_kind: "coin",
      created_at: "2026-12-06T03:00:00.000Z",
      order_id: "00000000-0000-0000-0000-000000000006",
    }),
  ];

  const summary = computeHeoSummary({
    baselineAvgPerDay: 5,
    dailyQuantities: [
      { date: "2026-12-01", quantity: 3 },
      { date: "2026-12-02", quantity: 8 },
      { date: "2026-12-03", quantity: 5 },
      { date: "2026-12-04", quantity: 12 },
    ],
    spins,
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-20",
  });

  assertEquals(summary.extra_que, 10);
  assertEquals(summary.from_extra_vnd, 5000);
  assertEquals(summary.from_spins_vnd, 535000);
  assertEquals(summary.bread_qty, 10);
  assertEquals(summary.total_vnd, 540000);
  assertEquals(summary.spin_count, 6);
  assertEquals(summary.days_to_break, 26);
  assertEquals(summary.recent_spins.map((item) => item.order_id), [
    "00000000-0000-0000-0000-000000000006",
    "00000000-0000-0000-0000-000000000005",
    "00000000-0000-0000-0000-000000000004",
    "00000000-0000-0000-0000-000000000003",
    "00000000-0000-0000-0000-000000000002",
  ]);
  assertEquals(summary.recent_spins[1], {
    amount_vnd: 0,
    bread_qty: 0,
    prize_kind: "none",
    is_jackpot: false,
    created_at: "2026-12-05T03:00:00.000Z",
    order_id: "00000000-0000-0000-0000-000000000005",
  });

  assertEquals(computeHeoSummary({
    baselineAvgPerDay: 0,
    dailyQuantities: [],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2027-01-20",
  }).days_to_break, 0);
  assertEquals(computeHeoSummary({
    baselineAvgPerDay: 0,
    dailyQuantities: [],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2027-01-15",
  }).days_to_break, 0);
});

Deno.test("previewOrderExtra only prices the newly crossed part and checks the order threshold", () => {
  assertEquals(previewOrderExtra({
    baselineAvgPerDay: 4,
    existingDayQuantity: 3,
    orderQuantity: 2,
    ratePerExtraQue: 500,
  }), { extra_que: 1, extra_vnd: 500, spin_eligible: false });

  assertEquals(previewOrderExtra({
    baselineAvgPerDay: 4,
    existingDayQuantity: 6,
    orderQuantity: 3,
    ratePerExtraQue: 500,
  }), { extra_que: 3, extra_vnd: 1500, spin_eligible: false });

  assertEquals(previewOrderExtra({
    baselineAvgPerDay: 0,
    existingDayQuantity: 5,
    orderQuantity: 1,
    ratePerExtraQue: 500,
  }), { extra_que: 1, extra_vnd: 500, spin_eligible: true });

  assertEquals(previewOrderExtra({
    baselineAvgPerDay: 0,
    existingDayQuantity: 0,
    orderQuantity: 0,
    ratePerExtraQue: 500,
  }), { extra_que: 0, extra_vnd: 0, spin_eligible: false });

  assert(previewOrderExtra({
    baselineAvgPerDay: 2,
    existingDayQuantity: 0,
    orderQuantity: 2,
    ratePerExtraQue: 500,
  }).spin_eligible);
});

Deno.test("joinedOn only counts deliveries from the join date onward", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 2,
    dailyQuantities: [
      { date: "2026-12-01", quantity: 10 },
      { date: "2026-12-02", quantity: 5 },
      { date: "2026-12-03", quantity: 4 },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-20",
    joinedOn: "2026-12-02",
  });

  // 1/12 is before the join date and must not earn; 2/12 itself does.
  assertEquals(summary.extra_que, 5);
  assertEquals(summary.from_extra_vnd, 2500);
});

Deno.test("joinedOn after windowEnd earns no extra que", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 2,
    dailyQuantities: [{ date: "2026-12-20", quantity: 10 }],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-20",
    joinedOn: "2027-01-01",
  });

  assertEquals(summary.extra_que, 0);
  assertEquals(summary.from_extra_vnd, 0);
});

Deno.test("joinedOn null keeps the legacy calculation", () => {
  const input = {
    baselineAvgPerDay: 2,
    dailyQuantities: [
      { date: "2026-12-02", quantity: 5 },
      { date: "2026-12-03", quantity: 4 },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-20",
  };

  assertEquals(computeHeoSummary({ ...input, joinedOn: null }), computeHeoSummary(input));
});

Deno.test("heoWeekBlock anchors 7-day blocks at 08/12 and clips the last one", () => {
  assertEquals(HEO_WEEKLY_FROM, "2026-12-08");
  assertEquals(heoWeekBlock("2026-12-08", "2026-12-31"), {
    start: "2026-12-08",
    end: "2026-12-14",
    days: 7,
  });
  assertEquals(heoWeekBlock("2026-12-14", "2026-12-31")?.start, "2026-12-08");
  assertEquals(heoWeekBlock("2026-12-15", "2026-12-31"), {
    start: "2026-12-15",
    end: "2026-12-21",
    days: 7,
  });
  assertEquals(heoWeekBlock("2026-12-22", "2026-12-31"), {
    start: "2026-12-22",
    end: "2026-12-28",
    days: 7,
  });
  assertEquals(heoWeekBlock("2026-12-29", "2026-12-31"), {
    start: "2026-12-29",
    end: "2026-12-31",
    days: 3,
  });
  assertEquals(heoWeekBlock("2026-12-31", "2026-12-31"), {
    start: "2026-12-29",
    end: "2026-12-31",
    days: 3,
  });
  assertEquals(heoWeekBlock("2026-12-17", "2026-12-20"), {
    start: "2026-12-15",
    end: "2026-12-20",
    days: 6,
  });
});

Deno.test("week 01-07/12 keeps the old per-day rule", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 5,
    dailyQuantities: [
      { date: "2026-12-01", quantity: 3 },
      { date: "2026-12-02", quantity: 8 },
      { date: "2026-12-03", quantity: 5 },
      { date: "2026-12-04", quantity: 12 },
      { date: "2026-12-05", quantity: 4 },
      { date: "2026-12-06", quantity: 6 },
      { date: "2026-12-07", quantity: 2 },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-07",
  });

  // Old per-day overage: 0 + 3 + 0 + 7 + 0 + 1 + 0 = 11 (a 7-day total would be 5).
  assertEquals(summary.extra_que, 11);
  assertEquals(summary.from_extra_vnd, 5500);
  assertEquals(summary.current_week, null);
});

Deno.test("uneven daily orders inside a below-target week earn no extra (Anh Thanh case)", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 829,
    dailyQuantities: [
      { date: "2026-12-08", quantity: 1000 },
      { date: "2026-12-09", quantity: 500 },
      { date: "2026-12-10", quantity: 800 },
      { date: "2026-12-11", quantity: 1200 },
      { date: "2026-12-12", quantity: 300 },
      { date: "2026-12-13", quantity: 1000 },
      { date: "2026-12-14", quantity: 920 },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-14",
  });

  // 5720 que over the week vs 829 x 7 = 5803: no daily peak can earn.
  assertEquals(summary.extra_que, 0);
  assertEquals(summary.from_extra_vnd, 0);
  assertEquals(summary.current_week, {
    start: "2026-12-08",
    end: "2026-12-14",
    target_que: 5803,
    quantity: 5720,
    missing_que: 83,
    extra_que: 0,
  });
});

Deno.test("a weekly total above baseline x 7 earns 500d per extra que", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 10,
    dailyQuantities: [
      { date: "2026-12-08", quantity: 10 },
      { date: "2026-12-09", quantity: 20 },
      { date: "2026-12-10", quantity: 5 },
      { date: "2026-12-11", quantity: 25 },
      { date: "2026-12-12", quantity: 10 },
      { date: "2026-12-13", quantity: 15 },
      { date: "2026-12-14", quantity: 15 },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-14",
  });

  // 100 que vs 10 x 7 = 70 -> 30 extra que.
  assertEquals(summary.extra_que, 30);
  assertEquals(summary.from_extra_vnd, 15000);
  assertEquals(summary.current_week?.extra_que, 30);
});

Deno.test("weekly target keeps 0.01 que precision without float noise", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 829.43,
    dailyQuantities: [
      { date: "2026-12-08", quantity: 829 },
      { date: "2026-12-09", quantity: 829 },
      { date: "2026-12-10", quantity: 829 },
      { date: "2026-12-11", quantity: 830 },
      { date: "2026-12-12", quantity: 830 },
      { date: "2026-12-13", quantity: 830 },
      { date: "2026-12-14", quantity: 830 },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-14",
  });

  // 829.43 x 7 = 5806.01; 5807 - 5806.01 = 0.99 extra que.
  assertEquals(summary.current_week?.target_que, 5806.01);
  assertEquals(summary.extra_que, 0.99);
  assertEquals(summary.current_week?.extra_que, 0.99);
  assertEquals(summary.from_extra_vnd, 495);
});

Deno.test("last block 29-31/12 targets baseline x 3 eligible days", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 10,
    dailyQuantities: [
      { date: "2026-12-08", quantity: 70 },
      { date: "2026-12-15", quantity: 70 },
      { date: "2026-12-22", quantity: 70 },
      { date: "2026-12-29", quantity: 15 },
      { date: "2026-12-30", quantity: 15 },
      { date: "2026-12-31", quantity: 10 },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-31",
  });

  // 40 que vs 10 x 3 = 30 -> 10 extra que.
  assertEquals(summary.extra_que, 10);
  assertEquals(summary.from_extra_vnd, 5000);
  assertEquals(summary.current_week, {
    start: "2026-12-29",
    end: "2026-12-31",
    target_que: 30,
    quantity: 40,
    missing_que: 0,
    extra_que: 10,
  });
});

Deno.test("joining on 10/12 makes the block target baseline x 5 eligible days", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 10,
    dailyQuantities: [
      { date: "2026-12-08", quantity: 100 },
      { date: "2026-12-09", quantity: 100 },
      { date: "2026-12-10", quantity: 20 },
      { date: "2026-12-11", quantity: 20 },
      { date: "2026-12-12", quantity: 20 },
      { date: "2026-12-13", quantity: 10 },
      { date: "2026-12-14", quantity: 10 },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-14",
    joinedOn: "2026-12-10",
  });

  // Only 10-14/12 are eligible: 80 que vs 10 x 5 = 50 -> 30 extra que.
  assertEquals(summary.extra_que, 30);
  assertEquals(summary.from_extra_vnd, 15000);
  assertEquals(summary.current_week?.start, "2026-12-08");
  assertEquals(summary.current_week?.end, "2026-12-14");
  assertEquals(summary.current_week?.target_que, 50);
  assertEquals(summary.current_week?.quantity, 80);
  assertEquals(summary.current_week?.extra_que, 30);
});

Deno.test("zero baseline makes every que in a weekly block extra", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 0,
    dailyQuantities: [
      { date: "2026-12-08", quantity: 5 },
      { date: "2026-12-09", quantity: 7 },
      { date: "2026-12-10", quantity: 8 },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-10",
  });

  assertEquals(summary.extra_que, 20);
  assertEquals(summary.from_extra_vnd, 10000);
  assertEquals(summary.current_week?.target_que, 0);
  assertEquals(summary.current_week?.missing_que, 0);
  assertEquals(summary.current_week?.extra_que, 20);
});

Deno.test("the in-progress week uses the whole block target and counts its current total", () => {
  const summary = computeHeoSummary({
    baselineAvgPerDay: 10,
    dailyQuantities: [
      { date: "2026-12-08", quantity: 40 },
      { date: "2026-12-09", quantity: 30 },
      { date: "2026-12-10", quantity: 30 },
    ],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-10",
  });

  // The week is only 3 days old but its total already beats 10 x 7 = 70.
  assertEquals(summary.extra_que, 30);
  assertEquals(summary.current_week?.quantity, 100);
  assertEquals(summary.current_week?.target_que, 70);
  assertEquals(summary.current_week?.extra_que, 30);
});

Deno.test("preview for a weekly delivery prices only the new overage past the block target", () => {
  assertEquals(previewOrderExtra({
    baselineAvgPerDay: 10,
    existingDayQuantity: 0,
    orderQuantity: 10,
    ratePerExtraQue: 500,
    deliveryDate: "2026-12-10",
    weekly: { targetQuantity: 70, existingBlockQuantity: 65 },
  }), { extra_que: 5, extra_vnd: 2500, spin_eligible: true });

  // Once the block is already above target, the whole new order is extra.
  assertEquals(previewOrderExtra({
    baselineAvgPerDay: 10,
    existingDayQuantity: 0,
    orderQuantity: 5,
    ratePerExtraQue: 500,
    deliveryDate: "2026-12-10",
    weekly: { targetQuantity: 70, existingBlockQuantity: 80 },
  }).extra_que, 5);

  // Before 08/12 the weekly context is ignored and the day rule still applies.
  assertEquals(previewOrderExtra({
    baselineAvgPerDay: 4,
    existingDayQuantity: 3,
    orderQuantity: 2,
    ratePerExtraQue: 500,
    deliveryDate: "2026-12-05",
    weekly: { targetQuantity: 28, existingBlockQuantity: 3 },
  }), { extra_que: 1, extra_vnd: 500, spin_eligible: false });
});

Deno.test("preview for a weekly date without block context never falls back to per-day", () => {
  assertEquals(previewOrderExtra({
    baselineAvgPerDay: 10,
    existingDayQuantity: 0,
    orderQuantity: 30,
    ratePerExtraQue: 1000,
    deliveryDate: "2026-12-10",
  }), { extra_que: 0, extra_vnd: 0, spin_eligible: true });
});

Deno.test("an impossible date can never become a one-day weekly target", () => {
  assertEquals(heoWeekEligibleDays({
    start: "2026-02-23",
    end: "2026-03-01",
    days: 7,
  }, "2026-02-30"), 0);
  assertEquals(heoWeekEligibleDays({
    start: "2026-12-08",
    end: "2026-12-14",
    days: 7,
  }, "2026-12-10"), 5);
  assertEquals(heoWeekBlock("2026-02-30", "2026-03-01"), null);

  const summary = computeHeoSummary({
    baselineAvgPerDay: 10,
    dailyQuantities: [{ date: "2026-12-10", quantity: 500 }],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-11-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
    today: "2026-12-10",
    joinedOn: "2026-12-32",
  });
  assertEquals(summary.extra_que, 0);
  assertEquals(summary.current_week, null);
});

Deno.test("current_week is null when today is outside the window or before 08/12", () => {
  const base = {
    baselineAvgPerDay: 2,
    dailyQuantities: [],
    spins: [],
    ratePerExtraQue: 500,
    windowStart: "2026-12-01",
    windowEnd: "2026-12-31",
    breakOn: "2027-01-15",
  };

  assertEquals(computeHeoSummary({ ...base, today: "2026-12-07" }).current_week, null);
  assertEquals(computeHeoSummary({ ...base, today: "2027-01-01" }).current_week, null);
  assertEquals(computeHeoSummary({ ...base, today: "2026-12-09" }).current_week?.start, "2026-12-08");
});

Deno.test("heoSpinShortfall rounds the baseline up and reports missing que", () => {
  assertEquals(heoSpinShortfall({ baselineAvgPerDay: 123.4, orderQuantity: 0 }), {
    required_quantity: 124,
    missing_quantity: 124,
  });
  assertEquals(heoSpinShortfall({ baselineAvgPerDay: 0, orderQuantity: 0 }), {
    required_quantity: 1,
    missing_quantity: 1,
  });
  assertEquals(heoSpinShortfall({ baselineAvgPerDay: 123.4, orderQuantity: 130 }), {
    required_quantity: 124,
    missing_quantity: 0,
  });
});
