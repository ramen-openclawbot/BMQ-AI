// Supabase-backed implementation of the Bếp BN data source.
//
// The UI takes `useData: UseBepBnData` as a prop, so this hook can be swapped
// with the QA fixture without touching the panel. Reads and writes go through
// src/lib/payroll-bn/db-client.ts; every write invalidates the related queries.

import { useEffect, useMemo, useRef, useState } from "react";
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
import { detectAnomalies } from "@/lib/payroll-bn/anomalies.ts";
import { suggestCatalogSync } from "@/lib/payroll-bn/catalog-sync.ts";
import { computePayroll } from "@/lib/payroll-bn/engine.ts";
import { buildPayrollNotes } from "@/lib/payroll-bn/notes.ts";
import { buildPayslips } from "@/lib/payroll-bn/payslip.ts";
import { applyIssueReviews, reviewKey } from "@/lib/payroll-bn/issue-review.ts";
import {
  createReviewFreshReader,
  issueReviewPanelState as getIssueReviewPanelState,
  reloadIssueReviewData,
  runIssueReviewWrite,
  shouldSyncGpsOnOpen,
  summarizePendingIssues,
} from "@/lib/payroll-bn/review-selection.ts";
import type {
  ReviewFreshReader,
  ReviewQuerySnapshot,
} from "@/lib/payroll-bn/review-selection.ts";
import type { IssueReview } from "@/lib/payroll-bn/issue-review.ts";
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
const RETRY_SETTLE_MAX_MS = 5_000;

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "Không tải được dữ liệu. Vui lòng thử lại.";
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function toReviewSnapshot<T>(
  state:
    | {
        status: "pending" | "error" | "success";
        fetchStatus?: "fetching" | "paused" | "idle";
        data?: T;
        error?: unknown;
      }
    | undefined,
): ReviewQuerySnapshot<T> {
  return {
    status: state?.status ?? "pending",
    fetchStatus: state?.fetchStatus,
    data: state?.data,
    error: state?.error ?? null,
  };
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
  // A retry opens the period in read-only mode. GPS stays off for that whole
  // open, even if data arrives late, permissions change or the component
  // re-renders. It clears only when a different period is opened.
  const gpsSuppressedOpenPeriodRef = useRef<string | null>(null);
  const gpsSuppressNextOpenRef = useRef(false);
  const [gpsSuppressedPeriod, setGpsSuppressedPeriod] = useState<string | null>(null);
  // Same decision returns the pending write instead of sending it twice.
  const reviewWritesRef = useRef(new Map<string, { payload: string; promise: Promise<void> }>());
  const gpsAttemptedOpenRef = useRef<string | null>(null);
  const reviewRetryInFlightRef = useRef<string | null>(null);
  const reviewRetrySettlingRef = useRef<Set<string>>(new Set());
  const reviewRetryPromiseRef = useRef<Promise<void> | null>(null);
  const reviewRetryKeyRef = useRef<string | null>(null);
  const [reviewRetryInFlight, setReviewRetryInFlight] = useState(false);
  const [reviewRetrySettling, setReviewRetrySettling] = useState(false);
  const [retryError, setRetryError] = useState<{
    periodId: string | null;
    message: string;
  } | null>(null);
  const reviewRetrySettleTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );
  const isQueryLoading = (query: { isPending: boolean; fetchStatus: string }) =>
    query.isPending && query.fetchStatus !== "idle";
  const canEditPayroll = canEditModule("payroll");
  const canEditPayrollRef = useRef(canEditPayroll);
  canEditPayrollRef.current = canEditPayroll;
  // The async write barrier must see the latest selection/permission, not the
  // values captured when the click started.
  const selectedPeriodIdRef = useRef(periodId);
  selectedPeriodIdRef.current = periodId;
  const readFreshRef = useRef<ReviewFreshReader | null>(null);
  if (!readFreshRef.current) {
    readFreshRef.current = createReviewFreshReader(async (id) => {
      const [periodData, reviews] = await Promise.all([
        loadPeriodData(client, id),
        listIssueReviews(client, id),
      ]);
      return { periodData, reviews };
    });
  }

  const markGpsSuppressedPeriod = (periodId: string | null) => {
    gpsSuppressedOpenPeriodRef.current = periodId;
    setGpsSuppressedPeriod(periodId);
  };

  const beginRetrySettling = (retryKey: string) => {
    reviewRetrySettlingRef.current.add(retryKey);
    setReviewRetrySettling(true);
    const existing = reviewRetrySettleTimersRef.current.get(retryKey);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      reviewRetrySettleTimersRef.current.delete(retryKey);
      reviewRetrySettlingRef.current.delete(retryKey);
      setReviewRetrySettling(reviewRetrySettlingRef.current.size > 0);
    }, RETRY_SETTLE_MAX_MS);
    reviewRetrySettleTimersRef.current.set(retryKey, timer);
  };

  useEffect(() => {
    const timers = reviewRetrySettleTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // A different period is a normal open. Keep the read-only suppression while
  // the retried/auto-selected period remains open.
  useEffect(() => {
    if (gpsAttemptedOpenRef.current !== periodId) gpsAttemptedOpenRef.current = null;
    if (gpsSuppressNextOpenRef.current && periodId !== null) {
      gpsSuppressNextOpenRef.current = false;
      markGpsSuppressedPeriod(periodId);
      return;
    }
    const suppressed = gpsSuppressedOpenPeriodRef.current;
    if (suppressed !== null && suppressed !== periodId) {
      markGpsSuppressedPeriod(null);
    }
  }, [periodId]);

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

  // Reused by the panel count and the write barrier. summarizePendingIssues
  // de-duplicates by issueKey after excluding persisted decisions.
  const periodAnomalies = useMemo(() => {
    if (!periodData) return [];
    return detectAnomalies({
      period: periodData.period,
      employees: periodData.employees,
      rows: periodData.rows,
    });
  }, [periodData]);

  // When an editor opens a draft period whose attendance is not approved yet,
  // fill the GPS days that are still missing (up to yesterday ICT). Once per
  // period per page session; failures only warn and never block the page.
  useEffect(() => {
    if (!periodId || !periodData) return;
    // A retry opens the period in read-only mode: never turn a late data
    // arrival, permission change or re-render of that same open into a GPS
    // write. Only a different period (a normal open) clears this.
    if (gpsSuppressedOpenPeriodRef.current === periodId || gpsAttemptedOpenRef.current === periodId) return;
    if (
      !shouldSyncGpsOnOpen({
        periodId,
        data: periodData,
        canEdit: canEditModule("payroll"),
        alreadySynced: gpsSyncedPeriodsRef.current.has(periodId),
        pending: gpsSyncPendingRef.current.has(periodId),
        suppressed: false,
      })
    ) {
      return;
    }

    const syncedPeriodId = periodId;
    gpsAttemptedOpenRef.current = periodId;
    gpsSyncPendingRef.current.add(syncedPeriodId);
    void (async () => {
      try {
        const insertedRows = await syncGpsAttendanceForPeriod(client, syncedPeriodId);
        // Mark only after a successful RPC, so a transient failure is retried
        // on a later open, not on each refresh of this open.
        gpsSyncedPeriodsRef.current.add(syncedPeriodId);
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

  const pendingSummary = useMemo(() => {
    if (!periodData) return null;
    return summarizePendingIssues(periodAnomalies, issueReviewsQuery.data ?? []);
  }, [issueReviewsQuery.data, periodAnomalies, periodData]);
  const pendingIssueCount =
    issueReviewsQuery.data !== undefined ? (pendingSummary?.pending ?? null) : null;

  useEffect(() => {
    if (!retryError) return;
    if (retryError.periodId !== null && retryError.periodId !== periodId) return;
    if (
      periodsQuery.isSuccess &&
      (retryError.periodId === null ||
        (dataQuery.isSuccess && issueReviewsQuery.isSuccess))
    ) {
      setRetryError(null);
    }
  }, [
    dataQuery.isSuccess,
    issueReviewsQuery.isSuccess,
    periodId,
    periodsQuery.isSuccess,
    retryError,
  ]);

  // A timed-out retry may leave a fetch running; keep the retrying contract
  // true until every enabled read has actually settled.
  useEffect(() => {
    if (!reviewRetrySettling) return;
    if (
      !periodsQuery.isFetching &&
      !dataQuery.isFetching &&
      !issueReviewsQuery.isFetching
    ) {
      for (const timer of reviewRetrySettleTimersRef.current.values()) {
        clearTimeout(timer);
      }
      reviewRetrySettleTimersRef.current.clear();
      reviewRetrySettlingRef.current.clear();
      setReviewRetrySettling(false);
    }
  }, [
    dataQuery.isFetching,
    issueReviewsQuery.isFetching,
    periodsQuery.isFetching,
    reviewRetrySettling,
  ]);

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
    // A write/refetch means the shared fresh-read snapshot may be pre-write.
    readFreshRef.current?.clear(id);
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
      // Only bridge the refetch gap with a confirmed write, never bypass a later server change.
      const saved: IssueReview = { ...variables.input, note: variables.input.note?.trim() || null };
      queryClient.setQueryData<IssueReview[]>(issueReviewsQueryKey(variables.periodId), (rows) =>
        rows && [...rows.filter((row) => reviewKey(row) !== reviewKey(saved)), saved],
      );
      invalidatePeriod(variables.periodId);
      invalidateReviews(variables.periodId);
    },
    onError: (_error, variables) => {
      readFreshRef.current?.clear(variables.periodId);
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

  const periodsError = periodsQuery.error ? errorMessage(periodsQuery.error) : null;
  const dataError = periodId && dataQuery.error ? errorMessage(dataQuery.error) : null;
  const reviewsError = periodId && issueReviewsQuery.error ? errorMessage(issueReviewsQuery.error) : null;
  const retryErrorForPanel =
    retryError &&
    (retryError.periodId === null || retryError.periodId === periodId)
      ? retryError.message
      : null;
  const reviewsHaveData = issueReviewsQuery.data !== undefined;
  const issueReviewPanelStatus = getIssueReviewPanelState({
    periodSelected: Boolean(periodId),
    periodsLoading: isQueryLoading(periodsQuery),
    periodsLoaded: periodsQuery.isSuccess,
    periodsError,
    dataLoading: Boolean(periodId) && isQueryLoading(dataQuery),
    dataError,
    dataLoaded: Boolean(periodId) && dataQuery.isSuccess,
    reviewsLoading: Boolean(periodId) && isQueryLoading(issueReviewsQuery),
    reviewsLoaded: Boolean(periodId) && issueReviewsQuery.isSuccess,
    reviewsError: reviewsError ?? retryErrorForPanel,
    issueCount: pendingIssueCount,
  });

  const reviewIssue = (id: string, input: BepBnIssueReviewInput): Promise<void> => {
    const writeKey = JSON.stringify([id, reviewKey(input)]);
    const payload = JSON.stringify([input.decision, input.note ?? null]);
    const existing = reviewWritesRef.current.get(writeKey);
    if (existing) {
      return existing.payload === payload ? existing.promise :
        Promise.reject(new Error("Đang lưu quyết định khác cho dòng này. Vui lòng kiểm tra lại sau khi lưu."));
    }
    const promise = (async () => {
      const result = await runIssueReviewWrite(id, input, {
        getSelectedPeriodId: () => selectedPeriodIdRef.current,
        canEdit: () => canEditPayrollRef.current,
        isOffline: isBrowserOffline,
        isRetrying: (targetId) =>
          reviewRetrySettlingRef.current.has(targetId) ||
          reviewRetryInFlightRef.current === targetId,
        isGpsPending: (targetId) => gpsSyncPendingRef.current.has(targetId),
        getPeriods: () =>
          toReviewSnapshot(
            queryClient.getQueryState<BepBnPeriodSummary[]>(PERIODS_QUERY_KEY),
          ),
        getPeriodData: (targetId) =>
          toReviewSnapshot(
            queryClient.getQueryState<BepBnPeriodData | null>(periodQueryKey(targetId)),
          ),
        getReviews: (targetId) =>
          toReviewSnapshot(
            queryClient.getQueryState<IssueReview[]>(issueReviewsQueryKey(targetId)),
          ),
        readFresh: readFreshRef.current!,
        writeReview: (targetId, decision) =>
          reviewMutation.mutateAsync({ periodId: targetId, input: decision }),
        invalidate: (targetId) => invalidatePeriod(targetId),
      });
      if (result.ok === false) throw new Error(result.message);
    })();
    const cleanup = () => {
      if (reviewWritesRef.current.get(writeKey)?.promise === promise) {
        reviewWritesRef.current.delete(writeKey);
      }
    };
    reviewWritesRef.current.set(writeKey, { payload, promise });
    void promise.then(cleanup, cleanup);
    return promise;
  };

  const runRetry = async (): Promise<void> => {
    const retryPeriodId = periodId;
    const retryKey = retryPeriodId ?? "none";
    setRetryError(null);
    if (isBrowserOffline()) {
      const message = "Đang ngoại tuyến. Vui lòng kết nối mạng rồi thử lại.";
      setRetryError({ periodId: retryPeriodId, message });
      throw new Error(message);
    }
    reviewRetryInFlightRef.current = retryKey;
    setReviewRetryInFlight(true);
    // This open is read-only for GPS purposes. Keep the flag until another
    // period is opened; do not expire it on a timer or clear it on re-render.
    if (retryPeriodId) markGpsSuppressedPeriod(retryPeriodId);
    else gpsSuppressNextOpenRef.current = true;

    const cancelReads = (kind?: "periods" | "periodData" | "reviews") => {
      if (!kind || kind === "periods") {
        void queryClient.cancelQueries({ queryKey: PERIODS_QUERY_KEY });
      }
      if (retryPeriodId) {
        if (!kind || kind === "periodData") {
          void queryClient.cancelQueries({ queryKey: periodQueryKey(retryPeriodId) });
        }
        if (!kind || kind === "reviews") {
          void queryClient.cancelQueries({ queryKey: issueReviewsQueryKey(retryPeriodId) });
        }
      }
    };

    try {
      await reloadIssueReviewData(
        retryPeriodId,
        {
          readPeriods: async () => {
            const list = await periodsQuery.refetch({ throwOnError: true });
            if (!retryPeriodId && !list.data?.length) gpsSuppressNextOpenRef.current = false;
          },
          readPeriodData: async () => {
            await dataQuery.refetch({ throwOnError: true });
          },
          readReviews: async () => {
            await issueReviewsQuery.refetch({ throwOnError: true });
          },
        },
        { timeoutMs: 15_000, onTimeout: cancelReads },
      );
      setRetryError(null);
    } catch (error) {
      // A timeout can leave the underlying refetch alive. Read the current
      // query state (not the stale render result), cancel that attempt's keys
      // and keep the retrying banner only until those reads settle.
      const isFetching = (key: readonly unknown[]): boolean =>
        queryClient.getQueryState(key)?.fetchStatus === "fetching";
      if (
        isFetching(PERIODS_QUERY_KEY) ||
        (retryPeriodId !== null &&
          (isFetching(periodQueryKey(retryPeriodId)) ||
            isFetching(issueReviewsQueryKey(retryPeriodId))))
      ) {
        beginRetrySettling(retryKey);
      }
      if (retryPeriodId === null) gpsSuppressNextOpenRef.current = false;
      setRetryError({
        periodId: retryPeriodId,
        message:
          error instanceof Error && error.message
            ? error.message
            : "Không tải lại được dữ liệu. Vui lòng thử lại.",
      });
      throw error;
    } finally {
      if (reviewRetryInFlightRef.current === retryKey) {
        reviewRetryInFlightRef.current = null;
      }
      setReviewRetryInFlight(false);
    }
  };

  const retryIssueReviews = (): Promise<void> => {
    const retryKey = periodId ?? "none";
    if (reviewRetryPromiseRef.current) {
      if (reviewRetryKeyRef.current !== retryKey) {
        return Promise.reject(
          new Error("Đang thử lại một kỳ khác. Vui lòng đợi hoàn tất rồi thử lại."),
        );
      }
      return reviewRetryPromiseRef.current;
    }
    const promise = runRetry();
    const tracked = promise.finally(() => {
      if (reviewRetryPromiseRef.current === tracked) {
        reviewRetryPromiseRef.current = null;
        reviewRetryKeyRef.current = null;
      }
    });
    reviewRetryPromiseRef.current = tracked;
    reviewRetryKeyRef.current = retryKey;
    return tracked;
  };

  return {
    periods: periodsQuery.data ?? [],
    periodsLoading: isQueryLoading(periodsQuery),
    periodsPaused: periodsQuery.fetchStatus === "paused",
    periodsError,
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
    dataLoading: Boolean(periodId) && isQueryLoading(dataQuery),
    dataPaused: Boolean(periodId) && dataQuery.fetchStatus === "paused",
    dataError,
    previousEmployees: previousEmployeesQuery.data ?? [],
    previousPayroll: previousPayrollQuery.data?.payroll ?? null,
    previousPeriodCode: previousPayrollQuery.data?.periodCode ?? null,
    issueReviews: issueReviewsQuery.data ?? [],
    issueReviewsLoading: Boolean(periodId) && isQueryLoading(issueReviewsQuery),
    issueReviewsPaused: Boolean(periodId) && issueReviewsQuery.fetchStatus === "paused",
    issueReviewsRetrying:
      reviewRetryInFlight ||
      reviewRetrySettling ||
      (issueReviewsQuery.error !== null &&
        issueReviewsQuery.error !== undefined &&
        issueReviewsQuery.isFetching),
    issueReviewsError: reviewsError,
    issueReviewsRetryError: retryErrorForPanel,
    issueReviewsStale:
      Boolean(periodId) &&
      issueReviewsQuery.error !== null &&
      issueReviewsQuery.error !== undefined &&
      reviewsHaveData,
    issueReviewsPendingCount: pendingIssueCount,
    issueReviewsPanelState: issueReviewPanelStatus,
    gpsSyncSuppressed:
      Boolean(periodId) && gpsSuppressedPeriod === periodId,
    retryIssueReviews,
    attendanceApprovedAt: dataQuery.data?.attendanceApprovedAt ?? null,
    importAttendance: (input) => importMutation.mutateAsync(input),
    importFile: (input) => importFileMutation.mutateAsync(input),
    addAdjustment: (id, input) => adjustmentMutation.mutateAsync({ periodId: id, input }),
    reviewIssue,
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
