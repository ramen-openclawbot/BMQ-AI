import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { corsPreflightResponse } from "../_shared/cors.ts";
import {
  createServiceClient,
  errorResponse,
  extractDealerSessionToken,
  jsonResponse,
  readJsonBody,
  resolveDealerSessionWithLock,
} from "../_shared/dealer.ts";
import { dealerOrderLockedResponseBody } from "../_shared/dealer-order-lock.ts";
import {
  addDays,
  vietnamDateKey,
  vietnamDayStartIso,
} from "../_shared/dealer-report.ts";
import {
  computeHeoSummary,
  HEO_CAMPAIGN_CODE,
  HEO_NOV_BASELINE_DAYS,
  HEO_NOV_BASELINE_END,
  HEO_NOV_BASELINE_START,
  HEO_WEEKLY_FROM,
  heoEffectiveStart,
  heoSpinShortfall,
  heoWeekBlock,
  heoWeekEligibleDays,
  heoWeekTargetQue,
  previewOrderExtra,
  type HeoDailyQuantity,
  type HeoSpinInput,
  type HeoSummary,
} from "../_shared/dealer-heo.ts";

const ORDER_PAGE_SIZE = 1000;
const HEO_BASELINE_MONTH = "2026-11";

const HEO_ERROR_MESSAGES: Record<string, string> = {
  heo_order_not_found: "Không tìm thấy đơn hàng.",
  heo_order_not_eligible: "Đơn hàng chưa đủ điều kiện lắc Heo.",
  heo_outside_window: "Đơn hàng ngoài khung thời gian chương trình.",
  heo_spin_disabled: "Lắc Heo đang tắt.",
  heo_campaign_not_found: "Chương trình Heo Đất Tết chưa được cấu hình.",
  heo_not_enrolled: "Anh/chị cần bấm Tham gia chương trình trước khi lắc heo.",
  heo_invalid_status: "Trạng thái tham gia không hợp lệ.",
  heo_not_open: "Chương trình chưa mở tham gia. Vui lòng quay lại sau.",
};

type CampaignRow = {
  id: string;
  code: string;
  title: string;
  starts_on: string;
  ends_on: string;
  break_on: string | null;
  test_starts_on: string | null;
  opens_at: string | null;
  rate_per_extra_que_vnd: number;
  spin_enabled: boolean;
  spin_budget_vnd: number | string;
  weekly_jackpot_vnd: number;
  prizes: unknown;
  excluded_customer_ids: string[] | null;
};

type OrderRow = {
  id: string;
  status: string;
  requested_delivery_date: string | null;
  submitted_at: string;
  is_test: boolean;
};

type ItemRow = {
  id: string;
  order_id: string;
  quantity: number | string | null;
  sku_code: string;
};

type SpinRow = HeoSpinInput & { id?: string };

type DealerHeoEnrollment = {
  status: "none" | "joined" | "declined";
  joined_on: string | null;
};

type DealerHeoRequest = {
  dealer_token?: unknown;
  session_token?: unknown;
  action?: unknown;
  delivery_date?: unknown;
  quantity?: unknown;
  order_id?: unknown;
  order_number?: unknown;
};

type SupabaseServiceClient = ReturnType<typeof createServiceClient>;

serve(async (req) => {
  if (req.method === "OPTIONS") return corsPreflightResponse(req);
  if (req.method !== "POST") return errorResponse(req, "Method not allowed", 405, "method_not_allowed");

  try {
    const body = await readJsonBody<DealerHeoRequest>(req);
    const supabase = createServiceClient();
    const token = extractDealerSessionToken(body, req);
    // Resolve the session and load the campaign in the same round trip.
    const [resolution, campaign] = await Promise.all([
      token ? resolveDealerSessionWithLock(supabase, token) : Promise.resolve(null),
      loadCampaign(supabase),
    ]);

    if (resolution?.locked) {
      return jsonResponse(req, dealerOrderLockedResponseBody(), 423);
    }

    const sessionContext = resolution?.session ?? null;
    if (!sessionContext) {
      return errorResponse(req, "Phiên đại lý đã hết hạn. Vui lòng đăng nhập lại.", 401, "dealer_session_required");
    }

    if (!campaign) {
      return errorResponse(
        req,
        HEO_ERROR_MESSAGES.heo_campaign_not_found,
        500,
        "heo_campaign_not_found",
      );
    }

    const isTest = sessionContext.contact?.is_test === true;
    const customerId = sessionContext.customer.id;
    const today = vietnamDateKey();
    const isExcluded = (campaign.excluded_customer_ids ?? []).includes(customerId);

    // announce: before opens_at (banner only) · open: joining allowed, heo not yet counting · live: running.
    const opensAtMs = campaign.opens_at ? Date.parse(campaign.opens_at) : NaN;
    const phase: "announce" | "open" | "live" = isTest
      ? "live"
      : Number.isFinite(opensAtMs) && Date.now() < opensAtMs
        ? "announce"
        : today < campaign.starts_on ? "open" : "live";

    if (isExcluded) {
      return jsonResponse(req, { success: true, active: false });
    }

    const windowStart = isTest
      ? (campaign.test_starts_on ?? campaign.starts_on)
      : campaign.starts_on;
    const windowEnd = campaign.ends_on;
    // One parallel round trip: baseline, enrollment and the data the summary needs.
    const [baselineAvgPerDay, enrollment, prefetchedDaily, prefetchedSpins] = await Promise.all([
      loadBaseline(supabase, campaign.id, customerId),
      loadEnrollment(supabase, campaign.id, customerId, isTest),
      loadDailyQuantities(supabase, customerId, windowStart, windowEnd),
      loadSpins(supabase, campaign.id, customerId, isTest),
    ]);
    const prefetched = { daily: prefetchedDaily, spins: prefetchedSpins };
    const spinRequiredQuantity = requiredQueToSpin(baselineAvgPerDay);

    const action = typeof body.action === "string" ? body.action.trim() : "status";

    if (action === "status") {
      const summary = await loadSummary(supabase, {
        campaign,
        customerId,
        isTest,
        baselineAvgPerDay,
        windowStart,
        windowEnd,
        today,
        enrollment,
        prefetched,
      });

      return jsonResponse(req, {
        success: true,
        active: true,
        phase,
        campaign: publicCampaign(campaign, isTest),
        baseline_avg_per_day: baselineAvgPerDay,
        baseline_month: HEO_BASELINE_MONTH,
        spin_required_quantity: spinRequiredQuantity,
        enrollment,
        summary,
      });
    }

    if (phase === "announce" && action !== "status") {
      return errorResponse(req, HEO_ERROR_MESSAGES.heo_not_open, 409, "heo_not_open");
    }

    if (action === "preview") {
      const deliveryDate = normalizeDateKey(body.delivery_date);
      const quantity = Number(body.quantity);

      if (!deliveryDate || !Number.isFinite(quantity) || quantity < 0) {
        return errorResponse(req, "Ngày giao hoặc số que không hợp lệ.", 400, "invalid_preview_input");
      }

      const effectiveStart = heoEffectiveStart(windowStart, enrollment.joined_on);
      const outsideWindow = Boolean(
        (windowStart && deliveryDate < windowStart) ||
          (windowEnd && deliveryDate > windowEnd),
      );
      const beforeJoin = Boolean(effectiveStart && deliveryDate < effectiveStart);
      const canEarn = enrollment.status === "joined" && !outsideWindow && !beforeJoin;
      const weeklyBlock = canEarn && deliveryDate >= HEO_WEEKLY_FROM
        ? heoWeekBlock(deliveryDate, windowEnd)
        : null;
      let existingDayQuantity = 0;
      let weekly: { targetQuantity: number; existingBlockQuantity: number } | null = null;

      if (weeklyBlock) {
        // The whole block is priced together: use every order already placed in
        // it, starting from the dealer's join date, not just the preview day.
        const existingBlockQuantity = prefetched.daily.reduce((sum, row) => {
          if (row.date < weeklyBlock.start || row.date > weeklyBlock.end) return sum;
          if (effectiveStart && row.date < effectiveStart) return sum;
          return sum + toNumber(row.quantity);
        }, 0);
        weekly = {
          targetQuantity: heoWeekTargetQue(
            baselineAvgPerDay,
            heoWeekEligibleDays(weeklyBlock, effectiveStart),
          ),
          existingBlockQuantity,
        };
      } else if (canEarn) {
        existingDayQuantity = await loadDayQuantity(supabase, customerId, deliveryDate);
      }

      const preview = previewOrderExtra({
        baselineAvgPerDay,
        existingDayQuantity,
        orderQuantity: quantity,
        ratePerExtraQue: campaign.rate_per_extra_que_vnd,
        deliveryDate,
        weekly,
      });
      // The summary never pays before joining, before the join date, or outside
      // the window; keep the preview's money in sync while leaving spin
      // eligibility on its existing order-quantity rule.
      const pricedPreview = canEarn
        ? preview
        : { ...preview, extra_que: 0, extra_vnd: 0 };
      const shortfall = heoSpinShortfall({
        baselineAvgPerDay,
        orderQuantity: quantity,
      });

      return jsonResponse(req, {
        success: true,
        preview: {
          ...pricedPreview,
          spin_required_quantity: shortfall.required_quantity,
          spin_missing_quantity: shortfall.missing_quantity,
        },
      });
    }

    if (action === "enroll" || action === "decline") {
      const { data, error } = await supabase.rpc("dealer_heo_set_enrollment", {
        p_campaign_id: campaign.id,
        p_customer_id: customerId,
        p_is_test: isTest,
        p_status: action === "enroll" ? "joined" : "declined",
        p_today: today,
      });

      if (error) {
        const code = extractHeoErrorCode(error);
        if (code) {
          return errorResponse(req, HEO_ERROR_MESSAGES[code] ?? code, 409, code);
        }
        throw error;
      }

      const nextEnrollment = normalizeEnrollment(data);
      const summary = await loadSummary(supabase, {
        campaign,
        customerId,
        isTest,
        baselineAvgPerDay,
        windowStart,
        windowEnd,
        today,
        enrollment: nextEnrollment,
        prefetched,
      });

      return jsonResponse(req, {
        success: true,
        enrollment: nextEnrollment,
        summary,
      });
    }

    if (action === "spin") {
      let orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
      const orderNumber = typeof body.order_number === "string" ? body.order_number.trim() : "";
      // The portal only knows the order number right after submit; resolve it
      // strictly inside this dealer's own orders.
      if (!orderId && /^[A-Z0-9-]{6,40}$/.test(orderNumber)) {
        const { data: orderRow, error: orderError } = await supabase
          .from("dealer_orders")
          .select("id")
          .eq("customer_id", customerId)
          .eq("order_number", orderNumber)
          .maybeSingle();
        if (orderError) throw orderError;
        orderId = (orderRow as { id?: string } | null)?.id ?? "";
        if (!orderId) return errorResponse(req, HEO_ERROR_MESSAGES.heo_order_not_found, 409, "heo_order_not_found");
      }
      if (!isUuid(orderId)) {
        return errorResponse(req, "Đơn hàng không hợp lệ.", 400, "invalid_order_id");
      }

      const { data, error } = await supabase.rpc("dealer_heo_spin", {
        p_campaign_id: campaign.id,
        p_customer_id: customerId,
        p_order_id: orderId,
        p_is_test: isTest,
        p_window_start: windowStart,
        p_window_end: windowEnd,
      });

      if (error) {
        const code = extractHeoErrorCode(error);
        if (code) {
          return errorResponse(req, HEO_ERROR_MESSAGES[code] ?? code, 409, code);
        }
        throw error;
      }

      const summary = await loadSummary(supabase, {
        campaign,
        customerId,
        isTest,
        baselineAvgPerDay,
        windowStart,
        windowEnd,
        today,
        enrollment,
      });

      return jsonResponse(req, { success: true, spin: data, summary });
    }

    return errorResponse(req, "Hành động không hợp lệ.", 400, "invalid_action");
  } catch (error) {
    console.error("[dealer-heo] Unexpected error", error);
    return errorResponse(
      req,
      "Không tải được chương trình Heo Đất Tết. Vui lòng thử lại.",
      500,
      "dealer_heo_failed",
    );
  }
});

function publicCampaign(campaign: CampaignRow, isTest: boolean) {
  return {
    title: campaign.title,
    starts_on: campaign.starts_on,
    ends_on: campaign.ends_on,
    break_on: campaign.break_on,
    opens_at: campaign.opens_at,
    rate: campaign.rate_per_extra_que_vnd,
    spin_enabled_for_me: campaign.spin_enabled === true || isTest,
    is_test: isTest,
    prizes: normalizePrizeLabels(campaign.prizes),
  };
}

function normalizePrizeLabels(prizes: unknown): { label: string }[] {
  if (!Array.isArray(prizes)) return [];
  return prizes.map((prize) => {
    const row = prize && typeof prize === "object" ? prize as Record<string, unknown> : {};
    return { label: String(row.label ?? "") };
  });
}

// The campaign row changes rarely; keep it in this instance's memory for a short time.
let campaignCache: { at: number; row: CampaignRow | null } | null = null;
const CAMPAIGN_TTL_MS = 30_000;

async function loadCampaign(supabase: SupabaseServiceClient): Promise<CampaignRow | null> {
  if (campaignCache && Date.now() - campaignCache.at < CAMPAIGN_TTL_MS) return campaignCache.row;
  const { data, error } = await supabase
    .from("dealer_heo_campaigns")
    .select("*")
    .eq("code", HEO_CAMPAIGN_CODE)
    .maybeSingle();

  if (error) throw error;
  const row = (data as unknown as CampaignRow | null) ?? null;
  campaignCache = { at: Date.now(), row };
  return row;
}

async function loadBaseline(
  supabase: SupabaseServiceClient,
  campaignId: string,
  customerId: string,
): Promise<number> {
  const { data, error } = await supabase
    .from("dealer_heo_baselines")
    .select("baseline_avg_per_day")
    .eq("campaign_id", campaignId)
    .eq("customer_id", customerId)
    .maybeSingle();

  if (error) throw error;
  if (data) return toNumber((data as { baseline_avg_per_day?: unknown }).baseline_avg_per_day);

  // No baseline row yet: one aggregate query for this dealer's November 2026 average.
  const { data: avg, error: avgError } = await supabase.rpc("dealer_heo_baseline_nov", { p_customer_id: customerId });
  if (avgError) throw avgError;
  return toNumber(avg);
}

async function loadEnrollment(
  supabase: SupabaseServiceClient,
  campaignId: string,
  customerId: string,
  isTest: boolean,
): Promise<DealerHeoEnrollment> {
  const { data, error } = await supabase
    .from("dealer_heo_enrollments")
    .select("status, joined_on")
    .eq("campaign_id", campaignId)
    .eq("customer_id", customerId)
    .eq("is_test", isTest)
    .maybeSingle();

  if (error) throw error;
  return normalizeEnrollment(data);
}

function normalizeEnrollment(value: unknown): DealerHeoEnrollment {
  const row = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const status = row.status === "joined" || row.status === "declined" ? row.status : "none";

  return {
    status,
    joined_on: status === "none" ? null : normalizeDateKey(row.joined_on),
  };
}

function requiredQueToSpin(baselineAvgPerDay: number): number {
  return baselineAvgPerDay > 0 ? Math.ceil(baselineAvgPerDay) : 1;
}

async function loadSummary(
  supabase: SupabaseServiceClient,
  options: {
    campaign: CampaignRow;
    customerId: string;
    isTest: boolean;
    baselineAvgPerDay: number;
    windowStart: string;
    windowEnd: string;
    today: string;
    enrollment: DealerHeoEnrollment;
    prefetched?: { daily: HeoDailyQuantity[]; spins: HeoSpinInput[] };
  },
): Promise<HeoSummary> {
  const base = {
    baselineAvgPerDay: options.baselineAvgPerDay,
    ratePerExtraQue: options.campaign.rate_per_extra_que_vnd,
    windowStart: options.windowStart,
    windowEnd: options.windowEnd,
    breakOn: options.campaign.break_on ?? options.campaign.ends_on,
    today: options.today,
  };

  // Dealers that have not joined (or declined) see no money at all, but still
  // see the countdown to the day the pig is broken. They also get no weekly
  // target for a programme they are not part of.
  if (options.enrollment.status !== "joined") {
    const summary = computeHeoSummary({ ...base, dailyQuantities: [], spins: [] });
    return { ...summary, current_week: null };
  }

  const [dailyQuantities, spins] = options.prefetched
    ? [options.prefetched.daily, options.prefetched.spins]
    : await Promise.all([
      loadDailyQuantities(supabase, options.customerId, options.windowStart, options.windowEnd),
      loadSpins(supabase, options.campaign.id, options.customerId, options.isTest),
    ]);

  return computeHeoSummary({
    ...base,
    dailyQuantities,
    spins,
    joinedOn: options.enrollment.joined_on,
  });
}

/** Real, non-cancelled BMQ-001 que grouped by delivery day (one aggregate query). */
async function loadDailyQuantities(
  supabase: SupabaseServiceClient,
  customerId: string,
  windowStart: string,
  windowEnd: string,
): Promise<HeoDailyQuantity[]> {
  const { data, error } = await supabase.rpc("dealer_heo_daily_quantities", {
    p_customer_id: customerId,
    p_start: windowStart,
    p_end: windowEnd,
  });
  if (error) throw error;
  return ((data ?? []) as Array<{ day: string; quantity: number | string }>).map((row) => ({
    date: String(row.day).slice(0, 10),
    quantity: toNumber(row.quantity),
  }));
}

async function loadDayQuantity(
  supabase: SupabaseServiceClient,
  customerId: string,
  deliveryDate: string,
): Promise<number> {
  const daily = await loadDailyQuantities(supabase, customerId, deliveryDate, deliveryDate);
  return daily.reduce((sum, row) => sum + toNumber(row.quantity), 0);
}

async function loadSpins(
  supabase: SupabaseServiceClient,
  campaignId: string,
  customerId: string,
  isTest: boolean,
): Promise<HeoSpinInput[]> {
  const spins: HeoSpinInput[] = [];

  for (let from = 0;; from += ORDER_PAGE_SIZE) {
    const { data, error } = await supabase
      .from("dealer_heo_spins")
      .select("amount_vnd, bread_qty, prize_kind, is_jackpot, iso_week, created_at, order_id")
      .eq("campaign_id", campaignId)
      .eq("customer_id", customerId)
      .eq("is_test", isTest)
      .order("created_at", { ascending: false })
      .order("order_id", { ascending: false })
      .range(from, from + ORDER_PAGE_SIZE - 1);

    if (error) throw error;
    const batch = (data ?? []) as unknown as SpinRow[];
    spins.push(...batch);
    if (batch.length < ORDER_PAGE_SIZE) break;
  }

  return spins;
}

function normalizeDateKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function extractHeoErrorCode(error: { message?: string; details?: string; hint?: string }): string | null {
  const text = [error.message, error.details, error.hint].filter(Boolean).join(" ");
  return Object.keys(HEO_ERROR_MESSAGES).find((code) => text.includes(code)) ?? null;
}

function toNumber(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}
