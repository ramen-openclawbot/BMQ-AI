// Data contract between the Bếp BN payroll panel and its data source.
//
// The panel only renders and collects input; reading periods and writing
// imports, adjustments and the period lock go through this contract, so the
// Supabase-backed hook and the QA fixture can be swapped without touching UI.

import type {
  AdjustmentField,
  AttendanceRow,
  PayrollAdjustment,
  PayrollEmployee,
  PayrollEmployeeMeasures,
  PayrollGroup,
  PayrollPeriod,
  PayrollResult,
} from "@/lib/payroll-bn/types.ts";
import type { AnomalyCode } from "@/lib/payroll-bn/anomalies.ts";
import type { IssueDecision, IssueReview } from "@/lib/payroll-bn/issue-review.ts";
import type { IssueReviewPanelStatus } from "@/lib/payroll-bn/review-selection.ts";
import type {
  BepBnEmployeeBankAccount,
  BepBnEmployeeContact,
  BepBnEmployeeShift,
} from "@/lib/payroll-bn/db-client.ts";

export type { BepBnEmployeeBankAccount, BepBnEmployeeContact, BepBnEmployeeShift };

export interface BepBnPeriodSummary {
  id: string;
  code: string;
  name: string;
  dateFrom: string;
  dateTo: string;
  status: PayrollPeriod["status"];
}

export interface BepBnImportSummary {
  id: string;
  fileName: string;
  sha256: string;
  rowCount: number;
  importedAt: string;
}

export interface BepBnPeriodData {
  id: string;
  period: PayrollPeriod;
  employees: PayrollEmployee[];
  measures: Record<string, PayrollEmployeeMeasures>;
  rows: AttendanceRow[];
  adjustments: PayrollAdjustment[];
  imports: BepBnImportSummary[];
  /** When the attendance of this period was approved, or null. */
  attendanceApprovedAt: string | null;
}

export interface BepBnImportResult {
  alreadyImported: boolean;
  insertedRows: number;
}

export interface BepBnAdjustmentInput {
  employeeCode: string;
  field: AdjustmentField;
  value: number | null;
  /** Value shown on the draft before this adjustment, kept for the audit log. */
  oldValue?: number | null;
  reason: string;
}

export interface BepBnPeriodInput {
  code: string;
  name: string;
  dateFrom: string;
  dateTo: string;
  standardDaysByGroup: Record<PayrollGroup, number>;
  holidays: string[];
}

/** Upload without a preselected period: the period is derived from the rows. */
export interface BepBnImportFileInput {
  fileName: string;
  sha256: string;
  rows: AttendanceRow[];
}

export interface BepBnImportFileResult {
  periodId: string;
  alreadyImported: boolean;
  insertedRows: number;
  addedEmployees: number;
}

export interface BepBnIssueReviewInput {
  employeeCode: string;
  workDate: string;
  issueCode: AnomalyCode;
  decision: IssueDecision;
  /** Required (non-blank) when the decision is `excluded`. */
  note?: string | null;
}

export interface BepBnDataSource {
  periods: BepBnPeriodSummary[];
  periodsLoading: boolean;
  /** True when the browser is offline and the period read is paused. */
  periodsPaused?: boolean;
  periodsError: string | null;
  /** Current Vietnam month and its period (null when it has not been opened). */
  currentPeriod: {
    month: string;
    period: BepBnPeriodSummary | null;
    latestPeriodCode: string | null;
  } | null;
  /** Open (or return) the current month's draft period. */
  openCurrentPeriod: () => Promise<{
    periodId: string;
    created: boolean;
    copiedEmployees: number;
  }>;
  data: BepBnPeriodData | null;
  dataLoading: boolean;
  /** True when the browser is offline and the period-data read is paused. */
  dataPaused?: boolean;
  dataError: string | null;
  /** Catalogue of the latest period before the selected one (for suggestions). */
  previousEmployees: PayrollEmployee[];
  /** Computed payroll of the latest period before the selected one, or null. */
  previousPayroll: PayrollResult | null;
  /** Code of that previous period, or null when there is none. */
  previousPeriodCode: string | null;
  issueReviews: IssueReview[];
  /** True while the decisions are pending (including a paused/offline read). */
  issueReviewsLoading?: boolean;
  /** True when the decision read is paused because the browser is offline. */
  issueReviewsPaused?: boolean;
  /** True while a failed read is being retried (button or recovery fetch). */
  issueReviewsRetrying?: boolean;
  /**
   * Why the decision list could not be read, or null. Period-list/data errors
   * are exposed separately and folded into issueReviewsPanelState.
   */
  issueReviewsError?: string | null;
  /** Error from the last read-only retry, including timeout/cancellation. */
  issueReviewsRetryError?: string | null;
  /** True when the decisions on screen are stale because a failed reload left old data. */
  issueReviewsStale?: boolean;
  /** Unique pending issue keys after excluding decisions; null until loaded. */
  issueReviewsPendingCount?: number | null;
  /** Derived loading/error/empty/ready state for the review panel. */
  issueReviewsPanelState?: IssueReviewPanelStatus;
  /**
   * True when this period open came from Retry, so automatic GPS sync is
   * intentionally off until the period is reopened normally.
   */
  gpsSyncSuppressed?: boolean;
  /**
   * Read the period list, the selected period's data and its decisions again.
   * Read-only: never re-sends a decision and never triggers the GPS sync.
   * Rejects when any enabled read fails.
   */
  retryIssueReviews?: () => Promise<void>;
  /** When the selected period's attendance was approved, or null. */
  attendanceApprovedAt: string | null;
  importAttendance: (input: {
    periodId: string;
    fileName: string;
    sha256: string;
    rows: AttendanceRow[];
  }) => Promise<BepBnImportResult>;
  /** Ensure the period for the rows, import them and add every new employee. */
  importFile: (input: BepBnImportFileInput) => Promise<BepBnImportFileResult>;
  addAdjustment: (periodId: string, input: BepBnAdjustmentInput) => Promise<void>;
  /** Accept or exclude one reviewable anomaly (upsert on the unique key). */
  reviewIssue: (periodId: string, input: BepBnIssueReviewInput) => Promise<void>;
  setAttendanceApproved: (periodId: string, approved: boolean) => Promise<void>;
  /** Save the standard working days per group of an open period. */
  setStandardDays: (periodId: string, standardDaysByGroup: Record<string, number>) => Promise<void>;
  lockPeriod: (periodId: string) => Promise<void>;
  /** Returns the new period id. */
  createPeriod: (input: BepBnPeriodInput) => Promise<string>;
  /** Insert or update one catalogue row of a draft period (unique per period + code). */
  upsertEmployee: (periodId: string, employee: PayrollEmployee) => Promise<void>;
  /** Phones registered for the employee payslip portal (owner/payroll editors). */
  contacts: BepBnEmployeeContact[];
  /** Register or update the phone of one employee. */
  upsertContact: (input: { employeeCode: string; phone: string; active: boolean }) => Promise<void>;
  /** Remove the portal phone of one employee. */
  deleteContact: (employeeCode: string) => Promise<void>;
  /** Bank accounts per employee code, shared by every payroll period. */
  bankAccounts: BepBnEmployeeBankAccount[];
  /** True while the bank-account list is being read. */
  bankAccountsLoading: boolean;
  /** Why the bank-account list could not be read, or null. */
  bankAccountsError: string | null;
  /** Create or replace the bank account of one employee. */
  upsertBankAccount: (input: {
    employeeCode: string;
    bankName: string;
    accountNumber: string;
    accountHolder: string;
  }) => Promise<void>;
  /** Remove the bank account of one employee. */
  deleteBankAccount: (employeeCode: string) => Promise<void>;
  /** Manual shift starts shared across periods (owner/payroll editors). */
  shifts: BepBnEmployeeShift[];
  /** Save or change the manual shift start of one employee. */
  upsertShift: (input: { employeeCode: string; shiftStart: string }) => Promise<void>;
  /** Remove the manual shift start of one employee. */
  deleteShift: (employeeCode: string) => Promise<void>;
  /** Publish the computed payslips of a locked period; returns the row count. */
  publishPayslips: (periodId: string) => Promise<number>;
  /** Number of published payslips of the selected period. */
  publishedCount: number;
}

export type UseBepBnData = (periodId: string | null) => BepBnDataSource;
