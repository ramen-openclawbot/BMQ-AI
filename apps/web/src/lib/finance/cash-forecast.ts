import type {
  FinanceCashForecastInputs,
  FinanceCashForecastResult,
  FinanceCashForecastWeek,
  FinanceCashPayable,
  FinanceCashSalesSegment,
} from "./types.ts";

/**
 * Pure eight-week (up to thirteen) cash forecast.
 *
 * No runtime imports: `node --experimental-strip-types` can execute this file
 * directly. All money is VND and every output amount is rounded to a whole VND.
 *
 * Assumptions that are not obvious from the field names:
 * - Week 1 starts on `inputs.today` and ends on the coming Sunday. Every later
 *   week is Monday-Sunday.
 * - `inOther` contains other-segment sales plus expected one-off/monthly
 *   inflows. `outOther` contains expected one-off/monthly outflows.
 * - When `opening_cash` is null the forecast still computes net cash movement,
 *   but opening/closing/belowMin/lowest/firstShortWeek are null instead of
 *   inventing a balance.
 * - `opening_cash` is used as today's opening for up to 7 days after
 *   `opening_date`. A missing or older date sets `openingBalanceStale` and
 *   leaves the balance fields null instead of reusing a stale balance.
 */

const DAY_MS = 86_400_000;
const RUN_RATE_DAYS = 42;
const SALES_HISTORY_DAYS = 120;
const PAYMENTS_HISTORY_WEEKS = 8;
const MAX_WEEKS = 13;
const OPENING_CASH_VALID_DAYS = 7;
// A segment whose last sale is older than this is treated as stopped rather
// than projected forward from an old 42-day average.
const MAX_SEGMENT_POSTING_LAG_DAYS = 60;

interface WeekRange {
  start: string;
  end: string;
}

function round(value: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(number);
}

function toUtcDate(iso: string): Date {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(Date.UTC(year, (month ?? 1) - 1, day ?? 1));
}

function toIso(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDays(iso: string, days: number): string {
  const date = toUtcDate(iso);
  date.setUTCDate(date.getUTCDate() + days);
  return toIso(date);
}

function daysBetween(from: string, to: string): number {
  return Math.round((toUtcDate(to).getTime() - toUtcDate(from).getTime()) / DAY_MS);
}

/** Monday = 1 ... Sunday = 7. */
function isoWeekday(iso: string): number {
  const day = toUtcDate(iso).getUTCDay();
  return day === 0 ? 7 : day;
}

function monthStart(iso: string): string {
  return `${iso.slice(0, 7)}-01`;
}

function addMonths(iso: string, months: number): string {
  const date = toUtcDate(monthStart(iso));
  date.setUTCMonth(date.getUTCMonth() + months);
  return toIso(date);
}

function daysInMonth(iso: string): number {
  const date = toUtcDate(monthStart(iso));
  date.setUTCMonth(date.getUTCMonth() + 1);
  date.setUTCDate(0);
  return date.getUTCDate();
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function clampedDate(monthIso: string, dayOfMonth: number): string {
  const day = Math.min(dayOfMonth, daysInMonth(monthIso));
  return `${monthIso.slice(0, 7)}-${pad2(day)}`;
}

/** Split a whole amount into `parts` integer pieces that sum back to it. */
function splitEvenly(amount: number, parts: number): number[] {
  const total = Math.max(0, round(amount));
  if (parts <= 0) return [];
  const base = Math.floor(total / parts);
  const remainder = total - base * parts;
  return Array.from({ length: parts }, (_, index) => base + (index < remainder ? 1 : 0));
}

function indexOrNull(weeks: WeekRange[], iso: string): number | null {
  for (let index = 0; index < weeks.length; index += 1) {
    if (iso >= weeks[index].start && iso <= weeks[index].end) return index;
  }
  return null;
}

function resolveWeeks(today: string, requested: number | undefined): WeekRange[] {
  const raw = Math.floor(Number(requested ?? 8));
  const count = Math.min(MAX_WEEKS, Math.max(1, Number.isFinite(raw) ? raw : 8));

  const firstEnd = addDays(today, 7 - isoWeekday(today));
  const weeks: WeekRange[] = [{ start: today, end: firstEnd }];

  let start = addDays(firstEnd, 1);
  while (weeks.length < count) {
    const end = addDays(start, 6);
    weeks.push({ start, end });
    start = addDays(end, 1);
  }

  return weeks;
}

function salesOnDay(
  iso: string,
  delayDays: number,
  segment: FinanceCashSalesSegment,
  lastSalesDate: string | null,
  runRate: number,
  salesByDate: Map<string, { b2b: number; other: number }>,
): number {
  if (!lastSalesDate) return 0;
  const sourceDate = addDays(iso, -delayDays);
  if (sourceDate > lastSalesDate) return runRate;
  return salesByDate.get(sourceDate)?.[segment] ?? 0;
}

export function buildCashForecast(
  inputs: FinanceCashForecastInputs,
  options: { weeks?: number } = {},
): FinanceCashForecastResult {
  const today = inputs.today;
  const settings = inputs.settings;
  const weekRanges = resolveWeeks(today, options.weeks);

  // ---------------------------------------------------------------------
  // Sales run-rates from the 42 days ending at each segment's own last sales
  // date. Posting can lag for one segment (for example B2B) while the other
  // segment is already current, so the dates must not be shared.
  // ---------------------------------------------------------------------
  const salesByDate = new Map<string, { b2b: number; other: number }>();
  const lastSalesDateBySegment: Record<FinanceCashSalesSegment, string | null> = {
    b2b: null,
    other: null,
  };

  for (const row of inputs.sales_daily ?? []) {
    if (!row?.date) continue;
    const segment: FinanceCashSalesSegment = row.segment === "b2b" ? "b2b" : "other";
    const bucket = salesByDate.get(row.date) ?? { b2b: 0, other: 0 };
    bucket[segment] += Number(row.amount) || 0;
    salesByDate.set(row.date, bucket);

    const last = lastSalesDateBySegment[segment];
    if (!last || row.date > last) lastSalesDateBySegment[segment] = row.date;
  }

  function windowTotal(segment: FinanceCashSalesSegment, last: string | null): number {
    if (!last) return 0;
    const windowStart = addDays(last, -(RUN_RATE_DAYS - 1));
    let total = 0;
    for (const [date, bucket] of salesByDate) {
      if (date < windowStart || date > last) continue;
      total += bucket[segment];
    }
    return total;
  }

  function dailyRunRate(segment: FinanceCashSalesSegment): number {
    const last = lastSalesDateBySegment[segment];
    if (!last) return 0;
    if (daysBetween(last, today) > MAX_SEGMENT_POSTING_LAG_DAYS) return 0;
    return windowTotal(segment, last) / RUN_RATE_DAYS;
  }

  const dailyB2b = dailyRunRate("b2b");
  const dailyOther = dailyRunRate("other");

  const inB2bByWeek = new Array<number>(weekRanges.length).fill(0);
  const salesOtherByWeek = new Array<number>(weekRanges.length).fill(0);

  for (let weekIndex = 0; weekIndex < weekRanges.length; weekIndex += 1) {
    const { start, end } = weekRanges[weekIndex];
    for (let cursor = start; cursor <= end; cursor = addDays(cursor, 1)) {
      inB2bByWeek[weekIndex] += salesOnDay(
        cursor,
        Number(settings.b2b_delay_days ?? 30),
        "b2b",
        lastSalesDateBySegment.b2b,
        dailyB2b,
        salesByDate,
      );
      salesOtherByWeek[weekIndex] += salesOnDay(
        cursor,
        Number(settings.other_delay_days ?? 0),
        "other",
        lastSalesDateBySegment.other,
        dailyOther,
        salesByDate,
      );
    }
  }

  // ---------------------------------------------------------------------
  // Supplier run-rate and payables.
  // ---------------------------------------------------------------------
  const paymentWeeks = inputs.payments_weekly ?? [];
  const weeklySupplierRunRate = paymentWeeks.length
    ? paymentWeeks.reduce((sum, row) => sum + (Number(row.amount) || 0), 0) /
      paymentWeeks.length
    : 0;

  const includedPayables: FinanceCashPayable[] = [];
  const excludedPayableRows: FinanceCashPayable[] = [];
  const maxPendingAgeDays = Number(settings.pending_max_age_days ?? 30);

  for (const payable of inputs.payables ?? []) {
    if (payable.status === "approved") {
      includedPayables.push(payable);
    } else if (payable.status === "pending") {
      const age = daysBetween(payable.created_date, today);
      if (age <= maxPendingAgeDays) includedPayables.push(payable);
      else excludedPayableRows.push(payable);
    }
  }

  const payablesByWeek = new Array<number>(weekRanges.length).fill(0);

  for (const payable of includedPayables) {
    const remaining = round(payable.remaining);
    if (remaining <= 0) continue;

    if (payable.due_date < today) {
      // Overdue: spread evenly over the first four weeks of the forecast.
      const spreadWeeks = Math.min(4, weekRanges.length);
      const parts = splitEvenly(remaining, spreadWeeks);
      for (let index = 0; index < spreadWeeks; index += 1) {
        payablesByWeek[index] += parts[index];
      }
    } else {
      const index = indexOrNull(weekRanges, payable.due_date);
      if (index !== null) payablesByWeek[index] += remaining;
    }
  }

  // ---------------------------------------------------------------------
  // Payroll.
  // ---------------------------------------------------------------------
  let payrollMonthly = 0;
  if (settings.payroll_monthly_override !== null && settings.payroll_monthly_override !== undefined) {
    payrollMonthly = Number(settings.payroll_monthly_override) || 0;
  } else {
    const months = [...(inputs.payroll_monthly ?? [])].sort((a, b) =>
      String(a.month).localeCompare(String(b.month)),
    );
    // The RPC returns the last three complete months. Drop zero months first,
    // then take the larger of the two most recent months with payroll. Using
    // the larger value avoids understating the estimate when the latest month
    // only has one payroll group created so far.
    const basis = months
      .map((row) => Number(row.amount) || 0)
      .filter((amount) => amount > 0)
      .slice(-2);
    payrollMonthly = basis.length ? Math.max(...basis) : 0;
  }

  const payrollDays = (settings.payroll_days ?? [])
    .map((day) => Math.floor(Number(day)))
    .filter((day) => Number.isFinite(day) && day >= 1 && day <= 28);

  const payrollParts = splitEvenly(payrollMonthly, payrollDays.length);
  const payrollByWeek = new Array<number>(weekRanges.length).fill(0);

  if (payrollDays.length && payrollMonthly > 0) {
    const forecastEnd = weekRanges[weekRanges.length - 1].end;
    let monthCursor = monthStart(today);
    const endMonth = monthStart(forecastEnd);

    while (monthCursor <= endMonth) {
      for (let dayIndex = 0; dayIndex < payrollDays.length; dayIndex += 1) {
        const occurrence = clampedDate(monthCursor, payrollDays[dayIndex]);
        if (occurrence < today) continue;
        const index = indexOrNull(weekRanges, occurrence);
        if (index !== null) payrollByWeek[index] += payrollParts[dayIndex];
      }
      monthCursor = addMonths(monthCursor, 1);
    }
  }

  // ---------------------------------------------------------------------
  // Expected one-off and monthly items.
  // ---------------------------------------------------------------------
  const inItemsByWeek = new Array<number>(weekRanges.length).fill(0);
  const outItemsByWeek = new Array<number>(weekRanges.length).fill(0);

  for (const item of inputs.items ?? []) {
    const amount = round(item.amount);
    if (amount <= 0) continue;
    const target = item.direction === "in" ? inItemsByWeek : outItemsByWeek;

    if ((item.repeat ?? "none") === "monthly") {
      const dueDate = item.due_date;
      const dayOfMonth = Number(dueDate.slice(8, 10));
      const endMonth = monthStart(weekRanges[weekRanges.length - 1].end);
      let monthCursor = monthStart(dueDate);

      while (monthCursor <= endMonth) {
        const occurrence = clampedDate(monthCursor, dayOfMonth);
        if (occurrence >= dueDate) {
          const index = indexOrNull(weekRanges, occurrence);
          if (index !== null) target[index] += amount;
        }
        monthCursor = addMonths(monthCursor, 1);
      }
    } else {
      // An overdue one-off has already happened and is ignored.
      if (item.due_date < today) continue;
      const index = indexOrNull(weekRanges, item.due_date);
      if (index !== null) target[index] += amount;
    }
  }

  // ---------------------------------------------------------------------
  // Assemble weeks.
  // ---------------------------------------------------------------------
  const hasOpeningCash = settings.opening_cash !== null && settings.opening_cash !== undefined;
  // opening_cash is a balance captured on opening_date. Treat a non-today date
  // as stale instead of pretending that old balance is today's cash.
  const openingDate = settings.opening_date ?? null;
  const openingAge = openingDate === null ? null : daysBetween(openingDate, today);
  const openingBalanceStale =
    hasOpeningCash && (openingAge === null || openingAge < 0 || openingAge > OPENING_CASH_VALID_DAYS);
  const hasOpening = hasOpeningCash && !openingBalanceStale;
  let runningOpening = hasOpening ? round(settings.opening_cash) : null;
  const minCash = Number(settings.min_cash);
  const weeks: FinanceCashForecastWeek[] = [];

  for (let index = 0; index < weekRanges.length; index += 1) {
    const { start, end } = weekRanges[index];

    const inB2b = round(inB2bByWeek[index]);
    const inOther = round(salesOtherByWeek[index] + inItemsByWeek[index]);
    const inSales = inB2b + inOther;
    const daysInWeek = daysBetween(start, end) + 1;
    const supplierRunRate = round((weeklySupplierRunRate * daysInWeek) / 7);
    const outSuppliers = Math.max(round(payablesByWeek[index]), supplierRunRate);
    const outPayroll = round(payrollByWeek[index]);
    const outOther = round(outItemsByWeek[index]);
    const net = inSales - outSuppliers - outPayroll - outOther;
    const closing = runningOpening === null ? null : runningOpening + net;
    const belowMin = closing === null ? null : closing < minCash;

    weeks.push({
      start,
      end,
      opening: runningOpening,
      inSales,
      inB2b,
      inOther,
      outSuppliers,
      outPayroll,
      outOther,
      net,
      closing,
      belowMin,
    });

    runningOpening = closing;
  }

  let lowest: { start: string; closing: number } | null = null;
  if (hasOpening) {
    for (const week of weeks) {
      if (week.closing === null) continue;
      if (lowest === null || week.closing < lowest.closing) {
        lowest = { start: week.start, closing: week.closing };
      }
    }
  }

  const firstShortWeek = weeks.find((week) => week.belowMin === true)?.start ?? null;

  const excludedTotal = excludedPayableRows.reduce(
    (sum, row) => sum + round(row.remaining),
    0,
  );
  const oldPendingCount = Math.max(0, Math.floor(Number(inputs.old_pending_count) || 0));
  const oldPendingTotal = round(inputs.old_pending_total);

  return {
    weeks,
    lowest,
    firstShortWeek,
    openingBalanceStale,
    excludedPayables: {
      count: excludedPayableRows.length + oldPendingCount,
      total: excludedTotal + oldPendingTotal,
      rows: excludedPayableRows,
      oldPendingCount,
      oldPendingTotal,
    },
    assumptions: {
      weeklySalesB2b: round(dailyB2b * 7),
      weeklySalesOther: round(dailyOther * 7),
      weeklySupplierRunRate: round(weeklySupplierRunRate),
      payrollMonthly: round(payrollMonthly),
    },
  };
}
