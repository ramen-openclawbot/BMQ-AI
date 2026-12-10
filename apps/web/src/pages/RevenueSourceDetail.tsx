import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, Database, Download, FileSpreadsheet, Loader2, PencilLine, Plus, Search, SlidersHorizontal } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useLanguage } from "@/contexts/LanguageContext";
import { useAuth } from "@/contexts/AuthContext";
import { LineVatFields } from "@/components/revenue/LineVatFields";
import { amountIncludesVat, displayNetRevenue, lineVatPatch, revenueLineVat, sumRevenueAndReceivable, type LineVatEdit } from "@/lib/revenue-vat";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { LoadingState } from "@/components/ui/loading";
import { fetchAllRevenueLines } from "@/lib/revenue-ledger";
import { downloadRevenueLedgerWorkbook } from "@/lib/revenue-ledger-export";
import { buildHistoricalParentMap, previousRevenuePeriod, resolveCustomerRollup } from "@/lib/revenue-customer-rollup";

const vnd = (v: number) => new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND", maximumFractionDigits: 0 }).format(v || 0);
const numberFmt = (v: number) => new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 1 }).format(v || 0);
const CONTROLLED_APRIL_PERIOD = "2026-04";
const REVENUE_ROWS_PAGE_SIZE = 20;
const MANUAL_REVENUE_CHANNELS = ["ĐẠI LÝ", "BÁNH NGỌT", "B2B BMQ", "Retail Kiosk"] as const;

type RevenueLine = {
  id: string;
  source_document_id: string;
  source_row_number: number;
  period: string;
  revenue_date: string;
  channel: string;
  source_tab: string | null;
  branch: string | null;
  invoice_no: string | null;
  customer_id: string | null;
  parent_customer_id: string | null;
  customer_name: string;
  product_name: string | null;
  item_note: string | null;
  quantity: number | null;
  unit_price: number | null;
  gross_revenue: number | null;
  vat_rate: number | null;
  vat_rate_overridden: boolean;
  vat_amount: number;
  total_with_vat: number;
  source_type: string;
  approval_status: string;
  audit_status: string;
  confidence_status: string;
  review_status: string;
  reconciliation_status: string;
  raw_payload: unknown;
};

type RevenueEditForm = {
  revenue_date: string;
  invoice_no: string;
  customer_name: string;
  product_name: string;
  item_note: string;
  quantity: string;
  unit_price: string;
  gross_revenue: string;
  audit_note: string;
};

type RevenueUpdatePayload = {
  revenue_date: string;
  invoice_no: string | null;
  customer_name: string;
  customer_id?: string | null;
  parent_customer_id?: string | null;
  product_name: string | null;
  item_note: string | null;
  quantity: number;
  unit_price: number;
  gross_revenue: number;
  vat_rate?: number | null;
  reset_vat_override?: true;
  approval_status: string;
  audit_status: "adjusted";
  confidence_status: "manual_review";
  review_status: "resolved";
  reconciliation_status: "manual_override";
  raw_payload: Record<string, unknown>;
};

type ManualRevenueForm = {
  revenue_date: string;
  channel: string;
  customer_name: string;
  product_name: string;
  item_note: string;
  quantity: string;
  unit_price: string;
  gross_revenue: string;
};

type ManualRevenuePayload = {
  period: string;
  revenue_date: string;
  channel: string;
  customer_id: string | null;
  parent_customer_id: string | null;
  customer_name: string;
  product_name: string | null;
  item_note: string | null;
  quantity: number;
  unit_price: number;
  gross_revenue: number;
  manual_entry_type: "missing_po_email";
  reason_code: "staff_forgot_po_email";
  evidence_note: string;
  evidence_url: string | null;
};

type DailyRevenueSheetExportResponse = {
  success?: boolean;
  revenueDate?: string;
  folderName?: string;
  folderId?: string;
  fileId?: string;
  fileName?: string;
  webViewLink?: string;
  rowCount?: number;
  grossRevenue?: number;
  error?: string;
};

type RevenueQuery = PromiseLike<{ data: RevenueLine[] | null; error: { message?: string } | null }> & {
  eq: (column: string, value: string) => RevenueQuery;
  gte: (column: string, value: string) => RevenueQuery;
  lte: (column: string, value: string) => RevenueQuery;
  in: (column: string, values: string[]) => RevenueQuery;
  or: (filters: string) => RevenueQuery;
  order: (column: string, options: { ascending: boolean }) => RevenueQuery;
  range: (from: number, to: number) => RevenueQuery;
};

type RevenueChannelRow = { channel: string | null };
type RevenueChannelQuery = PromiseLike<{ data: RevenueChannelRow[] | null; error: { message?: string } | null }> & {
  eq: (column: string, value: string) => RevenueChannelQuery;
  gte: (column: string, value: string) => RevenueChannelQuery;
  lte: (column: string, value: string) => RevenueChannelQuery;
  in: (column: string, values: string[]) => RevenueChannelQuery;
  or: (filters: string) => RevenueChannelQuery;
  order: (column: string, options: { ascending: boolean }) => RevenueChannelQuery;
  range: (from: number, to: number) => RevenueChannelQuery;
};

type CustomerOption = { id: string; customer_name: string | null; customer_group: string | null; product_group: string | null; supplied_by_npp_customer_id: string | null };
type CustomerOptionQuery = PromiseLike<{ data: CustomerOption[] | null; error: { message?: string } | null }> & {
  eq: (column: string, value: boolean) => CustomerOptionQuery;
  order: (column: string, options: { ascending: boolean }) => CustomerOptionQuery;
  range: (from: number, to: number) => CustomerOptionQuery;
};

const db = supabase as unknown as {
  from: (table: string) => {
    select: (columns: string) => RevenueQuery;
  };
  rpc: {
    (
      fn: "edit_revenue_ledger_line",
      args: { _ledger_line_id: string; _patch: RevenueUpdatePayload; _note: string | null }
    ): PromiseLike<{ data: RevenueLine | null; error: { message?: string } | null }>;
    (
      fn: "add_manual_revenue_ledger_line",
      args: { _payload: ManualRevenuePayload; _note: string | null }
    ): PromiseLike<{ data: RevenueLine | null; error: { message?: string } | null }>;
  };
};

const crmDb = supabase as unknown as {
  from: (table: "mini_crm_customers") => {
    select: (columns: string) => CustomerOptionQuery;
  };
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const toNumber = (value: string) => {
  const normalized = value.replace(/,/g, "").trim();
  if (!normalized) return 0;
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) throw new Error("Invalid number");
  return parsed;
};

const buildEditForm = (row: RevenueLine): RevenueEditForm => ({
  revenue_date: row.revenue_date || "",
  invoice_no: row.invoice_no || "",
  customer_name: row.customer_name || "",
  product_name: row.product_name || "",
  item_note: row.item_note || "",
  quantity: String(row.quantity ?? 0),
  unit_price: String(row.unit_price ?? 0),
  gross_revenue: String(row.gross_revenue ?? 0),
  audit_note: "",
});

const buildManualRevenueForm = (period: string, channel: string, revenueDate: string): ManualRevenueForm => ({
  revenue_date: revenueDate || `${period}-01`,
  channel,
  customer_name: "",
  product_name: "Bánh mì que",
  item_note: "",
  quantity: "",
  unit_price: "6500",
  gross_revenue: "",
});

const ledgerSnapshot = (row: RevenueLine) => ({
  revenue_date: row.revenue_date,
  invoice_no: row.invoice_no,
  customer_name: row.customer_name,
  product_name: row.product_name,
  item_note: row.item_note,
  quantity: row.quantity,
  unit_price: row.unit_price,
  gross_revenue: row.gross_revenue,
  vat_rate: row.vat_rate,
  vat_rate_overridden: row.vat_rate_overridden,
  vat_amount: row.vat_amount,
  total_with_vat: row.total_with_vat,
  approval_status: row.approval_status,
  audit_status: row.audit_status,
  confidence_status: row.confidence_status,
  review_status: row.review_status,
  reconciliation_status: row.reconciliation_status,
  raw_payload: row.raw_payload,
});

const applyRevenueSourceFilters = <T extends RevenueQuery | RevenueChannelQuery>(
  query: T,
  { period, channel, review, sourceDocumentId, revenueDate, dateFrom, dateTo, scope }: {
    period: string;
    channel?: string;
    review: string;
    sourceDocumentId: string;
    revenueDate: string;
    dateFrom: string;
    dateTo: string;
    scope: string;
  }
): T => {
  let next = query.eq("period", period) as T;
  const isControlledLedgerScope = scope === "controlled_ledger";

  if (sourceDocumentId) next = next.eq("source_document_id", sourceDocumentId) as T;
  if (dateFrom || dateTo) {
    if (dateFrom) next = next.gte("revenue_date", dateFrom) as T;
    if (dateTo) next = next.lte("revenue_date", dateTo) as T;
  } else if (revenueDate) {
    next = next.eq("revenue_date", revenueDate) as T;
  }
  if (isControlledLedgerScope) {
    next = next.in("source_document.status", ["controlled", "trusted"]).eq("approval_status", "approved") as T;
  } else if (sourceDocumentId || revenueDate) {
    next = next
      .eq("source_document.status", "controlled")
      .eq("source_document.source_type", "po_email_parse")
      .eq("source_document.summary->>monthly_parse_kind", "auto_daily_post") as T;
  } else {
    next = next.eq("source_document.status", "trusted") as T;
  }
  if (channel) next = next.eq("channel", channel) as T;
  if (review === "review_queue") next = next.or("review_status.eq.needs_manual_review,audit_status.eq.needs_review") as T;
  else if (review) next = next.eq("review_status", review) as T;

  return next;
};

async function fetchAllRevenueSourceLines(period: string, channel: string, review: string, sourceDocumentId: string, revenueDate: string, dateFrom: string, dateTo: string, scope: string) {
  const pageSize = 1000;
  const rows: RevenueLine[] = [];

  for (let from = 0; ; from += pageSize) {
    const baseQuery = db
      .from("revenue_ledger_lines")
      .select("id,source_document_id,source_row_number,period,revenue_date,channel,source_tab,branch,invoice_no,customer_id,parent_customer_id,customer_name,product_name,item_note,quantity,unit_price,gross_revenue,vat_rate,vat_rate_overridden,vat_amount,total_with_vat,source_type,approval_status,audit_status,confidence_status,review_status,reconciliation_status,raw_payload,source_document:revenue_source_documents!inner(status)")
      .order("revenue_date", { ascending: true })
      .order("source_row_number", { ascending: true })
      .range(from, from + pageSize - 1);
    const query = applyRevenueSourceFilters(baseQuery, { period, channel, review, sourceDocumentId, revenueDate, dateFrom, dateTo, scope });

    const { data, error } = await query;
    if (error) throw error;
    const batch = (data || []) as RevenueLine[];
    rows.push(...batch);
    if (batch.length < pageSize) return rows;
  }
}

async function fetchRevenueSourceChannels(period: string, review: string, sourceDocumentId: string, revenueDate: string, dateFrom: string, dateTo: string, scope: string) {
  const pageSize = 1000;
  const channels = new Set<string>();

  for (let from = 0; ; from += pageSize) {
    const baseQuery = db
      .from("revenue_ledger_lines")
      .select("channel,source_document:revenue_source_documents!inner(status)")
      .order("channel", { ascending: true })
      .range(from, from + pageSize - 1) as unknown as RevenueChannelQuery;
    const query = applyRevenueSourceFilters(baseQuery, { period, review, sourceDocumentId, revenueDate, dateFrom, dateTo, scope });

    const { data, error } = await query;
    if (error) throw error;
    const batch = data || [];
    batch.forEach((row) => {
      if (row.channel) channels.add(row.channel);
    });
    if (batch.length < pageSize) return Array.from(channels).sort();
  }
}

async function fetchManualRevenueCustomers() {
  const pageSize = 1000;
  const customers: CustomerOption[] = [];

  for (let from = 0; ; from += pageSize) {
    const { data, error } = await crmDb
      .from("mini_crm_customers")
      .select("id,customer_name,customer_group,product_group,supplied_by_npp_customer_id")
      .eq("is_active", true)
      .order("customer_name", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    const batch = (data || []).filter((row) => row.customer_name);
    customers.push(...batch);
    if ((data || []).length < pageSize) return customers;
  }
}

/** 2026-12-04 → 04/12 (the year is in the month filter). */
function shortDate(value: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value || "");
  return m ? `${m[3]}/${m[2]}` : value || "—";
}

/** Plain Vietnamese for the ingest source names stored on ledger lines. */
function sourceLabel(value: string | null | undefined): string {
  const v = String(value || "");
  const map: Record<string, string> = {
    "PO/email auto daily parse": "PO/email tự động",
    po_email_parse: "PO/email",
    invoice_import: "Hoá đơn",
    manual_entry: "Nhập tay",
  };
  return map[v] || v || "—";
}

function statusBadge(status: string) {
  const labels: Record<string, string> = {
    approved: "Đã kiểm soát",
    trusted: "Đã kiểm soát",
    tied: "Khớp đối soát",
    matched: "Khớp",
    matched_po: "Khớp PO",
    adjusted: "Đã chỉnh sửa",
    needs_review: "Cần kiểm tra",
    needs_manual_review: "Cần kiểm tra",
    po_delta: "Lệch PO",
    csv_only: "Chỉ có nguồn đối soát",
  };
  if (["approved", "trusted", "tied", "matched", "matched_po", "adjusted"].includes(status)) return <Badge variant="secondary">{labels[status] || status}</Badge>;
  if (["needs_review", "needs_manual_review", "po_delta", "csv_only"].includes(status)) return <Badge variant="outline" className="border-amber-300 bg-amber-50 text-amber-700">{labels[status] || status}</Badge>;
  if (["rejected", "low_confidence"].includes(status)) return <Badge variant="destructive">{status}</Badge>;
  return <Badge variant="outline">{status}</Badge>;
}

function ledgerDisplayStatus(row: RevenueLine) {
  if (row.audit_status === "adjusted" || row.reconciliation_status === "manual_override") return "adjusted";
  if (row.review_status === "needs_manual_review" || row.audit_status === "needs_review") return "needs_review";
  return row.approval_status;
}

function customerMatchesManualChannel(customer: CustomerOption, channel: string) {
  const customerGroup = String(customer.customer_group || "").toLowerCase();
  const productGroup = String(customer.product_group || "").toLowerCase();
  // CRM may store a finished-SKU id instead of "banhmi" in product_group
  // (e.g. Coopmart - Huỳnh Tấn Phát); anything that is not bánh ngọt counts as bánh mì.
  const isBanhmi = productGroup !== "banhngot";
  if (channel === "ĐẠI LÝ") return isBanhmi && (customerGroup.includes("agency") || customerGroup.includes("point"));
  if (channel === "BÁNH NGỌT") return productGroup === "banhngot";
  if (channel === "B2B BMQ") return isBanhmi && customerGroup === "b2b";
  if (channel === "Retail Kiosk") return customerGroup.includes("retail") || customerGroup.includes("kiosk") || productGroup.includes("retail");
  return true;
}

export default function RevenueSourceDetail() {
  const { language } = useLanguage();
  const { canAccessModule, canEditModule } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const isVi = language === "vi";
  const canEdit = canEditModule("finance_revenue");
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const period = params.get("period") || CONTROLLED_APRIL_PERIOD;
  const channel = params.get("channel") || "";
  const customerKey = params.get("customer_key") || "";
  const review = params.get("review") || "";
  const scope = params.get("scope") || "";
  const focus = params.get("focus") || "";
  const sourceDocumentId = params.get("sourceDocumentId") || "";
  const revenueDate = params.get("revenue_date") || "";
  const dateFrom = params.get("date_from") || "";
  const dateTo = params.get("date_to") || "";
  const dateFromInput = dateFrom || revenueDate;
  const dateToInput = dateTo || revenueDate;
  const isControlledLedgerScope = scope === "controlled_ledger";
  const isQuantityFocus = focus === "quantity";
  const isCustomersFocus = focus === "customers";
  const dashboardUrl = `/finance-control/revenue?${new URLSearchParams({ period }).toString()}`;
  const focusLabel = isQuantityFocus ? "Sản lượng" : isCustomersFocus ? "Customer/NPP" : focus;
  const reviewLabel = review === "review_queue" ? "Cần kiểm tra" : review;
  const [q, setQ] = useState("");
  const [editingLine, setEditingLine] = useState<RevenueLine | null>(null);
  const [editForm, setEditForm] = useState<RevenueEditForm | null>(null);
  const [vatEdit, setVatEdit] = useState<LineVatEdit>({ mode: "keep", input: "" });
  const [manualDialogOpen, setManualDialogOpen] = useState(params.get("openAdd") === "1");
  const [manualForm, setManualForm] = useState<ManualRevenueForm>(() => buildManualRevenueForm(period, channel, revenueDate));
  const [saving, setSaving] = useState(false);
  const [exportingSheet, setExportingSheet] = useState(false);
  const [sheetExportResult, setSheetExportResult] = useState<DailyRevenueSheetExportResponse | null>(null);
  const [sheetExportMessage, setSheetExportMessage] = useState<string | null>(null);
  const [ledgerRowsPage, setLedgerRowsPage] = useState(1);
  const [ledgerSort, setLedgerSort] = useState<"date" | "revenue" | "name">("date");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [breakdownBy, setBreakdownBy] = useState<"customer" | "product">("customer");

  const { data: lines = [], isLoading, error, refetch } = useQuery<RevenueLine[]>({
    queryKey: ["revenue-source-detail", period, channel, customerKey, review, scope, focus, sourceDocumentId, revenueDate, dateFrom, dateTo],
    queryFn: async () => {
      return fetchAllRevenueSourceLines(period, channel, review, sourceDocumentId, revenueDate, dateFrom, dateTo, scope);
    },
  });

  // A customer row of the dashboard can be a child outlet that only has its parent from last month, so the
  // same previous-period lookup the dashboard uses decides which lines belong to the opened customer.
  const { data: previousLines = [] } = useQuery({
    queryKey: ["revenue-ledger-lines", previousRevenuePeriod(period)],
    queryFn: async () => fetchAllRevenueLines(previousRevenuePeriod(period), true),
    enabled: Boolean(customerKey),
  });
  const historicalParents = useMemo(() => buildHistoricalParentMap(previousLines), [previousLines]);

  const { data: channelOptions = [] } = useQuery<string[]>({
    queryKey: ["revenue-source-channels", period, review, scope, focus, sourceDocumentId, revenueDate, dateFrom, dateTo],
    queryFn: async () => {
      return fetchRevenueSourceChannels(period, review, sourceDocumentId, revenueDate, dateFrom, dateTo, scope);
    },
  });

  const { data: customerOptions = [] } = useQuery<CustomerOption[]>({
    queryKey: ["manual-revenue-customers"],
    queryFn: fetchManualRevenueCustomers,
  });

  const manualChannelOptions = useMemo(
    () => Array.from(new Set([channel, ...channelOptions, ...MANUAL_REVENUE_CHANNELS].filter(Boolean))).sort(),
    [channel, channelOptions],
  );

  const filteredCustomerOptions = useMemo(() => {
    if (!manualForm.channel) return [];
    return customerOptions.filter((customer) => customerMatchesManualChannel(customer, manualForm.channel));
  }, [customerOptions, manualForm.channel]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return lines.filter((row) => {
      if (customerKey) {
        if (resolveCustomerRollup(row, historicalParents).key !== customerKey) return false;
      }
      if (!needle) return true;
      const raw = asRecord(row.raw_payload);
      const po = asRecord(raw.po_reconciliation);
      return [row.customer_name, row.product_name, row.invoice_no, row.branch, raw.parent_customer_name, po.review_flag]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [customerKey, historicalParents, lines, q]);

  // Channel view: one row per day and per product of the filtered lines (display only).
  const breakdown = useMemo(() => {
    const days = new Map<string, { qty: number; revenue: number; rows: number }>();
    const products = new Map<string, { qty: number; revenue: number }>();
    const customers = new Map<string, { qty: number; revenue: number }>();
    for (const r of filtered) {
      const net = displayNetRevenue(r).net;
      const qty = Number(r.quantity || 0);
      const d = days.get(r.revenue_date) || { qty: 0, revenue: 0, rows: 0 };
      d.qty += qty; d.revenue += net; d.rows += 1; days.set(r.revenue_date, d);
      const name = String(r.product_name || "Khác").trim() || "Khác";
      const p = products.get(name) || { qty: 0, revenue: 0 };
      p.qty += qty; p.revenue += net; products.set(name, p);
      const cname = String(asRecord(r.raw_payload).parent_customer_name || r.customer_name || "Khác").trim() || "Khác";
      const c = customers.get(cname) || { qty: 0, revenue: 0 };
      c.qty += qty; c.revenue += net; customers.set(cname, c);
    }
    const dayRows = Array.from(days, ([date, v]) => ({ date, ...v })).sort((a, b) => b.date.localeCompare(a.date));
    const productRows = Array.from(products, ([name, v]) => ({ name, ...v })).sort((a, b) => b.revenue - a.revenue);
    const customerRows = Array.from(customers, ([name, v]) => ({ name, ...v }));
    if (ledgerSort === "name") customerRows.sort((a, b) => a.name.localeCompare(b.name, "vi"));
    else customerRows.sort((a, b) => b.revenue - a.revenue);
    return {
      dayRows, productRows, customerRows,
      maxDay: Math.max(1, ...dayRows.map((r) => r.revenue)),
      maxProduct: Math.max(1, ...productRows.map((r) => r.revenue)),
      maxCustomer: Math.max(1, ...customerRows.map((r) => r.revenue)),
    };
  }, [filtered, ledgerSort]);

  const stats = useMemo(() => ({
    rows: filtered.length,
    qty: filtered.reduce((s, r) => s + Number(r.quantity || 0), 0),
    // Display only: VAT-inclusive lines (Kingfoodmart) are shown before VAT.
    revenue: filtered.reduce((s, r) => s + displayNetRevenue(r).net, 0),
    // Same rule as the receivables page: only approved lines are collectable.
    receivable: sumRevenueAndReceivable(filtered.filter((r) => r.approval_status === "approved")),
    vatIncludedRows: filtered.filter((r) => amountIncludesVat(r.raw_payload)).length,
    includedVat: filtered.filter((r) => r.approval_status === "approved").reduce((sum, r) => sum + displayNetRevenue(r).includedVat, 0),
    review: filtered.filter((r) => r.review_status === "needs_manual_review" || r.audit_status === "needs_review").length,
  }), [filtered]);
  const ledgerRowsTotalPages = Math.max(1, Math.ceil(filtered.length / REVENUE_ROWS_PAGE_SIZE));
  const ledgerRowsPageSafe = Math.min(ledgerRowsPage, ledgerRowsTotalPages);
  const sortedLedgerRows = useMemo(() => {
    if (ledgerSort === "date") return filtered;
    const nameOf = (r: RevenueLine) => String(asRecord(r.raw_payload).parent_customer_name || r.customer_name || "");
    const rows = [...filtered];
    if (ledgerSort === "revenue") rows.sort((a, b) => displayNetRevenue(b).net - displayNetRevenue(a).net);
    else rows.sort((a, b) => nameOf(a).localeCompare(nameOf(b), "vi") || displayNetRevenue(b).net - displayNetRevenue(a).net);
    return rows;
  }, [filtered, ledgerSort]);
  const exportExcel = () => {
                const fileName = downloadRevenueLedgerWorkbook({
                  rows: sortedLedgerRows,
                  filters: {
                    period,
                    dateFrom: dateFrom || undefined,
                    dateTo: dateTo || undefined,
                    revenueDate: revenueDate || undefined,
                    channel: channel || undefined,
                    customerLabel: customerKey && sortedLedgerRows[0]
                      ? String(asRecord(sortedLedgerRows[0].raw_payload).parent_customer_name || sortedLedgerRows[0].customer_name || "")
                      : undefined,
                    review: review || undefined,
                    scope: scope || undefined,
                    sourceDocumentId: sourceDocumentId || undefined,
                    q,
                    sort: ledgerSort,
                  },
                });
                toast({ title: "Đã xuất Excel", description: `${fileName} · ${sortedLedgerRows.length} dòng` });
  };
  const paginatedLedgerRows = sortedLedgerRows.slice(
    (ledgerRowsPageSafe - 1) * REVENUE_ROWS_PAGE_SIZE,
    ledgerRowsPageSafe * REVENUE_ROWS_PAGE_SIZE
  );

  useEffect(() => {
    setLedgerRowsPage(1);
  }, [period, channel, customerKey, review, scope, focus, sourceDocumentId, revenueDate, dateFrom, dateTo, q]);

  useEffect(() => {
    if (ledgerRowsPage > ledgerRowsTotalPages) setLedgerRowsPage(ledgerRowsTotalPages);
  }, [ledgerRowsPage, ledgerRowsTotalPages]);

  const manualNumbers = useMemo(() => {
    const quantity = (() => { try { return toNumber(manualForm.quantity); } catch { return NaN; } })();
    const unitPrice = (() => { try { return toNumber(manualForm.unit_price); } catch { return NaN; } })();
    const grossRevenue = (() => { try { return toNumber(manualForm.gross_revenue); } catch { return NaN; } })();
    return { quantity, unitPrice, grossRevenue };
  }, [manualForm.gross_revenue, manualForm.quantity, manualForm.unit_price]);

  const duplicateWarnings = useMemo(() => {
    const customer = manualForm.customer_name.trim().toLowerCase();
    const product = manualForm.product_name.trim().toLowerCase();
    if (!manualForm.revenue_date || !manualForm.channel || !customer) return [] as RevenueLine[];
    return lines.filter((line) => {
      const sameDate = line.revenue_date === manualForm.revenue_date;
      const sameChannel = line.channel === manualForm.channel;
      const sameCustomer = line.customer_name.trim().toLowerCase() === customer;
      const sameProduct = !product || String(line.product_name || "").trim().toLowerCase() === product;
      const sameAmount = Number.isFinite(manualNumbers.grossRevenue) && Number(line.gross_revenue || 0) === manualNumbers.grossRevenue;
      return sameDate && sameChannel && sameCustomer && sameProduct && sameAmount;
    }).slice(0, 3);
  }, [lines, manualForm.channel, manualForm.customer_name, manualForm.product_name, manualForm.revenue_date, manualNumbers.grossRevenue]);

  const updateParam = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    setParams(next);
  };

  const updateMonthFilter = (value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set("period", value); else next.delete("period");
    const activeDate = next.get("revenue_date") || "";
    if (activeDate && value && !activeDate.startsWith(`${value}-`)) next.delete("revenue_date");
    const activeDateFrom = next.get("date_from") || "";
    const activeDateTo = next.get("date_to") || "";
    if (activeDateFrom && value && !activeDateFrom.startsWith(`${value}-`)) next.delete("date_from");
    if (activeDateTo && value && !activeDateTo.startsWith(`${value}-`)) next.delete("date_to");
    setParams(next);
  };

  const updateDateRangeFilter = (key: "date_from" | "date_to", value: string) => {
    const next = new URLSearchParams(params);
    next.delete("revenue_date");
    if (value) next.set(key, value); else next.delete(key);
    // Lines are also filtered by period, so a date in another month must move
    // the Tháng filter with it; otherwise Tháng 10 + 01/09–30/09 shows 0 rows.
    const month = value.slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(month) && next.get("period") !== month) {
      next.set("period", month);
      const otherKey = key === "date_from" ? "date_to" : "date_from";
      const other = next.get(otherKey) || "";
      if (other && !other.startsWith(`${month}-`)) next.delete(otherKey);
    }
    setParams(next);
  };

  // A link or bookmark can still carry a date range outside the period; align
  // the period to the range start so the filters never contradict each other.
  useEffect(() => {
    const month = (dateFrom || dateTo || revenueDate).slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month) || month === period) return;
    const next = new URLSearchParams(params);
    next.set("period", month);
    setParams(next, { replace: true });
  }, [dateFrom, dateTo, revenueDate, period, params, setParams]);

  // Quick ranges in Vietnam time: one day sets both bounds; "Tháng này" drops them.
  const vnToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date());
  const vnYesterday = new Date(Date.parse(`${vnToday}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const activeQuickRange = (() => {
    const from = dateFrom || revenueDate;
    const to = dateTo || revenueDate;
    if (from && from === to && from === vnToday) return "today";
    if (from && from === to && from === vnYesterday) return "yesterday";
    if (!from && !to && period === vnToday.slice(0, 7)) return "month";
    return "";
  })();
  const applyQuickRange = (key: "today" | "yesterday" | "month") => {
    const next = new URLSearchParams(params);
    next.delete("revenue_date");
    if (key === "month") {
      next.set("period", vnToday.slice(0, 7));
      next.delete("date_from");
      next.delete("date_to");
    } else {
      const day = key === "today" ? vnToday : vnYesterday;
      next.set("period", day.slice(0, 7));
      next.set("date_from", day);
      next.set("date_to", day);
    }
    setParams(next);
  };

  const clearLedgerFilters = () => {
    const next = new URLSearchParams(params);
    next.delete("channel");
    next.delete("revenue_date");
    next.delete("date_from");
    next.delete("date_to");
    next.delete("review");
    setParams(next);
    setQ("");
  };

  const sourceLinesDescription = isQuantityFocus
    ? "Search product/customer/source. Ưu tiên xem chi tiết Qty, product và source lines."
    : isCustomersFocus
      ? "Search customer/NPP/source. Đang xem ledger theo customer/NPP để lọc nhóm khách trong bảng."
      : "Search invoice/customer/product/review flag. Staff sửa dòng sai tại đây; mỗi lần lưu sẽ ghi audit log.";
  const searchPlaceholder = isQuantityFocus
    ? "Tìm sản phẩm, khách, nguồn…"
    : isCustomersFocus
      ? "Tìm khách, NPP, nguồn…"
      : "Tìm số PO, khách, sản phẩm…";

  const openEdit = (row: RevenueLine) => {
    setEditingLine(row);
    setVatEdit({ mode: "keep", input: "" });
    setEditForm(buildEditForm(row));
  };

  const closeEdit = () => {
    if (saving) return;
    setEditingLine(null);
    setEditForm(null);
  };

  const openManualAdd = () => {
    setManualForm(buildManualRevenueForm(period, channel, revenueDate));
    setManualDialogOpen(true);
  };

  const exportDailyRevenueSheet = async () => {
    if (!revenueDate) {
      toast({ title: "Chọn một ngày doanh thu trước khi export", variant: "destructive" });
      return;
    }
    if (!canAccessModule("finance_revenue")) {
      toast({ title: "Không có quyền export doanh thu", description: "Tài khoản cần quyền xem hoặc sửa finance_revenue.", variant: "destructive" });
      return;
    }

    setSheetExportResult(null);
    setSheetExportMessage("Đang tạo thư mục ngày và Google Sheet trên Drive...");
    setExportingSheet(true);
    toast({ title: "Đang export Google Sheet", description: "App đang tạo thư mục dd/mm/yyyy và file Sheet trên Drive." });

    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 90000);
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) throw sessionError;
      const accessToken = sessionData.session?.access_token;
      if (!accessToken) throw new Error("Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại rồi export.");

      const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
      const anonKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
      const response = await fetch(`${supabaseUrl}/functions/v1/export-daily-revenue-sheet`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          apikey: anonKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ revenueDate }),
      });
      const raw = await response.text();
      let result: DailyRevenueSheetExportResponse = {};
      try {
        result = raw ? JSON.parse(raw) : {};
      } catch {
        throw new Error(raw || "Function trả về response không đọc được.");
      }
      if (!response.ok || !result.success || !result.webViewLink) {
        throw new Error(result.error || `Export failed HTTP ${response.status}`);
      }
      setSheetExportResult(result);
      setSheetExportMessage(`Đã tạo ${result.fileName || "Google Sheet"} trong thư mục ${result.folderName || revenueDate}.`);
      toast({
        title: "Đã export Google Sheet doanh thu ngày",
        description: `${result.folderName || revenueDate} · ${result.rowCount || 0} dòng · ${vnd(Number(result.grossRevenue || 0))}`,
      });
      window.open(result.webViewLink, "_blank", "noopener,noreferrer");
    } catch (err) {
      const message = err instanceof DOMException && err.name === "AbortError"
        ? "Export quá 90 giây chưa phản hồi. Kiểm tra quyền Drive/Google token rồi thử lại."
        : err instanceof Error ? err.message : String(err);
      setSheetExportMessage(`Export Google Sheet thất bại: ${message}`);
      toast({ title: "Export Google Sheet thất bại", description: message, variant: "destructive" });
    } finally {
      window.clearTimeout(timeout);
      setExportingSheet(false);
    }
  };

  const closeManualAdd = () => {
    if (saving) return;
    setManualDialogOpen(false);
  };

  const updateManualField = (key: keyof ManualRevenueForm, value: string) => {
    setManualForm((current) => {
      const next = { ...current, [key]: value };
      if (key === "channel") next.customer_name = "";
      if (key === "quantity" || key === "unit_price") {
        try {
          const quantity = key === "quantity" ? toNumber(value) : toNumber(next.quantity);
          const unitPrice = key === "unit_price" ? toNumber(value) : toNumber(next.unit_price);
          if (Number.isFinite(quantity) && Number.isFinite(unitPrice) && quantity > 0 && unitPrice >= 0) {
            next.gross_revenue = String(quantity * unitPrice);
          }
        } catch {
          // Keep user-entered gross revenue while number is incomplete.
        }
      }
      return next;
    });
  };

  const saveManualAdd = async () => {
    if (!canEdit) {
      toast({ title: "Không có quyền thêm doanh thu", variant: "destructive" });
      return;
    }
    const customerName = manualForm.customer_name.trim();
    if (!manualForm.revenue_date || !manualForm.channel || !customerName) {
      toast({ title: "Thiếu ngày, kênh hoặc khách hàng", variant: "destructive" });
      return;
    }
    if (!manualChannelOptions.includes(manualForm.channel)) {
      toast({ title: "Vui lòng chọn kênh từ danh sách", variant: "destructive" });
      return;
    }
    const selectedCustomer = filteredCustomerOptions.find((customer) => customer.customer_name === customerName);
    if (!selectedCustomer) {
      toast({ title: "Vui lòng chọn khách hàng/đại lý đúng kênh từ CRM", variant: "destructive" });
      return;
    }

    setSaving(true);
    try {
      const quantity = toNumber(manualForm.quantity);
      const unitPrice = toNumber(manualForm.unit_price);
      const grossRevenue = toNumber(manualForm.gross_revenue);
      if (quantity <= 0 || unitPrice < 0 || grossRevenue <= 0) throw new Error("Số lượng/doanh thu phải lớn hơn 0");
      const productName = manualForm.product_name.trim();
      const itemNote = manualForm.item_note.trim();
      const autoNote = [
        "Bổ sung doanh thu thủ công từ vận hành.",
        `Khách: ${customerName}.`,
        productName ? `Sản phẩm: ${productName}.` : null,
        `SL ${quantity}, đơn giá ${unitPrice}, doanh thu ${grossRevenue}.`,
        itemNote ? `Ghi chú: ${itemNote}.` : null,
      ].filter(Boolean).join(" ");
      const payload: ManualRevenuePayload = {
        period: manualForm.revenue_date.slice(0, 7),
        revenue_date: manualForm.revenue_date,
        channel: manualForm.channel,
        customer_id: selectedCustomer.id,
        parent_customer_id: selectedCustomer.supplied_by_npp_customer_id,
        customer_name: customerName,
        product_name: productName || null,
        item_note: itemNote || null,
        quantity,
        unit_price: unitPrice,
        gross_revenue: grossRevenue,
        manual_entry_type: "missing_po_email",
        reason_code: "staff_forgot_po_email",
        evidence_note: autoNote,
        evidence_url: null,
      };
      const { error: addError } = await db.rpc("add_manual_revenue_ledger_line", {
        _payload: payload,
        _note: autoNote,
      });
      if (addError) throw addError;
      toast({ title: "Đã thêm dòng doanh thu thủ công và ghi audit log." });
      setManualDialogOpen(false);
      setManualForm(buildManualRevenueForm(period, channel, revenueDate));
      await refetch();
      await queryClient.invalidateQueries({ queryKey: ["revenue-source-detail"] });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Không thêm được dòng doanh thu";
      toast({ title: "Không thêm được dòng doanh thu", description: message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const updateEditField = (key: keyof RevenueEditForm, value: string) => {
    setEditForm((current) => current ? { ...current, [key]: value } : current);
  };

  const saveEdit = async () => {
    if (!editingLine || !editForm) return;
    if (!canEdit) {
      toast({ title: "Không có quyền sửa doanh thu", variant: "destructive" });
      return;
    }

    const customerName = editForm.customer_name.trim();
    const revenueDate = editForm.revenue_date.trim();
    if (!customerName || !revenueDate) {
      toast({ title: "Thiếu ngày doanh thu hoặc tên khách", variant: "destructive" });
      return;
    }

    const vatPatch = lineVatPatch(vatEdit);
    if (!vatPatch) {
      toast({ title: "VAT phải là số từ 0 đến 100", variant: "destructive" });
      return;
    }

    setSaving(true);
    try {
      const quantity = toNumber(editForm.quantity);
      const unitPrice = toNumber(editForm.unit_price);
      const grossRevenue = toNumber(editForm.gross_revenue);
      const note = editForm.audit_note.trim();
      const { data: authData } = await supabase.auth.getUser();
      const actorId = authData?.user?.id || null;
      const previousRaw = asRecord(editingLine.raw_payload);
      const auditDecision = {
        action: "edit",
        note: note || null,
        edited_at: new Date().toISOString(),
        edited_by: actorId,
        before: ledgerSnapshot(editingLine),
      };
      const payload: RevenueUpdatePayload = {
        revenue_date: revenueDate,
        invoice_no: editForm.invoice_no.trim() || null,
        customer_name: customerName,
        product_name: editForm.product_name.trim() || null,
        item_note: editForm.item_note.trim() || null,
        quantity,
        unit_price: unitPrice,
        gross_revenue: grossRevenue,
        ...vatPatch,
        approval_status: editingLine.approval_status,
        audit_status: "adjusted",
        confidence_status: "manual_review",
        review_status: "resolved",
        reconciliation_status: "manual_override",
        raw_payload: {
          ...previousRaw,
          audit_decision: auditDecision,
          audit_decisions: [...(Array.isArray(previousRaw.audit_decisions) ? previousRaw.audit_decisions : []), auditDecision],
        },
      };

      const { error: saveError } = await db.rpc("edit_revenue_ledger_line", {
        _ledger_line_id: editingLine.id,
        _patch: payload,
        _note: note || null,
      });
      if (saveError) throw saveError;

      toast({ title: "Đã lưu chỉnh sửa và ghi log" });
      setEditingLine(null);
      setEditForm(null);
      await refetch();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Không lưu được chỉnh sửa";
      toast({ title: "Không lưu được chỉnh sửa", description: message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between" data-revenue-source-header>
        <div className="min-w-0 space-y-3">
          <Button variant="ghost" size="sm" className="-ml-3 h-8 text-muted-foreground hover:text-foreground" onClick={() => navigate(dashboardUrl)}>
            <ArrowLeft className="mr-1.5 h-4 w-4" />Quay lại dashboard
          </Button>
          <div className="space-y-1.5">
            <h1 className="text-balance text-2xl font-display font-bold tracking-[-0.02em] sm:text-3xl">{isVi ? "Chi tiết nguồn doanh thu" : "Revenue source detail"}</h1>
            <p className="max-w-[68ch] text-sm leading-relaxed text-muted-foreground">
              {isVi
                ? "Đối chiếu từng dòng doanh thu với nguồn gốc: PO, email, file đối soát. Số trên dashboard lấy từ các dòng đã kiểm soát."
                : "Trace each ledger line back to source evidence, PO, and email. Parsed PO rows are operational evidence; dashboard numbers come from the controlled ledger."}
              {isControlledLedgerScope ? " Đây là số vận hành đã kiểm soát, chưa phải số chốt kiểm toán." : ""}
              {isCustomersFocus ? " Đang xem toàn bộ kỳ; dùng ô tìm kiếm để lọc khách hoặc NPP." : ""}
            </p>
          </div>
          {(focusLabel || reviewLabel || customerKey || sourceDocumentId) ? (
            <div className="flex flex-wrap gap-1.5">
              {focusLabel ? <Badge variant="outline" className="font-normal">{focusLabel}</Badge> : null}
              {reviewLabel ? <Badge variant="outline" className="font-normal">{reviewLabel}</Badge> : null}
              {customerKey ? <Badge variant="outline" className="font-normal" data-revenue-customer-filter>Khách: {customerKey}</Badge> : null}
              {sourceDocumentId ? <Badge variant="outline" className="gap-1 font-normal"><Database className="h-3 w-3" />Nguồn tự động theo ngày</Badge> : null}
            </div>
          ) : null}
          {customerKey && !isLoading && filtered.length === 0 ? (
            <p className="max-w-xl text-sm text-muted-foreground" data-revenue-customer-empty>
              Khách này chưa có dòng doanh thu đã duyệt trong kỳ {period} (có thể chỉ có doanh thu ở kỳ trước).
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {revenueDate ? (
            <Button
              variant="outline"
              onClick={exportDailyRevenueSheet}
              disabled={exportingSheet}
              title="Export doanh thu ngày ra Google Sheet trong Drive theo thư mục dd/mm/yyyy"
            >
              {exportingSheet ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <FileSpreadsheet className="mr-2 h-4 w-4" />}
              Export Google Sheet
            </Button>
          ) : null}
          <Button onClick={openManualAdd} disabled={!canEdit} title={canEdit ? "Thêm dòng doanh thu thiếu PO/email" : "Cần quyền finance_revenue để thêm dòng doanh thu"}>
            <Plus className="mr-2 h-4 w-4" />Thêm dòng doanh thu
          </Button>
        </div>
      </header>

      {sheetExportMessage ? (
        <Card className={sheetExportResult?.webViewLink ? "border-emerald-400/30 bg-emerald-950/30" : sheetExportMessage.startsWith("Export Google Sheet thất bại") ? "border-destructive/40 bg-destructive/5" : "border-amber-400/30 bg-amber-950/25"}>
          <CardContent className="flex flex-col gap-2 p-4 text-sm md:flex-row md:items-center md:justify-between">
            <div className="flex items-start gap-2">
              {exportingSheet ? <Loader2 className="mt-0.5 h-4 w-4 animate-spin" /> : <FileSpreadsheet className="mt-0.5 h-4 w-4" />}
              <div>
                <div className="font-medium">Trạng thái export Google Sheet</div>
                <div className="text-muted-foreground">{sheetExportMessage}</div>
              </div>
            </div>
            {sheetExportResult?.webViewLink ? (
              <Button variant="outline" size="sm" onClick={() => window.open(sheetExportResult.webViewLink, "_blank", "noopener,noreferrer")}>
                Mở Google Sheet
              </Button>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      <section
        aria-label="Tóm tắt doanh thu"
        className="grid grid-cols-2 overflow-hidden rounded-2xl border bg-card lg:grid-cols-[1.4fr_1.2fr_1fr_1fr_1fr]"
        data-revenue-summary
      >
        <div className="col-span-2 border-b p-4 sm:p-5 lg:col-span-1 lg:border-b-0 lg:border-r">
          <div className="text-sm text-muted-foreground">Doanh thu (chưa thuế)</div>
          <div className="mt-1 break-words text-[1.75rem] font-bold leading-tight tracking-[-0.02em] tabular-nums">{vnd(stats.revenue)}</div>
          {stats.vatIncludedRows ? <div className="mt-1 text-xs text-muted-foreground">Đã tách VAT khỏi {stats.vatIncludedRows} dòng giá đã gồm VAT</div> : null}
        </div>
        <div className="col-span-2 border-b p-4 sm:p-5 lg:col-span-1 lg:border-b-0 lg:border-r" data-receivable-total>
          <div className="text-sm text-muted-foreground">Công nợ phải thu (gồm thuế)</div>
          <div className="mt-1 break-words text-xl font-semibold leading-tight tabular-nums">{vnd(stats.receivable.receivable)}</div>
          <div className="mt-1 text-xs text-muted-foreground">Chỉ dòng đã duyệt · VAT cộng thêm {vnd(stats.receivable.vatAmount)}</div>
        </div>
        <div className="border-r p-4 sm:p-5">
          <div className="text-sm text-muted-foreground">VAT</div>
          <div className="mt-1 text-xl font-semibold leading-tight tabular-nums">{vnd(stats.receivable.vatAmount + stats.includedVat)}</div>
          <div className="mt-1 text-xs text-muted-foreground">Gồm cả VAT trong giá</div>
        </div>
        <div className="p-4 sm:p-5 lg:border-r">
          <div className="text-sm text-muted-foreground">{isQuantityFocus ? "Số lượng từ ledger" : "Số lượng"}</div>
          <div className="mt-1 text-xl font-semibold leading-tight tabular-nums">{numberFmt(stats.qty)}</div>
          <div className="mt-1 text-xs text-muted-foreground">{numberFmt(stats.rows)} dòng</div>
        </div>
        <button
          type="button"
          onClick={() => updateParam("review", review ? "" : "review_queue")}
          aria-pressed={Boolean(review)}
          className={cn(
            "col-span-2 flex flex-col items-start justify-start border-t p-4 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:p-5 lg:col-span-1 lg:border-t-0",
            stats.review > 0 && "bg-amber-50 hover:bg-amber-100/70",
            review && "bg-muted",
          )}
          title={review ? "Bỏ lọc dòng cần soát" : "Chỉ xem dòng cần soát"}
          data-revenue-review-toggle
        >
          <div className={cn("text-sm", stats.review > 0 ? "text-amber-800" : "text-muted-foreground")}>Cần soát</div>
          <div className={cn("mt-1 text-xl font-semibold leading-tight tabular-nums", stats.review > 0 && "text-amber-900")}>{numberFmt(stats.review)}</div>
          <div className={cn("mt-1 text-xs", stats.review > 0 ? "text-amber-800" : "text-muted-foreground")}>{review ? "Đang lọc · bấm để bỏ lọc" : stats.review > 0 ? "Bấm để xem các dòng này" : "Không có dòng cần soát"}</div>
        </button>
      </section>
      {error ? <Card className="border-destructive/40 bg-destructive/5"><CardContent className="p-4 text-sm text-destructive">Không đọc được revenue ledger.</CardContent></Card> : null}

      {channel && !isLoading && filtered.length > 0 ? (
        <section className="grid gap-4 lg:grid-cols-2" aria-label={`Tổng hợp kênh ${channel}`} data-revenue-channel-breakdown>
          <div className="rounded-2xl border bg-card">
            <div className="flex items-baseline justify-between gap-3 border-b px-4 py-3 sm:px-5">
              <h2 className="text-base font-semibold">Theo ngày · {channel}</h2>
              <span className="text-xs text-muted-foreground">{breakdown.dayRows.length} ngày</span>
            </div>
            <ul className="max-h-[420px] divide-y overflow-auto">
              {breakdown.dayRows.map((d) => (
                <li key={d.date}>
                  <button
                    type="button"
                    onClick={() => {
                      const next = new URLSearchParams(params);
                      next.delete("revenue_date");
                      next.set("date_from", d.date);
                      next.set("date_to", d.date);
                      setParams(next);
                    }}
                    className={cn("grid w-full grid-cols-[64px_1fr_auto] items-center gap-3 px-4 py-2.5 text-left text-sm transition-colors hover:bg-muted/50 sm:px-5", dateFrom === d.date && dateTo === d.date && "bg-muted")}
                    title="Chỉ xem ngày này"
                  >
                    <span className="font-medium tabular-nums">{shortDate(d.date)}</span>
                    <span className="min-w-0">
                      <span className="block h-1.5 rounded-full bg-muted"><span className="block h-1.5 rounded-full bg-primary/70" style={{ width: `${Math.max(2, (d.revenue / breakdown.maxDay) * 100)}%` }} /></span>
                      <span className="mt-1 block text-xs text-muted-foreground tabular-nums">SL {numberFmt(d.qty)} · {d.rows} dòng</span>
                    </span>
                    <span className="text-right font-semibold tabular-nums">{vnd(d.revenue)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
          <div className="rounded-2xl border bg-card">
            <div className="flex items-baseline justify-between gap-3 border-b px-4 py-3 sm:px-5">
              <div className="flex gap-1 rounded-full bg-muted p-0.5" role="tablist" aria-label="Nhóm theo">
                {([["customer", "Theo khách"], ["product", "Theo sản phẩm"]] as const).map(([key, label]) => (
                  <button key={key} type="button" role="tab" aria-selected={breakdownBy === key} onClick={() => setBreakdownBy(key)}
                    className={cn("whitespace-nowrap rounded-full px-3 py-1 text-sm font-medium", breakdownBy === key ? "bg-card shadow-sm" : "text-muted-foreground")}
                    data-revenue-breakdown-tab={key}>
                    {label}
                  </button>
                ))}
              </div>
              <span className="hidden text-xs text-muted-foreground sm:inline">{dateFrom && dateFrom === dateTo ? `Ngày ${shortDate(dateFrom)}` : "Cả khoảng đang lọc"}</span>
            </div>
            <ul className="max-h-[420px] divide-y overflow-auto">
              {(breakdownBy === "customer" ? breakdown.customerRows : breakdown.productRows).map((p) => (
                <li key={p.name} className="grid grid-cols-[1fr_auto] items-center gap-3 px-4 py-2.5 text-sm sm:px-5">
                  <span className="min-w-0">
                    <span className="block truncate font-medium" title={p.name}>{p.name}</span>
                    <span className="mt-1 block h-1.5 rounded-full bg-muted"><span className="block h-1.5 rounded-full bg-emerald-500/70" style={{ width: `${Math.max(2, (p.revenue / (breakdownBy === "customer" ? breakdown.maxCustomer : breakdown.maxProduct)) * 100)}%` }} /></span>
                  </span>
                  <span className="text-right tabular-nums">
                    <span className="block font-semibold">{vnd(p.revenue)}</span>
                    <span className="block text-xs text-muted-foreground">SL {numberFmt(p.qty)}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : null}

      <section className="rounded-2xl border bg-card" aria-labelledby="ledger-lines-title" data-revenue-ledger>
        <div className="space-y-4 border-b p-4 sm:p-5">
          <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
            <h2 id="ledger-lines-title" className="text-lg font-semibold">Các dòng doanh thu</h2>
            <p className="text-sm text-muted-foreground" data-revenue-result-count>
              {isLoading ? "Đang tải…" : `${numberFmt(filtered.length)} dòng${q.trim() ? " khớp tìm kiếm" : ""}`}
            </p>
          </div>
          <p className="sr-only">{sourceLinesDescription}</p>
          <div className="-mx-1 flex items-center gap-1.5 overflow-x-auto px-1" role="group" aria-label="Chọn nhanh khoảng ngày">
            {([
              ["today", "Hôm nay"],
              ["yesterday", "Hôm qua"],
              ["month", "Tháng này"],
            ] as const).map(([key, label]) => (
              <Button
                key={key}
                type="button"
                size="sm"
                variant={activeQuickRange === key ? "default" : "outline"}
                className="h-8 shrink-0 rounded-full px-3.5 text-xs"
                onClick={() => applyQuickRange(key)}
                aria-pressed={activeQuickRange === key}
              >
                {label}
              </Button>
            ))}
            <Button type="button" size="sm" variant="ghost" className="h-8 shrink-0 px-3 text-xs text-muted-foreground" onClick={clearLedgerFilters}>Xóa lọc</Button>
          </div>
          <div className="flex gap-2">
            <div className="relative min-w-0 flex-1">
              <Label htmlFor="ledger-search-filter" className="sr-only">Tìm kiếm</Label>
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input id="ledger-search-filter" value={q} onChange={(e) => setQ(e.target.value)} placeholder={searchPlaceholder} className="pl-9" />
            </div>
            <Label htmlFor="ledger-sort" className="sr-only">Sắp xếp</Label>
            <select
              id="ledger-sort"
              value={ledgerSort}
              onChange={(e) => { setLedgerSort(e.target.value as "date" | "revenue" | "name"); setLedgerRowsPage(1); }}
              className="h-10 w-[84px] shrink-0 rounded-md border border-input bg-background px-1.5 text-sm min-[375px]:w-[104px] min-[375px]:px-2 sm:w-[170px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title="Sắp xếp các dòng"
              data-revenue-sort
            >
              <option value="date">Ngày</option>
              <option value="revenue">Doanh số ↓</option>
              <option value="name">Tên A→Z</option>
            </select>
            <Button
              type="button"
              variant="outline"
              className="h-10 shrink-0 px-2.5 min-[375px]:px-3 md:hidden"
              onClick={() => setFiltersOpen((v) => !v)}
              aria-expanded={filtersOpen}
              aria-controls="ledger-filter-grid"
              data-revenue-filter-toggle
            >
              <SlidersHorizontal className="h-4 w-4" /><span className="sr-only">Bộ lọc</span>
              <ChevronDown className={cn("ml-0.5 h-3.5 w-3.5 transition-transform", filtersOpen && "rotate-180")} />
            </Button>
            <Button
              type="button"
              variant="outline"
              className="hidden h-10 shrink-0 px-3 md:inline-flex"
              disabled={sortedLedgerRows.length === 0}
              title="Xuất Excel theo bộ lọc hiện tại"
              data-revenue-export
              onClick={exportExcel}
            >
              <Download className="h-4 w-4" /><span className="ml-1.5">Excel</span>
            </Button>
          </div>
          <div className="flex items-center justify-between gap-2 md:hidden">
            {!filtersOpen ? (
              <p className="min-w-0 truncate text-xs text-muted-foreground">
                Tháng {period.slice(5, 7)}/{period.slice(0, 4)}
                {dateFromInput || dateToInput ? ` · ${dateFromInput ? shortDate(dateFromInput) : "…"} → ${dateToInput ? shortDate(dateToInput) : "…"}` : ""}
                {` · ${channel || "Tất cả kênh"}`}
              </p>
            ) : <span />}
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium text-foreground disabled:opacity-50"
              disabled={sortedLedgerRows.length === 0}
              onClick={exportExcel}
              data-revenue-export-mobile
            >
              <Download className="h-3.5 w-3.5" />Xuất Excel
            </button>
          </div>
          <div id="ledger-filter-grid" className={cn("grid-cols-2 gap-3 md:grid md:grid-cols-4", filtersOpen ? "grid" : "hidden")}>
            <div className="space-y-1">
              <Label htmlFor="ledger-period-filter" className="text-xs text-muted-foreground">Tháng</Label>
              <Input
                id="ledger-period-filter"
                type="month"
                value={period}
                onChange={(e) => updateMonthFilter(e.target.value)}
                title="Lọc ledger theo tháng/kỳ doanh thu"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ledger-date-from-filter" className="text-xs text-muted-foreground">Từ ngày</Label>
              <Input
                id="ledger-date-from-filter"
                type="date"
                value={dateFromInput}
                onChange={(e) => updateDateRangeFilter("date_from", e.target.value)}
                title="Lọc ledger từ ngày doanh thu"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ledger-date-to-filter" className="text-xs text-muted-foreground">Đến ngày</Label>
              <Input
                id="ledger-date-to-filter"
                type="date"
                value={dateToInput}
                onChange={(e) => updateDateRangeFilter("date_to", e.target.value)}
                title="Lọc ledger đến ngày doanh thu"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ledger-channel-filter" className="text-xs text-muted-foreground">Kênh bán hàng</Label>
              <select
                id="ledger-channel-filter"
                value={channel}
                onChange={(e) => updateParam("channel", e.target.value)}
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                title="Lọc ledger theo kênh bán hàng"
              >
                <option value="">Tất cả kênh</option>
                {Array.from(new Set([channel, ...channelOptions].filter(Boolean))).map((option) => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>
            </div>
          </div>
        </div>
        {isLoading ? (
          <div className="p-4 sm:p-5"><LoadingState flat rows={5} label="Đang tải…" /></div>
        ) : filtered.length === 0 ? (
          <div className="px-4 py-12 text-center sm:px-5" data-revenue-empty>
            <p className="font-medium">Không có dòng doanh thu nào khớp bộ lọc</p>
            <p className="mt-1 text-sm text-muted-foreground">Thử chọn tháng khác, bỏ lọc kênh hoặc xoá ô tìm kiếm.</p>
            <Button variant="outline" size="sm" className="mt-4" onClick={clearLedgerFilters}>Xóa lọc</Button>
          </div>
        ) : (
          <>
            <div className="hidden max-h-[70vh] overflow-auto md:block" data-revenue-table-scroll>
              <Table className="[&_td]:align-top">
                <TableHeader className="sticky top-0 z-10 bg-card shadow-[0_1px_0_hsl(var(--border))]">
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="h-10 w-[92px] pl-5 text-xs">Ngày</TableHead>
                    <TableHead className="h-10 text-xs">Khách / Nguồn</TableHead>
                    <TableHead className="h-10 text-xs">Sản phẩm</TableHead>
                    <TableHead className="h-10 text-right text-xs">SL</TableHead>
                    <TableHead className="h-10 text-right text-xs">Doanh thu (chưa thuế)</TableHead>
                    <TableHead className="h-10 text-right text-xs">Công nợ phải thu (gồm thuế)</TableHead>
                    <TableHead className="h-10 text-xs">Trạng thái</TableHead>
                    <TableHead className="h-10 w-12 pr-5"><span className="sr-only">Thao tác</span></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {paginatedLedgerRows.map((row) => {
                    const raw = asRecord(row.raw_payload);
                    const amounts = revenueLineVat(row);
                    const vatIncluded = amountIncludesVat(row.raw_payload);
                    const net = displayNetRevenue(row);
                    const customer = String(raw.parent_customer_name || row.customer_name);
                    return (
                      <TableRow key={row.id} className="group">
                        <TableCell className="whitespace-nowrap py-3 pl-5 tabular-nums">
                          {shortDate(row.revenue_date)}
                          <div className="text-xs text-muted-foreground">#{row.source_row_number}</div>
                        </TableCell>
                        <TableCell className="min-w-[220px] py-3">
                          <div className="font-medium">{customer}</div>
                          {row.customer_name !== customer ? <div className="text-xs text-muted-foreground">{row.customer_name}</div> : null}
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                            <span>{sourceLabel(row.source_tab || row.source_type)}</span>
                            {row.invoice_no ? <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground/80">{row.invoice_no}</span> : null}
                          </div>
                        </TableCell>
                        <TableCell className="min-w-[200px] py-3">
                          {row.product_name || "—"}
                          {row.item_note || row.branch ? <div className="text-xs text-muted-foreground">{row.item_note || row.branch}</div> : null}
                        </TableCell>
                        <TableCell className="py-3 text-right tabular-nums">{numberFmt(Number(row.quantity || 0))}</TableCell>
                        <TableCell className="whitespace-nowrap py-3 text-right font-semibold tabular-nums">
                          {vnd(net.net)}
                          {vatIncluded ? <div className="text-xs font-normal text-muted-foreground">đã tách VAT {numberFmt(net.includedRate ?? 0)}%</div> : null}
                        </TableCell>
                        <TableCell className="whitespace-nowrap py-3 text-right tabular-nums">
                          {row.approval_status === "approved" ? (
                            <>
                              <span className="font-semibold">{vnd(amounts.totalWithVat)}</span>
                              <div className="text-xs text-muted-foreground">{vatIncluded ? `gồm VAT ${numberFmt(net.includedRate ?? 0)}%: ${vnd(net.includedVat)}` : amounts.vatRate === null ? "chưa cài VAT" : `VAT ${numberFmt(amounts.vatRate)}%: ${vnd(amounts.vatAmount)}`}</div>
                            </>
                          ) : <span className="text-muted-foreground">—<div className="text-xs">chưa duyệt</div></span>}
                        </TableCell>
                        <TableCell className="py-3">{statusBadge(ledgerDisplayStatus(row))}</TableCell>
                        <TableCell className="py-2 pr-5 text-right">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-muted-foreground hover:text-foreground"
                            disabled={!canEdit}
                            aria-label="Sửa"
                            title={canEdit ? "Sửa dòng và ghi audit log" : "Cần quyền finance_revenue để sửa dòng doanh thu"}
                            onClick={() => openEdit(row)}
                          >
                            <PencilLine className="h-4 w-4" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
            <ul className="divide-y md:hidden" data-revenue-mobile-list>
              {paginatedLedgerRows.map((row) => {
                const raw = asRecord(row.raw_payload);
                const amounts = revenueLineVat(row);
                const vatIncluded = amountIncludesVat(row.raw_payload);
                const net = displayNetRevenue(row);
                return (
                  <li key={row.id} className="space-y-2 px-4 py-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="font-semibold leading-snug">{String(raw.parent_customer_name || row.customer_name)}</div>
                        <div className="mt-0.5 text-xs text-muted-foreground">
                          {row.product_name || "—"} · {shortDate(row.revenue_date)} · SL {numberFmt(Number(row.quantity || 0))}
                        </div>
                      </div>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="-mr-2 h-9 w-9 shrink-0 text-muted-foreground"
                        disabled={!canEdit}
                        aria-label="Sửa"
                        onClick={() => openEdit(row)}
                      >
                        <PencilLine className="h-4 w-4" />
                      </Button>
                    </div>
                    <div className="grid grid-cols-2 gap-3 text-sm">
                      <div>
                        <div className="text-xs text-muted-foreground">Chưa thuế</div>
                        <div className="font-semibold tabular-nums">{vnd(net.net)}</div>
                      </div>
                      <div className="text-right">
                        <div className="text-xs text-muted-foreground">Công nợ gồm thuế</div>
                        <div className="font-semibold tabular-nums">{row.approval_status === "approved" ? vnd(amounts.totalWithVat) : "—"}</div>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      {statusBadge(ledgerDisplayStatus(row))}
                      {row.invoice_no ? <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground/80">{row.invoice_no}</span> : null}
                      {vatIncluded ? <span>đã tách VAT {numberFmt(net.includedRate ?? 0)}%</span> : null}
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="flex flex-col gap-2 border-t px-4 py-3 text-xs text-muted-foreground sm:px-5 md:flex-row md:items-center md:justify-between">
              <span>Mỗi trang tối đa 20 dòng doanh thu • {filtered.length} dòng</span>
              <div className="flex items-center justify-between gap-2 md:justify-end">
                <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => setLedgerRowsPage((page) => Math.max(1, page - 1))} disabled={ledgerRowsPageSafe <= 1}>
                  Trang trước
                </Button>
                <span className="min-w-[104px] text-center font-medium tabular-nums text-foreground">Trang doanh thu {ledgerRowsPageSafe}/{ledgerRowsTotalPages}</span>
                <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={() => setLedgerRowsPage((page) => Math.min(ledgerRowsTotalPages, page + 1))} disabled={ledgerRowsPageSafe >= ledgerRowsTotalPages}>
                  Trang sau
                </Button>
              </div>
            </div>
          </>
        )}
      </section>

      <Dialog open={manualDialogOpen} onOpenChange={(open) => { if (!open) closeManualAdd(); else setManualDialogOpen(true); }}>
        <DialogContent className="max-h-[92vh] max-w-4xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Thêm dòng doanh thu thủ công</DialogTitle>
          </DialogHeader>
          <div className="grid gap-4 py-2">
            <div className="grid gap-3 md:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor="manual-revenue-date">Ngày doanh thu</Label>
                <Input id="manual-revenue-date" type="date" value={manualForm.revenue_date} onChange={(e) => updateManualField("revenue_date", e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="manual-channel">Kênh</Label>
                <select
                  id="manual-channel"
                  value={manualForm.channel}
                  onChange={(e) => updateManualField("channel", e.target.value)}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  <option value="">Chọn kênh</option>
                  {manualChannelOptions.map((option) => <option key={option} value={option}>{option}</option>)}
                </select>
              </div>
              <div className="space-y-2 md:col-span-2">
                <Label htmlFor="manual-customer">Khách hàng/Đại lý</Label>
                <select
                  id="manual-customer"
                  value={manualForm.customer_name}
                  onChange={(e) => updateManualField("customer_name", e.target.value)}
                  disabled={!manualForm.channel}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  <option value="">{manualForm.channel ? "Chọn khách hàng/đại lý" : "Chọn kênh trước"}</option>
                  {filteredCustomerOptions.map((customer) => (
                    <option key={customer.id} value={customer.customer_name || ""}>{customer.customer_name}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="manual-product">Sản phẩm</Label>
                <Input id="manual-product" value={manualForm.product_name} onChange={(e) => updateManualField("product_name", e.target.value)} placeholder="Bánh mì que" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="manual-qty">Số lượng thực tế</Label>
                <Input id="manual-qty" inputMode="decimal" value={manualForm.quantity} onChange={(e) => updateManualField("quantity", e.target.value)} placeholder="0" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="manual-price">Đơn giá</Label>
                <Input id="manual-price" inputMode="decimal" value={manualForm.unit_price} onChange={(e) => updateManualField("unit_price", e.target.value)} placeholder="6500" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="manual-gross">Doanh thu</Label>
                <Input id="manual-gross" inputMode="decimal" value={manualForm.gross_revenue} onChange={(e) => updateManualField("gross_revenue", e.target.value)} placeholder="Tự tính từ SL × đơn giá" />
              </div>
              <div className="space-y-2 md:col-span-3">
                <Label htmlFor="manual-item-note">Ghi chú mặt hàng</Label>
                <Input id="manual-item-note" value={manualForm.item_note} onChange={(e) => updateManualField("item_note", e.target.value)} placeholder="VD: Bổ sung công nợ vì thiếu email PO" />
              </div>
            </div>
            {duplicateWarnings.length ? (
              <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
                <div className="font-medium">Có {duplicateWarnings.length} dòng tương tự trong ngày này. Vui lòng kiểm tra để tránh cộng trùng công nợ.</div>
                <div className="mt-2 space-y-1">
                  {duplicateWarnings.map((line) => (
                    <div key={line.id}>• {line.customer_name} · {line.product_name || "—"} · {numberFmt(Number(line.quantity || 0))} · {vnd(Number(line.gross_revenue || 0))}</div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={closeManualAdd} disabled={saving}>Huỷ</Button>
            <Button onClick={saveManualAdd} disabled={saving || !canEdit}>
              {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Plus className="mr-2 h-4 w-4" />}
              Thêm vào Doanh thu đã kiểm soát
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!editingLine} onOpenChange={(open) => { if (!open) closeEdit(); }}>
        <DialogContent className="max-h-[calc(100dvh-1rem)] w-[calc(100vw-1rem)] max-w-3xl overflow-y-auto overscroll-contain pb-[calc(1.5rem+env(safe-area-inset-bottom))] [-webkit-overflow-scrolling:touch] sm:max-h-[92vh] sm:w-full">
          <DialogHeader>
            <DialogTitle>Chỉnh dòng doanh thu</DialogTitle>
            <DialogDescription>
              Staff sửa khi phát hiện dòng sai. Khi lưu, hệ thống cập nhật ledger và ghi audit log.
            </DialogDescription>
          </DialogHeader>
          {editForm ? (
            <div className="grid gap-4 py-2">
              <div className="grid gap-3 md:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="revenue-date">Ngày doanh thu</Label>
                  <Input id="revenue-date" type="date" value={editForm.revenue_date} onChange={(e) => updateEditField("revenue_date", e.target.value)} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="invoice-no">Invoice no</Label>
                  <Input id="invoice-no" value={editForm.invoice_no} onChange={(e) => updateEditField("invoice_no", e.target.value)} />
                </div>
                <div className="space-y-2 md:col-span-2">
                  <Label htmlFor="customer-name">Khách hàng</Label>
                  <Input id="customer-name" value={editForm.customer_name} onChange={(e) => updateEditField("customer_name", e.target.value)} />
                </div>
                <div className="space-y-2 md:col-span-2">
                  <Label htmlFor="product-name">Sản phẩm</Label>
                  <Input id="product-name" value={editForm.product_name} onChange={(e) => updateEditField("product_name", e.target.value)} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="quantity">Số lượng</Label>
                  <Input id="quantity" inputMode="decimal" value={editForm.quantity} onChange={(e) => updateEditField("quantity", e.target.value)} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="unit-price">Đơn giá</Label>
                  <Input id="unit-price" inputMode="decimal" value={editForm.unit_price} onChange={(e) => updateEditField("unit_price", e.target.value)} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="gross-revenue">{amountIncludesVat(editingLine?.raw_payload) ? "Doanh thu (đã gồm VAT)" : "Doanh thu (chưa VAT)"}</Label>
                  <Input id="gross-revenue" inputMode="decimal" value={editForm.gross_revenue} onChange={(e) => updateEditField("gross_revenue", e.target.value)} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="item-note">Ghi chú dòng</Label>
                  <Input id="item-note" value={editForm.item_note} onChange={(e) => updateEditField("item_note", e.target.value)} />
                </div>
                {editingLine ? <LineVatFields line={editingLine} gross={editForm.gross_revenue} value={vatEdit} onChange={setVatEdit} /> : null}
              </div>
              <div className="space-y-2">
                <Label htmlFor="audit-note">Lý do sửa / audit note</Label>
                <Textarea id="audit-note" value={editForm.audit_note} onChange={(e) => updateEditField("audit_note", e.target.value)} placeholder="VD: Sửa số lượng theo nguồn đối soát / PO…" />
              </div>
              <div className="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground">
                Sau khi lưu: audit_status = adjusted, review_status = resolved, confidence_status = manual_review, reconciliation_status = manual_override. Approval status được giữ nguyên, không có bước approve riêng.
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={closeEdit} disabled={saving}>Huỷ</Button>
            <Button onClick={saveEdit} disabled={saving || !canEdit}>
              {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Lưu & ghi log
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
