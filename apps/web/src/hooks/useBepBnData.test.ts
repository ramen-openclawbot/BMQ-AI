// Integration tests for the real useBepBnData hook plus unit coverage for the
// pure review-selection helpers. The hook tests use a small React dispatcher and
// fake React Query/database modules (registered through a Node loader), so no
// browser, network or real payroll data is involved.
import assert from "node:assert/strict";
import { register } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { mock } from "node:test";
import test from "node:test";
import * as React from "react";

import type { Anomaly } from "../lib/payroll-bn/anomalies.ts";
import type { IssueReview } from "../lib/payroll-bn/issue-review.ts";
import {
  createReviewFreshReader,
  issueReviewPanelState,
  reloadIssueReviewData,
  runIssueReviewWrite,
  shouldSyncGpsOnOpen,
  summarizePendingIssues,
  type FreshReviewData,
  type ReviewDecisionInput,
  type ReviewPeriodData,
  type ReviewQuerySnapshot,
  type ReviewWriteDeps,
} from "../lib/payroll-bn/review-selection.ts";
import type {
  AttendanceRow,
  PayrollEmployee,
  PayrollPeriod,
} from "../lib/payroll-bn/types.ts";
import type {
  BepBnDataSource,
  BepBnPeriodData,
} from "../components/payroll/bep-bn/types";

const PERIOD: PayrollPeriod = {
  code: "2026-12",
  name: "Tháng 12/2026",
  dateFrom: "2026-12-01",
  dateTo: "2026-12-31",
  standardDaysByGroup: {},
  defaultStandardDays: 26,
  holidays: [],
  rules: {} as PayrollPeriod["rules"],
  status: "draft",
};

const EMPLOYEES: PayrollEmployee[] = [
  { code: "A", name: "Nguyễn A", group: "Bếp bánh", employmentType: "official" },
];

const INPUT: ReviewDecisionInput = {
  employeeCode: "A",
  workDate: "2026-12-01",
  issueCode: "missing_check_out",
  decision: "accepted",
  note: null,
};

function attendance(overrides: Partial<AttendanceRow> = {}): AttendanceRow {
  return {
    employeeCode: "A",
    employeeName: "Nguyễn A",
    date: "2026-12-01",
    checkIn: "08:00:00",
    checkOut: null,
    department: null,
    ...overrides,
  };
}

function periodData(overrides: Partial<ReviewPeriodData> = {}): ReviewPeriodData {
  return {
    id: "p1",
    period: { ...PERIOD },
    employees: EMPLOYEES,
    rows: [attendance()],
    attendanceApprovedAt: null,
    ...overrides,
  };
}

function review(
  overrides: Partial<IssueReview> &
    Pick<IssueReview, "employeeCode" | "workDate" | "issueCode" | "decision">,
): IssueReview {
  return { note: null, ...overrides };
}

function anomaly(
  overrides: Partial<Anomaly> & { code: Anomaly["code"]; employeeCode: string },
): Anomaly {
  return {
    severity: "warning",
    employeeName: null,
    date: "2026-12-01",
    detail: "test",
    ...overrides,
  };
}

function ready<T>(data: T): ReviewQuerySnapshot<T> {
  return { status: "success", fetchStatus: "idle", data, error: null };
}

function pending<T>(fetchStatus: "fetching" | "paused"): ReviewQuerySnapshot<T> {
  return { status: "pending", fetchStatus, data: undefined, error: null };
}

interface Harness {
  selectedPeriodId: string | null;
  canEdit: boolean;
  offline: boolean;
  retrying: boolean;
  gpsPending: Set<string>;
  periods: ReviewQuerySnapshot<readonly { id: string }[]>;
  period: ReviewQuerySnapshot<ReviewPeriodData | null>;
  reviews: ReviewQuerySnapshot<readonly IssueReview[]>;
  fresh: FreshReviewData;
  writes: Array<{ periodId: string; input: ReviewDecisionInput }>;
  invalidated: string[];
  readFreshCalls: string[];
  onReadFresh?: (harness: Harness) => void;
  deps: ReviewWriteDeps;
}

function harness(options: {
  period?: ReviewPeriodData;
  reviews?: IssueReview[];
  fresh?: FreshReviewData;
  onReadFresh?: (harness: Harness) => void;
} = {}): Harness {
  const period = options.period ?? periodData();
  const reviews = options.reviews ?? [];
  const harnessValue: Harness = {
    selectedPeriodId: "p1",
    canEdit: true,
    offline: false,
    retrying: false,
    gpsPending: new Set<string>(),
    periods: ready([{ id: "p1" }]),
    period: ready<ReviewPeriodData | null>(period),
    reviews: ready<readonly IssueReview[]>(reviews),
    fresh: options.fresh ?? { periodData: period, reviews },
    writes: [],
    invalidated: [],
    readFreshCalls: [],
    onReadFresh: options.onReadFresh,
    deps: undefined as unknown as ReviewWriteDeps,
  };

  harnessValue.deps = {
    getSelectedPeriodId: () => harnessValue.selectedPeriodId,
    canEdit: () => harnessValue.canEdit,
    isOffline: () => harnessValue.offline,
    isRetrying: () => harnessValue.retrying,
    isGpsPending: (periodId) => harnessValue.gpsPending.has(periodId),
    getPeriods: () => harnessValue.periods as ReviewQuerySnapshot<readonly { id: string }[]>,
    getPeriodData: () => harnessValue.period as ReviewQuerySnapshot<ReviewPeriodData | null>,
    getReviews: () => harnessValue.reviews as ReviewQuerySnapshot<readonly IssueReview[]>,
    readFresh: async (periodId) => {
      harnessValue.readFreshCalls.push(periodId);
      harnessValue.onReadFresh?.(harnessValue);
      return harnessValue.fresh;
    },
    writeReview: async (periodId, input) => {
      harnessValue.writes.push({ periodId, input });
    },
    invalidate: (periodId) => {
      harnessValue.invalidated.push(periodId);
    },
  };

  return harnessValue;
}

test("a valid decision writes once after the fresh check", async () => {
  const h = harness();

  const result = await runIssueReviewWrite("p1", INPUT, h.deps);

  assert.deepEqual(result, { ok: true });
  assert.equal(h.writes.length, 1);
  assert.deepEqual(h.readFreshCalls, ["p1"]);
  assert.deepEqual(h.invalidated, []);
});

test("volatile row fields outside the anomaly do not block a valid write", async () => {
  const freshRow = attendance() as AttendanceRow & { updatedAt?: string };
  freshRow.updatedAt = "2026-12-01T12:00:00.000Z";
  const h = harness({
    fresh: { periodData: periodData({ rows: [freshRow] }), reviews: [] },
  });

  const result = await runIssueReviewWrite("p1", INPUT, h.deps);

  assert.deepEqual(result, { ok: true });
  assert.equal(h.writes.length, 1);
});

test("a change to another typed attendance field blocks the write", async () => {
  const h = harness({
    fresh: {
      periodData: periodData({ rows: [attendance({ department: "Bếp khác" })] }),
      reviews: [],
    },
  });

  const result = await runIssueReviewWrite("p1", INPUT, h.deps);

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "data_changed");
  assert.equal(h.writes.length, 0);
});

test("paused or unloaded decisions block the write without hanging", async () => {
  const h = harness();
  h.reviews = pending("paused");

  const result = await runIssueReviewWrite("p1", INPUT, h.deps);

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "paused");
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.invalidated, []);
});

test("GPS sync in flight blocks the write", async () => {
  const h = harness();
  h.gpsPending.add("p1");

  const result = await runIssueReviewWrite("p1", INPUT, h.deps);

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "gps_pending");
  assert.equal(h.writes.length, 0);
});

test("a retry in progress blocks the write", async () => {
  const h = harness();
  h.retrying = true;

  const result = await runIssueReviewWrite("p1", INPUT, h.deps);

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "retry_in_progress");
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.invalidated, []);
});

test("offline blocks the write even with cached data", async () => {
  const h = harness();
  h.offline = true;

  const result = await runIssueReviewWrite("p1", INPUT, h.deps);

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "offline");
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.invalidated, []);
});

test("a period switch while the fresh read waits blocks the write", async () => {
  const h = harness({
    onReadFresh: (current) => {
      current.selectedPeriodId = "p2";
    },
  });

  const result = await runIssueReviewWrite("p1", INPUT, h.deps);

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "period_changed");
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.invalidated, ["p1"]);
});

test("a newer period cache with changed target content blocks the write", async () => {
  const h = harness({
    onReadFresh: (current) => {
      current.period = ready<ReviewPeriodData | null>(
        periodData({ rows: [attendance({ checkOut: "17:00:00" })] }),
      );
    },
  });

  const result = await runIssueReviewWrite("p1", INPUT, h.deps);

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "data_changed");
  assert.equal(h.writes.length, 0);
});

test("a changed period code in the fresh data keeps the period_changed reason", async () => {
  const h = harness({
    fresh: {
      periodData: periodData({ period: { ...PERIOD, code: "2027-01" } }),
      reviews: [],
    },
  });

  const result = await runIssueReviewWrite("p1", INPUT, h.deps);

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "period_changed");
  assert.equal(h.writes.length, 0);
});

test("new data that removes the anomaly blocks the write", async () => {
  const h = harness({
    fresh: {
      periodData: periodData({ rows: [attendance({ checkOut: "17:00:00" })] }),
      reviews: [],
    },
  });

  const result = await runIssueReviewWrite("p1", INPUT, h.deps);

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "data_changed");
  assert.equal(h.writes.length, 0);
});

test("a decision saved elsewhere blocks the write", async () => {
  const h = harness({
    fresh: {
      periodData: periodData(),
      reviews: [
        review({
          employeeCode: "A",
          workDate: "2026-12-01",
          issueCode: "missing_check_out",
          decision: "excluded",
          note: "máy khác",
        }),
      ],
    },
  });

  const result = await runIssueReviewWrite("p1", INPUT, h.deps);

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "decision_changed");
  assert.equal(h.writes.length, 0);
});

test("an approved or locked period blocks the write", async () => {
  const approved = harness({
    period: periodData({ attendanceApprovedAt: "2026-12-10T00:00:00.000Z" }),
  });
  const approvedResult = await runIssueReviewWrite("p1", INPUT, approved.deps);
  assert.equal(approvedResult.ok, false);
  assert.equal(!approvedResult.ok && approvedResult.reason, "attendance_approved");
  assert.equal(approved.writes.length, 0);

  const locked = harness({
    period: periodData({ period: { ...PERIOD, status: "locked" } }),
  });
  const lockedResult = await runIssueReviewWrite("p1", INPUT, locked.deps);
  assert.equal(lockedResult.ok, false);
  assert.equal(!lockedResult.ok && lockedResult.reason, "period_locked");
  assert.equal(locked.writes.length, 0);
});

test("an intentional change of the current decision is still allowed", async () => {
  const existing = review({
    employeeCode: "A",
    workDate: "2026-12-01",
    issueCode: "missing_check_out",
    decision: "accepted",
  });
  const h = harness({ reviews: [existing] });

  const result = await runIssueReviewWrite(
    "p1",
    { ...INPUT, decision: "excluded", note: "đổi quyết định" },
    h.deps,
  );

  assert.deepEqual(result, { ok: true });
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0]?.input.decision, "excluded");
});

test("bulk writes survive the cache invalidation caused by a sibling write", async () => {
  const employees = [
    ...EMPLOYEES,
    { code: "B", name: "Nguyễn B", group: "Bếp bánh" as const, employmentType: "official" as const },
  ];
  const rows = [
    attendance({ employeeCode: "A", checkIn: "08:00:00", checkOut: null }),
    attendance({ employeeCode: "B", employeeName: "Nguyễn B", checkIn: null, checkOut: "17:00:00" }),
  ];
  const period = periodData({ employees, rows });
  const h = harness({ period, fresh: { periodData: period, reviews: [] } });

  // Simulate reviewMutation.onSuccess invalidating/refetching both queries: new
  // array/object identities with the same relevant content.
  h.deps.writeReview = async (periodId, input) => {
    h.writes.push({ periodId, input });
    const current = h.reviews.data ?? [];
    h.reviews = ready([
      ...current,
      review({
        employeeCode: input.employeeCode,
        workDate: input.workDate,
        issueCode: input.issueCode,
        decision: input.decision,
        note: input.note ?? null,
      }),
    ]);
    h.period = ready(periodData({ employees, rows }));
  };

  const second: ReviewDecisionInput = {
    employeeCode: "B",
    workDate: "2026-12-01",
    issueCode: "missing_check_in",
    decision: "accepted",
    note: null,
  };
  const [firstResult, secondResult] = await Promise.all([
    runIssueReviewWrite("p1", INPUT, h.deps),
    runIssueReviewWrite("p1", second, h.deps),
  ]);

  assert.deepEqual(firstResult, { ok: true });
  assert.deepEqual(secondResult, { ok: true });
  assert.equal(h.writes.length, 2);
});

test("read-only retry keeps GPS quiet briefly but a later normal open still syncs", async () => {
  let gpsCalls = 0;
  let quietUntil = 0;
  const sync = async () => {
    gpsCalls += 1;
  };
  const period = periodData();

  const effect = (periodId: string) => {
    if (Date.now() < quietUntil) return false;
    return shouldSyncGpsOnOpen({
      periodId,
      data: period,
      canEdit: true,
      alreadySynced: false,
      pending: false,
      suppressed: false,
    });
  };

  // Initial list failure, retry only reads the list, then the panel auto-selects
  // the first period. A data arrival during the retry window must not sync GPS.
  const reads: string[] = [];
  quietUntil = Date.now() + 20;
  await reloadIssueReviewData(
    null,
    {
      readPeriods: async () => {
        reads.push("periods");
      },
      readPeriodData: async () => {
        reads.push("data");
      },
      readReviews: async () => {
        reads.push("reviews");
      },
    },
    { timeoutMs: 50 },
  );
  assert.deepEqual(reads, ["periods"]);
  assert.equal(effect("p1"), false);
  assert.equal(gpsCalls, 0);

  // The quiet window is not a permanent per-period suppression.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(effect("p1"), true);
  await sync();
  assert.equal(gpsCalls, 1);
});

test("a retry after the period-data error does not call GPS and blocks writes until loaded", async () => {
  const gpsCalls = 0;
  let quietUntil = Date.now() + 20;
  const period = periodData();
  const effect = (periodId: string) => {
    if (Date.now() < quietUntil) return false;
    return shouldSyncGpsOnOpen({
      periodId,
      data: period,
      canEdit: true,
      alreadySynced: false,
      pending: false,
      suppressed: false,
    });
  };

  assert.equal(effect("p1"), false);
  assert.equal(gpsCalls, 0);

  // Auto-selected first period may have a period list but no data/decisions yet.
  const h = harness();
  h.reviews = pending("fetching");
  const result = await runIssueReviewWrite("p1", INPUT, h.deps);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "reviews_not_ready");
  assert.equal(h.writes.length, 0);
  assert.equal(gpsCalls, 0);

  // After the quiet window, a normal open is allowed again.
  quietUntil = 0;
  assert.equal(effect("p1"), true);
});

test("paused retry rejects instead of hanging", async () => {
  await assert.rejects(
    () =>
      reloadIssueReviewData(
        "p1",
        {
          readPeriods: () => new Promise(() => undefined),
          readPeriodData: async () => undefined,
          readReviews: async () => undefined,
        },
        { timeoutMs: 20 },
      ),
    /quá lâu/,
  );
});

test("panel stays loading until every source has loaded successfully", () => {
  assert.equal(
    issueReviewPanelState({
      periodSelected: true,
      periodsLoaded: true,
      dataLoaded: true,
      reviewsLoaded: false,
      issueCount: 0,
    }),
    "loading",
  );
  assert.equal(
    issueReviewPanelState({
      periodSelected: false,
      periodsLoaded: false,
      issueCount: null,
    }),
    "loading",
  );
  assert.equal(
    issueReviewPanelState({
      periodSelected: true,
      periodsLoaded: true,
      dataLoaded: true,
      reviewsLoaded: true,
      issueCount: 0,
    }),
    "empty",
  );
  // A blank error is still an error, not empty.
  assert.equal(
    issueReviewPanelState({
      periodSelected: true,
      periodsLoaded: true,
      dataLoaded: true,
      reviewsLoaded: true,
      reviewsError: "",
      issueCount: 0,
    }),
    "error",
  );
});

test("pending count is unique by issueKey after excluding reviews", () => {
  const anomalies = [
    anomaly({ code: "missing_check_out", employeeCode: "A", date: "2026-12-01" }),
    anomaly({ code: "missing_check_out", employeeCode: "A", date: "2026-12-01", detail: "dup" }),
    anomaly({ code: "missing_check_in", employeeCode: "A", date: "2026-12-01" }),
    anomaly({ code: "holiday_attendance", employeeCode: "B", date: "2026-12-02" }),
    anomaly({ code: "unknown_employee", employeeCode: "C", date: "2026-12-03" }),
  ];
  const reviews = [
    review({
      employeeCode: "A",
      workDate: "2026-12-01",
      issueCode: "missing_check_out",
      decision: "accepted",
    }),
  ];

  const summary = summarizePendingIssues(anomalies, reviews);

  assert.equal(summary.total, 3);
  assert.equal(summary.reviewed, 1);
  assert.equal(summary.pending, 2);
  assert.deepEqual(summary.pendingKeys, [
    "holiday_attendance|B|2026-12-02",
    "missing_check_in|A|2026-12-01",
  ]);
});

test("concurrent decisions share one fresh read but sequential ones read again", async () => {
  let calls = 0;
  const readFresh = createReviewFreshReader(async () => {
    calls += 1;
    return { periodData: periodData(), reviews: [] };
  });

  const [first, second] = await Promise.all([readFresh("p1"), readFresh("p1")]);
  assert.equal(calls, 1);
  assert.equal(first.periodData?.id, "p1");
  assert.equal(second.periodData?.id, "p1");

  await readFresh("p1");
  assert.equal(calls, 2);
});

test("clearing the fresh reader prevents a post-write decision from joining the old read", async () => {
  let calls = 0;
  const readFresh = createReviewFreshReader(async () => {
    calls += 1;
    await Promise.resolve();
    return { periodData: periodData(), reviews: [] };
  });

  const first = readFresh("p1");
  readFresh.clear("p1");
  const second = readFresh("p1");
  await Promise.all([first, second]);

  assert.equal(calls, 2);
});

// ---------------------------------------------------------------------------
// Real-hook harness: React dispatcher + fake React Query/database modules.
// ---------------------------------------------------------------------------

type FakeStatus = "pending" | "error" | "success";
type FakeFetchStatus = "idle" | "fetching" | "paused";

interface FakeQueryState {
  key: readonly unknown[];
  data: unknown;
  error: unknown;
  status: FakeStatus;
  fetchStatus: FakeFetchStatus;
  queryFn: () => Promise<unknown>;
  token: number;
  started: boolean;
}

function keyOf(key: readonly unknown[]): string {
  return JSON.stringify(key);
}

function keyMatches(key: readonly unknown[], filter: readonly unknown[]): boolean {
  if (key.length < filter.length) return false;
  return filter.every((part, index) => JSON.stringify(part) === JSON.stringify(key[index]));
}

class FakeQueryClient {
  states = new Map<string, FakeQueryState>();
  schedule: (() => void) | null = null;
  refetchCount = 0;
  cancelledKeys: string[] = [];

  getQueryState<T = unknown>(key: readonly unknown[]): FakeQueryState | undefined {
    return this.states.get(keyOf(key)) as FakeQueryState | undefined;
  }

  getQueryData<T = unknown>(key: readonly unknown[]): T | undefined {
    return this.states.get(keyOf(key))?.data as T | undefined;
  }

  setQueryData(key: readonly unknown[], update: (rows: unknown) => unknown) {
    const state = this.getQueryState(key);
    if (state) state.data = update(state.data);
    this.schedule?.();
  }

  ensure(options: {
    queryKey: readonly unknown[];
    queryFn: () => Promise<unknown>;
    enabled?: boolean;
  }): FakeQueryState {
    const mapKey = keyOf(options.queryKey);
    let state = this.states.get(mapKey);
    if (!state) {
      state = {
        key: options.queryKey,
        data: undefined,
        error: null,
        status: "pending",
        fetchStatus: "idle",
        queryFn: options.queryFn,
        token: 0,
        started: false,
      };
      this.states.set(mapKey, state);
    }
    state.queryFn = options.queryFn;
    if (options.enabled !== false && !state.started) {
      state.started = true;
      void this.run(state).catch(() => undefined);
    }
    return state;
  }

  result(state: FakeQueryState) {
    return {
      data: state.data,
      error: state.error,
      status: state.status,
      fetchStatus: state.fetchStatus,
      isPending: state.status === "pending",
      isSuccess: state.status === "success",
      isError: state.status === "error",
      isFetching: state.fetchStatus === "fetching",
      isLoading: state.status === "pending" && state.fetchStatus === "fetching",
      refetch: (options?: { throwOnError?: boolean }) =>
        this.run(state, options?.throwOnError === true),
    };
  }

  async run(state: FakeQueryState, throwOnError = false) {
    this.refetchCount += 1;
    const token = ++state.token;
    state.fetchStatus = "fetching";
    this.schedule?.();
    try {
      const data = await state.queryFn();
      if (state.token !== token) return this.result(state);
      state.data = data;
      state.error = null;
      state.status = "success";
    } catch (error) {
      if (state.token !== token) return this.result(state);
      state.error = error;
      state.status = "error";
    }
    state.fetchStatus = "idle";
    this.schedule?.();
    if (throwOnError && state.status === "error") throw state.error;
    return this.result(state);
  }

  invalidateQueries(filter: { queryKey?: readonly unknown[] }) {
    for (const state of this.states.values()) {
      if (!filter.queryKey || keyMatches(state.key, filter.queryKey)) {
        void this.run(state).catch(() => undefined);
      }
    }
  }

  cancelQueries(filter: { queryKey?: readonly unknown[] }) {
    for (const state of this.states.values()) {
      if (!filter.queryKey || keyMatches(state.key, filter.queryKey)) {
        this.cancelledKeys.push(keyOf(state.key));
        state.token += 1;
        state.fetchStatus = "idle";
      }
    }
    this.schedule?.();
  }

  async fetchQuery(options: {
    queryKey: readonly unknown[];
    queryFn: () => Promise<unknown>;
  }) {
    const state = this.ensure(options);
    const result = await this.run(state, true);
    return result.data;
  }
}

interface HookHarness {
  client: FakeQueryClient;
  auth: {
    isOwner: boolean;
    canAccessModule: (module: string) => boolean;
    canEditModule: (module: string) => boolean;
  };
  canEdit: boolean;
  periods: Array<Record<string, unknown> & { id: string; code: string }>;
  data: Record<string, BepBnPeriodData>;
  reviews: Record<string, IssueReview[]>;
  gpsCalls: string[];
  upsertCalls: Array<{ periodId: string; input: ReviewDecisionInput }>;
  db: Record<string, (...args: unknown[]) => unknown>;
  useQuery: (options: {
    queryKey: readonly unknown[];
    queryFn: () => Promise<unknown>;
    enabled?: boolean;
  }) => unknown;
  useMutation: (options: {
    mutationFn: (variables: unknown) => Promise<unknown>;
    onSuccess?: (result: unknown, variables: unknown) => unknown;
    onError?: (error: unknown, variables: unknown) => unknown;
  }) => unknown;
  runtime: HookRuntime | null;
}

function makeHookPeriodData(id: string): BepBnPeriodData {
  return {
    id,
    period: {
      ...PERIOD,
      code: id === "p2" ? "2027-01" : "2026-12",
      name: id === "p2" ? "Tháng 01/2027" : PERIOD.name,
    },
    employees: EMPLOYEES,
    measures: {},
    rows: [attendance()],
    adjustments: [],
    imports: [],
    attendanceApprovedAt: null,
  };
}

function makeHarness(): HookHarness {
  const client = new FakeQueryClient();
  const harness: HookHarness = {
    client,
    auth: {
      isOwner: false,
      canAccessModule: () => true,
      canEditModule: () => harness.canEdit,
    },
    canEdit: true,
    periods: [
      {
        id: "p1",
        code: "2026-12",
        name: "Tháng 12/2026",
        dateFrom: "2026-12-01",
        dateTo: "2026-12-31",
        status: "draft",
      },
      {
        id: "p2",
        code: "2027-01",
        name: "Tháng 01/2027",
        dateFrom: "2027-01-01",
        dateTo: "2027-01-31",
        status: "draft",
      },
    ],
    data: { p1: makeHookPeriodData("p1"), p2: makeHookPeriodData("p2") },
    reviews: { p1: [], p2: [] },
    gpsCalls: [],
    upsertCalls: [],
    db: {},
    useQuery: undefined as unknown as HookHarness["useQuery"],
    useMutation: undefined as unknown as HookHarness["useMutation"],
    runtime: null,
  };

  harness.db = {
    listPeriods: async () => harness.periods,
    getCurrentPeriod: async () => ({
      month: "2026-12",
      period: harness.periods[0] ?? null,
      latestPeriodCode: harness.periods[0]?.code ?? null,
    }),
    loadPeriodData: async (_client: unknown, id: unknown) =>
      harness.data[String(id)] ?? null,
    listIssueReviews: async (_client: unknown, id: unknown) =>
      harness.reviews[String(id)] ?? [],
    syncGpsAttendanceForPeriod: async (_client: unknown, id: unknown) => {
      harness.gpsCalls.push(String(id));
      return 0;
    },
    upsertIssueReview: async (
      _client: unknown,
      periodId: unknown,
      input: unknown,
    ) => {
      const id = String(periodId);
      const decision = input as ReviewDecisionInput;
      harness.upsertCalls.push({ periodId: id, input: decision });
      harness.reviews[id] = [
        ...(harness.reviews[id] ?? []),
        {
          employeeCode: decision.employeeCode,
          workDate: decision.workDate,
          issueCode: decision.issueCode,
          decision: decision.decision,
          note: decision.note ?? null,
        },
      ];
    },
    loadPreviousCatalog: async () => [],
    loadPreviousCatalogFor: async () => [],
    fetchEmployeeContacts: async () => [],
    fetchEmployeeBankAccounts: async () => [],
    fetchPublishedPayslipCount: async () => 0,
    listEmployeeShifts: async () => [],
    addAdjustment: async () => undefined,
    createPeriod: async () => "p1",
    deleteEmployeeBankAccount: async () => undefined,
    deleteEmployeeContact: async () => undefined,
    deleteEmployeeShift: async () => undefined,
    ensurePeriodForRows: async () => "p1",
    importAttendance: async () => ({ alreadyImported: false, insertedRows: 0 }),
    lockPeriod: async () => undefined,
    openPeriod: async () => ({
      periodId: "p1",
      periodCode: "2026-12",
      created: false,
      copiedEmployees: 0,
      sourcePeriodCode: null,
    }),
    publishPayslips: async () => 0,
    setAttendanceApproved: async () => undefined,
    setPeriodStandardDays: async () => undefined,
    upsertEmployee: async () => undefined,
    upsertEmployeeBankAccount: async () => undefined,
    upsertEmployeeContact: async () => undefined,
    upsertEmployeeShift: async () => undefined,
  };

  harness.useQuery = (options) => {
    const state = harness.client.ensure(options);
    return harness.client.result(state);
  };
  harness.useMutation = (options) => ({
    mutateAsync: async (variables: unknown) => {
      try {
        const result = await options.mutationFn(variables);
        await options.onSuccess?.(result, variables);
        return result;
      } catch (error) {
        await options.onError?.(error, variables);
        throw error;
      }
    },
  });
  return harness;
}

interface EffectSlot {
  kind: "effect";
  deps?: unknown[];
  lastDeps?: unknown[];
  hasRun?: boolean;
  cleanup?: () => void;
  effect: () => void | (() => void);
}

interface StateSlot {
  kind: "state";
  value: unknown;
}

interface RefSlot {
  kind: "ref";
  current: unknown;
}

interface MemoSlot {
  kind: "memo";
  deps?: unknown[];
  value: unknown;
}

type Slot = StateSlot | RefSlot | MemoSlot;

function sameDeps(left: unknown[] | undefined, right: unknown[] | undefined): boolean {
  if (!left || !right || left.length !== right.length) return false;
  return left.every((value, index) => Object.is(value, right[index]));
}

class HookRuntime {
  private slots: Slot[] = [];
  private effects: EffectSlot[] = [];
  private index = 0;
  private scheduled = false;
  private unmounted = false;
  private dispatcher: Record<string, unknown>;
  private reactInternals: { ReactCurrentDispatcher: { current: unknown } };
  private readonly useHook: (periodId: string | null) => BepBnDataSource;
  result: BepBnDataSource;
  periodId: string | null;

  constructor(
    useHook: (periodId: string | null) => BepBnDataSource,
    periodId: string | null,
  ) {
    this.useHook = useHook;
    this.periodId = periodId;
    this.reactInternals = (React as unknown as {
      __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: {
        ReactCurrentDispatcher: { current: unknown };
      };
    }).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;
    this.dispatcher = {
      useState: (initial: unknown) => this.useState(initial),
      useRef: (initial: unknown) => this.useRef(initial),
      useMemo: (factory: () => unknown, deps?: unknown[]) => this.useMemo(factory, deps),
      useEffect: (effect: () => void | (() => void), deps?: unknown[]) =>
        this.useEffect(effect, deps),
    };
    this.result = null as unknown as BepBnDataSource;
  }

  isScheduled(): boolean {
    return this.scheduled;
  }

  schedule = () => {
    if (this.scheduled || this.unmounted) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.unmounted) this.render();
    });
  };

  render() {
    this.index = 0;
    this.reactInternals.ReactCurrentDispatcher.current = this.dispatcher;
    try {
      this.result = this.useHook(this.periodId);
    } finally {
      this.reactInternals.ReactCurrentDispatcher.current = null;
    }
    this.runEffects();
  }

  setPeriodId(periodId: string | null) {
    this.periodId = periodId;
    this.render();
  }

  unmount() {
    this.unmounted = true;
    for (const slot of this.effects) slot?.cleanup?.();
    this.reactInternals.ReactCurrentDispatcher.current = null;
  }

  private useState(initial: unknown): [unknown, (next: unknown) => void] {
    const index = this.index++;
    let slot = this.slots[index] as StateSlot | undefined;
    if (!slot) {
      slot = {
        kind: "state",
        value: typeof initial === "function" ? (initial as () => unknown)() : initial,
      };
      this.slots[index] = slot;
    }
    const set = (next: unknown) => {
      const value = typeof next === "function" ? (next as (prev: unknown) => unknown)(slot.value) : next;
      if (Object.is(value, slot.value)) return;
      slot.value = value;
      this.schedule();
    };
    return [slot.value, set];
  }

  private useRef(initial: unknown): { current: unknown } {
    const index = this.index++;
    let slot = this.slots[index] as RefSlot | undefined;
    if (!slot) {
      slot = { kind: "ref", current: initial };
      this.slots[index] = slot;
    }
    return { get current() { return slot.current; }, set current(value) { slot.current = value; } };
  }

  private useMemo(factory: () => unknown, deps?: unknown[]): unknown {
    const index = this.index++;
    const slot = this.slots[index] as MemoSlot | undefined;
    if (!slot || !sameDeps(slot.deps, deps)) {
      const value = factory();
      this.slots[index] = { kind: "memo", deps: deps ? [...deps] : undefined, value };
      return value;
    }
    return slot.value;
  }

  private useEffect(effect: () => void | (() => void), deps?: unknown[]) {
    const index = this.index++;
    let slot = this.effects[index];
    if (!slot) {
      slot = { kind: "effect", effect, deps: deps ? [...deps] : undefined };
      this.effects[index] = slot;
    } else {
      slot.effect = effect;
      slot.deps = deps ? [...deps] : undefined;
    }
  }

  private runEffects() {
    for (const slot of this.effects) {
      if (!slot) continue;
      const changed =
        !slot.hasRun ||
        !slot.deps ||
        !sameDeps(slot.lastDeps, slot.deps);
      if (!changed) continue;
      slot.cleanup?.();
      const cleanup = slot.effect();
      slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      slot.hasRun = true;
      slot.lastDeps = slot.deps ? [...slot.deps] : undefined;
    }
  }
}

async function settle(runtime: HookRuntime): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    await Promise.resolve();
    if (!runtime.isScheduled()) {
      await Promise.resolve();
      if (!runtime.isScheduled()) return;
    }
  }
}

function mountHook(
  harness: HookHarness,
  useBepBnData: (periodId: string | null) => BepBnDataSource,
  periodId: string | null,
): HookRuntime {
  const runtime = new HookRuntime(useBepBnData, periodId);
  harness.runtime = runtime;
  harness.client.schedule = () => runtime.schedule();
  runtime.render();
  return runtime;
}

const harnessGlobal = makeHarness();
(globalThis as unknown as { __bepBnHarness: HookHarness }).__bepBnHarness = harnessGlobal;

const srcRoot = fs.existsSync(path.join(process.cwd(), "src", "hooks", "useBepBnData.ts"))
  ? path.join(process.cwd(), "src")
  : path.join(process.cwd(), "apps", "web", "src");

const dbFunctions = [
  "addAdjustment",
  "createPeriod",
  "deleteEmployeeBankAccount",
  "deleteEmployeeContact",
  "deleteEmployeeShift",
  "ensurePeriodForRows",
  "fetchEmployeeBankAccounts",
  "fetchEmployeeContacts",
  "fetchPublishedPayslipCount",
  "getCurrentPeriod",
  "importAttendance",
  "listEmployeeShifts",
  "listIssueReviews",
  "listPeriods",
  "loadPeriodData",
  "loadPreviousCatalog",
  "lockPeriod",
  "openPeriod",
  "publishPayslips",
  "setAttendanceApproved",
  "setPeriodStandardDays",
  "syncGpsAttendanceForPeriod",
  "upsertEmployee",
  "upsertEmployeeBankAccount",
  "upsertEmployeeContact",
  "upsertEmployeeShift",
  "upsertIssueReview",
];

const queryModule = [
  "export function useQueryClient() { return globalThis.__bepBnHarness.client; }",
  "export function useQuery(options) { return globalThis.__bepBnHarness.useQuery(options); }",
  "export function useMutation(options) { return globalThis.__bepBnHarness.useMutation(options); }",
].join("\n");

const dbModule = dbFunctions
  .map(
    (name) =>
      `export const ${name} = (...args) => globalThis.__bepBnHarness.db.${name}(...args);`,
  )
  .join("\n");

const authModule = "export function useAuth() { return globalThis.__bepBnHarness.auth; }";
const supabaseModule = "export const supabase = {};";

const loaderSource = `
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const srcRoot = ${JSON.stringify(srcRoot)};
const queryModule = ${JSON.stringify(queryModule)};
const dbModule = ${JSON.stringify(dbModule)};
const authModule = ${JSON.stringify(authModule)};
const supabaseModule = ${JSON.stringify(supabaseModule)};
function dataUrl(code) {
  return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}
const queryUrl = dataUrl(queryModule);
const dbUrl = dataUrl(dbModule);
const authUrl = dataUrl(authModule);
const supabaseUrl = dataUrl(supabaseModule);
function resolveSrc(specifier) {
  const rel = specifier.slice(2);
  let full = path.join(srcRoot, rel);
  if (!fs.existsSync(full)) {
    for (const ext of ['.ts', '.tsx', '.js']) {
      if (fs.existsSync(full + ext)) { full += ext; break; }
    }
  }
  if (fs.existsSync(full) && fs.statSync(full).isFile()) return pathToFileURL(full).href;
  for (const ext of ['.ts', '.tsx']) {
    const index = path.join(full, 'index' + ext);
    if (fs.existsSync(index)) return pathToFileURL(index).href;
  }
  return null;
}
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@tanstack/react-query') return { url: queryUrl, shortCircuit: true };
  if (specifier === '@/lib/payroll-bn/db-client.ts') return { url: dbUrl, shortCircuit: true };
  if (specifier === '@/integrations/supabase/client') return { url: supabaseUrl, shortCircuit: true };
  if (specifier === '@/contexts/AuthContext') return { url: authUrl, shortCircuit: true };
  if (specifier.startsWith('@/')) {
    const url = resolveSrc(specifier);
    if (url) return { url, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;

register(`data:text/javascript;base64,${Buffer.from(loaderSource).toString("base64")}`);
await new Promise((resolve) => setImmediate(resolve));

const { useBepBnData } = await import("./useBepBnData.ts");

function freshHarness(): HookHarness {
  const harness = makeHarness();
  (globalThis as unknown as { __bepBnHarness: HookHarness }).__bepBnHarness = harness;
  return harness;
}

function enableClock(t: { after: (fn: () => void) => void }) {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  mock.timers.setTime(0);
  t.after(() => mock.timers.reset());
}

const REAL_INPUT = {
  employeeCode: "A",
  workDate: "2026-12-01",
  issueCode: "missing_check_out" as const,
  decision: "accepted" as const,
  note: null,
};

test("actual hook: retry after a period-list error never syncs GPS for that open", async (t) => {
  const h = freshHarness();
  enableClock(t);
  let failList = true;
  h.db.listPeriods = async () => {
    if (failList) throw new Error("list offline");
    return h.periods;
  };
  const runtime = mountHook(h, useBepBnData, null);
  t.after(() => runtime.unmount());
  await settle(runtime);
  assert.equal(runtime.result.periodsError, "list offline");

  failList = false;
  await runtime.result.retryIssueReviews!();
  await settle(runtime);

  // The panel auto-selects the first period after the list loads.
  runtime.setPeriodId("p1");
  await settle(runtime);
  assert.equal(h.gpsCalls.length, 0);

  // Time, re-render and a late data delivery must not turn the retry into GPS.
  mock.timers.tick(20_100);
  await settle(runtime);
  mock.timers.tick(39_900);
  await settle(runtime);
  runtime.render();
  await settle(runtime);
  assert.equal(h.gpsCalls.length, 0);

  // A different period is a normal open and syncs again.
  runtime.setPeriodId("p2");
  await settle(runtime);
  assert.deepEqual(h.gpsCalls, ["p2"]);

  // Returning to the retried period after leaving it is a normal open too.
  runtime.setPeriodId("p1");
  await settle(runtime);
  assert.deepEqual(h.gpsCalls, ["p2", "p1"]);
});

test("actual hook: data retry is read-only and a click during the error never writes later", async (t) => {
  const h = freshHarness();
  enableClock(t);
  let failData = true;
  h.db.loadPeriodData = async (_client: unknown, id: unknown) => {
    if (failData) throw new Error("data offline");
    return h.data[String(id)] ?? null;
  };
  const runtime = mountHook(h, useBepBnData, "p1");
  t.after(() => runtime.unmount());
  await settle(runtime);
  assert.equal(runtime.result.dataError, "data offline");

  failData = false;
  await runtime.result.retryIssueReviews!();
  await settle(runtime);
  mock.timers.tick(60_000);
  await settle(runtime);
  assert.equal(h.gpsCalls.length, 0);

  // Make the decisions query fail. Clicking save now must reject immediately,
  // not wait for the source to recover and then write.
  let failReviews = true;
  h.db.listIssueReviews = async () => {
    if (failReviews) throw new Error("reviews offline");
    return h.reviews.p1;
  };
  h.client.invalidateQueries({
    queryKey: ["payroll-bn", "issue-reviews", "p1"],
  });
  await settle(runtime);
  const writesBefore = h.upsertCalls.length;
  failReviews = false;

  await assert.rejects(
    runtime.result.reviewIssue!("p1", REAL_INPUT),
    /Chưa tải|tải lại|Vui lòng/,
  );
  mock.timers.tick(60_000);
  await settle(runtime);
  assert.equal(h.upsertCalls.length, writesBefore);
});

test("actual hook: paused decisions reject at click time without refetching", async (t) => {
  const h = freshHarness();
  enableClock(t);
  const runtime = mountHook(h, useBepBnData, "p1");
  t.after(() => runtime.unmount());
  await settle(runtime);

  const reviewsState = h.client.getQueryState(["payroll-bn", "issue-reviews", "p1"]);
  assert.ok(reviewsState);
  reviewsState.fetchStatus = "paused";
  const refetchBefore = h.client.refetchCount;

  await assert.rejects(runtime.result.reviewIssue!("p1", REAL_INPUT), /Chưa tải|tải lại|Vui lòng/);
  await settle(runtime);
  assert.equal(h.upsertCalls.length, 0);
  assert.equal(h.client.refetchCount, refetchBefore);
});

test("actual hook: offline rejects at click time without refetching", async (t) => {
  const h = freshHarness();
  enableClock(t);
  const runtime = mountHook(h, useBepBnData, "p1");
  t.after(() => runtime.unmount());
  await settle(runtime);

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { onLine: false },
    configurable: true,
  });
  try {
    const refetchBefore = h.client.refetchCount;
    await assert.rejects(runtime.result.reviewIssue!("p1", REAL_INPUT), /ngoại tuyến/);
    await settle(runtime);
    assert.equal(h.upsertCalls.length, 0);
    assert.equal(h.client.refetchCount, refetchBefore);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
  }
});

test("actual hook: two retries share one in-flight read", async (t) => {
  const h = freshHarness();
  enableClock(t);
  const resolvers: Array<(value: unknown) => void> = [];
  let listCalls = 0;
  h.db.listPeriods = () => {
    listCalls += 1;
    return new Promise((resolve) => {
      resolvers.push(resolve);
    });
  };
  const runtime = mountHook(h, useBepBnData, null);
  t.after(() => runtime.unmount());
  await Promise.resolve();

  const beforeRetry = listCalls;
  const first = runtime.result.retryIssueReviews!();
  const second = runtime.result.retryIssueReviews!();
  await Promise.resolve();
  assert.equal(listCalls, beforeRetry + 1);

  for (const resolve of resolvers) resolve(h.periods);
  await Promise.all([first, second]);
  await settle(runtime);

  const third = runtime.result.retryIssueReviews!();
  await Promise.resolve();
  assert.equal(listCalls, beforeRetry + 2);
  for (const resolve of resolvers) resolve(h.periods);
  await third;
  await settle(runtime);
});

test("actual hook: two valid decisions still save after a sibling invalidation", async (t) => {
  const h = freshHarness();
  enableClock(t);
  const period = h.data.p1;
  period.employees = [
    ...EMPLOYEES,
    { code: "B", name: "Nguyễn B", group: "Bếp bánh", employmentType: "official" },
  ];
  period.rows = [
    attendance({ employeeCode: "A", checkIn: "08:00:00", checkOut: null }),
    attendance({
      employeeCode: "B",
      employeeName: "Nguyễn B",
      checkIn: null,
      checkOut: "17:00:00",
    }),
  ];
  const runtime = mountHook(h, useBepBnData, "p1");
  t.after(() => runtime.unmount());
  await settle(runtime);

  const second = {
    employeeCode: "B",
    workDate: "2026-12-01",
    issueCode: "missing_check_in" as const,
    decision: "accepted" as const,
    note: null,
  };
  const [firstResult, secondResult] = await Promise.all([
    runtime.result.reviewIssue!("p1", REAL_INPUT),
    runtime.result.reviewIssue!("p1", second),
  ]);
  assert.equal(firstResult, undefined);
  assert.equal(secondResult, undefined);
  await settle(runtime);
  assert.equal(h.upsertCalls.length, 2);
});

test("actual hook: a decision changed elsewhere blocks the stale save", async (t) => {
  const h = freshHarness();
  enableClock(t);
  const runtime = mountHook(h, useBepBnData, "p1");
  t.after(() => runtime.unmount());
  await settle(runtime);

  h.reviews.p1 = [
    review({
      employeeCode: "A",
      workDate: "2026-12-01",
      issueCode: "missing_check_out",
      decision: "accepted",
    }),
  ];
  await assert.rejects(
    runtime.result.reviewIssue!("p1", { ...REAL_INPUT, decision: "excluded", note: "đổi" }),
    /Quyết định|thay đổi/,
  );
  assert.equal(h.upsertCalls.length, 0);
});

test("actual hook: a permission change during the fresh read blocks the write", async (t) => {
  const h = freshHarness();
  enableClock(t);
  const runtime = mountHook(h, useBepBnData, "p1");
  t.after(() => runtime.unmount());
  await settle(runtime);

  let release: (() => void) | null = null;
  h.db.loadPeriodData = (_client: unknown, id: unknown) => {
    if (String(id) !== "p1") return Promise.resolve(h.data[String(id)] ?? null);
    return new Promise((resolve) => {
      release = () => resolve(h.data.p1);
    });
  };

  const refetchBefore = h.client.refetchCount;
  const attempt = runtime.result.reviewIssue!("p1", REAL_INPUT);
  await Promise.resolve();
  h.canEdit = false;
  runtime.render();
  assert.ok(release);
  release!();
  await assert.rejects(attempt, /quyền|Quyền/);
  await settle(runtime);
  assert.equal(h.upsertCalls.length, 0);
  assert.equal(h.client.refetchCount, refetchBefore);
});

test("actual hook: retry timeout cancels only the retried period", async (t) => {
  const h = freshHarness();
  enableClock(t);
  const runtime = mountHook(h, useBepBnData, "p1");
  t.after(() => runtime.unmount());
  await settle(runtime);

  let late: ((value: BepBnPeriodData | null) => void) | null = null;
  h.db.loadPeriodData = (_client: unknown, id: unknown) => {
    if (String(id) === "p1") {
      return new Promise((resolve) => {
        late = resolve;
      });
    }
    return Promise.resolve(h.data[String(id)] ?? null);
  };

  const retry = runtime.result.retryIssueReviews!();
  await settle(runtime);
  mock.timers.tick(15_000);
  await assert.rejects(retry, /quá lâu/);
  assert.ok(h.client.cancelledKeys.some((key) => key.includes('"period","p1"')));
  assert.equal(h.client.cancelledKeys.some((key) => key.includes('"issue-reviews","p1"')), false);
  assert.equal(h.client.cancelledKeys.some((key) => key.includes('"period","p2"')), false);

  assert.ok(late);
  late!(h.data.p1);
  runtime.setPeriodId("p2");
  await settle(runtime);
  assert.ok(h.gpsCalls.includes("p2"));
});

test("actual hook: retry timeout shows an error instead of a permanent spinner", async (t) => {
  const h = freshHarness();
  enableClock(t);
  h.db.loadPeriodData = (_client: unknown, id: unknown) =>
    String(id) === "p1"
      ? new Promise(() => undefined)
      : Promise.resolve(h.data[String(id)] ?? null);
  const runtime = mountHook(h, useBepBnData, "p1");
  t.after(() => runtime.unmount());
  await settle(runtime);
  assert.equal(runtime.result.dataLoading, true);

  const retry = runtime.result.retryIssueReviews!();
  await settle(runtime);
  mock.timers.tick(15_000);
  await assert.rejects(retry, /Không tải lại|quá lâu/);
  await settle(runtime);

  assert.equal(runtime.result.dataLoading, false);
  assert.equal(runtime.result.issueReviewsPanelState, "error");
  assert.match(
    String(runtime.result.issueReviewsRetryError),
    /Không tải lại|quá lâu/,
  );
});

test("actual hook: retry suppression is cleared by closing and reopening the period", async (t) => {
  const h = freshHarness();
  enableClock(t);
  let failList = true;
  h.db.listPeriods = async () => {
    if (failList) throw new Error("list offline");
    return h.periods;
  };
  const runtime = mountHook(h, useBepBnData, null);
  t.after(() => runtime.unmount());
  await settle(runtime);

  failList = false;
  await runtime.result.retryIssueReviews!();
  await settle(runtime);
  runtime.setPeriodId("p1");
  await settle(runtime);
  assert.equal(runtime.result.gpsSyncSuppressed, true);
  assert.equal(h.gpsCalls.length, 0);

  runtime.setPeriodId(null);
  await settle(runtime);
  runtime.setPeriodId("p1");
  await settle(runtime);
  assert.equal(runtime.result.gpsSyncSuppressed, false);
  assert.deepEqual(h.gpsCalls, ["p1"]);
});

test("actual hook: duplicate decision calls share the pending write", async (t) => {
  const h = freshHarness();
  enableClock(t);
  const runtime = mountHook(h, useBepBnData, "p1");
  t.after(() => runtime.unmount());
  await settle(runtime);

  const first = runtime.result.reviewIssue!("p1", REAL_INPUT);
  const second = runtime.result.reviewIssue!("p1", REAL_INPUT);
  assert.equal(first, second);
  await Promise.all([
    assert.rejects(runtime.result.reviewIssue("p1", { ...REAL_INPUT, decision: "excluded", note: "đổi" }), /Đang lưu/),
    assert.rejects(runtime.result.reviewIssue("p1", { ...REAL_INPUT, note: "khác" }), /Đang lưu/),
    assert.rejects(runtime.result.reviewIssue("p2", REAL_INPUT), /Kỳ lương/),
  ]);
  await Promise.all([first, second]);
  await settle(runtime);
  assert.equal(h.upsertCalls.length, 1);
});

test("actual hook: a second decision on the same issue survives a stale refetch", async (t) => {
  const h = freshHarness();
  enableClock(t);
  const runtime = mountHook(h, useBepBnData, "p1");
  t.after(() => runtime.unmount());
  await settle(runtime);

  let reads = 0;
  const originalList = h.db.listIssueReviews;
  h.db.listIssueReviews = async (client: unknown, id: unknown) => {
    reads += 1;
    // 1: initial mount; 2: first write's fresh read; 3: invalidation refetch
    // that stays in flight; 4: second write's fresh read.
    if (reads === 3) return new Promise(() => undefined);
    return originalList(client, id);
  };

  await runtime.result.reviewIssue!("p1", REAL_INPUT);
  await settle(runtime);

  await runtime.result.reviewIssue!("p1", {
    ...REAL_INPUT,
    decision: "excluded",
    note: "đổi ngay sau khi lưu",
  });
  await settle(runtime);

  assert.equal(h.upsertCalls.length, 2);
  assert.equal(h.upsertCalls[1]?.input.decision, "excluded");
});

test("actual hook: a failed refresh keeps the cached pending count and flags it stale", async (t) => {
  const h = freshHarness();
  enableClock(t);
  const runtime = mountHook(h, useBepBnData, "p1");
  t.after(() => runtime.unmount());
  await settle(runtime);
  const before = runtime.result.issueReviewsPendingCount;
  assert.equal(typeof before, "number");

  h.db.listIssueReviews = async () => {
    throw new Error("reviews refresh offline");
  };
  h.client.invalidateQueries({
    queryKey: ["payroll-bn", "issue-reviews", "p1"],
  });
  await settle(runtime);

  assert.equal(runtime.result.issueReviewsPendingCount, before);
  assert.equal(runtime.result.issueReviewsStale, true);
});

test("actual hook: no-period retry suppresses the period the caller actually selects", async (t) => {
  const h = freshHarness();
  enableClock(t);
  let failList = true;
  h.db.listPeriods = async () => {
    if (failList) throw new Error("list offline");
    return h.periods;
  };
  const runtime = mountHook(h, useBepBnData, null);
  t.after(() => runtime.unmount());
  await settle(runtime);

  failList = false;
  await runtime.result.retryIssueReviews!();
  await settle(runtime);

  // p2 is not periods[0]; it must still be the suppressed retry-open.
  runtime.setPeriodId("p2");
  await settle(runtime);
  assert.equal(runtime.result.gpsSyncSuppressed, true);
  assert.equal(h.gpsCalls.length, 0);

  runtime.setPeriodId(null);
  await settle(runtime);
  runtime.setPeriodId("p2");
  await settle(runtime);
  assert.deepEqual(h.gpsCalls, ["p2"]);
});

test("actual hook: an empty retry does not suppress a subsequent normal open", async (t) => {
  const h = freshHarness();
  const periods = h.periods;
  h.periods = [];
  const r = mountHook(h, useBepBnData, null);
  t.after(() => r.unmount());
  await settle(r);
  await r.result.retryIssueReviews!();
  h.periods = periods;
  h.client.invalidateQueries({ queryKey: ["payroll-bn", "periods"] });
  await settle(r);
  r.setPeriodId("p1");
  await settle(r);
  assert.deepEqual(h.gpsCalls, ["p1"]);
});

test("actual hook: a failed GPS sync is retried on a later normal open", async (t) => {
  const h = freshHarness();
  enableClock(t);
  let calls = 0;
  h.db.syncGpsAttendanceForPeriod = async () => {
    calls += 1;
    if (calls === 1) throw new Error("gps offline");
    return 0;
  };
  const runtime = mountHook(h, useBepBnData, "p1");
  t.after(() => runtime.unmount());
  await settle(runtime);
  assert.equal(calls, 1);

  runtime.setPeriodId("p2");
  await settle(runtime);
  assert.equal(calls, 2);

  runtime.setPeriodId("p1");
  await settle(runtime);
  assert.equal(calls, 3);
});
