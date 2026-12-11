import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { supabase } from "@/integrations/supabase/client";
import { parseFxMonthly } from "@/lib/finance/fx";
import type {
  FinanceAccrualSchedule,
  FinanceApRollforward,
  FinanceBankMatchKind,
  FinanceBankReconciliation,
  FinanceCashForecastInputs,
  FinanceCashSettings,
  FinanceCloseChecklist,
  FinanceDealerKeyPreview,
  FinanceDealerReceivables,
  FinanceFxMonth,
  FinancePnl,
  FinanceManualAdjustment,
  FinanceManualAdjustmentKind,
  FinancePnlAccrual,
  FinanceVariance,
  SaveFinanceCashItemInput,
} from "@/lib/finance/types";
import type { ParsedBankStatement } from "@/lib/finance/bank-statement";

type FinanceRpc = (
  name: string,
  args?: Record<string, unknown>,
) => Promise<{ data: unknown; error: unknown }>;

const rpc = (supabase as unknown as { rpc: FinanceRpc }).rpc.bind(supabase);

export const FINANCE_QUERY_KEY = "finance";

export function usePnl(from: string | null | undefined, to: string | null | undefined) {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "pnl", from, to],
    enabled: Boolean(from && to),
    queryFn: async (): Promise<FinancePnl> => {
      if (!from || !to) throw new Error("finance_pnl requires from and to");
      const { data, error } = await rpc("finance_pnl", { p_from: from, p_to: to });
      if (error) throw error;
      return data as FinancePnl;
    },
  });
}

export function useVariance(month: string | null | undefined) {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "variance", month],
    enabled: Boolean(month),
    queryFn: async (): Promise<FinanceVariance> => {
      if (!month) throw new Error("finance_variance requires a month");
      const { data, error } = await rpc("finance_variance", { p_month: month });
      if (error) throw error;
      return data as FinanceVariance;
    },
  });
}

export function useApRollforward(month: string | null | undefined) {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "ap-rollforward", month],
    enabled: Boolean(month),
    queryFn: async (): Promise<FinanceApRollforward> => {
      if (!month) throw new Error("finance_ap_rollforward requires a month");
      const { data, error } = await rpc("finance_ap_rollforward", { p_month: month });
      if (error) throw error;
      return data as FinanceApRollforward;
    },
  });
}

export function useAccrualSchedule(month: string | null | undefined) {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "accrual-schedule", month],
    enabled: Boolean(month),
    queryFn: async (): Promise<FinanceAccrualSchedule> => {
      if (!month) throw new Error("finance_accrual_schedule requires a month");
      const { data, error } = await rpc("finance_accrual_schedule", { p_month: month });
      if (error) throw error;
      return data as FinanceAccrualSchedule;
    },
  });
}

export function useCloseChecklist(month: string | null | undefined) {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "close-checklist", month],
    enabled: Boolean(month),
    queryFn: async (): Promise<FinanceCloseChecklist> => {
      if (!month) throw new Error("finance_close_checklist requires a month");
      const { data, error } = await rpc("finance_close_checklist", { p_month: month });
      if (error) throw error;
      return data as FinanceCloseChecklist;
    },
  });
}

export function useFxMonthly(from: string | null | undefined, to: string | null | undefined) {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "fx-monthly", from, to],
    enabled: Boolean(from && to),
    queryFn: async (): Promise<FinanceFxMonth[]> => {
      if (!from || !to) throw new Error("finance_fx_monthly requires from and to");
      const { data, error } = await rpc("finance_fx_monthly", { p_from: from, p_to: to });
      if (error) throw error;
      return parseFxMonthly(data);
    },
  });
}

export function usePnlAccrual(month: string | null | undefined) {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "pnl-accrual", month],
    enabled: Boolean(month),
    queryFn: async (): Promise<FinancePnlAccrual> => {
      if (!month) throw new Error("finance_pnl_accrual requires a month");
      const { data, error } = await rpc("finance_pnl_accrual", { p_month: month });
      if (error) throw error;
      return data as FinancePnlAccrual;
    },
  });
}

type TableClient = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: string) => {
        order: (column: string, opts: { ascending: boolean }) => Promise<{ data: unknown; error: unknown }>;
      };
    };
  };
};

export function useManualAdjustments() {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "manual-adjustments"],
    queryFn: async (): Promise<FinanceManualAdjustment[]> => {
      const { data, error } = await (supabase as unknown as TableClient)
        .from("finance_manual_adjustments")
        .select("id,kind,category_code,label,period_from,period_to,total_amount,source_ref,note,status,created_by,created_at,updated_at")
        .eq("status", "active")
        .order("period_from", { ascending: false });
      if (error) throw error;
      return (data ?? []) as FinanceManualAdjustment[];
    },
  });
}

export type ManualAdjustmentInput = {
  kind: FinanceManualAdjustmentKind;
  categoryCode: string | null;
  label: string;
  periodFrom: string;
  periodTo: string;
  totalAmount: number;
  sourceRef: string | null;
  note: string | null;
};

export function useSaveManualAdjustment() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: ManualAdjustmentInput) => {
      const { data, error } = await rpc("finance_manual_adjustment_save", {
        p_id: null,
        p_kind: input.kind,
        p_category_code: input.categoryCode,
        p_label: input.label,
        p_period_from: input.periodFrom,
        p_period_to: input.periodTo,
        p_total_amount: input.totalAmount,
        p_source_ref: input.sourceRef,
        p_note: input.note,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] }),
  });
}

export function useVoidManualAdjustment() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { data, error } = await rpc("finance_manual_adjustment_void", { p_id: id });
      if (error) throw error;
      return data;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] }),
  });
}

export function useBankReconciliation(
  from: string | null | undefined,
  to: string | null | undefined,
) {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "bank-reconciliation", from, to],
    enabled: Boolean(from && to),
    queryFn: async (): Promise<FinanceBankReconciliation> => {
      if (!from || !to) throw new Error("finance_bank_reconciliation requires from and to");
      const { data, error } = await rpc("finance_bank_reconciliation", {
        p_from: from,
        p_to: to,
      });
      if (error) throw error;
      return data as FinanceBankReconciliation;
    },
  });
}

export type ImportBankStatementInput = {
  fileName: string;
  fileSha256: string;
  parsed: ParsedBankStatement;
};

const BANK_IMPORT_CHUNK_SIZE = 5000;

function splitIntoChunks<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function useImportBankStatement() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: ImportBankStatementInput) => {
      const chunks = splitIntoChunks(input.parsed.lines, BANK_IMPORT_CHUNK_SIZE);
      if (chunks.length === 0) throw new Error("Bank statement has no lines");
      const results: unknown[] = [];
      let importedFrom: string | undefined;
      let importedTo: string | undefined;
      let assignmentWarning: string | null = null;

      const runDealerAutoAssign = async () => {
        if (!importedFrom || !importedTo) return;
        try {
          const { error } = await rpc("finance_dealer_auto_assign", {
            p_from: importedFrom,
            p_to: importedTo,
          });
          if (error) {
            const message =
              typeof error === "object" && error !== null && "message" in error
                ? String((error as { message: unknown }).message)
                : String(error);
            assignmentWarning = `Dealer auto-assignment failed: ${message}`;
            console.warn("finance_dealer_auto_assign failed", error);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          assignmentWarning = `Dealer auto-assignment failed: ${message}`;
          console.warn("finance_dealer_auto_assign failed", error);
        }
      };

      const withAssignmentWarning = (result: unknown) => {
        if (result && typeof result === "object" && !Array.isArray(result)) {
          return { ...result, assignment_warning: assignmentWarning };
        }
        return { ok: true, result, assignment_warning: assignmentWarning };
      };

      // The RPC caps one request at 5000 lines. A larger export is imported as
      // deterministic chunks with derived SHA-256 keys, so re-importing the
      // same file still hits the duplicate-file path and line fingerprints
      // keep overlapping files deduplicated across chunks.
      try {
        for (let index = 0; index < chunks.length; index += 1) {
          const chunk = chunks[index];
          const chunkDates = chunk.map((line) => line.txnDate).sort();
          const chunkSha =
            chunks.length === 1
              ? input.fileSha256
              : await sha256Hex(`${input.fileSha256}:${index}`);
          const chunkName =
            chunks.length === 1
              ? input.fileName
              : `${input.fileName} [${index + 1}/${chunks.length}]`;

          const { data, error } = await rpc("finance_bank_import_statement", {
            p_meta: {
              file_name: chunkName,
              file_sha256: chunkSha,
              account_no: input.parsed.accountNo,
              bank_hint: input.parsed.bankHint,
              period_from: chunkDates[0] ?? input.parsed.periodFrom,
              period_to:
                chunkDates[chunkDates.length - 1] ?? input.parsed.periodTo,
              opening_balance:
                chunks.length === 1 || index === 0
                  ? input.parsed.openingBalance
                  : null,
              closing_balance:
                chunks.length === 1 || index === chunks.length - 1
                  ? input.parsed.closingBalance
                  : null,
            },
            p_lines: chunk.map((line) => ({
              lineNo: line.lineNo,
              txnDate: line.txnDate,
              direction: line.direction,
              amount: line.amount,
              description: line.description,
              reference: line.reference,
              counterparty: line.counterparty,
              balance: line.balance,
              fingerprint: line.fingerprint,
            })),
          });
          if (error) {
            const message =
              typeof error === "object" && error !== null && "message" in error
                ? String((error as { message: unknown }).message)
                : String(error);
            throw new Error(
              `Bank statement chunk ${index + 1}/${chunks.length} failed after ${index} chunk(s) were imported: ${message}`,
            );
          }
          results.push(data);

          const lo = chunkDates[0] ?? input.parsed.periodFrom;
          const hi =
            chunkDates[chunkDates.length - 1] ?? input.parsed.periodTo;
          if (lo && (!importedFrom || lo < importedFrom)) importedFrom = lo;
          if (hi && (!importedTo || hi > importedTo)) importedTo = hi;
        }
      } catch (error) {
        // Chunks commit one by one. Auto-assign what was imported before the
        // failed chunk, then preserve the original import error.
        await runDealerAutoAssign();
        throw error;
      }

      await runDealerAutoAssign();

      if (results.length === 1) return withAssignmentWarning(results[0]);
      return {
        ok: true,
        chunked: true,
        chunk_count: results.length,
        chunks: results,
        assignment_warning: assignmentWarning,
      };
    },
    // Chunks commit one at a time, so invalidate even when a later chunk fails.
    onSettled: () => client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] }),
  });
}

export type SetBankMatchInput = {
  lineId: string;
  action: "match" | "unmatch" | "ignore" | "note";
  kind?: FinanceBankMatchKind | null;
  refId?: string | null;
  note?: string | null;
};

export function useSetBankMatch() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: SetBankMatchInput) => {
      const { data, error } = await rpc("finance_bank_set_match", {
        p_line_id: input.lineId,
        p_action: input.action,
        p_kind: input.kind ?? null,
        p_ref_id: input.refId ?? null,
        p_note: input.note ?? null,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] }),
  });
}

export type BankLineCandidate = {
  kind: FinanceBankMatchKind;
  ref_id: string;
  label: string | null;
  party: string | null;
  record_date: string;
  amount: number;
  day_gap: number;
};

export function useBankLineCandidates(lineId: string | null) {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "bank-candidates", lineId],
    enabled: Boolean(lineId),
    queryFn: async (): Promise<BankLineCandidate[]> => {
      const { data, error } = await rpc("finance_bank_line_candidates", { p_line_id: lineId });
      if (error) throw error;
      return (data ?? []) as BankLineCandidate[];
    },
  });
}

// ---------------------------------------------------------------------------
// Dealer receipts and receivables
// ---------------------------------------------------------------------------

export function useDealerReceivables(asOf: string | null | undefined) {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "dealer-receivables", asOf],
    enabled: Boolean(asOf),
    queryFn: async (): Promise<FinanceDealerReceivables> => {
      if (!asOf) throw new Error("finance_dealer_receivables requires an as-of date");
      const { data, error } = await rpc("finance_dealer_receivables", { p_as_of: asOf });
      if (error) throw error;
      return data as FinanceDealerReceivables;
    },
  });
}

export type AssignDealerCreditInput = {
  lineId: string;
  action: "assign" | "not_dealer" | "undo";
  customerId?: string | null;
  rememberKey?: string | null;
};

export function useDealerAssignCredit() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: AssignDealerCreditInput) => {
      const { data, error } = await rpc("finance_dealer_assign_credit", {
        p_line_id: input.lineId,
        p_action: input.action,
        p_customer_id: input.customerId ?? null,
        p_remember_key: input.rememberKey ?? null,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] }),
  });
}

export function useDealerKeyPreview(
  key: string | null | undefined,
  customerId?: string | null,
  lineId?: string | null,
) {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "dealer-key-preview", key, customerId ?? null, lineId ?? null],
    enabled: Boolean(key && key.trim().length >= 6),
    queryFn: async (): Promise<FinanceDealerKeyPreview> => {
      if (!key) throw new Error("finance_dealer_key_preview requires a key");
      const { data, error } = await rpc("finance_dealer_key_preview", {
        p_key: key,
        p_customer_id: customerId ?? null,
        p_line_id: lineId ?? null,
      });
      if (error) throw error;
      return data as FinanceDealerKeyPreview;
    },
  });
}

export type RecordDealerCashInput = {
  customerId: string;
  date: string;
  amount: number;
  note?: string | null;
  idempotencyKey: string;
};

export function useDealerRecordCash() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: RecordDealerCashInput) => {
      const { data, error } = await rpc("finance_dealer_record_cash", {
        p_customer_id: input.customerId,
        p_date: input.date,
        p_amount: input.amount,
        p_note: input.note ?? null,
        p_idempotency_key: input.idempotencyKey,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] }),
  });
}

export type VoidDealerCashInput = {
  receiptId: string;
  reason: string;
};

export function useDealerVoidCash() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: VoidDealerCashInput) => {
      const { data, error } = await rpc("finance_dealer_void_cash", {
        p_id: input.receiptId,
        p_reason: input.reason,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] }),
  });
}

export type SetDealerOpeningInput = {
  customerId: string;
  startDate: string;
  amount: number;
  note?: string | null;
};

export function useDealerSetOpening() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: SetDealerOpeningInput) => {
      const { data, error } = await rpc("finance_dealer_set_opening", {
        p_customer_id: input.customerId,
        p_start_date: input.startDate,
        p_amount: input.amount,
        p_note: input.note ?? null,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] }),
  });
}

export type DealerAutoAssignInput = {
  from: string;
  to: string;
};

export function useDealerAutoAssign() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: DealerAutoAssignInput) => {
      const { data, error } = await rpc("finance_dealer_auto_assign", {
        p_from: input.from,
        p_to: input.to,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] }),
  });
}

// ---------------------------------------------------------------------------
// Cash forecast
// ---------------------------------------------------------------------------

export function useCashForecastInputs() {
  return useQuery({
    queryKey: [FINANCE_QUERY_KEY, "cash-forecast-inputs"],
    queryFn: async (): Promise<FinanceCashForecastInputs> => {
      const { data, error } = await rpc("finance_cash_forecast_inputs");
      if (error) throw error;
      return data as FinanceCashForecastInputs;
    },
  });
}

export function useSaveCashSettings() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: FinanceCashSettings) => {
      const { data, error } = await rpc("finance_cash_save_settings", { p: input });
      if (error) throw error;
      return data;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] }),
  });
}

export function useSaveCashItem() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: SaveFinanceCashItemInput) => {
      const { data, error } = await rpc("finance_cash_save_item", {
        p_id: input.id ?? null,
        p_label: input.label,
        p_direction: input.direction,
        p_amount: input.amount,
        p_due_date: input.due_date,
        p_repeat: input.repeat,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] }),
  });
}

export function useDeleteCashItem() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { data, error } = await rpc("finance_cash_delete_item", { p_id: id });
      if (error) throw error;
      return data;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: [FINANCE_QUERY_KEY] }),
  });
}
