import assert from "node:assert/strict";
import test from "node:test";

import type { Anomaly } from "./anomalies.ts";
import { issueKey, type IssueReview } from "./issue-review.ts";
import {
  checkReviewSelectionSnapshot,
  issueReviewPanelState,
  reloadIssueReviewData,
  selectReviewItems,
  type ReviewSelectionInput,
} from "./review-selection.ts";

const PERIOD = { code: "2026-12" };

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

function review(
  overrides: Partial<IssueReview> &
    Pick<IssueReview, "employeeCode" | "workDate" | "issueCode" | "decision">,
): IssueReview {
  return { note: null, ...overrides };
}

function input(overrides: Partial<ReviewSelectionInput>): ReviewSelectionInput {
  return {
    period: PERIOD,
    anomalies: [],
    reviews: [],
    selectedKeys: new Set(),
    visibleKeys: new Set(),
    ...overrides,
  };
}

function keysOf(anomalies: readonly Anomaly[]): Set<string> {
  return new Set(anomalies.map((item) => issueKey(item)));
}

test("selects only selected, visible, pending, dated, reviewable rows", () => {
  const anomalies: Anomaly[] = [
    anomaly({ code: "missing_check_out", employeeCode: "A", date: "2026-12-01" }),
    anomaly({ code: "missing_check_in", employeeCode: "A", date: "2026-12-01" }),
    anomaly({ code: "missing_check_out", employeeCode: "A", date: "2026-12-02" }),
    anomaly({ code: "missing_check_out", employeeCode: "B", date: "2026-12-01" }),
    anomaly({ code: "unknown_employee", employeeCode: "C", date: "2026-12-01" }),
    anomaly({ code: "missing_attendance", employeeCode: "D", date: null }),
    anomaly({ code: "missing_check_out", employeeCode: "E", date: "2026-12-01" }),
    anomaly({ code: "missing_check_out", employeeCode: "F", date: "2026-12-01" }),
  ];
  const selectedKeys = keysOf(anomalies.filter((item) => item.employeeCode !== "E"));
  const visibleKeys = keysOf(anomalies.filter((item) => item.employeeCode !== "F"));
  const reviews = [
    review({
      employeeCode: "A",
      workDate: "2026-12-02",
      issueCode: "missing_check_out",
      decision: "accepted",
    }),
  ];
  const before = JSON.stringify(anomalies);

  const selection = selectReviewItems(
    input({ anomalies, reviews, selectedKeys, visibleKeys }),
  );

  assert.deepEqual(selection.issueKeys, [
    "missing_check_in|A|2026-12-01",
    "missing_check_out|A|2026-12-01",
    "missing_check_out|B|2026-12-01",
  ]);
  assert.equal(selection.issueCount, 3);
  assert.equal(selection.employeeCount, 2);
  assert.equal(selection.employeeDayCount, 2);
  assert.equal(selection.reviewsAvailable, true);
  assert.equal(selection.periodCode, "2026-12");
  assert.deepEqual(
    selection.items.map((item) => `${item.employeeCode}|${item.workDate}|${item.issueCode}`),
    ["A|2026-12-01|missing_check_in", "A|2026-12-01|missing_check_out", "B|2026-12-01|missing_check_out"],
  );
  assert.equal(JSON.stringify(anomalies), before);
});

test("an empty selection never means select all", () => {
  const anomalies = [
    anomaly({ code: "missing_check_out", employeeCode: "A", date: "2026-12-01" }),
    anomaly({ code: "missing_check_in", employeeCode: "B", date: "2026-12-02" }),
  ];
  const allVisible = keysOf(anomalies);

  const noneSelected = selectReviewItems(
    input({ anomalies, selectedKeys: new Set(), visibleKeys: allVisible }),
  );
  const noneVisible = selectReviewItems(
    input({ anomalies, selectedKeys: allVisible, visibleKeys: new Set() }),
  );
  const nothingMatches = selectReviewItems(
    input({ anomalies, selectedKeys: new Set(["missing_check_out|Z|2026-12-09"]), visibleKeys: allVisible }),
  );

  for (const selection of [noneSelected, noneVisible, nothingMatches]) {
    assert.deepEqual(selection.items, []);
    assert.equal(selection.issueCount, 0);
    assert.equal(selection.employeeCount, 0);
    assert.equal(selection.employeeDayCount, 0);
  }
});

test("selects a partial subset only", () => {
  const anomalies = [
    anomaly({ code: "missing_check_out", employeeCode: "A", date: "2026-12-01" }),
    anomaly({ code: "missing_check_out", employeeCode: "A", date: "2026-12-02" }),
    anomaly({ code: "missing_check_out", employeeCode: "B", date: "2026-12-01" }),
  ];
  const chosen = new Set(["missing_check_out|A|2026-12-01", "missing_check_out|B|2026-12-01"]);

  const selection = selectReviewItems(
    input({ anomalies, selectedKeys: chosen, visibleKeys: keysOf(anomalies) }),
  );

  assert.deepEqual(selection.issueKeys, ["missing_check_out|A|2026-12-01", "missing_check_out|B|2026-12-01"]);
  assert.equal(selection.issueCount, 2);
  assert.equal(selection.employeeCount, 2);
  assert.equal(selection.employeeDayCount, 2);
});

test("a selected row hidden by the visible filter is not confirmed", () => {
  const anomalies = [
    anomaly({ code: "missing_check_out", employeeCode: "A", date: "2026-12-01" }),
    anomaly({ code: "missing_check_in", employeeCode: "B", date: "2026-12-01" }),
  ];
  const selectedKeys = new Set([
    "missing_check_out|A|2026-12-01",
    "missing_check_in|B|2026-12-01",
  ]);

  const selection = selectReviewItems(
    input({
      anomalies,
      selectedKeys,
      visibleKeys: new Set(["missing_check_in|B|2026-12-01"]),
    }),
  );

  assert.deepEqual(selection.issueKeys, ["missing_check_in|B|2026-12-01"]);
  assert.equal(selection.issueCount, 1);
  assert.equal(selection.employeeCount, 1);
  assert.equal(selection.employeeDayCount, 1);
});

test("duplicate anomaly rows with the same issue key are counted once", () => {
  const duplicate = anomaly({
    code: "missing_check_out",
    employeeCode: "A",
    date: "2026-12-01",
    detail: "first",
  });
  const anomalies = [duplicate, { ...duplicate, detail: "duplicate" }];

  const selection = selectReviewItems(
    input({ anomalies, selectedKeys: keysOf(anomalies), visibleKeys: keysOf(anomalies) }),
  );

  assert.equal(selection.issueCount, 1);
  assert.equal(selection.employeeCount, 1);
  assert.equal(selection.employeeDayCount, 1);
  assert.equal(selection.items[0]?.anomaly.detail, "first");
});

test("one employee with several days and several issues on one day is counted correctly", () => {
  const anomalies = [
    anomaly({ code: "missing_check_out", employeeCode: "A", date: "2026-12-01" }),
    anomaly({ code: "missing_check_in", employeeCode: "A", date: "2026-12-01" }),
    anomaly({ code: "missing_check_out", employeeCode: "A", date: "2026-12-02" }),
  ];

  const selection = selectReviewItems(
    input({ anomalies, selectedKeys: keysOf(anomalies), visibleKeys: keysOf(anomalies) }),
  );

  assert.equal(selection.issueCount, 3);
  assert.equal(selection.employeeCount, 1);
  assert.equal(selection.employeeDayCount, 2);
  assert.deepEqual(selection.items.map((item) => item.workDate), [
    "2026-12-01",
    "2026-12-01",
    "2026-12-02",
  ]);
});

function preview(): { selection: ReturnType<typeof selectReviewItems>; input: ReviewSelectionInput } {
  const anomalies = [
    anomaly({ code: "missing_check_out", employeeCode: "A", date: "2026-12-01" }),
    anomaly({ code: "missing_check_in", employeeCode: "A", date: "2026-12-01" }),
    anomaly({ code: "missing_check_out", employeeCode: "B", date: "2026-12-02" }),
  ];
  const selectionInput = input({
    anomalies,
    selectedKeys: keysOf(anomalies),
    visibleKeys: keysOf(anomalies),
  });
  return { selection: selectReviewItems(selectionInput), input: selectionInput };
}

test("snapshot check rejects a changed period", () => {
  const { selection, input: current } = preview();

  const check = checkReviewSelectionSnapshot({
    ...current,
    snapshot: selection,
    period: { code: "2027-01" },
  });

  assert.equal(check.ok, false);
  assert.equal(!check.ok && check.reason, "period_changed");
});

test("snapshot check rejects a changed visible scope", () => {
  const { selection, input: current } = preview();
  const extra = anomaly({ code: "missing_check_in", employeeCode: "C", date: "2026-12-03" });
  const anomalies = [...current.anomalies, extra];
  const visibleKeys = new Set([...current.visibleKeys, issueKey(extra)]);

  const check = checkReviewSelectionSnapshot({
    ...current,
    anomalies,
    visibleKeys,
    snapshot: selection,
  });

  assert.equal(check.ok, false);
  assert.equal(!check.ok && check.reason, "scope_changed");
});

test("snapshot check rejects an expanded selection instead of widening it", () => {
  const { input: current } = preview();
  const dropped = [...current.selectedKeys][0];
  assert.ok(dropped);
  const previewSelected = new Set(current.selectedKeys);
  previewSelected.delete(dropped);
  const selection = selectReviewItems({ ...current, selectedKeys: previewSelected });
  assert.equal(selection.issueCount, 2);

  // The reviewer ticks one more visible row after the preview: the old snapshot
  // must not silently grow from two rows to three.
  const check = checkReviewSelectionSnapshot({
    ...current,
    selectedKeys: current.selectedKeys,
    snapshot: selection,
  });

  assert.equal(check.ok, false);
  assert.equal(!check.ok && check.reason, "selection_changed");
});

test("snapshot check rejects a narrowed selection", () => {
  const { selection, input: current } = preview();
  const selectedKeys = new Set(current.selectedKeys);
  selectedKeys.delete(selection.issueKeys[0]);

  const check = checkReviewSelectionSnapshot({
    ...current,
    selectedKeys,
    snapshot: selection,
  });

  assert.equal(check.ok, false);
  assert.equal(!check.ok && check.reason, "selection_changed");
});

test("snapshot check rejects a row already processed after the preview", () => {
  const { selection, input: current } = preview();
  const first = selection.items[0];
  assert.ok(first);
  const reviews = [
    review({
      employeeCode: first.employeeCode,
      workDate: first.workDate,
      issueCode: first.issueCode,
      decision: "excluded",
      note: "đã xác nhận",
    }),
  ];

  const check = checkReviewSelectionSnapshot({
    ...current,
    reviews,
    snapshot: selection,
  });

  assert.equal(check.ok, false);
  assert.equal(!check.ok && check.reason, "already_processed");
});

test("snapshot check rejects a row that no longer matches the anomalies", () => {
  const { selection, input: current } = preview();
  const firstKey = selection.issueKeys[0];
  const anomalies = current.anomalies.filter((item) => issueKey(item) !== firstKey);

  const check = checkReviewSelectionSnapshot({
    ...current,
    anomalies,
    snapshot: selection,
  });

  assert.equal(check.ok, false);
  assert.equal(!check.ok && check.reason, "no_longer_matches");
});

test("snapshot check returns the fresh selection when nothing changed", () => {
  const { selection, input: current } = preview();

  const check = checkReviewSelectionSnapshot({ ...current, snapshot: selection });

  assert.equal(check.ok, true);
  if (!check.ok) return;
  assert.deepEqual(check.selection.issueKeys, selection.issueKeys);
  assert.equal(check.selection.employeeCount, selection.employeeCount);
  assert.equal(check.selection.employeeDayCount, selection.employeeDayCount);
  assert.equal(check.selection.issueCount, selection.issueCount);
});

test("stale decisions block the selection and the confirmation", () => {
  const { input: current } = preview();
  const snapshot = selectReviewItems(current);

  const blocked = selectReviewItems({ ...current, reviewsError: "offline" });
  assert.equal(blocked.reviewsAvailable, false);
  assert.equal(blocked.issueCount, 0);
  assert.deepEqual(blocked.items, []);

  const check = checkReviewSelectionSnapshot({
    ...current,
    reviewsError: "offline",
    snapshot,
  });
  assert.equal(check.ok, false);
  assert.equal(!check.ok && check.reason, "reviews_unavailable");
});

test("a blank decision error is still a blocking failure", () => {
  const { input: current } = preview();
  const snapshot = selectReviewItems(current);

  const blocked = selectReviewItems({ ...current, reviewsError: "" });
  assert.equal(blocked.reviewsAvailable, false);
  assert.equal(blocked.issueCount, 0);

  const check = checkReviewSelectionSnapshot({
    ...current,
    reviewsError: "",
    snapshot,
  });
  assert.equal(check.ok, false);
  assert.equal(!check.ok && check.reason, "reviews_unavailable");
});

test("selection and confirmation are unavailable while decisions are loading", () => {
  const { input: current } = preview();
  const snapshot = selectReviewItems(current);

  const blocked = selectReviewItems({ ...current, reviewsLoaded: false });
  assert.equal(blocked.reviewsAvailable, false);
  assert.equal(blocked.issueCount, 0);

  const check = checkReviewSelectionSnapshot({
    ...current,
    reviewsLoaded: false,
    snapshot,
  });
  assert.equal(check.ok, false);
  assert.equal(!check.ok && check.reason, "reviews_unavailable");
});

test("panel state distinguishes loading, error, empty and ready", () => {
  assert.equal(issueReviewPanelState({ periodSelected: true, dataLoading: true }), "loading");
  assert.equal(issueReviewPanelState({ periodSelected: true, reviewsLoading: true }), "loading");
  assert.equal(issueReviewPanelState({ periodSelected: true, dataLoaded: false }), "loading");
  assert.equal(issueReviewPanelState({ periodSelected: true, issueCount: null }), "empty");
  assert.equal(issueReviewPanelState({ periodSelected: true, issueCount: 2 }), "ready");
  assert.equal(issueReviewPanelState({ periodSelected: true, issueCount: 0 }), "empty");
  assert.equal(
    issueReviewPanelState({ periodSelected: true, issueCount: 2, reviewsError: "offline" }),
    "error",
  );
});

test("panel state prefers a read error over an empty period or empty list", () => {
  assert.equal(
    issueReviewPanelState({ periodSelected: false, periodsLoading: false, periodsError: "offline" }),
    "error",
  );
  assert.equal(
    issueReviewPanelState({ periodSelected: true, issueCount: 0, dataError: "offline" }),
    "error",
  );
  assert.equal(
    issueReviewPanelState({ periodSelected: true, issueCount: 0, reviewsError: "offline" }),
    "error",
  );
  // An error message may be empty; it is still a failed read.
  assert.equal(
    issueReviewPanelState({ periodSelected: false, periodsLoading: false, periodsError: "   " }),
    "error",
  );
  assert.equal(
    issueReviewPanelState({ periodSelected: true, issueCount: 0, reviewsError: "" }),
    "error",
  );
});

test("reload reads periods always and period data/reviews only for a real period", async () => {
  const calls: string[] = [];
  const readers = {
    readPeriods: async () => {
      calls.push("periods");
    },
    readPeriodData: async () => {
      calls.push("data");
    },
    readReviews: async () => {
      calls.push("reviews");
    },
  };

  await reloadIssueReviewData(null, readers);
  assert.deepEqual(calls, ["periods"]);

  calls.length = 0;
  await reloadIssueReviewData("   ", readers);
  assert.deepEqual(calls, ["periods"]);

  calls.length = 0;
  await reloadIssueReviewData("period-1", readers);
  assert.deepEqual(calls, ["periods", "data", "reviews"]);
});

test("reload runs every enabled read, surfaces the failure and never writes", async () => {
  const calls: string[] = [];
  const failure = new Error("offline");
  const readers = {
    readPeriods: async () => {
      calls.push("periods");
    },
    readPeriodData: async () => {
      calls.push("data");
    },
    readReviews: async () => {
      calls.push("reviews");
      throw failure;
    },
  };

  await assert.rejects(() => reloadIssueReviewData("period-1", readers), /offline/);
  assert.deepEqual(calls, ["periods", "data", "reviews"]);
  assert.equal(
    issueReviewPanelState({
      periodSelected: true,
      reviewsLoading: false,
      reviewsError: failure.message,
      issueCount: 0,
    }),
    "error",
  );
});

test("reload reports every failed read when several fail", async () => {
  const readers = {
    readPeriods: async () => {
      throw new Error("periods offline");
    },
    readPeriodData: async () => {
      throw new Error("data offline");
    },
    readReviews: async () => {
      throw new Error("reviews offline");
    },
  };

  await assert.rejects(
    () => reloadIssueReviewData("period-1", readers),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      const aggregate = error as Error & { errors?: unknown[] };
      assert.equal(aggregate.name, "AggregateError");
      assert.equal(aggregate.errors?.length, 3);
      assert.deepEqual(
        (aggregate.errors ?? []).map((item) =>
          item instanceof Error ? item.message : String(item),
        ),
        ["periods offline", "data offline", "reviews offline"],
      );
      return true;
    },
  );
});

test("reload keeps every failure when the runtime has no AggregateError", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "AggregateError");
  Object.defineProperty(globalThis, "AggregateError", {
    value: undefined,
    configurable: true,
  });
  const readers = {
    readPeriods: async () => {
      throw new Error("periods offline");
    },
    readPeriodData: async () => {
      throw new Error("data offline");
    },
    readReviews: async () => {
      throw new Error("reviews offline");
    },
  };

  try {
    await assert.rejects(
      () => reloadIssueReviewData("period-1", readers),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        const fallback = error as Error & { errors?: unknown[] };
        assert.equal(fallback.name, "AggregateError");
        assert.equal(fallback.errors?.length, 3);
        return true;
      },
    );
  } finally {
    Object.defineProperty(globalThis, "AggregateError", descriptor ?? {
      value: undefined,
      configurable: true,
    });
  }
});

test("reload invokes the timeout cancellation callback for the read that hung", async () => {
  const cancelled: string[] = [];
  await assert.rejects(
    () =>
      reloadIssueReviewData(
        "period-1",
        {
          readPeriods: () => new Promise(() => undefined),
          readPeriodData: async () => undefined,
          readReviews: async () => undefined,
        },
        {
          timeoutMs: 10,
          onTimeout: (read) => {
            cancelled.push(read);
          },
        },
      ),
    /quá lâu/,
  );
  assert.deepEqual(cancelled, ["periods"]);
});
