/**
 * Heo Đất Tết — shared browser types and money/overage helpers.
 *
 * The Edge Function owns the authoritative calculation; this module mirrors
 * the same preview formula and formats the values for the dealer UI. No page is
 * wired to it in this step.
 */

export const HEO_CAMPAIGN_CODE = "heo-tet-2026";
/** First day priced by 7-day totals instead of a single day. */
export const HEO_WEEKLY_FROM = "2026-12-08";

export type DealerHeoPrize = {
  label: string;
};

export type DealerHeoCampaign = {
  title: string;
  starts_on: string;
  ends_on: string;
  break_on: string | null;
  /** When joining opens for real dealers (ISO). */
  opens_at?: string | null;
  rate: number;
  spin_enabled_for_me: boolean;
  /** True for test accounts: spins are allowed on any order and are never paid. */
  is_test?: boolean;
  prizes: DealerHeoPrize[];
};

export type DealerHeoEnrollment = {
  status: "none" | "joined" | "declined";
  joined_on: string | null;
};

export type DealerHeoRecentSpin = {
  amount_vnd: number;
  bread_qty: number;
  prize_kind: string;
  is_jackpot: boolean;
  created_at: string;
  order_id: string;
};

export type DealerHeoCurrentWeek = {
  start: string;
  end: string;
  target_que: number;
  quantity: number;
  missing_que: number;
  extra_que: number;
};

export type DealerHeoSummary = {
  extra_que: number;
  from_extra_vnd: number;
  from_spins_vnd: number;
  bread_qty: number;
  total_vnd: number;
  spin_count: number;
  days_to_break: number;
  recent_spins: DealerHeoRecentSpin[];
  /** Block containing today; null before 08/12 or outside the campaign window. */
  current_week?: DealerHeoCurrentWeek | null;
};

export type DealerHeoStatusResponse =
  | { success: true; active: false }
  | {
    success: true;
    active: true;
    /** announce: banner only · open: can join, heo not counting yet · live: running. */
    phase?: "announce" | "open" | "live";
    campaign: DealerHeoCampaign;
    baseline_avg_per_day: number;
    baseline_month: string;
    spin_required_quantity: number;
    enrollment: DealerHeoEnrollment;
    summary: DealerHeoSummary;
  };

export type DealerHeoPreview = {
  extra_que: number;
  extra_vnd: number;
  spin_eligible: boolean;
  spin_required_quantity?: number;
  spin_missing_quantity?: number;
};

export type DealerHeoPreviewResponse = {
  success: true;
  preview: DealerHeoPreview;
};

export type DealerHeoEnrollResponse = {
  success: true;
  enrollment: DealerHeoEnrollment;
  summary: DealerHeoSummary;
};

export type DealerHeoSpin = {
  id: string;
  campaign_id: string;
  customer_id: string;
  order_id: string;
  is_test: boolean;
  prize_key: string;
  prize_kind: string;
  amount_vnd: number;
  bread_qty: number;
  is_jackpot: boolean;
  iso_week: string;
  created_at: string;
};

export type DealerHeoSpinResponse = {
  success: true;
  spin: DealerHeoSpin;
  summary: DealerHeoSummary;
};

export type DealerHeoErrorResponse = {
  success: false;
  error: string;
  code?: string;
};

export type PreviewWeeklyContext = {
  targetQuantity: number | string | null | undefined;
  existingBlockQuantity: number | string | null | undefined;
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

export type PreviewOrderExtra = DealerHeoPreview;

/** Format a VND amount as Vietnamese grouped text, e.g. 5000 -> "5.000đ". */
export function formatHeoVnd(value: number | string | null | undefined): string {
  const amount = Math.round(toNumber(value));
  const sign = amount < 0 ? "-" : "";
  const digits = String(Math.abs(amount)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${sign}${digits}đ`;
}

/**
 * Price only the newly crossed part of an order. From 08/12 the whole delivery
 * block is compared with its target (`baseline x eligible days`); before that
 * the original per-day baseline applies. The spin threshold compares the order
 * quantity, not the day total, with the baseline (at least 1 que when baseline is 0).
 */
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
      const target = Math.max(0, toNumber(input.weekly.targetQuantity));
      const existingBlock = Math.max(0, toNumber(input.weekly.existingBlockQuantity));
      const overageBefore = Math.max(0, existingBlock - target);
      const overageAfter = Math.max(0, existingBlock + orderQuantity - target);
      extraQue = Math.max(0, overageAfter - overageBefore);
    }
  } else {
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

function dateKey(value: string | Date | null | undefined): string | null {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return new Date(value.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
  if (value === null || value === undefined) return null;
  const match = String(value).trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function toNumber(value: number | string | null | undefined): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function roundQue(value: number): number {
  return Math.round(value * 100) / 100;
}
