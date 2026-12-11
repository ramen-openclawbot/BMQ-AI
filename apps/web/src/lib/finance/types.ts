export type FinanceMonthKey = string;

export type FinancePnlSection =
  | "revenue"
  | "cogs"
  | "selling"
  | "operating"
  | "unclassified"
  | "capex";

export type FinanceVarianceSection = FinancePnlSection | "summary";

export interface FinancePnlLine {
  section: FinancePnlSection;
  line_code: string;
  label: string;
  amounts: Record<FinanceMonthKey, number | null>;
}

export interface FinancePnlTotals {
  revenue: number | null;
  cogs: number | null;
  gross_profit: number | null;
  gross_margin: number | null;
  selling: number | null;
  operating: number | null;
  unclassified: number | null;
  ebitda: number | null;
  ebitda_margin: number | null;
  capex: number | null;
}

export interface FinanceProductLine {
  revenue: number | null;
  direct_costs: number | null;
  contribution: number | null;
}

export interface FinancePnlProductLines {
  bmq_bread: FinanceProductLine;
  sweet_kitchen: FinanceProductLine;
  shared_costs: number | null;
}

export interface FinanceCoverage {
  expense_total: number | null;
  classified_amount: number | null;
  classified_pct: number | null;
  suggested_amount: number | null;
  approved_amount: number | null;
}

export interface FinanceFlag {
  code: string;
  month: FinanceMonthKey;
  detail_en: string;
}

export interface FinancePnl {
  from: string;
  to: string;
  currency: "VND";
  months: FinanceMonthKey[];
  lines: FinancePnlLine[];
  totals: Record<FinanceMonthKey, FinancePnlTotals>;
  by_product_line: Record<FinanceMonthKey, FinancePnlProductLines>;
  coverage: Record<FinanceMonthKey, FinanceCoverage>;
  flags: FinanceFlag[];
}

export interface FinanceVarianceDriver {
  counterparty: string;
  current: number | null;
  prior: number | null;
  delta: number | null;
}

export interface FinanceVarianceLine {
  level: "leaf" | "subtotal";
  section: FinanceVarianceSection;
  line_code: string;
  label: string;
  current: number | null;
  prior: number | null;
  delta: number | null;
  delta_pct: number | null;
  budget: null;
  budget_status: "not_set";
  flagged: boolean;
  flag_reason: "always" | "no_prior" | "material" | "below_materiality";
  drivers: FinanceVarianceDriver[];
  driver_text: string | null;
}

export interface FinanceVariance {
  month: FinanceMonthKey;
  prior_month: FinanceMonthKey;
  currency: "VND";
  materiality: {
    pct: number;
    floor_vnd: number;
  };
  lines: FinanceVarianceLine[];
  summary: string;
  flags: string[];
}

export interface FinanceApRollforwardLine {
  code: "opening" | "additions" | "payments" | "adjustments" | "closing_computed" | "closing_actual";
  label: string;
  amount: number;
  ties_to: string;
}

export interface FinanceApAgingBucket {
  bucket: "0-30" | "31-60" | "61-90" | "90+";
  count: number;
  amount: number;
}

export interface FinanceApSupplier {
  supplier_id: string | null;
  supplier_name: string;
  amount: number;
  count: number;
}

export interface FinanceApOverdue {
  days_threshold: number;
  count: number;
  amount: number;
}

export interface FinanceApFoot {
  pass: boolean;
  diff: number;
  unexplained_delta: number;
}

export interface FinanceApRollforward {
  month: FinanceMonthKey;
  currency: "VND";
  opening: number;
  additions: number;
  payments: number;
  adjustments: number;
  closing_computed: number;
  closing_actual: number;
  lines: FinanceApRollforwardLine[];
  foot: FinanceApFoot;
  aging: FinanceApAgingBucket[];
  top_suppliers: FinanceApSupplier[];
  overdue: FinanceApOverdue;
  flags: string[];
}

export interface FinanceDraftJournalEntry {
  debit: string;
  credit: string;
  amount: number;
  memo: string;
}

export type FinanceAccrualBasisMethod = "trailing_3m_avg" | "payroll_last_month";

export interface FinanceAccrualPolicy {
  code: string;
  name_en: string;
  category_code: string;
  basis_method: FinanceAccrualBasisMethod;
  basis: number | null;
  months_used: FinanceMonthKey[];
  already_booked: number;
  accrual: number | null;
  support: string;
  draft_je: FinanceDraftJournalEntry | null;
  status: "draft — not posted";
  flags: Array<"no_history" | "future_period" | "no_current_bookings">;
}

export interface FinanceAccrualSchedule {
  month: FinanceMonthKey;
  currency: "VND";
  policies: FinanceAccrualPolicy[];
}

export type FinanceCheckStatus = "pass" | "warn" | "fail" | "info";

export interface FinanceCloseCheck {
  code: string;
  title_en: string;
  status: FinanceCheckStatus;
  value: unknown;
  detail_en: string;
}

export interface FinanceCloseChecklist {
  month: FinanceMonthKey;
  checks: FinanceCloseCheck[];
}

export interface FinanceFxMonth {
  month: FinanceMonthKey;
  vndPerUsd: number | null;
  days: number;
  source: string | null;
}

export type FinanceAccrualSource =
  | "revenue_ledger"
  | "goods_receipt"
  | "approved_request_without_receipt"
  | "supplier_bread_order"
  | "payroll_period"
  | "accrual_policy";

export interface FinancePnlAccrualLine {
  section: FinancePnlSection;
  line_code: string;
  label: string;
  amount: number;
  source: FinanceAccrualSource | string;
  is_estimate: boolean;
  counterparty?: string;
  note?: string;
}

export interface FinancePnlAccrualTotals {
  revenue: number;
  cogs: number;
  gross_profit: number;
  gross_margin: number | null;
  selling: number;
  operating: number;
  unclassified: number;
  ebitda: number;
  ebitda_margin: number | null;
  estimate_total: number;
  estimate_lines: number;
  depreciation: number;
  ebit: number;
  interest: number;
  other_below_ebitda: number;
  ebt: number;
  cit: number;
  cit_is_estimate: boolean;
  net_profit: number;
  net_margin: number | null;
}

export type FinanceManualAdjustmentKind =
  | "opex"
  | "depreciation"
  | "interest"
  | "other_below_ebitda"
  | "cit"
  | "revenue_deduction";

export interface FinanceManualAdjustment {
  id: string;
  kind: FinanceManualAdjustmentKind;
  category_code: string | null;
  label: string;
  period_from: string;
  period_to: string;
  total_amount: number;
  source_ref: string | null;
  note: string | null;
  status: "active" | "void";
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface FinancePnlAccrual {
  month: FinanceMonthKey;
  lines: FinancePnlAccrualLine[];
  totals: FinancePnlAccrualTotals;
  goods_receipts?: { count: number; amount: number; rejected_excluded: number; without_payment_request: number };
  bread_supplier?: {
    accrued_amount: number;
    paid_amount: number;
    variance_vs_paid: number;
    que_quantity: number;
    que_unit_price: number | null;
    vietjet_quantity: number;
    vietjet_unit_price: number | null;
  };
  inventory?: { status: string; note: string };
  below_ebitda?: { line_code: string; label: string; amount: number; source: string; is_estimate: boolean; note?: string }[];
  flags: { code: string; detail_en: string; amount?: number }[];
}

// ---------------------------------------------------------------------------
// Bank-statement reconciliation (RPC JSON mirrors the snake_case server shape)
// ---------------------------------------------------------------------------

export type FinanceBankMatchStatus = "unmatched" | "matched" | "ignored" | "ambiguous";

export type FinanceBankMatchKind =
  | "payment"
  | "salary_payout_line"
  | "cash_fund_topup"
  | "manual_note";

export interface FinanceBankStatementSummaryRow {
  id: string;
  file_name: string;
  account_no: string | null;
  period_from: string | null;
  period_to: string | null;
  opening_balance: number | null;
  closing_balance: number | null;
  imported_at: string;
}

export interface FinanceBankReconciliationSummary {
  from: string;
  to: string;
  statements: FinanceBankStatementSummaryRow[];
  debit_total: number;
  credit_total: number;
  debit_count: number;
  credit_count: number;
  credits_truncated: boolean;
  matched_count: number;
  matched_amount: number;
  matched_truncated: boolean;
  unmatched_count: number;
  unmatched_truncated: boolean;
  unmatched_amount: number;
  ambiguous_count: number;
  ignored_count: number;
  coverage_from: string | null;
  coverage_to: string | null;
}

export interface FinanceBankUnmatchedDebitRow {
  id: string;
  statement_id: string;
  line_no: number;
  txn_date: string;
  amount: number;
  description: string;
  reference: string | null;
  counterparty: string | null;
  balance: number | null;
  match_status: FinanceBankMatchStatus;
  match_reason: string | null;
  manually_unmatched?: boolean;
}

export interface FinanceBankAppPaymentRow {
  id: string;
  payment_number: string;
  payment_date: string;
  amount: number;
  supplier_name: string | null;
  reference_number: string | null;
  payment_request_numbers: string[];
}

export interface FinanceBankSuspectedDoublePaymentLine {
  line_id?: string;
  payment_id?: string;
  payment_number?: string;
  txn_date: string;
  amount: number;
  description?: string | null;
  counterparty?: string | null;
}

export interface FinanceBankSuspectedDoublePayment {
  kind: "same_amount_counterparty" | "same_payment_request";
  count: number;
  lines: FinanceBankSuspectedDoublePaymentLine[];
  amount?: number;
  group_key?: string;
  first_date?: string;
  last_date?: string;
  payment_request_id?: string;
  payment_request_number?: string | null;
  total_paid?: number;
  request_total?: number | null;
}

export interface FinanceBankCreditRow {
  id: string;
  txn_date: string;
  amount: number;
  description: string;
  counterparty: string | null;
  reference: string | null;
}

export interface FinanceBankMatchedRow {
  id: string;
  txn_date: string;
  amount: number;
  description: string;
  counterparty: string | null;
  match_kind: FinanceBankMatchKind | null;
  ref_number: string | null;
  match_confidence: number | null;
  match_reason: string | null;
  match_status: FinanceBankMatchStatus;
  matched_at: string | null;
  note: string | null;
  manually_unmatched?: boolean;
}

export interface FinanceBankReconciliation {
  summary: FinanceBankReconciliationSummary;
  unmatched_debits: FinanceBankUnmatchedDebitRow[];
  app_payments_not_in_bank: FinanceBankAppPaymentRow[];
  suspected_double_payments: FinanceBankSuspectedDoublePayment[];
  credits: FinanceBankCreditRow[];
  matched: FinanceBankMatchedRow[];
}

// ---------------------------------------------------------------------------
// Dealer receipts and receivables (RPC JSON mirrors the snake_case server shape)
// ---------------------------------------------------------------------------

export type FinanceDealerReceiptSource = "bank" | "cash";

export type FinanceDealerReceiptStatus = "assigned" | "not_dealer" | "void";

export interface FinanceDealerReceipt {
  id: string;
  source: FinanceDealerReceiptSource;
  line_id: string | null;
  customer_id: string | null;
  status: FinanceDealerReceiptStatus;
  amount: number;
  received_date: string;
  match_reason: string | null;
  auto: boolean;
  note: string | null;
  idempotency_key?: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface FinanceDealerReceivableRow {
  customer_id: string;
  customer_name: string;
  start_date: string;
  opening_balance: number;
  sales: number;
  received: number;
  balance: number;
  has_opening: boolean;
  opening_pending: boolean;
  opening_pending_amount: number;
  opening_pending_start_date: string | null;
  last_received_date: string | null;
}

export interface FinanceDealerStatementAccount {
  account_no: string;
  through: string;
}

export interface FinanceDealerReceivableTotals {
  dealer_count: number;
  opening: number;
  sales: number;
  received: number;
  balance: number;
  without_opening: number;
}

export type FinanceDealerSuggestionReason = "name" | "amount";

export interface FinanceDealerSuggestion {
  customer_id: string;
  customer_name: string;
  reason: FinanceDealerSuggestionReason;
}

export interface FinanceDealerKeyPreviewLine {
  line_id: string;
  txn_date: string;
  amount: number;
  description: string;
  counterparty: string | null;
}

export interface FinanceDealerKeyPreview {
  ok: boolean;
  key: string;
  matching_lines: number;
  sample_lines: FinanceDealerKeyPreviewLine[];
}

export interface FinanceDealerToAssignRow {
  id: string;
  line_id: string;
  txn_date: string;
  amount: number;
  description: string;
  counterparty: string | null;
  reference: string | null;
  suggestions: FinanceDealerSuggestion[];
}

export interface FinanceDealerRecentReceipt {
  id: string;
  line_id: string | null;
  customer_id: string | null;
  customer_name: string | null;
  source: FinanceDealerReceiptSource;
  status: FinanceDealerReceiptStatus;
  amount: number;
  received_date: string;
  match_reason: string | null;
  reason: string | null;
  auto: boolean;
  note: string | null;
  created_at: string;
}

export interface FinanceDealerPicker {
  id: string;
  name: string;
}

export interface FinanceDealerReceivables {
  as_of: string;
  effective_as_of: string;
  statement_from: string | null;
  statement_through: string | null;
  statement_accounts: FinanceDealerStatementAccount[];
  receivables: FinanceDealerReceivableRow[];
  totals: FinanceDealerReceivableTotals;
  unattributed_sales: number;
  to_assign: FinanceDealerToAssignRow[];
  to_assign_truncated: boolean;
  recent_receipts: FinanceDealerRecentReceipt[];
  recent_receipts_truncated: boolean;
  cash_after_statement: number;
  cash_after_statement_count: number;
  dealers: FinanceDealerPicker[];
}

// ---------------------------------------------------------------------------
// Cash forecast (RPC JSON mirrors the snake_case server shape)
// ---------------------------------------------------------------------------

export type FinanceCashItemDirection = "in" | "out";

export type FinanceCashItemRepeat = "none" | "monthly";

export type FinanceCashSalesSegment = "b2b" | "other";

export type FinanceCashPayableStatus = "approved" | "pending";

export interface FinanceCashSettings {
  opening_cash: number | null;
  opening_date: string | null;
  min_cash: number;
  b2b_delay_days: number;
  other_delay_days: number;
  payroll_monthly_override: number | null;
  payroll_days: number[];
  pending_max_age_days: number;
}

export interface FinanceCashItem {
  id: string;
  label: string;
  direction: FinanceCashItemDirection;
  amount: number;
  due_date: string;
  repeat: FinanceCashItemRepeat;
  created_at: string;
}

export interface FinanceCashBankBalance {
  amount: number;
  date: string | null;
}

export interface FinanceCashSalesDay {
  date: string;
  segment: FinanceCashSalesSegment;
  amount: number;
}

export interface FinanceCashPaymentWeek {
  week_start: string;
  amount: number;
}

export interface FinanceCashPayrollMonth {
  month: string;
  amount: number;
}

export interface FinanceCashPayable {
  id: string;
  request_number: string;
  supplier_name: string | null;
  status: FinanceCashPayableStatus;
  remaining: number;
  created_date: string;
  due_date: string;
}

export interface FinanceCashForecastInputs {
  today: string;
  settings: FinanceCashSettings;
  items: FinanceCashItem[];
  bank_balance: FinanceCashBankBalance | null;
  sales_daily: FinanceCashSalesDay[];
  payments_weekly: FinanceCashPaymentWeek[];
  payroll_monthly: FinanceCashPayrollMonth[];
  payables: FinanceCashPayable[];
  old_pending_total: number;
  old_pending_count: number;
}

export interface FinanceCashForecastWeek {
  start: string;
  end: string;
  opening: number | null;
  inSales: number;
  inB2b: number;
  inOther: number;
  outSuppliers: number;
  outPayroll: number;
  outOther: number;
  net: number;
  closing: number | null;
  belowMin: boolean | null;
}

export interface FinanceCashForecastAssumptions {
  weeklySalesB2b: number;
  weeklySalesOther: number;
  weeklySupplierRunRate: number;
  payrollMonthly: number;
}

export interface FinanceCashForecastResult {
  weeks: FinanceCashForecastWeek[];
  lowest: { start: string; closing: number } | null;
  firstShortWeek: string | null;
  openingBalanceStale: boolean;
  excludedPayables: {
    count: number;
    total: number;
    rows: FinanceCashPayable[];
    oldPendingCount: number;
    oldPendingTotal: number;
  };
  assumptions: FinanceCashForecastAssumptions;
}

export interface SaveFinanceCashItemInput {
  id?: string | null;
  label: string;
  direction: FinanceCashItemDirection;
  amount: number;
  due_date: string;
  repeat: FinanceCashItemRepeat;
}
