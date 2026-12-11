// Supabase-backed implementation of the Bếp BN data source.
//
// The UI takes `useData: UseBepBnData` as a prop, so this hook can be swapped
// with the QA fixture without touching the panel. Reads and writes go through
// src/lib/payroll-bn/db-client.ts; every write invalidates the related queries.

import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import {
  addAdjustment,
  createPeriod,
  deleteEmployeeBankAccount,
  deleteEmployeeContact,
  deleteEmployeeShift,
  ensurePeriodForRows,
  fetchEmployeeBankAccounts,
  fetchEmployeeContacts,
  fetchPublishedPayslipCount,
  getCurrentPeriod,
  importAttendance,
  listEmployeeShifts,
  listIssueReviews,
  listPeriods,
  loadPeriodData,
  loadPreviousCatalog,
  lockPeriod,
  openPeriod,
  publishPayslips as publishPayslipsRpc,
  setAttendanceApproved,
  setPeriodStandardDays,
  syncGpsAttendanceForPeriod,
  upsertEmployee,
  upsertEmployeeBankAccount,
  upsertEmployeeContact,
  upsertEmployeeShift,
  upsertIssueReview,
} from "@/lib/payroll-bn/db-client.ts";
import type { BepBnClient } from "@/lib/payroll-bn/db-client.ts";
import { suggestCatalogSync } from "@/lib/payroll-bn/catalog-sync.ts";
import { computePayroll } from "@/lib/payroll-bn/engine.ts";
import { buildPayrollNotes } from "@/lib/payroll-bn/notes.ts";
import { buildPayslips } from "@/lib/payroll-bn/payslip.ts";
import { applyIssueReviews } from "@/lib/payroll-bn/issue-review.ts";
import { ADJUSTMENT_LABELS } from "@/components/payroll/bep-bn/format";
import type {
  BepBnAdjustmentInput,
  BepBnDataSource,
  BepBnImportFileResult,
  BepBnIssueReviewInput,
  BepBnPeriodData,
  BepBnPeriodInput,
  BepBnPeriodSummary,
  UseBepBnData,
} from "@/components/payroll/bep-bn/types";
import type {
  AttendanceRow,
  PayrollEmployee,
  PayrollResult,
} from "@/lib/payroll-bn/types.ts";

const PERIODS_QUERY_KEY = ["payroll-bn", "periods"] as const;
const CURRENT_PERIOD_QUERY_KEY = ["payroll-bn", "current-period"] as const;
const periodQueryKey = (periodId: string) => ["payroll-bn", "period", periodId] as const;
const previousEmployeesQueryKey = (periodId: string) =>
  ["payroll-bn", "previous-employees", periodId] as const;
const previousPayrollQueryKey = (periodId: string) =>
  ["payroll-bn", "previous-payroll", periodId] as const;
const issueReviewsQueryKey = (periodId: string) => ["payroll-bn", "issue-reviews", periodId] as const;
const contactsQueryKey = ["payroll-bn", "contacts"] as const;
const bankAccountsQueryKey = ["payroll-bn", "bank-accounts"] as const;
const shiftsQueryKey = ["payroll-bn", "employee-shifts"] as const;
const publishedCountQueryKey = (periodId: string) =>
  ["payroll-bn", "published-count", periodId] as const;
// Must match GpsAttendanceImport.tsx's local summary key.
const SCHEDULE_SUMMARY_QUERY_KEY = "payroll-bn-schedule-summary";

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "Không tải được dữ liệu. Vui lòng thử lại.";
}

interface PreviousPayroll {
  payroll: PayrollResult;
  periodCode: string;
}

export const useBepBnData: UseBepBnData = (periodId) => {
  const queryClient = useQueryClient();
  const { canAccessModule, canEditModule, isOwner } = useAuth();
  // The generated Database type does not know the payroll_bn_* tables yet, so
  // the real client is cast once into the local shape used by db-client.
  const client = supabase as unknown as BepBnClient;
  // Periods already synced on this page session (do not retry on every refetch).
  const gpsSyncedPeriodsRef = useRef<Set<string>>(new Set());
  // Periods whose GPS sync is still running; approve/lock must not race it.
  const gpsSyncPendingRef = useRef<Set<string>>(new Set());

  // The list RPC allows owner, payroll edit and salary_cash view/edit. Do not
  // send it for roles that would only receive insufficient_privilege.
  const canListBankAccounts =
    isOwner ||
    canEditModule("payroll") ||
    canAccessModule("salary_cash") ||
    canEditModule("salary_cash");

  const periodsQuery = useQuery({
    queryKey: PERIODS_QUERY_KEY,
    queryFn: () => listPeriods(client),
    staleTime: 30_000,
    retry: 1,
  });

  const currentPeriodQuery = useQuery({
    queryKey: CURRENT_PERIOD_QUERY_KEY,
    queryFn: () => getCurrentPeriod(client),
    staleTime: 30_000,
    retry: 1,
  });

  // Latest period whose date_from is strictly before the selected one.
  const currentPeriod = periodId
    ? periodsQuery.data?.find((period) => period.id === periodId)
    : undefined;
  const previousPeriod = currentPeriod
    ? (periodsQuery.data ?? []).reduce<BepBnPeriodSummary | null>((latest, period) => {
        if (period.dateFrom >= currentPeriod.dateFrom) return latest;
        return latest === null || period.dateFrom > latest.dateFrom ? period : latest;
      }, null)
    : null;

  const dataQuery = useQuery({
    queryKey: periodQueryKey(periodId ?? "none"),
    queryFn: () => loadPeriodData(client, periodId as string),
    enabled: Boolean(periodId),
    staleTime: 15_000,
    retry: 1,
  });

  const periodData = dataQuery.data;

  // When an editor opens a draft period whose attendance is not approved yet,
  // fill the GPS days that are still missing (up to yesterday ICT). Once per
  // period per page session; failures only warn and never block the page.
  useEffect(() => {
    if (!periodId || !periodData || !canEditModule("payroll")) return;
    if (periodData.period.status !== "draft" || periodData.attendanceApprovedAt !== null) return;
    if (gpsSyncedPeriodsRef.current.has(periodId)) return;

    const syncedPeriodId = periodId;
    gpsSyncedPeriodsRef.current.add(syncedPeriodId);
    gpsSyncPendingRef.current.add(syncedPeriodId);
    void (async () => {
      try {
        const insertedRows = await syncGpsAttendanceForPeriod(client, syncedPeriodId);
        if (insertedRows > 0) {
          // Invalidate the period that actually received rows, even if the
          // user has switched to another period while the RPC was running.
          // The schedule card has its own query key and must refresh too.
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey: periodQueryKey(syncedPeriodId),
            }),
            queryClient.invalidateQueries({
              queryKey: [SCHEDULE_SUMMARY_QUERY_KEY, syncedPeriodId],
            }),
            queryClient.invalidateQueries({
              queryKey: ["payroll-bn", "issue-reviews", syncedPeriodId],
            }),
          ]);
        }
      } catch (error) {
        console.warn("[useBepBnData] GPS attendance auto-sync failed", error);
      } finally {
        gpsSyncPendingRef.current.delete(syncedPeriodId);
      }
    })();
  }, [canEditModule, client, periodData, periodId, queryClient]);

  const previousEmployeesQuery = useQuery({
    queryKey: previousEmployeesQueryKey(periodId ?? "none"),
    queryFn: () => loadPreviousCatalog(client, periodId as string),
    enabled: Boolean(periodId),
    staleTime: 30_000,
    retry: 1,
  });

  // Same inputs as the current draft: the previous period's attendance after
  // its own "không tính" reviews. Any failure only removes the comparison.
  const previousPayrollQuery = useQuery({
    queryKey: previousPayrollQueryKey(previousPeriod?.id ?? "none"),
    queryFn: async (): Promise<PreviousPayroll | null> => {
      if (!previousPeriod) return null;
      try {
        const [periodData, reviews] = await Promise.all([
          loadPeriodData(client, previousPeriod.id),
          listIssueReviews(client, previousPeriod.id),
        ]);
        if (!periodData) return null;
        const payroll = computePayroll({
          period: periodData.period,
          employees: periodData.employees,
          measures: periodData.measures,
          rows: applyIssueReviews(periodData.rows, reviews),
          adjustments: periodData.adjustments,
        });
        return { payroll, periodCode: previousPeriod.code };
      } catch {
        return null;
      }
    },
    enabled: Boolean(previousPeriod),
    staleTime: 15_000,
    retry: 1,
  });

  const issueReviewsQuery = useQuery({
    queryKey: issueReviewsQueryKey(periodId ?? "none"),
    queryFn: () => listIssueReviews(client, periodId as string),
    enabled: Boolean(periodId),
    staleTime: 15_000,
    retry: 1,
  });

  const contactsQuery = useQuery({
    queryKey: contactsQueryKey,
    queryFn: () => fetchEmployeeContacts(client),
    staleTime: 30_000,
    retry: 1,
  });

  const bankAccountsQuery = useQuery({
    queryKey: bankAccountsQueryKey,
    queryFn: () => fetchEmployeeBankAccounts(client),
    enabled: canListBankAccounts,
    staleTime: 30_000,
    retry: 1,
  });

  const shiftsQuery = useQuery({
    queryKey: shiftsQueryKey,
    queryFn: () => listEmployeeShifts(client),
    staleTime: 30_000,
    retry: 1,
  });

  const publishedCountQuery = useQuery({
    queryKey: publishedCountQueryKey(periodId ?? "none"),
    queryFn: () => fetchPublishedPayslipCount(client, periodId as string),
    enabled: Boolean(periodId),
    staleTime: 15_000,
    retry: 1,
  });

  const requirePeriodId = (): string => {
    if (!periodId) throw new Error("Chưa chọn kỳ lương.");
    return periodId;
  };

  const invalidatePeriod = (id: string) => {
    void queryClient.invalidateQueries({ queryKey: ["payroll-bn", "period", id] });
    // Imports can delete reviews server-side (replaced GPS/blank rows).
    void queryClient.invalidateQueries({ queryKey: ["payroll-bn", "issue-reviews", id] });
  };
  const invalidatePeriods = () => {
    void queryClient.invalidateQueries({ queryKey: ["payroll-bn", "periods"] });
  };
  const invalidateCurrentPeriod = () => {
    void queryClient.invalidateQueries({ queryKey: ["payroll-bn", "current-period"] });
  };
  const invalidateReviews = (id: string) => {
    void queryClient.invalidateQueries({ queryKey: ["payroll-bn", "issue-reviews", id] });
  };
  const invalidatePreviousEmployees = (id: string) => {
    void queryClient.invalidateQueries({ queryKey: ["payroll-bn", "previous-employees", id] });
  };
  const invalidateContacts = () => {
    void queryClient.invalidateQueries({ queryKey: ["payroll-bn", "contacts"] });
  };
  const invalidateBankAccounts = () => {
    void queryClient.invalidateQueries({ queryKey: ["payroll-bn", "bank-accounts"] });
  };
  const invalidateShifts = () => {
    void queryClient.invalidateQueries({ queryKey: ["payroll-bn", "employee-shifts"] });
  };
  const invalidatePublishedCount = (id: string) => {
    void queryClient.invalidateQueries({ queryKey: ["payroll-bn", "published-count", id] });
  };

  /**
   * Newest import timestamp the editor currently sees for a period. The
   * approve RPC compares it with the stored imports and rejects when a sync
   * added rows after the page loaded.
   */
  const latestKnownImportAt = async (id: string): Promise<string | null> => {
    const loaded = periodData?.id === id ? periodData : await loadPeriodData(client, id);
    if (!loaded) return null;
    let latest: string | null = null;
    for (const item of loaded.imports) {
      const parsed = Date.parse(item.importedAt);
      if (!Number.isFinite(parsed)) continue;
      if (latest === null || parsed > Date.parse(latest)) latest = item.importedAt;
    }
    return latest ?? "1970-01-01T00:00:00.000Z";
  };

  /**
   * Rebuild the published payload from exactly the data the draft uses:
   * load the period, run the same pure engine and format it with buildPayslips;
   * notes use the same "label: reason" text as the draft's Ghi chú column.
   */
  const computePublishPayload = async (id: string) => {
    const [periodData, reviews] = await Promise.all([
      loadPeriodData(client, id),
      listIssueReviews(client, id),
    ]);
    if (!periodData) throw new Error("Không tìm thấy kỳ lương.");
    // Same input as the draft table: attendance after the reviewer's "không tính" decisions.
    const result = computePayroll({
      period: periodData.period,
      employees: periodData.employees,
      measures: periodData.measures,
      rows: applyIssueReviews(periodData.rows, reviews),
      adjustments: periodData.adjustments,
    });
    const notes = buildPayrollNotes(
      result.employees,
      periodData.adjustments,
      ADJUSTMENT_LABELS,
      reviews,
    );
    return buildPayslips(periodData.period, periodData.employees, result, notes);
  };

  const publishForPeriod = async (id: string): Promise<number> => {
    const payslips = await computePublishPayload(id);
    return publishPayslipsRpc(client, id, payslips);
  };

  const importMutation = useMutation({
    mutationFn: (input: {
      periodId: string;
      fileName: string;
      sha256: string;
      rows: AttendanceRow[];
    }) => importAttendance(client, input),
    onSuccess: (_result, input) => invalidatePeriod(input.periodId),
  });

  const importFileMutation = useMutation({
    mutationFn: async (input: {
      fileName: string;
      sha256: string;
      rows: AttendanceRow[];
    }): Promise<BepBnImportFileResult> => {
      const resolvedPeriodId = await ensurePeriodForRows(client, input.rows);
      const result = await importAttendance(client, {
        periodId: resolvedPeriodId,
        fileName: input.fileName,
        sha256: input.sha256,
        rows: input.rows,
      });

      const [periodData, previousEmployees] = await Promise.all([
        loadPeriodData(client, resolvedPeriodId),
        loadPreviousCatalog(client, resolvedPeriodId),
      ]);

      let addedEmployees = 0;
      if (periodData) {
        const { add } = suggestCatalogSync({
          period: periodData.period,
          rows: input.rows,
          employees: periodData.employees,
          previousEmployees,
        });
        for (const suggestion of add) {
          await upsertEmployee(client, resolvedPeriodId, suggestion.employee);
        }
        addedEmployees = add.length;
      }

      return {
        periodId: resolvedPeriodId,
        alreadyImported: result.alreadyImported,
        insertedRows: result.insertedRows,
        addedEmployees,
      };
    },
    onSuccess: (result) => {
      invalidatePeriods();
      invalidatePeriod(result.periodId);
      invalidatePreviousEmployees(result.periodId);
    },
  });

  const adjustmentMutation = useMutation({
    mutationFn: (variables: { periodId: string; input: BepBnAdjustmentInput }) =>
      addAdjustment(client, variables.periodId, variables.input),
    onSuccess: (_result, variables) => invalidatePeriod(variables.periodId),
  });

  const reviewMutation = useMutation({
    mutationFn: (variables: { periodId: string; input: BepBnIssueReviewInput }) =>
      upsertIssueReview(client, variables.periodId, variables.input),
    onSuccess: (_result, variables) => {
      invalidatePeriod(variables.periodId);
      invalidateReviews(variables.periodId);
    },
  });

  const approveMutation = useMutation({
    mutationFn: async (variables: { periodId: string; approved: boolean }) => {
      if (variables.approved && gpsSyncPendingRef.current.has(variables.periodId)) {
        throw new Error(
          "Đang đồng bộ chấm công GPS. Vui lòng đợi hoàn tất, tải lại và kiểm tra trước khi duyệt.",
        );
      }
      const knownImportedAt = variables.approved
        ? await latestKnownImportAt(variables.periodId)
        : undefined;
      await setAttendanceApproved(
        client,
        variables.periodId,
        variables.approved,
        knownImportedAt,
      );
    },
    onSuccess: (_result, variables) => invalidatePeriod(variables.periodId),
    // A stale-data rejection must reload the period so the next try is current.
    onError: (_error, variables) => invalidatePeriod(variables.periodId),
  });

  const standardDaysMutation = useMutation({
    mutationFn: (variables: { periodId: string; standardDaysByGroup: Record<string, number> }) =>
      setPeriodStandardDays(client, variables.periodId, variables.standardDaysByGroup),
    onSuccess: (_result, variables) => {
      invalidatePeriod(variables.periodId);
      invalidatePeriods();
    },
  });

  const publishMutation = useMutation({
    mutationFn: (id: string) => publishForPeriod(id),
    onSuccess: (_count, id) => invalidatePublishedCount(id),
  });

  const lockMutation = useMutation({
    mutationFn: async (id: string) => {
      if (gpsSyncPendingRef.current.has(id)) {
        throw new Error(
          "Đang đồng bộ chấm công GPS. Vui lòng đợi hoàn tất, tải lại và kiểm tra trước khi chốt.",
        );
      }
      await lockPeriod(client, id);
      // Publishing is the second half of the lock. The lock already stands even
      // when publishing fails, so the publish error is surfaced to the caller
      // and the UI still refreshes into the locked state.
      try {
        await publishForPeriod(id);
      } catch (error) {
        const detail = error instanceof Error ? error.message : "Vui lòng thử lại.";
        const publishError = new Error(`${detail} Bấm "Phát hành phiếu lương" để thử lại.`);
        publishError.name = "PayslipPublishError";
        throw publishError;
      }
    },
    onSuccess: (_result, id) => {
      invalidatePeriod(id);
      invalidatePeriods();
      invalidatePublishedCount(id);
    },
    onError: (_error, id) => {
      invalidatePeriod(id);
      invalidatePeriods();
    },
  });

  const createMutation = useMutation({
    mutationFn: (input: BepBnPeriodInput) => createPeriod(client, input),
    onSuccess: () => invalidatePeriods(),
  });

  const openCurrentPeriodMutation = useMutation({
    mutationFn: () => openPeriod(client, null),
    onSuccess: (result) => {
      invalidatePeriods();
      invalidateCurrentPeriod();
      invalidatePeriod(result.periodId);
    },
  });

  const employeeMutation = useMutation({
    mutationFn: (variables: { periodId: string; employee: PayrollEmployee }) =>
      upsertEmployee(client, variables.periodId, variables.employee),
    onSuccess: (_result, variables) => invalidatePeriod(variables.periodId),
  });

  const upsertContactMutation = useMutation({
    mutationFn: (input: { employeeCode: string; phone: string; active: boolean }) =>
      upsertEmployeeContact(client, input),
    onSuccess: () => invalidateContacts(),
  });

  const deleteContactMutation = useMutation({
    mutationFn: (employeeCode: string) => deleteEmployeeContact(client, employeeCode),
    onSuccess: () => invalidateContacts(),
  });

  const upsertBankAccountMutation = useMutation({
    mutationFn: (input: {
      employeeCode: string;
      bankName: string;
      accountNumber: string;
      accountHolder: string;
    }) => upsertEmployeeBankAccount(client, input),
    onSuccess: () => invalidateBankAccounts(),
  });

  const deleteBankAccountMutation = useMutation({
    mutationFn: (employeeCode: string) => deleteEmployeeBankAccount(client, employeeCode),
    onSuccess: () => invalidateBankAccounts(),
  });

  const upsertShiftMutation = useMutation({
    mutationFn: (input: { employeeCode: string; shiftStart: string }) =>
      upsertEmployeeShift(client, input),
    onSuccess: () => invalidateShifts(),
  });

  const deleteShiftMutation = useMutation({
    mutationFn: (employeeCode: string) => deleteEmployeeShift(client, employeeCode),
    onSuccess: () => invalidateShifts(),
  });

  return {
    periods: periodsQuery.data ?? [],
    periodsLoading: periodsQuery.isLoading,
    periodsError: periodsQuery.error ? errorMessage(periodsQuery.error) : null,
    currentPeriod: currentPeriodQuery.data ?? null,
    openCurrentPeriod: async () => {
      const result = await openCurrentPeriodMutation.mutateAsync();
      return {
        periodId: result.periodId,
        created: result.created,
        copiedEmployees: result.copiedEmployees,
      };
    },
    // measures is always {}: manual figures are recorded as adjustments.
    data: periodId ? ((dataQuery.data ?? null) as BepBnPeriodData | null) : null,
    dataLoading: Boolean(periodId) && dataQuery.isLoading,
    dataError: dataQuery.error ? errorMessage(dataQuery.error) : null,
    previousEmployees: previousEmployeesQuery.data ?? [],
    previousPayroll: previousPayrollQuery.data?.payroll ?? null,
    previousPeriodCode: previousPayrollQuery.data?.periodCode ?? null,
    issueReviews: issueReviewsQuery.data ?? [],
    attendanceApprovedAt: dataQuery.data?.attendanceApprovedAt ?? null,
    importAttendance: (input) => importMutation.mutateAsync(input),
    importFile: (input) => importFileMutation.mutateAsync(input),
    addAdjustment: (id, input) => adjustmentMutation.mutateAsync({ periodId: id, input }),
    reviewIssue: (id, input) => reviewMutation.mutateAsync({ periodId: id, input }),
    setAttendanceApproved: (id, approved) => approveMutation.mutateAsync({ periodId: id, approved }),
    setStandardDays: (id, standardDaysByGroup) =>
      standardDaysMutation.mutateAsync({ periodId: id, standardDaysByGroup }),
    lockPeriod: (id) => lockMutation.mutateAsync(id),
    createPeriod: (input) => createMutation.mutateAsync(input),
    upsertEmployee: (id, employee) =>
      employeeMutation.mutateAsync({ periodId: id, employee }),
    contacts: contactsQuery.data ?? [],
    upsertContact: (input) => upsertContactMutation.mutateAsync(input),
    deleteContact: (employeeCode) => deleteContactMutation.mutateAsync(employeeCode),
    bankAccounts: canListBankAccounts ? bankAccountsQuery.data ?? [] : [],
    bankAccountsLoading: canListBankAccounts && bankAccountsQuery.isLoading,
    bankAccountsError: canListBankAccounts && bankAccountsQuery.error ? errorMessage(bankAccountsQuery.error) : null,
    upsertBankAccount: (input) => upsertBankAccountMutation.mutateAsync(input),
    deleteBankAccount: (employeeCode) => deleteBankAccountMutation.mutateAsync(employeeCode),
    shifts: shiftsQuery.data ?? [],
    upsertShift: (input) => upsertShiftMutation.mutateAsync(input),
    deleteShift: (employeeCode) => deleteShiftMutation.mutateAsync(employeeCode),
    publishPayslips: (id) => publishMutation.mutateAsync(id),
    publishedCount: publishedCountQuery.data ?? 0,
  };
};

export default useBepBnData;
