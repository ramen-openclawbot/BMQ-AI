/**
 * Data-only hook for the cash-salary payout flow (Chi lương tiền mặt).
 *
 * The generated Database type does not know the payroll_bn_* / salary_payout_*
 * tables yet, so the Supabase client is cast once into the small local shape
 * used here. No JSX, no money/name logging.
 *
 * Writes go through the SECURITY DEFINER RPCs (create_salary_payout,
 * create_manual_salary_payout, record_salary_payout_ceo_payment,
 * submit_salary_payout_matches, discard_salary_payout_receipt,
 * cancel_salary_payout) and the salary-payout edge function (OCR). Every RPC is
 * idempotent by a stable key, and an uncertain network error re-reads state (or
 * replays the same key) before any retry instead of blindly repeating.
 */

import { useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { supabase } from "@/integrations/supabase/client";
import { buildManualSalaryIdempotencyKey } from "@/lib/salary-manual-lines";
import type { SalaryPayoutAttachment } from "@/lib/salary-attachments";
import { normalizePayMethod, type SalaryPayMethod } from "@/lib/salary-pay-method";

/** At most two OCR calls in flight so the OpenAI Vision gateway is not flooded. */
export const MAX_PARALLEL_SALARY_RECEIPT_EXTRACTS = 2;

// ---------------------------------------------------------------------------
// Local client shape (covers the new tables missing from generated types)
// ---------------------------------------------------------------------------

interface DbErrorLike {
  message?: string;
  code?: string | null;
}

interface DbResult<T> {
  data: T | null;
  error: DbErrorLike | null;
}

interface SalaryPayoutQuery {
  select(columns?: string): SalaryPayoutQuery;
  eq(column: string, value: unknown): SalaryPayoutQuery;
  neq(column: string, value: unknown): SalaryPayoutQuery;
  order(column: string, options?: { ascending?: boolean }): SalaryPayoutQuery;
  limit(count: number): SalaryPayoutQuery;
  maybeSingle(): PromiseLike<DbResult<unknown>>;
  then<TResult1 = DbResult<unknown>, TResult2 = never>(
    onfulfilled?: ((value: DbResult<unknown>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2>;
}

export interface SalaryPayoutClient {
  from(table: string): SalaryPayoutQuery;
  rpc(name: string, args?: Record<string, unknown>): PromiseLike<DbResult<unknown>>;
  functions: {
    invoke(name: string, options?: { body?: unknown; headers?: Record<string, string> }): PromiseLike<
      DbResult<unknown>
    >;
  };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SalaryPayoutStatus = "pending" | "advanced" | "completed" | "cancelled";
export type SalaryPayoutReceiptStatus = "uploaded" | "matched" | "discarded";
export type SalaryPayoutSource = "payroll_q7" | "manual";
/** Bếp Q7 = Bếp bánh + Kho BN; Bếp Tân Tạo = Bếp Tân Tạo + Giao hàng. */
export type SalaryPayoutScope = "q7" | "tan_tao";

export interface SalaryPayoutPeriodOption {
  period_id: string;
  period_name: string;
  published_at: string | null;
  /** The period has published payslips with net_pay > 0 in the Q7 groups. */
  has_q7: boolean;
  /** The period has published payslips with net_pay > 0 in the Tân Tạo groups. */
  has_tan_tao: boolean;
}

/** One employee line of a payroll_bn period (list_salary_payout_period_lines). */
export interface SalaryPayoutPeriodLine {
  employee_code: string;
  employee_name: string;
  net_pay: number;
}

/** One employee excluded from a payout, with the operator reason. */
export interface SalaryPayoutExclusion {
  id: string;
  employee_code: string;
  employee_name: string;
  net_pay: number;
  reason: string;
  created_by: string | null;
  created_at: string;
}

/** p_exclusions item accepted by create_salary_payout. */
export interface SalaryPayoutExclusionInput {
  employee_code: string;
  reason: string;
}

export interface SalaryPayoutHeader {
  id: string;
  payout_number: string;
  payroll_period_id: string | null;
  source: SalaryPayoutSource;
  /** q7 or tan_tao; returned by get_salary_payout after the scope migration. */
  scope?: SalaryPayoutScope;
  period_name: string;
  employee_count: number;
  total_amount: number;
  status: SalaryPayoutStatus;
  pay_method: SalaryPayMethod;
  ceo_evidence_storage_path: string | null;
  ceo_evidence_sha256: string | null;
  /** Full CEO transfer slip list; [] on older responses without the key. */
  ceo_evidence: SalaryPayoutCeoEvidence[];
  ceo_paid_at: string | null;
  ceo_paid_by: string | null;
  completed_at: string | null;
  completed_by: string | null;
  created_by: string | null;
  created_at: string;
  note: string | null;
}

export interface SalaryPayoutLine {
  id: string;
  payout_id: string;
  employee_code: string;
  employee_name: string;
  net_pay: number;
  note: string | null;
  receipt_storage_path: string | null;
  receipt_sha256: string | null;
  receipt_amount: number | null;
  receipt_beneficiary: string | null;
  receipt_reference: string | null;
  matched_at: string | null;
  matched_by: string | null;
}

export interface SalaryPayoutReceipt {
  id: string;
  payout_id: string;
  storage_path: string;
  file_sha256: string;
  ocr_amount: number | null;
  ocr_beneficiary: string | null;
  ocr_reference: string | null;
  ocr_error: string | null;
  status: SalaryPayoutReceiptStatus;
  uploaded_by: string | null;
  created_at: string;
}

export interface SalaryPayoutData {
  payout: SalaryPayoutHeader;
  lines: SalaryPayoutLine[];
  receipts: SalaryPayoutReceipt[];
  /** Supporting documents (image/PDF/Excel); absent on older responses. */
  attachments?: SalaryPayoutAttachment[];
  /** Employees excluded at creation (with reasons); absent on older responses. */
  exclusions?: SalaryPayoutExclusion[];
}

export interface SalaryPayoutCreateResult {
  payout_id: string;
  payout_number: string;
  period_name: string;
  scope?: SalaryPayoutScope;
  employee_count: number;
  total_amount: number;
  status: SalaryPayoutStatus;
  source?: SalaryPayoutSource;
  replayed?: boolean;
}

export interface SalaryPayoutManualLineInput {
  employee_name: string;
  employee_code?: string | null;
  amount: number;
  note?: string | null;
}

export interface SalaryPayoutManualCreateInput {
  title: string;
  lines: SalaryPayoutManualLineInput[];
}

export interface SalaryPayoutCeoEvidence {
  storage_path: string;
  file_sha256: string;
  ocr_amount: number | null;
  ocr_reference?: string | null;
}

export interface SalaryPayoutCeoPaymentResult {
  payout_id: string;
  payout_number: string;
  status: SalaryPayoutStatus;
  ceo_evidence_storage_path: string;
  ceo_evidence_sha256: string;
  ceo_evidence: SalaryPayoutCeoEvidence[];
  idempotent?: boolean;
}

export interface SalaryPayoutMethodResult {
  payout_id: string;
  pay_method: SalaryPayMethod;
  status: SalaryPayoutStatus;
}

export interface SalaryPayoutSubmitMatchInput {
  receipt_id: string;
  line_id: string;
  /** Only consulted by the RPC when the receipt OCR amount is null. */
  amount?: number;
}

export interface SalaryPayoutSubmitResult {
  payout_id: string;
  status: SalaryPayoutStatus;
  matched_count: number;
  remaining_count: number;
  idempotent?: boolean;
}

export interface SalaryReceiptFileInput {
  image_base64: string;
  mime_type?: string;
}

export interface SalaryReceiptExtractItem {
  index: number;
  ok: boolean;
  duplicate?: boolean;
  receipt?: SalaryPayoutReceipt;
  errorCode?: string;
  errorDetail?: string;
}

// ---------------------------------------------------------------------------
// Idempotency keys (stable from the inputs so a retry replays)
// ---------------------------------------------------------------------------

// q7 keeps the historical key so an in-flight retry still replays; tan_tao
// needs its own key so both scopes can coexist for the same period.
export const buildSalaryPayoutCreateKey = (
  periodId: string,
  scope: SalaryPayoutScope = "q7",
): string =>
  scope === "q7"
    ? `salary-payout:create:${periodId}`
    : `salary-payout:create:${periodId}:${scope}`;

export const buildSalaryPayoutCeoPaymentKey = (
  payoutId: string,
  fileSha256: string | string[],
): string => {
  const sortedShas = [...new Set(
    (Array.isArray(fileSha256) ? fileSha256 : [fileSha256])
      .map((sha) => sha.trim().toLowerCase())
      .filter((sha) => sha.length > 0),
  )].sort();
  return `salary-payout:ceo:${payoutId}:${sortedShas.join(",")}`;
};

export const buildSalaryPayoutMatchKey = (
  payoutId: string,
  matches: SalaryPayoutSubmitMatchInput[],
): string => {
  const pairs = [...new Set((matches || []).map((match) => `${match.receipt_id}:${match.line_id}`))]
    .sort()
    .join(",");
  return `salary-payout:match:${payoutId}:${pairs}`;
};

// ---------------------------------------------------------------------------
// Loaders
// ---------------------------------------------------------------------------

const client = supabase as unknown as SalaryPayoutClient;

export const loadSalaryPayout = async (payoutId: string): Promise<SalaryPayoutData | null> => {
  const { data, error } = await client.rpc("get_salary_payout", { p_id: payoutId });
  if (error) throw error;

  const result = (data as unknown as SalaryPayoutData) ?? null;
  if (!result?.payout) return result;

  const payout = result.payout;
  const ceoEvidence = Array.isArray(payout.ceo_evidence)
    ? payout.ceo_evidence
        .filter((item) => item && typeof item.storage_path === "string" && typeof item.file_sha256 === "string")
        .map((item) => ({
          storage_path: item.storage_path,
          file_sha256: item.file_sha256,
          ocr_amount: item.ocr_amount === null || item.ocr_amount === undefined
            ? null
            : Number(item.ocr_amount),
        }))
    : [];

  return {
    ...result,
    payout: {
      ...payout,
      pay_method: normalizePayMethod(payout.pay_method),
      ceo_evidence: ceoEvidence,
    },
  };
};

export const listPublishedPayrollPeriods = async (): Promise<SalaryPayoutPeriodOption[]> => {
  // payroll_bn_payslips is owner-only under RLS; this function also serves quyền Chi lương.
  const { data, error } = await client.rpc("list_salary_payout_periods");
  if (error) throw error;

  const options = new Map<string, SalaryPayoutPeriodOption>();
  for (const row of (data || []) as Array<{
    period_id: string | null;
    period_name: string | null;
    published_at: string | null;
    has_q7?: boolean | null;
    has_tan_tao?: boolean | null;
  }>) {
    if (!row.period_id) continue;
    const existing = options.get(row.period_id);
    if (!existing || (!existing.published_at && row.published_at)) {
      options.set(row.period_id, {
        period_id: row.period_id,
        period_name: row.period_name || "Kỳ lương",
        published_at: row.published_at ?? null,
        has_q7: existing?.has_q7 === true || row.has_q7 === true,
        has_tan_tao: existing?.has_tan_tao === true || row.has_tan_tao === true,
      });
    }
  }
  return [...options.values()];
};

/** One period's published employees for the payout exclusion checklist. */
export const listSalaryPayoutPeriodLines = async (
  periodId: string,
  scope: SalaryPayoutScope = "q7",
): Promise<SalaryPayoutPeriodLine[]> => {
  const { data, error } = await client.rpc("list_salary_payout_period_lines", {
    p_period_id: periodId,
    p_scope: scope,
  });
  if (error) throw error;

  const rows = Array.isArray(data) ? data : [];
  return (rows as Array<{
    employee_code?: string | null;
    employee_name?: string | null;
    net_pay?: number | string | null;
  }>).map((row) => ({
    employee_code: String(row.employee_code ?? ""),
    employee_name: String(row.employee_name ?? ""),
    net_pay: Number(row.net_pay ?? 0),
  }));
};

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

const KNOWN_SALARY_PAYOUT_ERRORS = [
  "invalid_scope",
  "insufficient_privilege",
  "period_id_required",
  "period_not_found",
  "no_published_payslips",
  "invalid_exclusions",
  "reason_required",
  "unknown_employee_code",
  "no_employees_left",
  "payout_already_exists",
  "payout_not_found",
  "payout_id_required",
  "not_pending",
  "not_advanced",
  "idempotency_key_required",
  "invalid_matches",
  "matches_required",
  "receipt_not_uploaded",
  "receipt_not_found",
  "receipt_required",
  "receipt_amount_required",
  "line_not_found",
  "line_already_matched",
  "amount_mismatch",
  "evidence_required",
  "evidence_reused",
  "invalid_evidence_sha256",
  "invalid_evidence_amount",
  "invalid_evidence",
  "invalid_method",
  "method_locked",
  "invalid_payload",
  "title_required",
  "invalid_title",
  "invalid_lines",
  "lines_required",
  "too_many_lines",
  "employee_name_required",
  "invalid_employee_name",
  "invalid_amount",
  "total_exceeds_limit",
  "duplicate_employee_code",
];

const errorMessageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  const message = (error as { message?: unknown })?.message;
  return message === undefined ? String(error ?? "") : String(message);
};

const knownSalaryPayoutErrorCode = (error: unknown): string | null => {
  const message = errorMessageOf(error);
  return KNOWN_SALARY_PAYOUT_ERRORS.find((code) => message.includes(code)) ?? null;
};

const extractFunctionError = async (error: unknown): Promise<{ code: string; detail?: string }> => {
  const context = (error as { context?: Response })?.context;
  if (context && typeof context.json === "function") {
    try {
      const payload = await context.json() as { code?: string; error?: string; detail?: string };
      return { code: payload.code || payload.error || "salary_receipt_failed", detail: payload.detail };
    } catch {
      // Fall through to the generic error below.
    }
  }
  return { code: "salary_receipt_failed", detail: errorMessageOf(error) };
};

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useSalaryPayoutPeriodLines(
  periodId: string | null,
  scope: SalaryPayoutScope = "q7",
) {
  const query = useQuery({
    queryKey: ["salary-payout", "period-lines", periodId, scope],
    enabled: !!periodId,
    staleTime: 30_000,
    queryFn: () => (periodId ? listSalaryPayoutPeriodLines(periodId, scope) : Promise.resolve([])),
  });

  return {
    periodLines: query.data ?? [],
    isLoadingPeriodLines: query.isLoading,
    periodLinesError: query.error,
    refetchPeriodLines: query.refetch,
  };
}

export function useSalaryPayout(
  payoutId: string | null,
  periodId: string | null = null,
  scope: SalaryPayoutScope = "q7",
) {
  const hookScope = scope;
  const queryClient = useQueryClient();

  const {
    periodLines,
    isLoadingPeriodLines,
    periodLinesError,
    refetchPeriodLines,
  } = useSalaryPayoutPeriodLines(periodId, scope);

  const periodsQuery = useQuery({
    queryKey: ["salary-payout", "periods"],
    queryFn: listPublishedPayrollPeriods,
    staleTime: 30_000,
  });

  const query = useQuery({
    queryKey: ["salary-payout", payoutId],
    enabled: !!payoutId,
    staleTime: 10_000,
    queryFn: () => (payoutId ? loadSalaryPayout(payoutId) : Promise.resolve(null)),
  });

  const invalidate = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["salary-payout"] });
  }, [queryClient]);

  const create = useCallback(
    async (
      periodId: string,
      exclusions?: SalaryPayoutExclusionInput[],
      options?: { idempotencyKey?: string; scope?: SalaryPayoutScope },
    ): Promise<SalaryPayoutCreateResult> => {
      const scope = options?.scope ?? hookScope;
      const idempotencyKey = options?.idempotencyKey?.trim()
        || buildSalaryPayoutCreateKey(periodId, scope);
      const payload: Record<string, unknown> = {
        p_period_id: periodId,
        p_idempotency_key: idempotencyKey,
        p_scope: scope,
      };
      const safeExclusions = Array.isArray(exclusions) ? exclusions : [];
      // Only send p_exclusions when there is one, so a plain create is unchanged.
      if (safeExclusions.length > 0) payload.p_exclusions = safeExclusions;
      try {
        const { data, error } = await client.rpc("create_salary_payout", payload);
        if (error) throw error;
        invalidate();
        return data as unknown as SalaryPayoutCreateResult;
      } catch (error) {
        if (knownSalaryPayoutErrorCode(error)) throw error;
        // Uncertain outcome: read the live payout for this period before retrying.
        const { data } = await client
          .from("salary_payouts")
          .select("id,payout_number,period_name,employee_count,total_amount,status,scope")
          .eq("payroll_period_id", periodId)
          .eq("scope", scope)
          .neq("status", "cancelled")
          .limit(1)
          .maybeSingle();
        const row = data as Record<string, unknown> | null;
        if (row?.id) {
          invalidate();
          return {
            payout_id: String(row.id),
            payout_number: String(row.payout_number || ""),
            period_name: String(row.period_name || ""),
            scope: (row.scope as SalaryPayoutScope | undefined) ?? scope,
            employee_count: Number(row.employee_count || 0),
            total_amount: Number(row.total_amount || 0),
            status: row.status as SalaryPayoutStatus,
            replayed: true,
          };
        }
        throw error;
      }
    },
    [hookScope, invalidate],
  );

  const createManual = useCallback(
    async (
      input: SalaryPayoutManualCreateInput,
      options?: { idempotencyKey?: string; sessionId?: string },
    ): Promise<SalaryPayoutCreateResult> => {
      // One stable key per dialog session so a lost response retries the same
      // request instead of creating a second payout.
      const idempotencyKey = options?.idempotencyKey?.trim()
        || buildManualSalaryIdempotencyKey(options?.sessionId);
      const payload = {
        title: input?.title ?? "",
        lines: Array.isArray(input?.lines) ? input.lines : [],
      };

      const call = () => client.rpc("create_manual_salary_payout", {
        p_payload: payload,
        p_idempotency_key: idempotencyKey,
      });

      let lastError: unknown = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const { data, error } = await call();
          if (error) throw error;
          invalidate();
          return data as unknown as SalaryPayoutCreateResult;
        } catch (error) {
          lastError = error;
          if (knownSalaryPayoutErrorCode(error)) throw error;
        }
      }
      throw lastError;
    },
    [invalidate],
  );

  const ceoExtract = useCallback(
    async (imageBase64: string, mimeType?: string): Promise<SalaryPayoutCeoEvidence> => {
      const { data, error } = await client.functions.invoke("salary-payout", {
        body: { mode: "ceo_extract", image_base64: imageBase64, mime_type: mimeType },
      });
      if (error) throw error;
      const payload = data as { storage_path?: string; file_sha256?: string; ocr_amount?: number | null; ocr_reference?: string | null };
      if (!payload?.storage_path || !payload?.file_sha256) throw new Error("ceo_extract_failed");
      return {
        storage_path: payload.storage_path,
        file_sha256: payload.file_sha256,
        ocr_amount: payload.ocr_amount ?? null,
        ocr_reference: payload.ocr_reference ?? null,
      };
    },
    [],
  );

  const setPayMethod = useCallback(
    async (payoutId: string, method: SalaryPayMethod): Promise<SalaryPayoutMethodResult> => {
      const { data, error } = await client.rpc("set_salary_payout_method", {
        p_id: payoutId,
        p_method: method,
      });
      if (error) throw error;
      invalidate();
      return data as unknown as SalaryPayoutMethodResult;
    },
    [invalidate],
  );

  const recordCeoPayment = useCallback(
    async (
      targetPayoutId: string,
      evidence: SalaryPayoutCeoEvidence | SalaryPayoutCeoEvidence[],
      options?: { idempotencyKey?: string },
    ): Promise<SalaryPayoutCeoPaymentResult> => {
      const evidenceList = (Array.isArray(evidence) ? evidence : [evidence])
        .filter((item): item is SalaryPayoutCeoEvidence => !!item)
        .map((item) => ({
          storage_path: item.storage_path,
          file_sha256: item.file_sha256,
          ocr_amount: item.ocr_amount ?? null,
        }));
      const sortedShas = [...new Set(
        evidenceList
          .map((item) => item.file_sha256.trim().toLowerCase())
          .filter((sha) => sha.length > 0),
      )].sort();
      const idempotencyKey = options?.idempotencyKey?.trim()
        || buildSalaryPayoutCeoPaymentKey(targetPayoutId, sortedShas);
      try {
        const { data, error } = await client.rpc("record_salary_payout_ceo_payment", {
          p_id: targetPayoutId,
          p_evidence: evidenceList,
          p_idempotency_key: idempotencyKey,
        });
        if (error) throw error;
        invalidate();
        return data as unknown as SalaryPayoutCeoPaymentResult;
      } catch (error) {
        if (knownSalaryPayoutErrorCode(error)) throw error;
        const fresh = await loadSalaryPayout(targetPayoutId);
        if (fresh) {
          const landedShas = new Set(
            (fresh.payout.ceo_evidence ?? []).map((item) => item.file_sha256.trim().toLowerCase()),
          );
          const landed = sortedShas.length > 0
            && sortedShas.every((sha) => landedShas.has(sha));
          if (landed) {
            invalidate();
            const first = fresh.payout.ceo_evidence[0];
            return {
              payout_id: fresh.payout.id,
              payout_number: fresh.payout.payout_number,
              status: fresh.payout.status,
              ceo_evidence_storage_path: fresh.payout.ceo_evidence_storage_path || first.storage_path,
              ceo_evidence_sha256: fresh.payout.ceo_evidence_sha256 || first.file_sha256,
              ceo_evidence: fresh.payout.ceo_evidence,
              idempotent: true,
            };
          }
        }
        throw error;
      }
    },
    [invalidate],
  );

  const extractReceipts = useCallback(
    async (
      targetPayoutId: string,
      files: SalaryReceiptFileInput[],
    ): Promise<SalaryReceiptExtractItem[]> => {
      const safeFiles = Array.isArray(files) ? files : [];
      const results: SalaryReceiptExtractItem[] = safeFiles.map((_, index) => ({ index, ok: false }));

      let cursor = 0;
      const worker = async () => {
        for (;;) {
          const index = cursor;
          cursor += 1;
          if (index >= safeFiles.length) return;
          try {
            const { data, error } = await client.functions.invoke("salary-payout", {
              body: {
                mode: "receipt_extract",
                payout_id: targetPayoutId,
                image_base64: safeFiles[index].image_base64,
                mime_type: safeFiles[index].mime_type,
              },
            });
            if (error) throw error;
            const payload = data as {
              success?: boolean;
              duplicate?: boolean;
              receipt?: SalaryPayoutReceipt;
            };
            results[index] = {
              index,
              ok: true,
              duplicate: payload?.duplicate === true,
              receipt: payload?.receipt,
            };
          } catch (error) {
            const mapped = await extractFunctionError(error);
            results[index] = {
              index,
              ok: false,
              errorCode: mapped.code,
              errorDetail: mapped.detail,
            };
          }
        }
      };

      const workerCount = Math.min(MAX_PARALLEL_SALARY_RECEIPT_EXTRACTS, safeFiles.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      invalidate();
      return results;
    },
    [invalidate],
  );

  const discard = useCallback(
    async (receiptId: string) => {
      const { data, error } = await client.rpc("discard_salary_payout_receipt", {
        p_receipt_id: receiptId,
      });
      if (error) throw error;
      invalidate();
      return data as unknown as { id: string; status: string };
    },
    [invalidate],
  );

  const submitMatches = useCallback(
    async (
      targetPayoutId: string,
      matches: SalaryPayoutSubmitMatchInput[],
      options?: { idempotencyKey?: string },
    ): Promise<SalaryPayoutSubmitResult> => {
      const safeMatches = Array.isArray(matches) ? matches : [];
      const idempotencyKey = options?.idempotencyKey?.trim()
        || buildSalaryPayoutMatchKey(targetPayoutId, safeMatches);
      try {
        const { data, error } = await client.rpc("submit_salary_payout_matches", {
          p_id: targetPayoutId,
          p_matches: safeMatches,
          p_idempotency_key: idempotencyKey,
        });
        if (error) throw error;
        invalidate();
        return data as unknown as SalaryPayoutSubmitResult;
      } catch (error) {
        if (knownSalaryPayoutErrorCode(error)) throw error;
        // Uncertain outcome: re-read the payout and only synthesize when the
        // submitted lines are actually matched.
        const fresh = await loadSalaryPayout(targetPayoutId);
        if (fresh) {
          const matchedIds = new Set(
            fresh.lines.filter((line) => line.receipt_storage_path !== null).map((line) => line.id),
          );
          const landed = safeMatches.every((match) => matchedIds.has(match.line_id));
          if (landed) {
            invalidate();
            const remaining = fresh.lines.filter((line) => line.receipt_storage_path === null).length;
            return {
              payout_id: fresh.payout.id,
              status: fresh.payout.status,
              matched_count: safeMatches.length,
              remaining_count: remaining,
              idempotent: true,
            };
          }
        }
        throw error;
      }
    },
    [invalidate],
  );

  return {
    periods: periodsQuery.data ?? [],
    isLoadingPeriods: periodsQuery.isLoading,
    periodsError: periodsQuery.error,
    refetchPeriods: periodsQuery.refetch,
    data: query.data ?? null,
    isLoading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
    periodLines,
    isLoadingPeriodLines,
    periodLinesError,
    refetchPeriodLines,
    create,
    createManual,
    load: loadSalaryPayout,
    ceoExtract,
    setPayMethod,
    recordCeoPayment,
    extractReceipts,
    discard,
    submitMatches,
  };
}
