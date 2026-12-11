import { test } from "node:test";
import assert from "node:assert/strict";

import { buildCashForecast } from "./cash-forecast.ts";
import type { FinanceCashForecastInputs } from "./types.ts";

// Fixed fixture: Wednesday 2027-01-13, so week 1 is a partial 5-day week.
//
// Sales window for the run-rate is the 42 days ending 2027-01-13
// (2026-12-03 .. 2027-01-13):
//   b2b   = 4,200,000 (2026-12-20) + 420,000 (2027-01-13) = 4,620,000
//           -> 110,000 / day = 770,000 / week
//   other =   700,000 (2026-12-20) + 140,000 (2027-01-13) =   840,000
//           -> 20,000 / day = 140,000 / week
//
// b2b delay is 30 days, other delay is 0. Overdue approved payables spread
// over weeks 1-4. Supplier run-rate = 3,500,000 / 8 weeks = 437,500 / week.
// Payroll uses the two most recent complete months with a value > 0:
// Nov 2026 = 0 is ignored, Dec 2026 = 30,000,000, split over days 5 and 20.
const INPUTS: FinanceCashForecastInputs = {
  today: "2027-01-13",
  settings: {
    opening_cash: 20_000_000,
    opening_date: "2027-01-13",
    min_cash: 50_000_000,
    b2b_delay_days: 30,
    other_delay_days: 0,
    payroll_monthly_override: null,
    payroll_days: [5, 20],
    pending_max_age_days: 30,
  },
  items: [
    {
      id: "monthly-31",
      label: "Monthly rent",
      direction: "out",
      amount: 3_100_000,
      due_date: "2027-01-31",
      repeat: "monthly",
      created_at: "2027-01-01T00:00:00Z",
    },
    {
      id: "one-off-in",
      label: "Expected customer receipt",
      direction: "in",
      amount: 2_000_000,
      due_date: "2027-02-10",
      repeat: "none",
      created_at: "2027-01-01T00:00:00Z",
    },
    {
      id: "one-off-out",
      label: "Expected service fee",
      direction: "out",
      amount: 500_000,
      due_date: "2027-01-20",
      repeat: "none",
      created_at: "2027-01-01T00:00:00Z",
    },
    {
      id: "overdue-one-off",
      label: "Already happened",
      direction: "out",
      amount: 7_000_000,
      due_date: "2027-01-01",
      repeat: "none",
      created_at: "2026-12-01T00:00:00Z",
    },
  ],
  bank_balance: { amount: 15_000_000, date: "2027-01-10" },
  sales_daily: [
    { date: "2026-12-20", segment: "b2b", amount: 4_200_000 },
    { date: "2026-12-20", segment: "other", amount: 700_000 },
    { date: "2027-01-13", segment: "b2b", amount: 420_000 },
    { date: "2027-01-13", segment: "other", amount: 140_000 },
  ],
  payments_weekly: [
    { week_start: "2026-11-16", amount: 0 },
    { week_start: "2026-11-23", amount: 0 },
    { week_start: "2026-11-30", amount: 0 },
    { week_start: "2026-12-07", amount: 0 },
    { week_start: "2026-12-14", amount: 0 },
    { week_start: "2026-12-21", amount: 0 },
    { week_start: "2026-12-28", amount: 0 },
    { week_start: "2027-01-04", amount: 3_500_000 },
  ],
  payroll_monthly: [
    { month: "2026-10", amount: 30_000_000 },
    { month: "2026-11", amount: 0 },
    { month: "2026-12", amount: 30_000_000 },
  ],
  payables: [
    {
      id: "overdue-approved",
      request_number: "PR-001",
      supplier_name: "Supplier A",
      status: "approved",
      remaining: 4_000_000,
      created_date: "2026-12-01",
      due_date: "2027-01-01",
    },
    {
      id: "future-approved",
      request_number: "PR-002",
      supplier_name: "Supplier B",
      status: "approved",
      remaining: 2_000_000,
      created_date: "2027-01-02",
      due_date: "2027-01-26",
    },
    {
      id: "recent-pending",
      request_number: "PR-003",
      supplier_name: "Supplier C",
      status: "pending",
      remaining: 1_500_000,
      created_date: "2027-01-05",
      due_date: "2027-01-19",
    },
    {
      id: "old-pending",
      request_number: "PR-004",
      supplier_name: "Supplier D",
      status: "pending",
      remaining: 9_000_000,
      created_date: "2026-11-01",
      due_date: "2026-12-15",
    },
  ],
  old_pending_total: 5_000_000,
  old_pending_count: 1,
};

test("builds the eight-week table from the fixed fixture", () => {
  const result = buildCashForecast(INPUTS);

  assert.equal(result.weeks.length, 8);
  assert.deepEqual(
    result.weeks.map((week) => [week.start, week.end]),
    [
      ["2027-01-13", "2027-01-17"],
      ["2027-01-18", "2027-01-24"],
      ["2027-01-25", "2027-01-31"],
      ["2027-02-01", "2027-02-07"],
      ["2027-02-08", "2027-02-14"],
      ["2027-02-15", "2027-02-21"],
      ["2027-02-22", "2027-02-28"],
      ["2027-03-01", "2027-03-07"],
    ],
  );

  assert.deepEqual(
    result.weeks.map((week) => [
      week.inSales,
      week.inB2b,
      week.inOther,
      week.outSuppliers,
      week.outPayroll,
      week.outOther,
      week.net,
    ]),
    [
      [220_000, 0, 220_000, 1_000_000, 0, 0, -780_000],
      [4_340_000, 4_200_000, 140_000, 2_500_000, 15_000_000, 500_000, -13_660_000],
      [140_000, 0, 140_000, 3_000_000, 0, 3_100_000, -5_960_000],
      [140_000, 0, 140_000, 1_000_000, 15_000_000, 0, -15_860_000],
      [2_780_000, 640_000, 2_140_000, 437_500, 0, 0, 2_342_500],
      [910_000, 770_000, 140_000, 437_500, 15_000_000, 0, -14_527_500],
      [910_000, 770_000, 140_000, 437_500, 0, 3_100_000, -2_627_500],
      [910_000, 770_000, 140_000, 437_500, 15_000_000, 0, -14_527_500],
    ],
  );

  assert.deepEqual(
    result.weeks.map((week) => [week.opening, week.closing]),
    [
      [20_000_000, 19_220_000],
      [19_220_000, 5_560_000],
      [5_560_000, -400_000],
      [-400_000, -16_260_000],
      [-16_260_000, -13_917_500],
      [-13_917_500, -28_445_000],
      [-28_445_000, -31_072_500],
      [-31_072_500, -45_600_000],
    ],
  );

  // The first week is already below the 50,000,000 minimum.
  assert.equal(result.firstShortWeek, "2027-01-13");
  assert.deepEqual(result.lowest, { start: "2027-03-01", closing: -45_600_000 });
  assert.ok(result.weeks.every((week) => week.belowMin === true));
  assert.equal(result.openingBalanceStale, false);

  assert.deepEqual(result.assumptions, {
    weeklySalesB2b: 770_000,
    weeklySalesOther: 140_000,
    weeklySupplierRunRate: 437_500,
    payrollMonthly: 30_000_000,
  });
});

test("excludes old pending payables and reports them separately", () => {
  const result = buildCashForecast(INPUTS);

  // One pending row older than 30 days plus the separately summarised
  // pending debt older than 180 days.
  assert.equal(result.excludedPayables.count, 2);
  assert.equal(result.excludedPayables.total, 14_000_000);
  assert.equal(result.excludedPayables.rows.length, 1);
  assert.equal(result.excludedPayables.rows[0].id, "old-pending");
  assert.equal(result.excludedPayables.oldPendingCount, 1);
  assert.equal(result.excludedPayables.oldPendingTotal, 5_000_000);
});

test("b2b 30-day delay uses the actual figure, then the run-rate", () => {
  const result = buildCashForecast(INPUTS);

  // 2027-01-19 cash comes from the actual 2026-12-20 sale (4,200,000).
  assert.equal(result.weeks[1].inB2b, 4_200_000);
  // Week 5 spans source dates 2027-01-09 .. 2027-01-15: only 2027-01-13 is
  // an actual figure (420,000); the following two days use the 110,000 rate.
  assert.equal(result.weeks[4].inB2b, 640_000);
  assert.equal(result.weeks[5].inB2b, 770_000);
});

test("overdue approved payable is spread over the first four weeks", () => {
  const result = buildCashForecast(INPUTS);

  // Supplier out is max(payables in the week, prorated run-rate), so the
  // 1,000,000 weekly spread is visible in weeks 2 and 3 (weeks 1 and 4 are
  // below the supplier run-rate).
  assert.equal(result.weeks[1].outSuppliers, 2_500_000); // 1,000,000 + 1,500,000
  assert.equal(result.weeks[2].outSuppliers, 3_000_000); // 1,000,000 + 2,000,000
  assert.equal(result.weeks[4].outSuppliers, 437_500);
});

test("spreads an overdue payable equally across weeks 1-4", () => {
  const result = buildCashForecast({
    today: "2027-01-13",
    settings: {
      opening_cash: 0,
      opening_date: null,
      min_cash: 0,
      b2b_delay_days: 30,
      other_delay_days: 0,
      payroll_monthly_override: 0,
      payroll_days: [5, 20],
      pending_max_age_days: 30,
    },
    items: [],
    bank_balance: null,
    sales_daily: [],
    payments_weekly: [
      { week_start: "2026-11-16", amount: 0 },
      { week_start: "2026-11-23", amount: 0 },
      { week_start: "2026-11-30", amount: 0 },
      { week_start: "2026-12-07", amount: 0 },
      { week_start: "2026-12-14", amount: 0 },
      { week_start: "2026-12-21", amount: 0 },
      { week_start: "2026-12-28", amount: 0 },
      { week_start: "2027-01-04", amount: 0 },
    ],
    payroll_monthly: [],
    payables: [
      {
        id: "overdue",
        request_number: "PR-OVERDUE",
        supplier_name: "Supplier A",
        status: "approved",
        remaining: 4_000_000,
        created_date: "2026-12-01",
        due_date: "2027-01-01",
      },
    ],
    old_pending_total: 0,
    old_pending_count: 0,
  });

  assert.deepEqual(
    result.weeks.map((week) => week.outSuppliers),
    [1_000_000, 1_000_000, 1_000_000, 1_000_000, 0, 0, 0, 0],
  );
});

test("payroll days fall in the week that contains them", () => {
  const result = buildCashForecast(INPUTS);

  // 2027-01-05 is before today and skipped; Jan 20, Feb 5, Feb 20 and Mar 5
  // each carry half of the 30,000,000 monthly amount.
  assert.deepEqual(
    result.weeks.map((week) => week.outPayroll),
    [0, 15_000_000, 0, 15_000_000, 0, 15_000_000, 0, 15_000_000],
  );
});

test("monthly item on day 31 is clamped to the end of February", () => {
  const result = buildCashForecast(INPUTS);

  assert.deepEqual(
    result.weeks.map((week) => week.outOther),
    [0, 500_000, 3_100_000, 0, 0, 0, 3_100_000, 0],
  );
  // The expected one-off inflow sits in the week containing 2027-02-10.
  assert.equal(result.weeks[4].inOther, 2_140_000);
});

test("null opening cash keeps net but returns no invented balance", () => {
  const result = buildCashForecast({
    ...INPUTS,
    settings: { ...INPUTS.settings, opening_cash: null },
  });

  assert.deepEqual(
    result.weeks.map((week) => [week.opening, week.closing, week.belowMin]),
    Array.from({ length: 8 }, () => [null, null, null]),
  );
  assert.equal(result.lowest, null);
  assert.equal(result.firstShortWeek, null);
  assert.equal(result.openingBalanceStale, false);
  assert.deepEqual(
    result.weeks.map((week) => week.net),
    [-780_000, -13_660_000, -5_960_000, -15_860_000, 2_342_500, -14_527_500, -2_627_500, -14_527_500],
  );
});

test("ignores an old opening date instead of treating it as today's cash", () => {
  const result = buildCashForecast({
    ...INPUTS,
    settings: { ...INPUTS.settings, opening_date: "2026-11-15" },
  });

  assert.equal(result.openingBalanceStale, true);
  assert.deepEqual(
    result.weeks.map((week) => [week.opening, week.closing, week.belowMin]),
    Array.from({ length: 8 }, () => [null, null, null]),
  );
  assert.equal(result.lowest, null);
  assert.equal(result.firstShortWeek, null);
  assert.deepEqual(
    result.weeks.map((week) => week.net),
    [-780_000, -13_660_000, -5_960_000, -15_860_000, 2_342_500, -14_527_500, -2_627_500, -14_527_500],
  );
});

test("uses each segment's own last sales date for the run-rate", () => {
  const result = buildCashForecast({
    ...INPUTS,
    sales_daily: [
      { date: "2027-01-03", segment: "b2b", amount: 420_000 },
      { date: "2027-01-13", segment: "other", amount: 140_000 },
    ],
    payments_weekly: [
      { week_start: "2026-11-16", amount: 0 },
      { week_start: "2026-11-23", amount: 0 },
      { week_start: "2026-11-30", amount: 0 },
      { week_start: "2026-12-07", amount: 0 },
      { week_start: "2026-12-14", amount: 0 },
      { week_start: "2026-12-21", amount: 0 },
      { week_start: "2026-12-28", amount: 0 },
      { week_start: "2027-01-04", amount: 0 },
    ],
    payroll_monthly: [],
    payables: [],
    items: [],
    settings: { ...INPUTS.settings, payroll_monthly_override: 0 },
  });

  // The b2b run-rate is 420,000 / 42 = 10,000/day, ending on 2027-01-03.
  // Week 4 (2027-02-01 .. 02-07) maps to 2027-01-02 .. 01-08: the actual
  // 420,000 on 01-03 plus five days of run-rate for the not-yet-posted days.
  assert.equal(result.weeks[3].inB2b, 470_000);
  // The shared-date mistake would have used 420,000 for the whole week.
  assert.notEqual(result.weeks[3].inB2b, 420_000);
});

test("uses the third month when the two latest months have no payroll", () => {
  const result = buildCashForecast({
    ...INPUTS,
    payroll_monthly: [
      { month: "2026-10", amount: 30_000_000 },
      { month: "2026-11", amount: 0 },
      { month: "2026-12", amount: 0 },
    ],
  });

  assert.equal(result.assumptions.payrollMonthly, 30_000_000);
  assert.deepEqual(
    result.weeks.map((week) => week.outPayroll),
    [0, 15_000_000, 0, 15_000_000, 0, 15_000_000, 0, 15_000_000],
  );
});

test("treats opening cash without a date as stale", () => {
  const result = buildCashForecast({
    ...INPUTS,
    settings: { ...INPUTS.settings, opening_date: null },
  });

  assert.equal(result.openingBalanceStale, true);
  assert.deepEqual(
    result.weeks.map((week) => [week.opening, week.closing, week.belowMin]),
    Array.from({ length: 8 }, () => [null, null, null]),
  );
  assert.equal(result.lowest, null);
  assert.equal(result.firstShortWeek, null);
});

test("does not project a segment that has stopped selling", () => {
  const result = buildCashForecast({
    ...INPUTS,
    sales_daily: [
      // Last B2B sale is 100 days before today.
      { date: "2026-10-05", segment: "b2b", amount: 4_200_000 },
      { date: "2027-01-13", segment: "other", amount: 140_000 },
    ],
    payments_weekly: [
      { week_start: "2026-11-16", amount: 0 },
      { week_start: "2026-11-23", amount: 0 },
      { week_start: "2026-11-30", amount: 0 },
      { week_start: "2026-12-07", amount: 0 },
      { week_start: "2026-12-14", amount: 0 },
      { week_start: "2026-12-21", amount: 0 },
      { week_start: "2026-12-28", amount: 0 },
      { week_start: "2027-01-04", amount: 0 },
    ],
    payroll_monthly: [],
    payables: [],
    items: [],
    settings: { ...INPUTS.settings, payroll_monthly_override: 0 },
  });

  assert.equal(result.assumptions.weeklySalesB2b, 0);
  assert.deepEqual(
    result.weeks.map((week) => week.inB2b),
    [0, 0, 0, 0, 0, 0, 0, 0],
  );
});

test("does not understate payroll when the latest month is partial", () => {
  const result = buildCashForecast({
    ...INPUTS,
    payroll_monthly: [
      { month: "2026-11", amount: 300_000_000 },
      { month: "2026-12", amount: 40_000_000 },
    ],
  });

  assert.equal(result.assumptions.payrollMonthly, 300_000_000);
  assert.deepEqual(
    result.weeks.map((week) => week.outPayroll),
    [0, 150_000_000, 0, 150_000_000, 0, 150_000_000, 0, 150_000_000],
  );
});

test("prorates the supplier run-rate for the partial first week", () => {
  const result = buildCashForecast({
    today: "2027-01-13",
    settings: {
      opening_cash: 0,
      opening_date: null,
      min_cash: 0,
      b2b_delay_days: 30,
      other_delay_days: 0,
      payroll_monthly_override: null,
      payroll_days: [5, 20],
      pending_max_age_days: 30,
    },
    items: [],
    bank_balance: null,
    sales_daily: [],
    payments_weekly: [
      { week_start: "2026-11-16", amount: 0 },
      { week_start: "2026-11-23", amount: 0 },
      { week_start: "2026-11-30", amount: 0 },
      { week_start: "2026-12-07", amount: 0 },
      { week_start: "2026-12-14", amount: 0 },
      { week_start: "2026-12-21", amount: 0 },
      { week_start: "2026-12-28", amount: 0 },
      { week_start: "2027-01-04", amount: 3_500_000 },
    ],
    payroll_monthly: [],
    payables: [],
    old_pending_total: 0,
    old_pending_count: 0,
  });

  // 437,500 * 5/7 = 312,500 for the partial first week, then full weeks.
  assert.equal(result.weeks[0].outSuppliers, 312_500);
  assert.equal(result.weeks[1].outSuppliers, 437_500);
});

test("a cash figure stays usable for seven days, not eight", () => {
  const at = (opening_date: string) =>
    buildCashForecast({ ...INPUTS, settings: { ...INPUTS.settings, opening_date } });
  assert.equal(at("2027-01-06").openingBalanceStale, false);
  assert.equal(at("2027-01-05").openingBalanceStale, true);
});
