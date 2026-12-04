/**
 * Pure VAT math for revenue ledger lines.
 *
 * gross_revenue is VAT-exclusive and stays the revenue figure. vat_amount and
 * total_with_vat are derived by the database; these helpers mirror that math for
 * UI previews and for rows loaded without the stored/generated columns.
 */

export type VatLine = {
  gross_revenue?: number | string | null;
  vat_rate?: number | string | null;
  vat_amount?: number | string | null;
  total_with_vat?: number | string | null;
};

export type VatLineAmounts = {
  grossRevenue: number;
  vatRate: number | null;
  vatAmount: number;
  totalWithVat: number;
};

const asNumber = (value: number | string | null | undefined): number => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

/** Round money the same way the numeric(16,2) database columns do. */
export function roundVatMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(value) + 1e-9) * 100)) / 100;
}

/** Parse a VAT rate; null / empty / outside 0..100 means "no VAT". */
export function normalizeVatRate(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) return null;
  return parsed;
}

export function calculateVatAmount(
  grossRevenue: number | string | null | undefined,
  vatRate: number | string | null | undefined,
): number {
  const rate = normalizeVatRate(vatRate);
  if (rate === null) return 0;
  return roundVatMoney((asNumber(grossRevenue) * rate) / 100);
}

export function totalWithVat(
  grossRevenue: number | string | null | undefined,
  vatRate: number | string | null | undefined,
): number {
  return roundVatMoney(asNumber(grossRevenue) + calculateVatAmount(grossRevenue, vatRate));
}

/**
 * Customer VAT applies from its effective date. ISO dates compare correctly as
 * strings, and a missing rate / effective date / revenue date means no VAT.
 */
export function effectiveVatRate(
  vatRate: number | string | null | undefined,
  effectiveFrom: string | null | undefined,
  revenueDate: string | null | undefined,
): number | null {
  const rate = normalizeVatRate(vatRate);
  if (rate === null || !effectiveFrom || !revenueDate) return null;
  return revenueDate >= effectiveFrom ? rate : null;
}

/**
 * Amounts for one line. Stored database values win when present so the UI shows
 * exactly what the ledger derived; otherwise the pure math is used.
 */
export function revenueLineVat(line: VatLine): VatLineAmounts {
  const grossRevenue = asNumber(line.gross_revenue);
  const vatRate = normalizeVatRate(line.vat_rate);
  const vatAmount = line.vat_amount === null || line.vat_amount === undefined
    ? calculateVatAmount(grossRevenue, vatRate)
    : asNumber(line.vat_amount);
  const total = line.total_with_vat === null || line.total_with_vat === undefined
    ? roundVatMoney(grossRevenue + vatAmount)
    : asNumber(line.total_with_vat);

  return { grossRevenue, vatRate, vatAmount, totalWithVat: total };
}

/** Sum revenue (VAT-exclusive) and receivables (VAT-inclusive) separately. */
export function sumRevenueAndReceivable(lines: readonly VatLine[]): {
  grossRevenue: number;
  vatAmount: number;
  receivable: number;
} {
  let grossRevenue = 0;
  let vatAmount = 0;
  let receivable = 0;

  for (const line of lines) {
    const amounts = revenueLineVat(line);
    grossRevenue += amounts.grossRevenue;
    vatAmount += amounts.vatAmount;
    receivable += amounts.totalWithVat;
  }

  return {
    grossRevenue: roundVatMoney(grossRevenue),
    vatAmount: roundVatMoney(vatAmount),
    receivable: roundVatMoney(receivable),
  };
}

/** The posted amount already contains VAT (e.g. Kingfoodmart PO): never add more. */
export function amountIncludesVat(rawPayload: unknown): boolean {
  if (!rawPayload || typeof rawPayload !== "object") return false;
  const raw = rawPayload as Record<string, unknown>;
  return String(raw.amount_includes_vat ?? "") === "true" || raw.vat_handling === "no_extra_multiplier";
}

export type LineVatEdit = { mode: "keep" | "set" | "reset"; input: string };

/**
 * Patch keys for edit_revenue_ledger_line. Empty object = leave VAT alone;
 * null = the typed rate is invalid and the line must not be saved.
 */
export function lineVatPatch(edit: LineVatEdit): { vat_rate?: number | null; reset_vat_override?: true } | null {
  if (edit.mode === "keep") return {};
  if (edit.mode === "reset") return { reset_vat_override: true };
  const text = edit.input.trim().replace(",", ".");
  if (text === "") return { vat_rate: null };
  const rate = normalizeVatRate(text);
  return rate === null ? null : { vat_rate: rate };
}

/** VAT rate assumed inside a VAT-inclusive posted amount when the line has none (Kingfoodmart POs are 8%). */
export const INCLUDED_VAT_DEFAULT_RATE = 8;

/**
 * Display-only split of a line into revenue before VAT and VAT. A VAT-inclusive
 * line (Kingfoodmart PO) is divided by (1 + rate): its own rate when set above 0,
 * else 8%. Other lines keep gross_revenue. Stored ledger values are not changed;
 * receivables keep using total_with_vat.
 */
export function displayNetRevenue(
  line: VatLine & { raw_payload?: unknown },
): { net: number; includedVat: number; includedRate: number | null } {
  const gross = asNumber(line.gross_revenue);
  if (!amountIncludesVat(line.raw_payload)) return { net: gross, includedVat: 0, includedRate: null };
  const own = normalizeVatRate(line.vat_rate);
  const rate = own !== null && own > 0 ? own : INCLUDED_VAT_DEFAULT_RATE;
  const net = roundVatMoney(gross / (1 + rate / 100));
  return { net, includedVat: roundVatMoney(gross - net), includedRate: rate };
}
