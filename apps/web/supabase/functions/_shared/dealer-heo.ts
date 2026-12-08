/**
 * Pure Heo Đất Tết calculation layer.
 *
 * The Edge Function only loads rows; all money and day math lives here so the
 * UI contract can be tested without a database. Only the part of a day's bread
 * que that exceeds the November baseline earns extra money, and a day below the
 * baseline is never negative.
 */

export const HEO_CAMPAIGN_CODE = "heo-tet-2026";
export const HEO_NOV_BASELINE_START = "2026-11-01";
export const HEO_NOV_BASELINE_END = "2026-11-30";
export const HEO_NOV_BASELINE_DAYS = 30;
/** First day priced by 7-day totals instead of a single day. */
export const HEO_WEEKLY_FROM = "2026-12-08";

const DAY_MS = 24 * 60 * 60 * 1000;
const VIETNAM_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const QUE_PRECISION = 100;

export type HeoWeekBlock = {
  start: string;
  end: string;
  days: number;
};

export type HeoCurrentWeek = {
  start: string;
  end: string;
  target_que: number;
  quantity: number;
  missing_que: number;
  extra_que: number;
};

export type HeoDailyQuantity = {
  date: string;
  quantity: number | string | null | undefined;
};

export type HeoSpinInput = {
  amount_vnd: number | string | null | undefined;
  bread_qty: number | string | null | undefined;
  prize_kind: string | null | undefined;
  is_jackpot: boolean | null | undefined;
  created_at: string;
  order_id: string;
};

export type HeoRecentSpin = {
  amount_vnd: number;
  bread_qty: number;
  prize_kind: string;
  is_jackpot: boolean;
  created_at: string;
  order_id: string;
};

export type HeoSummary = {
  extra_que: number;
  from_extra_vnd: number;
  from_spins_vnd: number;
  bread_qty: number;
  total_vnd: number;
  spin_count: number;
  days_to_break: number;
  recent_spins: HeoRecentSpin[];
  /** Block containing today; null before 08/12 or outside the campaign window. */
  current_week?: HeoCurrentWeek | null;
};

export type ComputeHeoSummaryInput = {
  baselineAvgPerDay: number | string | null | undefined;
  dailyQuantities: HeoDailyQuantity[];
  spins: HeoSpinInput[];
  ratePerExtraQue: number | string | null | undefined;
  windowStart: string;
  windowEnd: string;
  breakOn: string;
  today: string | Date;
  /** When set, no day before the dealer's join date earns extra que. */
  joinedOn?: string | null;
};

export type PreviewOrderExtraInput = {
  baselineAvgPerDay: number | string | null | undefined;
  existingDayQuantity: number | string | null | undefined;
  orderQuantity: number | string | null | undefined;
  ratePerExtraQue: number | string | null | undefined;
  /** Delivery date; weekly blocks apply from HEO_WEEKLY_FROM. */
  deliveryDate?: string | Date | null;
  /** Whole-block target and quantity already ordered in the block (weekly dates). */
  weekly?: PreviewWeeklyContext | null;
};

export type PreviewWeeklyContext = {
  targetQuantity: number | string | null | undefined;
  existingBlockQuantity: number | string | null | undefined;
};

export type PreviewOrderExtra = {
  extra_que: number;
  extra_vnd: number;
  spin_eligible: boolean;
};

export type HeoSpinShortfallInput = {
  baselineAvgPerDay: number | string | null | undefined;
  orderQuantity: number | string | null | undefined;
};

export type HeoSpinShortfall = {
  required_quantity: number;
  missing_quantity: number;
};

/**
 * Minimum order quantity needed to spin and how many que the order is short.
 * A positive baseline rounds up (123.4 -> 124); a zero/missing baseline needs 1.
 */
export function heoSpinShortfall(input: HeoSpinShortfallInput): HeoSpinShortfall {
  const baseline = Math.max(0, toNumber(input.baselineAvgPerDay));
  const orderQuantity = toNumber(input.orderQuantity);
  const requiredQuantity = baseline > 0 ? Math.ceil(baseline) : 1;

  return {
    required_quantity: requiredQuantity,
    missing_quantity: Math.max(0, requiredQuantity - orderQuantity),
  };
}

export function computeHeoSummary(input: ComputeHeoSummaryInput): HeoSummary {
  const baseline = Math.max(0, toNumber(input.baselineAvgPerDay));
  const rate = Math.max(0, toNumber(input.ratePerExtraQue));
  const windowStart = dateKey(input.windowStart) ?? "";
  const windowEnd = dateKey(input.windowEnd) ?? "";
  const effectiveStart = heoEffectiveStart(windowStart, input.joinedOn);

  const dailyTotals = new Map<string, number>();
  input.dailyQuantities.forEach((row) => {
    const key = dateKey(row.date);
    if (!key) return;
    if (effectiveStart && key < effectiveStart) return;
    if (windowEnd && key > windowEnd) return;
    dailyTotals.set(key, (dailyTotals.get(key) ?? 0) + toNumber(row.quantity));
  });

  let extraQue = 0;
  const weeklyBlocks = new Map<string, { block: HeoWeekBlock; quantity: number }>();

  dailyTotals.forEach((quantity, key) => {
    // Days before 08/12 keep the original per-day rule.
    if (key < HEO_WEEKLY_FROM) {
      extraQue += Math.max(0, quantity - baseline);
      return;
    }
    // From 08/12 the whole block is priced once against baseline x eligible days.
    const block = heoWeekBlock(key, windowEnd);
    if (!block) return;
    const existing = weeklyBlocks.get(block.start);
    if (existing) {
      existing.quantity += quantity;
    } else {
      weeklyBlocks.set(block.start, { block, quantity });
    }
  });

  weeklyBlocks.forEach(({ block, quantity }) => {
    const eligibleDays = heoWeekEligibleDays(block, effectiveStart);
    if (eligibleDays <= 0) return;
    extraQue += Math.max(0, quantity - heoWeekTargetQue(baseline, eligibleDays));
  });
  // Money uses the exact overage so 01-07/12 stays identical to the old rule;
  // only the displayed que count is rounded to 0.01.
  const fromExtraVnd = Math.round(extraQue * rate);
  extraQue = roundQue(extraQue);
  const fromSpinsVnd = input.spins.reduce((sum, spin) => sum + toNumber(spin.amount_vnd), 0);
  const breadQty = input.spins.reduce((sum, spin) => sum + toNumber(spin.bread_qty), 0);
  const todayKey = dateKey(input.today) ?? dateKey(new Date()) ?? "";
  const breakOnKey = dateKey(input.breakOn);

  return {
    extra_que: extraQue,
    from_extra_vnd: fromExtraVnd,
    from_spins_vnd: fromSpinsVnd,
    bread_qty: breadQty,
    total_vnd: fromExtraVnd + fromSpinsVnd,
    spin_count: input.spins.length,
    days_to_break: breakOnKey && todayKey ? Math.max(0, daysBetween(todayKey, breakOnKey)) : 0,
    recent_spins: recentSpins(input.spins),
    current_week: currentHeoWeek({
      todayKey,
      windowStart,
      windowEnd,
      effectiveStart,
      baseline,
      dailyTotals,
    }),
  };
}

/**
 * 7-day block anchored at 08/12, clipped to the campaign window end.
 * `days` is the number of campaign days in the block (29-31/12 -> 3).
 */
export function heoWeekBlock(
  dateValue: string | Date | null | undefined,
  windowEnd: string | Date | null | undefined,
): HeoWeekBlock | null {
  const key = dateKey(dateValue);
  if (!key || dateKeyToUtcMs(key) === null) return null;
  const endKey = dateKey(windowEnd);
  const validEndKey = endKey && dateKeyToUtcMs(endKey) !== null ? endKey : null;
  const offset = daysBetween(HEO_WEEKLY_FROM, key);
  const blockIndex = Math.floor(offset / 7);
  const start = addDays(HEO_WEEKLY_FROM, blockIndex * 7);
  if (!start) return null;
  const rawEnd = addDays(start, 6);
  if (!rawEnd) return null;
  const end = validEndKey && validEndKey < rawEnd ? validEndKey : rawEnd;
  return { start, end, days: Math.max(0, daysBetween(start, end) + 1) };
}

/** Campaign days of a block for one dealer (never before the join date). */
export function heoWeekEligibleDays(
  block: HeoWeekBlock,
  effectiveStart?: string | Date | null,
): number {
  const startKey = dateKey(effectiveStart);
  const from = startKey && startKey > block.start ? startKey : block.start;
  // An impossible date must not silently become a one-day target.
  if (dateKeyToUtcMs(from) === null || dateKeyToUtcMs(block.end) === null) return 0;
  const days = daysBetween(from, block.end) + 1;
  return days > 0 ? days : 0;
}

/**
 * Weekly target for the summary and the order preview. The approved rule is the
 * exact November average x eligible days; 0.01 que precision only removes float
 * noise (que are integers in practice and VND is rounded at the end).
 */
export function heoWeekTargetQue(
  baselineAvgPerDay: number | string | null | undefined,
  eligibleDays: number | string | null | undefined,
): number {
  const baseline = Math.max(0, toNumber(baselineAvgPerDay));
  const days = Math.max(0, toNumber(eligibleDays));
  return roundQue(baseline * days);
}

/** Earliest day that can earn: the campaign start or the dealer's join date. */
export function heoEffectiveStart(
  windowStart: string | Date | null | undefined,
  joinedOn?: string | Date | null,
): string {
  const start = dateKey(windowStart);
  const join = dateKey(joinedOn);
  return join && (!start || join > start) ? join : (start ?? "");
}

export function previewOrderExtra(input: PreviewOrderExtraInput): PreviewOrderExtra {
  const baseline = Math.max(0, toNumber(input.baselineAvgPerDay));
  const orderQuantity = Math.max(0, toNumber(input.orderQuantity));
  const rate = Math.max(0, toNumber(input.ratePerExtraQue));
  const deliveryDate = dateKey(input.deliveryDate);
  const isWeeklyDate = deliveryDate !== null && deliveryDate >= HEO_WEEKLY_FROM;

  let extraQue = 0;
  if (isWeeklyDate) {
    // Weekly dates have no per-day fallback: without the block context we
    // cannot know the weekly target, so pay nothing instead of over-reporting.
    if (input.weekly) {
      // The block target replaces the daily baseline: only the part crossing the
      // whole-block target counts, so a below-target block earns nothing.
      const target = Math.max(0, toNumber(input.weekly.targetQuantity));
      const existingBlock = Math.max(0, toNumber(input.weekly.existingBlockQuantity));
      const overageBefore = Math.max(0, existingBlock - target);
      const overageAfter = Math.max(0, existingBlock + orderQuantity - target);
      extraQue = Math.max(0, overageAfter - overageBefore);
    }
  } else {
    // Only the new overage counts: if the day was already above the baseline,
    // the whole order is extra; otherwise only the part crossing the baseline.
    const existing = Math.max(0, toNumber(input.existingDayQuantity));
    const overageBefore = Math.max(0, existing - baseline);
    const overageAfter = Math.max(0, existing + orderQuantity - baseline);
    extraQue = Math.max(0, overageAfter - overageBefore);
  }
  const requiredQuantity = baseline > 0 ? baseline : 1;

  return {
    extra_que: roundQue(extraQue),
    extra_vnd: Math.round(extraQue * rate),
    spin_eligible: orderQuantity >= requiredQuantity,
  };
}

function currentHeoWeek(input: {
  todayKey: string;
  windowStart: string;
  windowEnd: string;
  effectiveStart: string;
  baseline: number;
  dailyTotals: Map<string, number>;
}): HeoCurrentWeek | null {
  const { todayKey, windowStart, windowEnd, effectiveStart, baseline, dailyTotals } = input;
  if (!todayKey || todayKey < HEO_WEEKLY_FROM) return null;
  if (windowStart && todayKey < windowStart) return null;
  if (windowEnd && todayKey > windowEnd) return null;

  const block = heoWeekBlock(todayKey, windowEnd);
  if (!block) return null;

  const eligibleDays = heoWeekEligibleDays(block, effectiveStart);
  if (eligibleDays <= 0) return null;
  const targetQue = heoWeekTargetQue(baseline, eligibleDays);
  let quantity = 0;
  dailyTotals.forEach((dayQuantity, key) => {
    if (key >= block.start && key <= block.end) quantity += dayQuantity;
  });
  quantity = roundQue(quantity);

  return {
    start: block.start,
    end: block.end,
    target_que: targetQue,
    quantity,
    missing_que: roundQue(Math.max(0, targetQue - quantity)),
    extra_que: roundQue(Math.max(0, quantity - targetQue)),
  };
}

function recentSpins(spins: HeoSpinInput[]): HeoRecentSpin[] {
  return spins
    .slice()
    .sort((a, b) => {
      const timeDiff = timestamp(b.created_at) - timestamp(a.created_at);
      if (timeDiff !== 0) return timeDiff;
      return String(b.order_id).localeCompare(String(a.order_id));
    })
    .slice(0, 5)
    .map((spin) => ({
      amount_vnd: toNumber(spin.amount_vnd),
      bread_qty: toNumber(spin.bread_qty),
      prize_kind: String(spin.prize_kind ?? "none"),
      is_jackpot: spin.is_jackpot === true,
      created_at: String(spin.created_at ?? ""),
      order_id: String(spin.order_id ?? ""),
    }));
}

export function dateKey(value: string | Date | null | undefined): string | null {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return new Date(value.getTime() + VIETNAM_UTC_OFFSET_MS).toISOString().slice(0, 10);
  }
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function daysBetween(fromKey: string, toKey: string): number {
  const from = dateKeyToUtcMs(fromKey);
  const to = dateKeyToUtcMs(toKey);
  if (from === null || to === null) return 0;
  return Math.round((to - from) / DAY_MS);
}

function addDays(key: string, days: number): string | null {
  const base = dateKeyToUtcMs(key);
  if (base === null) return null;
  return new Date(base + days * DAY_MS).toISOString().slice(0, 10);
}

function dateKeyToUtcMs(key: string): number | null {
  const match = key.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const value = Date.UTC(year, month - 1, day);
  const check = new Date(value);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return value;
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toNumber(value: number | string | null | undefined): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function roundQue(value: number): number {
  return Math.round(value * QUE_PRECISION) / QUE_PRECISION;
}
