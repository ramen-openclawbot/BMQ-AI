// Pure helpers for the Bếp BN attendance review panel.
//
// Three responsibilities, all framework-free and side-effect-free:
//   * turn the rows the reviewer selected into the exact set of pending issues
//     that may be confirmed (empty means nothing, never "everything");
//   * re-check that set against a fresh snapshot before a write, refusing stale
//     periods, scopes, decisions or rows instead of silently widening it;
//   * describe the panel's loading/error/empty/ready state and run the
//     read-only reload used by its retry button.
//
// No JSX, no Supabase client and no writes live here.

import { detectAnomalies, type Anomaly, type AnomalyCode } from "./anomalies.ts";
import {
  issueKey,
  requiresReview,
  reviewKey,
  type IssueDecision,
  type IssueReview,
} from "./issue-review.ts";
import type { AttendanceRow, PayrollEmployee, PayrollPeriod } from "./types.ts";

export interface ReviewSelectionInput {
  /** Period the preview belongs to. Only its code is needed for the snapshot. */
  period: Pick<PayrollPeriod, "code">;
  anomalies: readonly Anomaly[];
  reviews: readonly IssueReview[];
  /** Keys the reviewer ticked. */
  selectedKeys: ReadonlySet<string>;
  /** Keys currently rendered in the panel (after the "only pending" filter). */
  visibleKeys: ReadonlySet<string>;
  /**
   * Non-null/undefined when the decisions could not be read. The preview then
   * has no usable decisions and must block confirmation instead of trusting a
   * stale list. A blank message is still a failure.
   */
  reviewsError?: string | null;
  /** False while the decision list is still loading/paused. */
  reviewsLoaded?: boolean;
}

export interface ReviewSelectionItem {
  key: string;
  employeeCode: string;
  /** YYYY-MM-DD; never null for a selected item. */
  workDate: string;
  issueCode: AnomalyCode;
  anomaly: Anomaly;
}

export interface ReviewSelectionSnapshot {
  periodCode: string;
  /** Raw selected keys when the preview was built, sorted for comparison. */
  selectedKeys: string[];
  /** Raw visible keys when the preview was built, sorted for comparison. */
  visibleKeys: string[];
  /** Effective confirmed issue keys, sorted. */
  issueKeys: string[];
  employeeCount: number;
  /** Distinct employee/date pairs. */
  employeeDayCount: number;
  /** Number of distinct issues confirmed (may exceed employeeDayCount). */
  issueCount: number;
}

export interface ReviewSelection extends ReviewSelectionSnapshot {
  items: ReviewSelectionItem[];
  /**
   * False when decisions could not be read. `items` is then empty and callers
   * must not send a confirmation based on this snapshot.
   */
  reviewsAvailable: boolean;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortedKeys(keys: ReadonlySet<string>): string[] {
  return [...keys].sort(compareText);
}

/** Any non-null/undefined error value counts, including a blank message. */
function isErrorPresent(message: string | null | undefined): boolean {
  return message !== null && message !== undefined;
}

function emptySelection(input: ReviewSelectionInput, reviewsAvailable: boolean): ReviewSelection {
  return {
    periodCode: input.period.code,
    selectedKeys: sortedKeys(input.selectedKeys),
    visibleKeys: sortedKeys(input.visibleKeys),
    issueKeys: [],
    employeeCount: 0,
    employeeDayCount: 0,
    issueCount: 0,
    items: [],
    reviewsAvailable,
  };
}

/**
 * The exact pending issues a confirmation may include.
 *
 * A row is included only when it needs review, has a date, is both selected and
 * visible, has no persisted decision and was not already seen. Duplicate anomaly
 * rows with the same issueKey are counted once. An empty selection (or an empty
 * visible set) yields no rows — it never means "select all". When decisions could
 * not be read, the result is empty and `reviewsAvailable` is false.
 */
export function selectReviewItems(input: ReviewSelectionInput): ReviewSelection {
  if (input.reviewsLoaded === false || isErrorPresent(input.reviewsError)) {
    return emptySelection(input, false);
  }

  const reviewedKeys = new Set(input.reviews.map((review) => reviewKey(review)));
  const seenKeys = new Set<string>();
  const items: ReviewSelectionItem[] = [];

  for (const anomaly of input.anomalies) {
    if (!requiresReview(anomaly) || anomaly.date === null) continue;

    const key = issueKey(anomaly);
    if (!input.selectedKeys.has(key) || !input.visibleKeys.has(key)) continue;
    if (reviewedKeys.has(key) || seenKeys.has(key)) continue;

    seenKeys.add(key);
    items.push({
      key,
      employeeCode: anomaly.employeeCode,
      workDate: anomaly.date,
      issueCode: anomaly.code,
      anomaly,
    });
  }

  items.sort(
    (left, right) =>
      compareText(left.workDate, right.workDate) ||
      compareText(left.employeeCode, right.employeeCode) ||
      compareText(left.issueCode, right.issueCode),
  );

  const employeeCodes = new Set(items.map((item) => item.employeeCode));
  const employeeDays = new Set(items.map((item) => `${item.employeeCode}|${item.workDate}`));

  return {
    periodCode: input.period.code,
    selectedKeys: sortedKeys(input.selectedKeys),
    visibleKeys: sortedKeys(input.visibleKeys),
    issueKeys: items.map((item) => item.key).sort(compareText),
    employeeCount: employeeCodes.size,
    employeeDayCount: employeeDays.size,
    issueCount: items.length,
    items,
    reviewsAvailable: true,
  };
}

export interface PendingIssueSummary {
  /** Distinct reviewable issue keys, after de-duplicating anomalies. */
  total: number;
  reviewed: number;
  pending: number;
  pendingKeys: string[];
}

/**
 * Count pending issues once per issueKey.
 *
 * Duplicate anomaly rows and multiple reviews for the same key never inflate the
 * count. A review with either decision resolves that key, so only the remaining
 * unique keys are returned.
 */
export function summarizePendingIssues(
  anomalies: readonly Anomaly[],
  reviews: readonly IssueReview[],
): PendingIssueSummary {
  const uniqueKeys = new Set<string>();
  for (const anomaly of anomalies) {
    if (!requiresReview(anomaly) || anomaly.date === null) continue;
    uniqueKeys.add(issueKey(anomaly));
  }

  const reviewedKeys = new Set(reviews.map((review) => reviewKey(review)));
  const pendingKeys = [...uniqueKeys]
    .filter((key) => !reviewedKeys.has(key))
    .sort(compareText);
  const total = uniqueKeys.size;

  return {
    total,
    reviewed: total - pendingKeys.length,
    pending: pendingKeys.length,
    pendingKeys,
  };
}

export type ReviewSelectionRejectionReason =
  | "reviews_unavailable"
  | "period_changed"
  | "scope_changed"
  | "selection_changed"
  | "already_processed"
  | "no_longer_matches";

export type ReviewSelectionCheck =
  | { ok: true; selection: ReviewSelection }
  | { ok: false; reason: ReviewSelectionRejectionReason; message: string };

export interface ReviewSelectionCheckInput extends ReviewSelectionInput {
  snapshot: ReviewSelectionSnapshot;
}

function reject(
  reason: ReviewSelectionRejectionReason,
  message: string,
): ReviewSelectionCheck {
  return { ok: false, reason, message };
}

function matchesKeySet(sortedSnapshotKeys: readonly string[], current: ReadonlySet<string>): boolean {
  return sortedSnapshotKeys.length === current.size && sortedSnapshotKeys.every((key) => current.has(key));
}

function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

/**
 * Re-validate the previewed selection immediately before confirming it.
 *
 * Rejects when decisions are unavailable, the period changed, the visible scope
 * changed, the reviewer's selection changed (including newly ticked rows), a
 * snapshot row was already decided, a snapshot row no longer matches a reviewable
 * anomaly, or the pending data now produces a different selection. On success it
 * returns a fresh selection; it never adds a row the reviewer did not select.
 */
export function checkReviewSelectionSnapshot(
  input: ReviewSelectionCheckInput,
): ReviewSelectionCheck {
  const { snapshot } = input;

  if (input.reviewsLoaded === false || isErrorPresent(input.reviewsError)) {
    return reject(
      "reviews_unavailable",
      "Chưa tải được quyết định chấm công. Vui lòng thử lại trước khi xác nhận.",
    );
  }

  if (snapshot.periodCode !== input.period.code) {
    return reject("period_changed", "Kỳ lương đã thay đổi sau khi xem trước. Vui lòng xem lại.");
  }

  if (!matchesKeySet(snapshot.visibleKeys, input.visibleKeys)) {
    return reject("scope_changed", "Phạm vi vấn đề đang hiển thị đã thay đổi. Vui lòng xem lại.");
  }

  if (!matchesKeySet(snapshot.selectedKeys, input.selectedKeys)) {
    return reject("selection_changed", "Lựa chọn đã thay đổi sau khi xem trước. Vui lòng xem lại.");
  }

  const reviewedKeys = new Set(input.reviews.map((review) => reviewKey(review)));
  const processedKeys = snapshot.issueKeys.filter((key) => reviewedKeys.has(key));
  if (processedKeys.length > 0) {
    return reject(
      "already_processed",
      "Có vấn đề đã được xử lý sau khi xem trước. Vui lòng tải lại trước khi xác nhận.",
    );
  }

  const currentAnomalyKeys = new Set<string>();
  for (const anomaly of input.anomalies) {
    if (!requiresReview(anomaly) || anomaly.date === null) continue;
    currentAnomalyKeys.add(issueKey(anomaly));
  }
  const missingKeys = snapshot.issueKeys.filter((key) => !currentAnomalyKeys.has(key));
  if (missingKeys.length > 0) {
    return reject(
      "no_longer_matches",
      "Có vấn đề không còn khớp với dữ liệu hiện tại. Vui lòng tải lại trước khi xác nhận.",
    );
  }

  const selection = selectReviewItems(input);
  if (!sameKeys(selection.issueKeys, snapshot.issueKeys)) {
    return reject(
      "no_longer_matches",
      "Dữ liệu vấn đề đã thay đổi sau khi xem trước. Vui lòng tải lại trước khi xác nhận.",
    );
  }

  return { ok: true, selection };
}

export type IssueReviewPanelStatus = "loading" | "error" | "empty" | "ready";

export interface IssueReviewPanelInput {
  /** Whether a payroll period is selected. */
  periodSelected?: boolean;
  periodsLoading?: boolean;
  /** True only after the period-list read succeeded. */
  periodsLoaded?: boolean;
  periodsError?: string | null;
  dataLoading?: boolean;
  dataError?: string | null;
  /** True once period data has loaded successfully (even when it is empty). */
  dataLoaded?: boolean;
  reviewsLoading?: boolean;
  reviewsError?: string | null;
  /** True only after the decision list read succeeded. */
  reviewsLoaded?: boolean;
  /** Pending, de-duplicated issues of the loaded period. */
  issueCount?: number | null;
}

/**
 * Panel state for the review card.
 *
 * Errors always win: a failed period/data/review read is never reported as an
 * empty period or as "no remaining issues". Empty requires the enabled sources
 * to be past loading; while a query is pending, paused or explicitly marked as
 * not loaded, the panel stays in "loading" (a paused query counts as not loaded,
 * not empty).
 */
export function issueReviewPanelState(input: IssueReviewPanelInput): IssueReviewPanelStatus {
  if (
    isErrorPresent(input.periodsError) ||
    isErrorPresent(input.dataError) ||
    isErrorPresent(input.reviewsError)
  ) {
    return "error";
  }

  if (!input.periodSelected) {
    if (input.periodsLoading || input.periodsLoaded === false) return "loading";
    return "empty";
  }

  if (input.periodsLoading || input.dataLoading || input.reviewsLoading) {
    return "loading";
  }

  if (
    input.periodsLoaded === false ||
    input.dataLoaded === false ||
    input.reviewsLoaded === false
  ) {
    return "loading";
  }

  // All explicit load flags are clear/true. An absent count means the loaded
  // period has no rows to show, not a permanent spinner.
  if (input.issueCount === null || input.issueCount === undefined) {
    return "empty";
  }

  return input.issueCount > 0 ? "ready" : "empty";
}

export interface ReviewQuerySnapshot<T> {
  status: "pending" | "error" | "success";
  fetchStatus?: "fetching" | "paused" | "idle";
  data: T | undefined;
  error?: unknown;
}

export interface ReviewPeriodData {
  id: string;
  period: PayrollPeriod;
  employees: readonly PayrollEmployee[];
  rows: readonly AttendanceRow[];
  attendanceApprovedAt: string | null;
}

export interface ReviewDecisionInput {
  employeeCode: string;
  workDate: string;
  issueCode: AnomalyCode;
  decision: IssueDecision;
  note?: string | null;
}

export interface FreshReviewData {
  periodData: ReviewPeriodData | null;
  reviews: readonly IssueReview[];
}

/**
 * Share one in-flight fresh read per period between concurrent decisions.
 * Sequential decisions read again, so a cache from an earlier write is never
 * used to skip validation.
 */
export interface ReviewFreshReader {
  (periodId: string): Promise<FreshReviewData>;
  /** Forget one period's in-flight/just-finished read, or all periods. */
  clear: (periodId?: string) => void;
}

/**
 * Share one in-flight fresh read per period between concurrent decisions.
 * Sequential decisions read again, so a cache from an earlier write is never
 * used to skip validation. Call `clear(periodId)` after a write so a later
 * decision never joins a read that began before that write.
 */
export function createReviewFreshReader(
  read: (periodId: string) => Promise<FreshReviewData>,
): ReviewFreshReader {
  const inFlight = new Map<string, Promise<FreshReviewData>>();
  const reader = ((periodId: string) => {
    const existing = inFlight.get(periodId);
    if (existing) return existing;
    const promise = Promise.resolve()
      .then(() => read(periodId))
      .finally(() => {
        if (inFlight.get(periodId) === promise) inFlight.delete(periodId);
      });
    inFlight.set(periodId, promise);
    return promise;
  }) as ReviewFreshReader;
  reader.clear = (periodId) => {
    if (periodId === undefined) inFlight.clear();
    else inFlight.delete(periodId);
  };
  return reader;
}

export type ReviewWriteReason =
  | "not_editable"
  | "period_changed"
  | "gps_pending"
  | "offline"
  | "retry_in_progress"
  | "paused"
  | "periods_not_ready"
  | "period_not_ready"
  | "reviews_not_ready"
  | "period_locked"
  | "attendance_approved"
  | "issue_not_pending"
  | "reload_failed"
  | "data_changed"
  | "selection_changed"
  | "decision_changed"
  | "write_failed";

export type ReviewWriteResult =
  | { ok: true }
  | { ok: false; reason: ReviewWriteReason; message: string };

function writeReasonForCheck(reason: ReviewSelectionRejectionReason): ReviewWriteReason {
  switch (reason) {
    case "period_changed":
      return "period_changed";
    case "reviews_unavailable":
      return "reviews_not_ready";
    case "already_processed":
      return "decision_changed";
    case "scope_changed":
    case "selection_changed":
      return "selection_changed";
    case "no_longer_matches":
    default:
      return "data_changed";
  }
}

export interface ReviewWriteDeps {
  getSelectedPeriodId: () => string | null;
  canEdit: () => boolean;
  isOffline: () => boolean;
  isRetrying: (periodId: string) => boolean;
  isGpsPending: (periodId: string) => boolean;
  getPeriods: () => ReviewQuerySnapshot<readonly { id: string }[]>;
  getPeriodData: (periodId: string) => ReviewQuerySnapshot<ReviewPeriodData | null>;
  getReviews: (periodId: string) => ReviewQuerySnapshot<readonly IssueReview[]>;
  /** Reads the server-side period data + decisions afresh. */
  readFresh: (periodId: string) => Promise<FreshReviewData>;
  /** True when this fresh decision was written by this page recently. */
  isOwnRecentDecision?: (periodId: string, review: IssueReview) => boolean;
  writeReview: (periodId: string, input: ReviewDecisionInput) => Promise<void>;
  /** Refreshes the caches of exactly this period after any refusal. */
  invalidate: (periodId: string) => void;
}

function snapshotPaused(snapshot: ReviewQuerySnapshot<unknown>): boolean {
  return snapshot.fetchStatus === "paused";
}

function snapshotReady<T>(
  snapshot: ReviewQuerySnapshot<T>,
): snapshot is ReviewQuerySnapshot<T> & { data: T } {
  return (
    snapshot.status === "success" &&
    (snapshot.error === null || snapshot.error === undefined) &&
    snapshot.data !== undefined &&
    snapshot.fetchStatus !== "paused"
  );
}

function rowSignature(
  data: ReviewPeriodData,
  employeeCode: string,
  workDate: string,
): string | null {
  const rows = data.rows
    .filter((row) => row.employeeCode === employeeCode && row.date === workDate)
    .map((row) =>
      [
        row.employeeCode,
        row.employeeName,
        row.date,
        row.checkIn ?? "",
        row.checkOut ?? "",
        row.department ?? "",
        row.shift ?? "",
        row.lateMinutes ?? "",
        row.earlyMinutes ?? "",
      ].join("|"),
    )
    .sort();
  return rows.length > 0 ? rows.join(";") : null;
}

function sameReview(left: IssueReview, right: IssueReview): boolean {
  return left.decision === right.decision && (left.note ?? "") === (right.note ?? "");
}

function reviewStateMatches(
  left: IssueReview | null,
  right: IssueReview | null,
): boolean {
  if (left === null || right === null) return left === right;
  return sameReview(left, right);
}

/**
 * Client-side write barrier before saving one review decision.
 *
 * It is intentionally best-effort, not a distributed lock: it re-reads the
 * period data and decisions, validates the same issue against them, and only
 * writes when the selected period, permissions, GPS state, cache generation and
 * content are still the ones checked. Another device can still race the final
 * write; the unique decision key handles idempotency server-side.
 *
 * An intentional change of an existing decision is allowed when the cached and
 * fresh decision are the same. A new/changed decision from elsewhere, a removed
 * anomaly, a locked/approved period, a paused query or a period switch blocks
 * the write and refreshes that period's cache.
 */
export async function runIssueReviewWrite(
  periodId: string,
  input: ReviewDecisionInput,
  deps: ReviewWriteDeps,
): Promise<ReviewWriteResult> {
  const reject = (
    reason: ReviewWriteReason,
    message: string,
    invalidate = false,
  ): ReviewWriteResult => {
    if (invalidate) deps.invalidate(periodId);
    return { ok: false, reason, message };
  };

  if (!deps.canEdit()) {
    return reject("not_editable", "Không có quyền sửa lương. Vui lòng tải lại.");
  }
  if (deps.isOffline()) {
    return reject("offline", "Đang ngoại tuyến. Vui lòng kết nối mạng rồi thử lại.");
  }
  if (deps.isRetrying(periodId)) {
    return reject("retry_in_progress", "Đang thử lại dữ liệu. Vui lòng đợi hoàn tất rồi xác nhận.");
  }
  if (deps.getSelectedPeriodId() !== periodId) {
    return reject("period_changed", "Kỳ lương đã thay đổi. Vui lòng tải lại trước khi xác nhận.", true);
  }
  if (deps.isGpsPending(periodId)) {
    return reject(
      "gps_pending",
      "Đang đồng bộ chấm công GPS. Vui lòng đợi hoàn tất và tải lại trước khi xác nhận.",
    );
  }

  const periodsSnapshot = deps.getPeriods();
  if (snapshotPaused(periodsSnapshot)) {
    return reject("paused", "Đang ngoại tuyến hoặc mất kết nối. Vui lòng thử lại khi có mạng.");
  }
  if (!snapshotReady(periodsSnapshot)) {
    return reject("periods_not_ready", "Chưa tải xong danh sách kỳ. Vui lòng thử lại.");
  }
  if (!periodsSnapshot.data.some((period) => period.id === periodId)) {
    return reject("period_changed", "Kỳ lương không còn trong danh sách. Vui lòng tải lại.", true);
  }

  const periodSnapshot = deps.getPeriodData(periodId);
  if (snapshotPaused(periodSnapshot)) {
    return reject("paused", "Đang ngoại tuyến hoặc mất kết nối. Vui lòng thử lại khi có mạng.");
  }
  if (!snapshotReady(periodSnapshot)) {
    return reject("period_not_ready", "Chưa tải xong dữ liệu kỳ. Vui lòng thử lại.");
  }
  const periodData = periodSnapshot.data;
  if (periodData === null || periodData.id !== periodId) {
    return reject("period_changed", "Dữ liệu kỳ không còn khớp. Vui lòng tải lại.", true);
  }
  if (periodData.period.status !== "draft") {
    return reject("period_locked", "Kỳ đã chốt, không thể sửa quyết định.");
  }
  if (periodData.attendanceApprovedAt !== null) {
    return reject("attendance_approved", "Bảng chấm công đã duyệt, không thể sửa quyết định.");
  }

  const reviewsSnapshot = deps.getReviews(periodId);
  if (snapshotPaused(reviewsSnapshot)) {
    return reject("paused", "Đang ngoại tuyến hoặc mất kết nối. Vui lòng thử lại khi có mạng.");
  }
  if (!snapshotReady(reviewsSnapshot)) {
    return reject("reviews_not_ready", "Chưa tải xong quyết định chấm công. Vui lòng thử lại.");
  }
  const cachedReviews = reviewsSnapshot.data;

  const targetKey = reviewKey(input);
  const targetKeys = new Set([targetKey]);
  const cachedTargetReview =
    cachedReviews.find((review) => reviewKey(review) === targetKey) ?? null;
  const cachedReviewsWithoutTarget = cachedReviews.filter(
    (review) => reviewKey(review) !== targetKey,
  );
  const cachedAnomalies = detectAnomalies({
    period: periodData.period,
    employees: periodData.employees,
    rows: periodData.rows,
  });
  const preview = selectReviewItems({
    period: periodData.period,
    anomalies: cachedAnomalies,
    reviews: cachedReviewsWithoutTarget,
    selectedKeys: targetKeys,
    visibleKeys: targetKeys,
    reviewsLoaded: true,
  });
  if (!preview.reviewsAvailable || preview.issueCount !== 1) {
    return reject(
      "issue_not_pending",
      "Vấn đề này không còn chờ xử lý. Vui lòng tải lại trước khi xác nhận.",
      true,
    );
  }
  const cachedRow = rowSignature(periodData, input.employeeCode, input.workDate);

  let fresh: FreshReviewData;
  try {
    fresh = await deps.readFresh(periodId);
  } catch {
    return reject("reload_failed", "Không tải lại được dữ liệu kỳ. Vui lòng thử lại.");
  }

  // Everything below is checked again after the awaits: a period switch, a
  // permission change, a GPS sync, a newer cache generation or a new decision
  // must stop this write instead of being overwritten by it.
  if (!deps.canEdit()) {
    return reject("not_editable", "Quyền sửa lương đã thay đổi. Vui lòng tải lại.");
  }
  if (deps.isOffline()) {
    return reject("offline", "Đang ngoại tuyến. Vui lòng kết nối mạng rồi thử lại.");
  }
  if (deps.isRetrying(periodId)) {
    return reject("retry_in_progress", "Đang thử lại dữ liệu. Vui lòng đợi hoàn tất rồi xác nhận.");
  }
  if (deps.getSelectedPeriodId() !== periodId) {
    return reject("period_changed", "Kỳ lương đã thay đổi trong lúc chờ. Vui lòng tải lại.", true);
  }
  if (deps.isGpsPending(periodId)) {
    return reject(
      "gps_pending",
      "Đang đồng bộ chấm công GPS. Vui lòng đợi hoàn tất và tải lại trước khi xác nhận.",
    );
  }

  const latestPeriods = deps.getPeriods();
  if (snapshotPaused(latestPeriods)) {
    return reject("paused", "Đang ngoại tuyến hoặc mất kết nối. Vui lòng thử lại khi có mạng.");
  }
  if (!snapshotReady(latestPeriods) || !latestPeriods.data.some((period) => period.id === periodId)) {
    return reject("period_changed", "Danh sách kỳ đã thay đổi trong lúc chờ. Vui lòng tải lại.", true);
  }

  const latestPeriodSnapshot = deps.getPeriodData(periodId);
  if (snapshotPaused(latestPeriodSnapshot)) {
    return reject("paused", "Đang ngoại tuyến hoặc mất kết nối. Vui lòng thử lại khi có mạng.");
  }
  if (!snapshotReady(latestPeriodSnapshot) || latestPeriodSnapshot.data === null) {
    return reject("period_not_ready", "Dữ liệu kỳ đang được tải lại. Vui lòng thử lại.");
  }
  if (latestPeriodSnapshot.data.period.status !== "draft") {
    return reject("period_locked", "Kỳ đã chốt, không thể sửa quyết định.");
  }
  if (latestPeriodSnapshot.data.attendanceApprovedAt !== null) {
    return reject("attendance_approved", "Bảng chấm công đã duyệt, không thể sửa quyết định.");
  }
  if (
    rowSignature(latestPeriodSnapshot.data, input.employeeCode, input.workDate) !==
    cachedRow
  ) {
    return reject("data_changed", "Dòng chấm công đã thay đổi. Vui lòng tải lại trước khi xác nhận.", true);
  }

  const latestReviewsSnapshot = deps.getReviews(periodId);
  if (snapshotPaused(latestReviewsSnapshot)) {
    return reject("paused", "Đang ngoại tuyến hoặc mất kết nối. Vui lòng thử lại khi có mạng.");
  }
  if (!snapshotReady(latestReviewsSnapshot)) {
    return reject("reviews_not_ready", "Quyết định đang được tải lại. Vui lòng thử lại.");
  }
  const latestTargetReview =
    latestReviewsSnapshot.data.find((review) => reviewKey(review) === targetKey) ?? null;
  if (!reviewStateMatches(latestTargetReview, cachedTargetReview)) {
    return reject("decision_changed", "Quyết định vừa được tải lại. Vui lòng kiểm tra lại trước khi xác nhận.", true);
  }

  const freshData = fresh.periodData;
  if (freshData === null || freshData.id !== periodId) {
    return reject("period_changed", "Kỳ lương đã thay đổi. Vui lòng tải lại.", true);
  }
  if (freshData.period.status !== "draft") {
    return reject("period_locked", "Kỳ đã chốt, không thể sửa quyết định.");
  }
  if (freshData.attendanceApprovedAt !== null) {
    return reject("attendance_approved", "Bảng chấm công đã duyệt, không thể sửa quyết định.");
  }
  if (rowSignature(freshData, input.employeeCode, input.workDate) !== cachedRow) {
    return reject("data_changed", "Dòng chấm công đã thay đổi. Vui lòng tải lại trước khi xác nhận.", true);
  }

  const freshTargetReview =
    fresh.reviews.find((review) => reviewKey(review) === targetKey) ?? null;
  const freshIsOwnDecision =
    freshTargetReview !== null &&
    deps.isOwnRecentDecision?.(periodId, freshTargetReview) === true;
  const targetChanged =
    !freshIsOwnDecision &&
    ((!cachedTargetReview && freshTargetReview !== null) ||
      (cachedTargetReview !== null && freshTargetReview === null) ||
      (cachedTargetReview !== null &&
        freshTargetReview !== null &&
        !sameReview(cachedTargetReview, freshTargetReview)));
  if (targetChanged) {
    return reject("decision_changed", "Quyết định của vấn đề này đã thay đổi. Vui lòng tải lại.", true);
  }

  const freshAnomalies = detectAnomalies({
    period: freshData.period,
    employees: freshData.employees,
    rows: freshData.rows,
  });
  const check = checkReviewSelectionSnapshot({
    snapshot: preview,
    period: freshData.period,
    anomalies: freshAnomalies,
    reviews: fresh.reviews.filter((review) => reviewKey(review) !== targetKey),
    selectedKeys: targetKeys,
    visibleKeys: targetKeys,
    reviewsLoaded: true,
  });
  if (check.ok === false) {
    const reason = writeReasonForCheck(check.reason);
    return reject(
      reason,
      check.message,
      reason === "data_changed" ||
        reason === "decision_changed" ||
        reason === "selection_changed",
    );
  }

  const finalPeriodSnapshot = deps.getPeriodData(periodId);
  const finalReviewsSnapshot = deps.getReviews(periodId);
  if (snapshotPaused(finalPeriodSnapshot) || snapshotPaused(finalReviewsSnapshot)) {
    return reject("paused", "Đang ngoại tuyến hoặc mất kết nối. Vui lòng thử lại khi có mạng.");
  }
  if (deps.isOffline()) {
    return reject("offline", "Đang ngoại tuyến. Vui lòng kết nối mạng rồi thử lại.");
  }
  if (!deps.canEdit()) {
    return reject("not_editable", "Quyền sửa lương đã thay đổi. Vui lòng tải lại.");
  }
  if (deps.isRetrying(periodId)) {
    return reject("retry_in_progress", "Đang thử lại dữ liệu. Vui lòng đợi hoàn tất rồi xác nhận.");
  }
  if (deps.getSelectedPeriodId() !== periodId) {
    return reject("period_changed", "Kỳ lương đã thay đổi. Vui lòng tải lại trước khi xác nhận.", true);
  }
  if (deps.isGpsPending(periodId)) {
    return reject(
      "gps_pending",
      "Đang đồng bộ chấm công GPS. Vui lòng đợi hoàn tất và tải lại trước khi xác nhận.",
    );
  }
  if (
    !snapshotReady(finalPeriodSnapshot) ||
    finalPeriodSnapshot.data === null
  ) {
    return reject("data_changed", "Dữ liệu kỳ vừa thay đổi. Vui lòng tải lại trước khi xác nhận.", true);
  }
  if (!snapshotReady(finalReviewsSnapshot)) {
    return reject("decision_changed", "Quyết định vừa thay đổi. Vui lòng tải lại trước khi xác nhận.", true);
  }
  if (finalPeriodSnapshot.data.period.status !== "draft") {
    return reject("period_locked", "Kỳ đã chốt, không thể sửa quyết định.");
  }
  if (finalPeriodSnapshot.data.attendanceApprovedAt !== null) {
    return reject("attendance_approved", "Bảng chấm công đã duyệt, không thể sửa quyết định.");
  }
  if (
    rowSignature(finalPeriodSnapshot.data, input.employeeCode, input.workDate) !==
    cachedRow
  ) {
    return reject("data_changed", "Dòng chấm công vừa thay đổi. Vui lòng tải lại trước khi xác nhận.", true);
  }
  const finalTargetReview =
    finalReviewsSnapshot.data.find((review) => reviewKey(review) === targetKey) ?? null;
  if (!reviewStateMatches(finalTargetReview, cachedTargetReview)) {
    return reject("decision_changed", "Quyết định vừa thay đổi. Vui lòng tải lại trước khi xác nhận.", true);
  }

  try {
    await deps.writeReview(periodId, input);
  } catch (error) {
    deps.invalidate(periodId);
    const detail = error instanceof Error && error.message ? ` ${error.message}` : "";
    return {
      ok: false,
      reason: "write_failed",
      message: `Không lưu được quyết định.${detail}`.trim(),
    };
  }

  return { ok: true };
}

export interface GpsSyncOpenState {
  periodId: string | null;
  data: ReviewPeriodData | null;
  canEdit: boolean;
  alreadySynced: boolean;
  pending: boolean;
  /** Set by the read-only retry path so it cannot trigger a GPS write. */
  suppressed: boolean;
}

/** Whether opening this period may start the normal GPS auto-sync. */
export function shouldSyncGpsOnOpen(state: GpsSyncOpenState): boolean {
  if (
    !state.periodId ||
    !state.data ||
    !state.canEdit ||
    state.alreadySynced ||
    state.pending ||
    state.suppressed
  ) {
    return false;
  }
  return (
    state.data.id === state.periodId &&
    state.data.period.status === "draft" &&
    state.data.attendanceApprovedAt === null
  );
}

export interface IssueReviewReloadReaders {
  /** Always called: the period selector must be re-read too. */
  readPeriods: () => Promise<unknown>;
  /** Called only when a real period is selected. */
  readPeriodData: () => Promise<unknown>;
  /** Called only when a real period is selected. */
  readReviews: () => Promise<unknown>;
}

function startRead(read: () => Promise<unknown>): Promise<unknown> {
  // Defer so a reader that throws synchronously still lets the other enabled
  // reads start before this rejection is handled.
  return Promise.resolve().then(() => read());
}

export type ReloadReadKind = "periods" | "periodData" | "reviews";

export interface IssueReviewReloadOptions {
  /** Reject a read that never settles (offline/paused fetch) instead of hanging. */
  timeoutMs?: number;
  /** Cancel the underlying refetch of the read that timed out. */
  onTimeout?: (read: ReloadReadKind) => void;
}

function timedRead(
  read: () => Promise<unknown>,
  timeoutMs: number | undefined,
  readKind: ReloadReadKind,
  onTimeout: ((read: ReloadReadKind) => void) | undefined,
): Promise<unknown> {
  let promise: Promise<unknown>;
  try {
    promise = startRead(read);
  } catch (error) {
    return Promise.reject(error);
  }
  if (!timeoutMs || timeoutMs <= 0) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout?.(readKind);
      } catch {
        // Cancellation is best-effort; the timeout still fails the retry.
      }
      // The abandoned read may settle later; observe it so it cannot become an
      // unhandled rejection after the retry has already failed.
      void promise.catch(() => undefined);
      reject(new Error("Tải lại dữ liệu quá lâu. Vui lòng kiểm tra kết nối và thử lại."));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function reloadFailure(failures: readonly unknown[]): Error {
  const message = "Không tải lại được toàn bộ dữ liệu chấm công.";
  const Aggregate = (globalThis as {
    AggregateError?: new (errors: Iterable<unknown>, message?: string) => Error & {
      errors: unknown[];
    };
  }).AggregateError;
  if (typeof Aggregate === "function") return new Aggregate(failures, message);

  const fallback = new Error(message) as Error & { errors: unknown[] };
  fallback.name = "AggregateError";
  fallback.errors = [...failures];
  return fallback;
}

/**
 * Read-only reload for the review panel's retry button.
 *
 * Always re-reads the period list; re-reads period data and decisions only for
 * a real (non-blank) period id. There is deliberately no write callback, so a
 * retry cannot re-send a decision or trigger the GPS sync.
 *
 * All enabled reads run even when several fail. A single failure is thrown as
 * is; multiple failures use AggregateError when the runtime has it, otherwise a
 * named Error carrying the same `errors` array. `timeoutMs` turns a paused or
 * offline refetch into a rejection instead of a hung retry.
 */
export async function reloadIssueReviewData(
  periodId: string | null,
  readers: IssueReviewReloadReaders,
  options: IssueReviewReloadOptions = {},
): Promise<void> {
  const reads: Array<Promise<unknown>> = [
    timedRead(readers.readPeriods, options.timeoutMs, "periods", options.onTimeout),
  ];
  if (periodId !== null && periodId.trim() !== "") {
    reads.push(
      timedRead(
        readers.readPeriodData,
        options.timeoutMs,
        "periodData",
        options.onTimeout,
      ),
      timedRead(readers.readReviews, options.timeoutMs, "reviews", options.onTimeout),
    );
  }

  const results = await Promise.allSettled(reads);
  const failures = results
    .filter((result): result is PromiseRejectedResult => result.status === "rejected")
    .map((result) => result.reason);

  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw reloadFailure(failures);
}
