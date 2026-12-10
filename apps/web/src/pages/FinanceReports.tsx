import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { AlertTriangle, CheckCircle2, ChevronLeft, ChevronRight, Info, RotateCw, XCircle } from "lucide-react";

import { useAccrualSchedule, useApRollforward, useCloseChecklist, useFxMonthly, useManualAdjustments, usePnl, usePnlAccrual, useSaveManualAdjustment, useVariance, useVoidManualAdjustment } from "@/hooks/useFinance";
import { addMonths, formatPct, isMonthKey, monthEnd, monthStart, toMonthKey } from "@/lib/finance/format";
import { formatUsd, formatUsdRate, rateByMonth, signedUsd, vndToUsd } from "@/lib/finance/fx";
import {
  closeProgress,
  deltaTone,
  driverTextUsd,
  lineLabel,
  monthName,
  niceScale,
  varianceSummary,
} from "@/lib/finance/labels";
import { buildPnlStatement } from "@/lib/finance/statement";
import type {
  FinanceAccrualPolicy,
  FinanceCloseCheck,
  FinanceManualAdjustment,
  FinanceManualAdjustmentKind,
  FinancePnl,
  FinancePnlAccrual,
  FinancePnlAccrualLine,
  FinancePnlTotals,
  FinanceVarianceLine,
} from "@/lib/finance/types";
import { cn } from "@/lib/utils";
import { BankView } from "@/components/finance/BankView";
import "@/styles/bmq-finance.css";

/**
 * Finance — English-only management reporting built on the finance_* RPCs
 * (migration 20261102450000). Nothing here writes to the ledger; the Bank tab
 * only writes its own statement tables.
 * Amounts are stored in VND and shown in USD: each month at its own average
 * Vietcombank transfer rate (finance_fx_monthly, migration 20261102630000).
 */

type View = "pnl" | "accrual" | "variance" | "payables" | "accruals" | "bank" | "close";

const VIEWS: { id: Exclude<View, "accrual">; label: string }[] = [
  { id: "pnl", label: "P&L" },
  { id: "variance", label: "Variance" },
  { id: "payables", label: "Payables" },
  { id: "accruals", label: "Accruals" },
  { id: "bank", label: "Bank" },
  { id: "close", label: "Close" },
];

const FIRST_MONTH = "2026-01";
/** Display an amount that is already in USD. */
const D = (usd: number | null | undefined) => formatUsd(usd ?? null) ?? "—";

type Fx = {
  rate: (month: string) => number | null;
  usd: (vnd: number | null | undefined, month: string) => number | null;
};
const FxContext = createContext<Fx>({ rate: () => null, usd: () => null });
const useFx = () => useContext(FxContext);
/** VND amount of one month, shown in USD at that month's rate. */
const useMonthUsd = (month: string) => {
  const { usd } = useFx();
  return (vnd: number | null | undefined) => D(usd(vnd, toMonthKey(month)));
};

function currentMonthVN(): string {
  return toMonthKey(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date()));
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    const query = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!query) return;
    const update = () => setReduced(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return reduced;
}

/** Numbers count to their new value with a strong ease-out; instant under reduced motion. */
function CountUp({ value, format }: { value: number | null; format: (n: number | null) => string }) {
  const reduced = useReducedMotion();
  const [shown, setShown] = useState<number | null>(value);
  const from = useRef<number | null>(value);
  useEffect(() => {
    if (value === null || reduced) {
      setShown(value);
      from.current = value;
      return;
    }
    const start = from.current ?? 0;
    const began = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - began) / 520);
      const eased = 1 - Math.pow(1 - t, 4);
      setShown(start + (value - start) * eased);
      if (t < 1) frame = requestAnimationFrame(tick);
      else from.current = value;
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value, reduced]);
  return <>{format(shown)}</>;
}

export default function FinanceReports() {
  const [params, setParams] = useSearchParams();
  const maxMonth = currentMonthVN();
  const rawView = params.get("view");
  const view: View = rawView === "accrual" || VIEWS.some((item) => item.id === rawView) ? (rawView as View) : "pnl";
  const rawMonth = params.get("month") ?? "";
  const month = isMonthKey(rawMonth) && rawMonth >= FIRST_MONTH && rawMonth <= maxMonth ? rawMonth : addMonths(maxMonth, -1);

  const set = (next: Partial<{ view: View; month: string }>) => {
    const query = new URLSearchParams(params);
    if (next.view) query.set("view", next.view);
    if (next.month) query.set("month", next.month);
    setParams(query, { replace: true });
  };

  const pnl = usePnl(monthStart(addMonths(month, -5)), monthEnd(month));
  const close = useCloseChecklist(monthStart(month));
  const totals = pnl.data?.totals[month];
  const coverage = pnl.data?.coverage[month];
  const progress = close.data ? closeProgress(close.data.checks) : null;
  const fxQuery = useFxMonthly(monthStart(addMonths(month, -6)), monthEnd(month));
  const fx = useMemo<Fx>(() => {
    const rates = rateByMonth(fxQuery.data ?? []);
    return { rate: (m) => rates[m] ?? null, usd: (vnd, m) => vndToUsd(vnd ?? null, rates[m] ?? null) };
  }, [fxQuery.data]);
  const U = (vnd: number | null | undefined) => D(fx.usd(vnd, month));

  return (
    <div className="fin" lang="en" data-bmq-finance>
      <header className="fin-head">
        <div className="fin-title">
          <h1>Finance</h1>
          <p>
            {totals?.revenue != null
              ? <>{monthName(month)} · EBITDA <b>{U(totals.ebitda)}</b> on revenue of {U(totals.revenue)}
                {coverage?.classified_pct != null ? <> · {formatPct(coverage.classified_pct, 0)} of spend classified</> : null}</>
              : <>{monthName(month)} · management accounts from the controlled ledger and approved payment requests.</>}
          </p>
          {fx.rate(month) ? (
            <p className="fin-fx">
              In USD at Vietcombank's {month === maxMonth ? "month-to-date " : ""}average transfer rate, <span className="fin-nowrap">{formatUsdRate(fx.rate(month))}</span>.
            </p>
          ) : null}
        </div>
        <MonthStepper month={month} min={FIRST_MONTH} max={maxMonth} onChange={(next) => set({ month: next })} />
      </header>

      <Tabs
        value={view === "accrual" ? "pnl" : view}
        onChange={(next) => set({ view: next })}
        badges={{ close: progress?.attention ? String(progress.attention) : undefined }}
      />

      <FxContext.Provider value={fx}>
        <div className="fin-view" key={`${view}-${month}`}>
          <QueryState query={fxQuery}>
            {view === "pnl" || view === "accrual" ? <PnlBasis value={view} onChange={(next) => set({ view: next })} /> : null}
            {view === "pnl" && <PnlView month={month} query={pnl} />}
            {view === "accrual" && <AccrualPnlView month={month} basis={totals} />}
            {view === "variance" && <VarianceView month={month} />}
            {view === "payables" && <PayablesView month={month} />}
            {view === "accruals" && <AccrualsView month={month} />}
            {view === "bank" && <BankView month={month} usd={U} onMonth={(next) => set({ month: next })} />}
            {view === "close" && <CloseView month={month} query={close} />}
          </QueryState>
        </div>
      </FxContext.Provider>
    </div>
  );
}

/* ------------------------------------------------------------------ shell */

function MonthStepper({ month, min, max, onChange }: { month: string; min: string; max: string; onChange: (m: string) => void }) {
  const prev = addMonths(month, -1);
  const next = addMonths(month, 1);
  return (
    <div className="fin-month" role="group" aria-label="Reporting month">
      <button type="button" className="fin-press fin-icon" aria-label={`Previous month, ${monthName(prev)}`} disabled={prev < min} onClick={() => onChange(prev)}>
        <ChevronLeft aria-hidden />
      </button>
      <span className="fin-month-label" aria-live="polite">{monthName(month)}{month === max ? <small>to date</small> : null}</span>
      <button type="button" className="fin-press fin-icon" aria-label={`Next month, ${monthName(next)}`} disabled={next > max} onClick={() => onChange(next)}>
        <ChevronRight aria-hidden />
      </button>
    </div>
  );
}

function Tabs({ value, onChange, badges }: { value: Exclude<View, "accrual">; onChange: (v: View) => void; badges: Partial<Record<View, string>> }) {
  const listRef = useRef<HTMLDivElement>(null);
  const [bar, setBar] = useState<{ x: number; w: number } | null>(null);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measure = () => {
      const active = list.querySelector<HTMLElement>(`[data-view="${value}"]`);
      if (active) setBar({ x: active.offsetLeft, w: active.offsetWidth });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, [value, badges.close]);

  return (
    <div className="fin-tabs" role="tablist" aria-label="Finance views" ref={listRef}>
      {VIEWS.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          data-view={item.id}
          aria-selected={value === item.id}
          className={cn("fin-tab fin-press", value === item.id && "is-on")}
          onClick={() => onChange(item.id)}
        >
          {item.label}
          {badges[item.id] ? <span className="fin-tab-count" aria-label={`${badges[item.id]} need attention`}>{badges[item.id]}</span> : null}
        </button>
      ))}
      {bar ? <span className="fin-tab-bar" aria-hidden style={{ transform: `translateX(${bar.x}px) scaleX(${bar.w})` }} /> : null}
    </div>
  );
}

function Panel({ title, note, aside, children, className }: { title: string; note?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("fin-panel", className)}>
      <div className="fin-panel-h">
        <div>
          <h2>{title}</h2>
          {note ? <p>{note}</p> : null}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

function QueryState({ query, children, empty }: { query: { isLoading: boolean; error: unknown; refetch: () => unknown }; children: ReactNode; empty?: boolean }) {
  if (query.isLoading) {
    return (
      <div className="fin-loading" aria-busy="true" aria-label="Loading">
        <span /><span /><span />
      </div>
    );
  }
  if (query.error) {
    const message = (query.error as { message?: string })?.message ?? "";
    const denied = /insufficient_privilege|permission/i.test(message);
    return (
      <div className="fin-error" role="alert">
        <XCircle aria-hidden />
        <div>
          <b>{denied ? "You don't have access to finance reports." : "Couldn't load this report."}</b>
          <p>{denied ? "Ask the owner for Cost classification or Revenue view access." : "Nothing was changed. Check the connection and try again."}</p>
        </div>
        {!denied ? (
          <button type="button" className="fin-btn fin-press" onClick={() => query.refetch()}>
            <RotateCw aria-hidden /> Retry
          </button>
        ) : null}
      </div>
    );
  }
  if (empty) return <p className="fin-empty">No data for this month yet.</p>;
  return <>{children}</>;
}

/* -------------------------------------------------------------------- P&L */

/** Plain-English data notes; null hides a flag that only states an absence. */
const FLAG_NOTES: Record<string, string | null> = {
  capex_missing: null,
  unclassified_missing: null,
  coverage_below_target: null,
  expense_missing: "No approved payment request has been dated in this month yet.",
  revenue_missing: "No approved revenue has been recorded for this month.",
  cogs_missing: "No spend is classified as cost of goods sold yet, so gross margin reads high.",
  selling_missing: "No spend is classified as selling expense yet.",
  operating_missing: "No spend is classified as operating expense yet.",
  payroll_missing: "No salary payout is recorded for this month.",
  payroll_double_count_risk: "Payroll appears both as payouts and as classified expense lines; check before closing.",
  unclassified_present: "Part of the spend is still unclassified or on a retired category.",
};

function PnlView({ month, query }: { month: string; query: ReturnType<typeof usePnl> }) {
  const data = query.data;
  const { usd } = useFx();
  const U = useMonthUsd(month);
  const priorMonth = addMonths(month, -1);
  const totals = data?.totals[month];
  const prior = data?.totals[priorMonth];
  const coverage = data?.coverage[month];
  const pair = (key: "revenue" | "gross_profit" | "ebitda" | "unclassified") => ({
    value: usd(totals?.[key], month),
    prior: prior ? usd(prior[key], priorMonth) : null,
  });
  const rows = useMemo(() => (data ? buildPnlStatement(data) : []), [data]);
  const notes = (data?.flags ?? [])
    .filter((flag) => flag.month === month && FLAG_NOTES[flag.code] !== null)
    .map((flag) => ({ code: flag.code, text: FLAG_NOTES[flag.code] ?? flag.detail_en }));

  return (
    <QueryState query={query} empty={!data || totals?.revenue == null}>
      {data && totals ? (
        <>
          {coverage?.classified_pct != null && coverage.classified_pct < 0.9 ? (
            <div className="fin-notice" role="note">
              <Info aria-hidden />
              <p>
                <b>{formatPct(coverage.classified_pct, 0)} of {monthName(month, true)} spend is classified</b> ({U(coverage.classified_amount)} of {U(coverage.expense_total)}).
                The rest sits under Unclassified until Sushi and the controller finish review, so EBITDA is provisional.
              </p>
            </div>
          ) : null}

          <div className="fin-kpis" aria-label={`${monthName(month)} headline figures`}>
            <Kpi label="Revenue" {...pair("revenue")} section="revenue" code="REVENUE_TOTAL" />
            <Kpi label="Gross profit" {...pair("gross_profit")} section="summary" code="GROSS_PROFIT" sub={totals.gross_margin != null ? `${formatPct(totals.gross_margin)} margin` : undefined} />
            <Kpi label="EBITDA" {...pair("ebitda")} section="summary" code="EBITDA" lead sub={totals.ebitda_margin != null ? `${formatPct(totals.ebitda_margin)} margin` : undefined} />
            <Kpi label="Unclassified spend" {...pair("unclassified")} section="unclassified" code="UNCLASSIFIED_TOTAL" />
          </div>

          <div className="fin-grid">
            <Panel title="Revenue and EBITDA" note="Six months. The bar is revenue; the filled part is what is left as EBITDA.">
              <EbitdaChart data={data} month={month} />
            </Panel>
            <Panel title="By product line" note={`${monthName(month)}. Direct costs only; shared costs are not allocated.`}>
              <ProductLines data={data} month={month} />
            </Panel>
          </div>

          <Panel title="Income statement" note="Management view in USD, each month at its own average Vietcombank rate. Capex sits below EBITDA and is not deducted from it.">
            <StatementTable rows={rows} months={data.months} month={month} totals={data.totals} />
          </Panel>

          {notes.length ? (
            <Panel title="Data notes" className="is-quiet">
              <ul className="fin-notes">
                {notes.map((note) => <li key={note.code}>{note.text}</li>)}
              </ul>
            </Panel>
          ) : null}
        </>
      ) : null}
    </QueryState>
  );
}

function Kpi({ label, value, prior, section, code, sub, lead }: { label: string; value: number | null; prior: number | null; section: string; code: string; sub?: string; lead?: boolean }) {
  const delta = value !== null && prior !== null ? value - prior : null;
  const tone = deltaTone(section, code, delta);
  return (
    <div className={cn("fin-kpi", lead && "is-lead")}>
      <span className="fin-kpi-label">{label}</span>
      <strong className="fin-num"><CountUp value={value} format={D} /></strong>
      <span className="fin-kpi-sub">
        {sub ? <>{sub} · </> : null}
        {delta === null ? <span className="fin-dim">no prior month</span> : <span className={`fin-tone-${tone}`}>{signedUsd(delta)} vs last month</span>}
      </span>
    </div>
  );
}

function EbitdaChart({ data, month }: { data: FinancePnl; month: string }) {
  const { usd } = useFx();
  const points = data.months.map((key) => ({ key, revenue: usd(data.totals[key]?.revenue, key), ebitda: usd(data.totals[key]?.ebitda, key) }));
  const max = Math.max(0, ...points.map((p) => p.revenue ?? 0));
  const scale = niceScale(max / 1_000);
  return (
    <figure className="fin-chart" aria-label="Revenue and EBITDA by month">
      <div className="fin-chart-plot">
        <div className="fin-chart-grid" aria-hidden>
          {scale.ticks.slice().reverse().map((tick) => (
            <span key={tick} style={{ bottom: `${(tick / scale.top) * 100}%` }}><em>${tick.toLocaleString("en-US")}K</em></span>
          ))}
        </div>
        <ol className="fin-cols">
          {points.map((point, index) => {
            const rev = point.revenue ? point.revenue / 1_000 / scale.top : 0;
            const ebitda = point.revenue && point.ebitda && point.ebitda > 0 ? Math.min(1, point.ebitda / point.revenue) : 0;
            return (
              <li key={point.key} className={cn(point.key === month && "is-on")} style={{ ["--i" as string]: index }}>
                <div className="fin-col" style={{ height: `${rev * 100}%` }} title={`${monthName(point.key)}: revenue ${D(point.revenue)}, EBITDA ${D(point.ebitda)}`}>
                  <span className="fin-col-fill" style={{ height: `${ebitda * 100}%` }} />
                </div>
                <span className="fin-col-x">{monthName(point.key, true)}</span>
                <span className="sr-only">{monthName(point.key)}: revenue {D(point.revenue)}, EBITDA {D(point.ebitda)}</span>
              </li>
            );
          })}
        </ol>
      </div>
      <figcaption className="fin-legend">
        <span><i className="is-track" />Revenue</span>
        <span><i className="is-fill" />EBITDA</span>
      </figcaption>
    </figure>
  );
}

function ProductLines({ data, month }: { data: FinancePnl; month: string }) {
  const lines = data.by_product_line[month];
  const U = useMonthUsd(month);
  if (!lines) return <p className="fin-empty">No product-line split for this month.</p>;
  const rows = [
    { key: "bmq_bread", label: "Bánh mì que & bread", ...lines.bmq_bread },
    { key: "sweet_kitchen", label: "Pastry kitchen", ...lines.sweet_kitchen },
  ];
  const max = Math.max(1, ...rows.map((row) => row.revenue ?? 0));
  return (
    <div className="fin-lines">
      {rows.map((row, index) => (
        <div key={row.key} className="fin-line-row" style={{ ["--i" as string]: index }}>
          <div className="fin-line-top">
            <span>{row.label}</span>
            <b className="fin-num">{U(row.contribution)}</b>
          </div>
          <div className="fin-line-track" aria-hidden>
            <span style={{ transform: `scaleX(${(row.revenue ?? 0) / max})` }} />
          </div>
          <span className="fin-line-sub">Revenue {U(row.revenue)} · direct costs {U(row.direct_costs)}</span>
        </div>
      ))}
      <div className="fin-line-shared">
        <span>Shared costs (not allocated)</span>
        <b className="fin-num">{U(lines.shared_costs)}</b>
      </div>
    </div>
  );
}

function StatementTable({ rows, months, month, totals }: { rows: ReturnType<typeof buildPnlStatement>; months: string[]; month: string; totals: FinancePnl["totals"] }) {
  // Without classified COGS a 100% gross margin would be an artefact, not a margin.
  const margin = (key: "gross_margin" | "ebitda_margin") =>
    months.map((m) => (key === "gross_margin" && totals[m]?.cogs == null ? "—" : formatPct(totals[m]?.[key] ?? null) ?? "—"));
  const { usd } = useFx();
  const wrapRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const cell = wrap?.querySelector<HTMLElement>("thead th.is-on");
    const first = wrap?.querySelector<HTMLElement>("thead th");
    if (!wrap || !cell || !first || wrap.scrollWidth <= wrap.clientWidth) return;
    // Show the prior month and the selected month whole, right of the sticky Line column.
    const prior = cell.previousElementSibling as HTMLElement | null;
    const anchor = prior && prior !== first ? prior : cell;
    let target = anchor.offsetLeft - first.offsetWidth;
    if (target + wrap.clientWidth < cell.offsetLeft + cell.offsetWidth) target = cell.offsetLeft + cell.offsetWidth - wrap.clientWidth;
    wrap.scrollLeft = Math.max(0, target);
  }, [month, months.length]);
  return (
    <div className="fin-table-wrap" ref={wrapRef} tabIndex={0} role="region" aria-label="Income statement, scrolls sideways">
      <table className="fin-table">
        <thead>
          <tr>
            <th scope="col">Line</th>
            {months.map((m) => <th key={m} scope="col" className={cn(m === month && "is-on")}>{monthName(m, true)} {m.slice(2, 4)}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const label = row.kind === "line" ? lineLabel(row.section, row.lineCode ?? "", row.label) : row.label;
            return (
              <Fragment key={row.key}>
                <tr className={`is-${row.kind}`}>
                  <th scope="row">{label}</th>
                  {months.map((m) => {
                    const value = row.amounts[m] ?? null;
                    return (
                      <td key={m} className={cn("fin-num", m === month && "is-on", value !== null && value < 0 && "is-neg")}>
                        {value === null ? <span className="fin-dim">—</span> : D(usd(value, m))}
                      </td>
                    );
                  })}
                </tr>
                {row.key === "subtotal:gross_profit" || row.key === "subtotal:ebitda" ? (
                  <tr className="is-margin">
                    <th scope="row">{row.key === "subtotal:ebitda" ? "EBITDA margin" : "Gross margin"}</th>
                    {margin(row.key === "subtotal:ebitda" ? "ebitda_margin" : "gross_margin").map((text, i) => (
                      <td key={months[i]} className={cn("fin-num", months[i] === month && "is-on")}>{text}</td>
                    ))}
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** P&L basis switch: approved payment requests (management view) or accrual (goods received, payroll period). */
function PnlBasis({ value, onChange }: { value: "pnl" | "accrual"; onChange: (v: View) => void }) {
  return (
    <div className="fin-basis" role="group" aria-label="P&L basis" data-bmq-pnl-basis>
      {([
        ["pnl", "Approved requests"],
        ["accrual", "Accrual"],
      ] as const).map(([id, label]) => (
        <button key={id} type="button" className={cn("fin-basis-opt fin-press", value === id && "is-on")} aria-pressed={value === id} onClick={() => onChange(id)}>
          {label}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------ Accrual P&L */

const ACCRUAL_SOURCE: Record<string, string> = {
  revenue_ledger: "Revenue ledger",
  goods_receipt: "On goods receipt",
  approved_request_without_receipt: "Approved request, no receipt",
  supplier_bread_order: "Daily bread orders",
  payroll_period: "Payroll period",
  accrual_policy: "Accrual policy",
  manual_adjustment: "Manual adjustment",
};

const ACCRUAL_FLAG_NOTES: Record<string, string | null> = {
  inventory_not_counted: "Stock on hand is not counted yet, so purchases made for stock count fully as cost of goods sold this month.",
  goods_receipts_counted_once: null,
  estimate_included: null,
  payroll_last_month_estimate: "Payroll that has not been entered for this month is estimated at last month's amount.",
  accrual_policy_estimated: null,
  accrual_policy_no_history: null,
  rejected_receipts_excluded: "Goods receipts whose payment request was rejected are left out.",
  receipt_without_payment_request: "Some goods receipts have no payment request; they are valued at received quantity × unit price.",
  bread_supplier_payment_variance: null,
  unclassified_present: "Part of the spend is still unclassified.",
};

const ACCRUAL_SECTIONS: { key: FinancePnlAccrualLine["section"]; title: string }[] = [
  { key: "revenue", title: "Revenue" },
  { key: "cogs", title: "Cost of goods sold" },
  { key: "selling", title: "Selling expenses" },
  { key: "operating", title: "Operating expenses" },
  { key: "unclassified", title: "Unclassified" },
];

type AccrualRow = { key: string; label: string; amount: number; estimate: boolean; sources: string[] };

function groupAccrualLines(lines: FinancePnlAccrualLine[], section: string): AccrualRow[] {
  const rows = new Map<string, AccrualRow>();
  for (const line of lines) {
    if (line.section !== section) continue;
    const estimate = Boolean(line.is_estimate);
    const key = `${line.line_code}:${estimate ? "est" : "act"}`;
    const row = rows.get(key) ?? { key, label: lineLabel(line.section, line.line_code, line.label), amount: 0, estimate, sources: [] };
    row.amount += Number(line.amount) || 0;
    const source = ACCRUAL_SOURCE[line.source] ?? line.source;
    if (!row.sources.includes(source)) row.sources.push(source);
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.amount - a.amount);
}

function AccrualPnlView({ month, basis }: { month: string; basis: FinancePnlTotals | undefined }) {
  const query = usePnlAccrual(monthStart(month));
  const { usd } = useFx();
  const U = useMonthUsd(month);
  const data: FinancePnlAccrual | undefined = query.data;
  const totals = data?.totals;
  const pct = (value: number) => (totals?.revenue ? formatPct(value / totals.revenue) : "—");
  const notes = (data?.flags ?? [])
    .filter((flag, index, all) => ACCRUAL_FLAG_NOTES[flag.code] !== null && all.findIndex((f) => f.code === flag.code) === index)
    .map((flag) => ({ code: flag.code, text: ACCRUAL_FLAG_NOTES[flag.code] ?? flag.detail_en }));
  const bread = data?.bread_supplier;
  const subtotal = (label: string, value: number) => (
    <tr className="is-subtotal">
      <th scope="row">{label}</th>
      <td className="fin-num fin-acc-src" />
      <td className={cn("fin-num is-on", value < 0 && "is-neg")}>{U(value)}</td>
      <td className="fin-num">{pct(value)}</td>
    </tr>
  );
  const belowSources = (code: string) =>
    (data?.below_ebitda ?? []).filter((line) => line.line_code === code).map((line) => (line.source === "manual_adjustment" ? line.label : "20% of profit before tax")).join(" · ");
  const belowLine = (label: string, value: number | undefined, code: string, estimate = false) => (
    <tr className="is-line" data-estimate={estimate || undefined}>
      <th scope="row">
        {label}
        {estimate ? <span className="fin-chip is-est">Estimate</span> : null}
      </th>
      <td className="fin-acc-src">{belowSources(code) || (value ? "" : "Not entered yet")}</td>
      <td className="fin-num is-on">{value ? U(-value) : <span className="fin-dim">—</span>}</td>
      <td className="fin-num">{value ? pct(-value) : ""}</td>
    </tr>
  );

  return (
    <QueryState query={query} empty={!data || !totals || totals.revenue == null}>
      {data && totals ? (
        <>
          <div className="fin-notice" role="note" data-bmq-accrual-notice>
            <Info aria-hidden />
            <p>
              <b>Accrual basis.</b> Costs are booked when goods arrive, bread when it is delivered and payroll by its pay period,
              whether or not they are approved or paid yet. Estimates are marked; stock on hand is not deducted yet.
            </p>
          </div>

          <div className="fin-kpis" aria-label={`${monthName(month)} accrual headline figures`}>
            <AccrualKpi label="Revenue" value={usd(totals.revenue, month)} />
            <AccrualKpi label="Gross profit" value={usd(totals.gross_profit, month)} sub={totals.gross_margin != null ? `${formatPct(totals.gross_margin)} margin` : undefined} />
            <AccrualKpi
              label="EBITDA (accrual)"
              value={usd(totals.ebitda, month)}
              lead
              sub={`${totals.ebitda_margin != null ? `${formatPct(totals.ebitda_margin)} margin · ` : ""}${basis?.ebitda != null ? `${U(basis.ebitda)} on approved requests` : ""}`}
            />
            <AccrualKpi
              label="Net profit"
              value={usd(totals.net_profit ?? null, month)}
              sub={`${totals.net_margin != null ? `${formatPct(totals.net_margin)} margin · ` : ""}${U(totals.estimate_total)} estimated`}
            />
          </div>

          <Panel title="Income statement · accrual basis" note={`${monthName(month)} in USD at the month's average Vietcombank rate. Lines marked Estimate are not yet backed by a document.`}>
            <div className="fin-table-wrap" tabIndex={0} role="region" aria-label="Accrual income statement">
              <table className="fin-table" data-bmq-accrual-table>
                <thead>
                  <tr>
                    <th scope="col">Line</th>
                    <th scope="col" className="fin-acc-src">Basis</th>
                    <th scope="col" className="is-on">{monthName(month, true)} {month.slice(2, 4)}</th>
                    <th scope="col">% of revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {ACCRUAL_SECTIONS.map((section) => {
                    const rows = groupAccrualLines(data.lines, section.key);
                    const total = section.key === "revenue" ? totals.revenue : (totals[section.key as "cogs" | "selling" | "operating" | "unclassified"] ?? 0);
                    if (!rows.length && !total) return null;
                    return (
                      <Fragment key={section.key}>
                        <tr className="is-section">
                          <th scope="row">{section.title}</th>
                          <td className="fin-acc-src" />
                          <td className="fin-num is-on">{U(total)}</td>
                          <td className="fin-num">{pct(total)}</td>
                        </tr>
                        {rows.map((row) => (
                          <tr key={row.key} className="is-line" data-estimate={row.estimate || undefined}>
                            <th scope="row">
                              {row.label}
                              {row.estimate ? <span className="fin-chip is-est">Estimate</span> : null}
                            </th>
                            <td className="fin-acc-src">{row.sources.join(" · ")}</td>
                            <td className={cn("fin-num is-on", row.amount < 0 && "is-neg")}>{U(row.amount)}</td>
                            <td className="fin-num">{pct(row.amount)}</td>
                          </tr>
                        ))}
                        {section.key === "cogs" ? (
                          <>
                            {subtotal("Gross profit", totals.gross_profit)}
                            <tr className="is-margin"><th scope="row">Gross margin</th><td className="fin-acc-src" /><td className="fin-num is-on">{formatPct(totals.gross_margin) ?? "—"}</td><td /></tr>
                          </>
                        ) : null}
                      </Fragment>
                    );
                  })}
                  {subtotal("EBITDA", totals.ebitda)}
                  <tr className="is-margin"><th scope="row">EBITDA margin</th><td className="fin-acc-src" /><td className="fin-num is-on">{formatPct(totals.ebitda_margin) ?? "—"}</td><td /></tr>
                  {totals.net_profit != null ? (
                    <>
                      {belowLine("Depreciation", totals.depreciation, "DEPRECIATION")}
                      {belowLine("Interest", totals.interest, "INTEREST")}
                      {totals.other_below_ebitda ? belowLine("Other income and expense", totals.other_below_ebitda, "OTHER_BELOW") : null}
                      {subtotal("Profit before tax", totals.ebt)}
                      {belowLine("Corporate income tax", totals.cit, "CIT", totals.cit_is_estimate)}
                      <tr className="is-subtotal is-net" data-bmq-net-profit>
                        <th scope="row">Net profit</th>
                        <td className="fin-num fin-acc-src" />
                        <td className={cn("fin-num is-on", totals.net_profit < 0 && "is-neg")}>{U(totals.net_profit)}</td>
                        <td className="fin-num">{pct(totals.net_profit)}</td>
                      </tr>
                      <tr className="is-margin"><th scope="row">Net margin</th><td className="fin-acc-src" /><td className="fin-num is-on">{formatPct(totals.net_margin) ?? "—"}</td><td /></tr>
                    </>
                  ) : null}
                </tbody>
              </table>
            </div>
          </Panel>

          <div className="fin-grid">
            {bread && bread.accrued_amount ? (
              <Panel title="Bread from Tuyết Anh" note="Valued from the daily bread orders sent to the supplier.">
                <dl className="fin-acc-facts" data-bmq-accrual-bread>
                  <div><dt>Bread sticks</dt><dd className="fin-num">{bread.que_quantity.toLocaleString("en-US")} × {bread.que_unit_price?.toLocaleString("en-US") ?? "—"} ₫</dd></div>
                  <div><dt>VietJet bread</dt><dd className="fin-num">{bread.vietjet_quantity.toLocaleString("en-US")} × {bread.vietjet_unit_price?.toLocaleString("en-US") ?? "—"} ₫</dd></div>
                  <div><dt>Cost this month</dt><dd className="fin-num is-strong">{U(bread.accrued_amount)}</dd></div>
                  <div><dt>Paid so far</dt><dd className="fin-num">{U(bread.paid_amount)}</dd></div>
                  <div><dt>Still owed</dt><dd className="fin-num">{U(bread.variance_vs_paid)}</dd></div>
                </dl>
              </Panel>
            ) : null}
            {notes.length ? (
              <Panel title="Data notes" className="is-quiet">
                <ul className="fin-notes">
                  {notes.map((note) => <li key={note.code}>{note.text}</li>)}
                </ul>
              </Panel>
            ) : null}
          </div>

          <ManualAdjustments month={month} />
        </>
      ) : null}
    </QueryState>
  );
}

function AccrualKpi({ label, value, sub, lead }: { label: string; value: number | null; sub?: string; lead?: boolean }) {
  return (
    <div className={cn("fin-kpi", lead && "is-lead")}>
      <span className="fin-kpi-label">{label}</span>
      <strong className="fin-num"><CountUp value={value} format={D} /></strong>
      {sub ? <span className="fin-kpi-sub">{sub}</span> : null}
    </div>
  );
}

const ADJ_KINDS: { id: FinanceManualAdjustmentKind; label: string }[] = [
  { id: "opex", label: "Operating cost" },
  { id: "depreciation", label: "Depreciation" },
  { id: "interest", label: "Interest" },
  { id: "cit", label: "Corporate income tax" },
  { id: "other_below_ebitda", label: "Other below EBITDA" },
  { id: "revenue_deduction", label: "Revenue deduction (e.g. VAT)" },
];

const ADJ_CATEGORIES: { code: string; label: string }[] = [
  { code: "C7_SOCIAL_INSURANCE", label: "Social insurance" },
  { code: "C6_PAYROLL", label: "Payroll" },
  { code: "C1_WAREHOUSE_RENT", label: "Warehouse & kitchen rent" },
  { code: "C2_ELECTRICITY", label: "Electricity" },
  { code: "C4_GAS", label: "Gas" },
  { code: "C5_TELECOM", label: "Internet & phone" },
  { code: "C3_WATER_WASTE", label: "Water & waste" },
  { code: "C8_REPAIR", label: "Repairs & maintenance" },
  { code: "C11_BANK_TAX_OTHER", label: "Bank fees, tax & other" },
];

const monthsBetween = (from: string, to: string) =>
  (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;
const vnd = (value: number) => `${Math.round(value).toLocaleString("en-US")} ₫`;

function ManualAdjustments({ month }: { month: string }) {
  const list = useManualAdjustments();
  const save = useSaveManualAdjustment();
  const voidAdj = useVoidManualAdjustment();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<FinanceManualAdjustmentKind>("opex");
  const [category, setCategory] = useState("C7_SOCIAL_INSURANCE");
  const [label, setLabel] = useState("");
  const [from, setFrom] = useState(month);
  const [to, setTo] = useState(month);
  const [amount, setAmount] = useState("");
  const [sourceRef, setSourceRef] = useState("");
  const [error, setError] = useState<string | null>(null);
  const rows = list.data ?? [];
  const amountNumber = Number(amount.replace(/[^\d]/g, ""));
  const months = from && to && from <= to ? monthsBetween(from, to) : 0;
  const errorText = (err: unknown) => {
    const message = (err as { message?: string })?.message ?? "";
    if (/insufficient_privilege/.test(message)) return "Only the owner or finance editors can record adjustments.";
    return message || "Could not save.";
  };
  const submit = () => {
    setError(null);
    if (!label.trim() || !amountNumber || !months) {
      setError("Enter a label, a positive amount and a month range.");
      return;
    }
    save.mutate(
      {
        kind,
        categoryCode: kind === "opex" ? category : null,
        label: label.trim(),
        periodFrom: `${from}-01`,
        periodTo: `${to}-01`,
        totalAmount: amountNumber,
        sourceRef: sourceRef.trim() || null,
        note: null,
      },
      {
        onSuccess: () => { setOpen(false); setLabel(""); setAmount(""); setSourceRef(""); },
        onError: (err) => setError(errorText(err)),
      },
    );
  };
  const kindLabel = (row: FinanceManualAdjustment) =>
    row.kind === "opex" ? ADJ_CATEGORIES.find((c) => c.code === row.category_code)?.label ?? row.category_code ?? "Operating cost" : ADJ_KINDS.find((k) => k.id === row.kind)?.label ?? row.kind;

  return (
    <Panel
      title="Manual adjustments"
      note="Costs without a payment request, spread evenly over their months: social insurance, depreciation, interest, income tax. Amounts are in VND."
      aside={<button type="button" className="fin-btn fin-press" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{open ? "Cancel" : "Add adjustment"}</button>}
    >
      {open ? (
        <form className="fin-adj-form" data-bmq-adj-form onSubmit={(event) => { event.preventDefault(); submit(); }}>
          <label>Type
            <select value={kind} onChange={(event) => setKind(event.target.value as FinanceManualAdjustmentKind)}>
              {ADJ_KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
            </select>
          </label>
          {kind === "opex" ? (
            <label>Cost line
              <select value={category} onChange={(event) => setCategory(event.target.value)}>
                {ADJ_CATEGORIES.map((c) => <option key={c.code} value={c.code}>{c.label}</option>)}
              </select>
            </label>
          ) : null}
          <label className="is-wide">Label<input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="e.g. Social insurance Apr–Oct 2026" /></label>
          <label>From<input type="month" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
          <label>To<input type="month" value={to} onChange={(event) => setTo(event.target.value)} /></label>
          <label>Total (VND)<input inputMode="numeric" value={amount} onChange={(event) => setAmount(event.target.value)} placeholder="96,955,830" /></label>
          <label>Reference<input value={sourceRef} onChange={(event) => setSourceRef(event.target.value)} placeholder="Bank slip, invoice no." /></label>
          <div className="fin-adj-foot is-wide">
            <span className="fin-dim">{amountNumber && months ? `${vnd(amountNumber / months)} per month over ${months} month${months === 1 ? "" : "s"}` : ""}</span>
            <button type="submit" className="fin-btn fin-press is-primary" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save adjustment"}</button>
          </div>
          {error ? <p className="fin-adj-error is-wide" role="alert">{error}</p> : null}
        </form>
      ) : null}
      {list.isLoading ? <p className="fin-dim">Loading…</p> : rows.length === 0 ? <p className="fin-empty">No manual adjustments yet.</p> : (
        <ul className="fin-adj-list" data-bmq-adj-list>
          {rows.map((row) => {
            const span = monthsBetween(row.period_from.slice(0, 7), row.period_to.slice(0, 7));
            return (
              <li key={row.id}>
                <div>
                  <b>{row.label}</b>
                  <small>{kindLabel(row)} · {monthName(row.period_from.slice(0, 7), true)} {row.period_from.slice(2, 4)}–{monthName(row.period_to.slice(0, 7), true)} {row.period_to.slice(2, 4)}{row.source_ref ? ` · ${row.source_ref}` : ""}</small>
                </div>
                <span className="fin-num">{vnd(Number(row.total_amount))}<small>{vnd(Number(row.total_amount) / span)} / month</small></span>
                <button
                  type="button"
                  className="fin-link fin-press"
                  disabled={voidAdj.isPending}
                  onClick={() => { if (window.confirm(`Remove "${row.label}" from every month?`)) voidAdj.mutate(row.id, { onError: (err) => setError(errorText(err)) }); }}
                >
                  Remove
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {!open && error ? <p className="fin-adj-error" role="alert">{error}</p> : null}
    </Panel>
  );
}

/* --------------------------------------------------------------- Variance */

function VarianceView({ month }: { month: string }) {
  const query = useVariance(monthStart(month));
  const { usd } = useFx();
  const [all, setAll] = useState(false);
  const data = query.data;
  const cur = (vnd: number | null | undefined) => usd(vnd, toMonthKey(data?.month ?? month));
  const pri = (vnd: number | null | undefined) => usd(vnd, toMonthKey(data?.prior_month ?? addMonths(month, -1)));
  const usdDelta = (line: FinanceVarianceLine) =>
    line.delta === null ? null : (cur(line.current ?? 0) ?? 0) - (pri(line.prior ?? 0) ?? 0);
  const lines = (data?.lines ?? []).filter((line) => all || line.flagged);
  const hidden = (data?.lines.length ?? 0) - (data?.lines.filter((line) => line.flagged).length ?? 0);

  return (
    <QueryState query={query} empty={!data}>
      {data ? (
        <Panel
          title="Month-on-month variance"
          note={<>{varianceSummary(data.lines, data.month, data.prior_month, (line) => signedUsd(usdDelta(line)))} Lines are flagged above {formatPct(data.materiality.pct, 0)} of last month or {D(cur(data.materiality.floor_vnd))}; revenue, payroll and EBITDA are always shown. No budget is set, so there is no budget column.</>}
          aside={hidden > 0 ? (
            <button type="button" className="fin-btn fin-press" aria-pressed={all} onClick={() => setAll((v) => !v)}>
              {all ? "Flagged only" : `Show all (${data.lines.length})`}
            </button>
          ) : null}
        >
          <div className="fin-var" role="table" aria-label="Variance by line">
            <div className="fin-var-row is-head" role="row">
              <span role="columnheader">Line</span>
              <span role="columnheader" className="fin-num">{monthName(data.month, true)}</span>
              <span role="columnheader" className="fin-num">{monthName(data.prior_month, true)}</span>
              <span role="columnheader" className="fin-num">Change</span>
              <span role="columnheader">Driver</span>
            </div>
            {lines.map((line, index) => <VarianceRow key={`${line.level}-${line.line_code}`} line={line} index={index} cur={cur} pri={pri} delta={usdDelta(line)} />)}
          </div>
        </Panel>
      ) : null}
    </QueryState>
  );
}

type ToUsd = (vnd: number | null | undefined) => number | null;

function VarianceRow({ line, index, cur, pri, delta }: { line: FinanceVarianceLine; index: number; cur: ToUsd; pri: ToUsd; delta: number | null }) {
  const tone = deltaTone(line.section, line.line_code, delta);
  const driver = driverTextUsd(line, cur, pri);
  return (
    <div className={cn("fin-var-row", line.level === "subtotal" && "is-subtotal")} role="row" style={{ ["--i" as string]: Math.min(index, 12) }}>
      <span role="cell" className="fin-var-line">{lineLabel(line.section, line.line_code, line.label)}</span>
      <span role="cell" className="fin-num" data-label="This month">{D(cur(line.current))}</span>
      <span role="cell" className="fin-num" data-label="Last month">{D(pri(line.prior))}</span>
      <span role="cell" className={cn("fin-num", `fin-tone-${tone}`)} data-label="Change">
        {signedUsd(delta)}
        {line.delta_pct != null ? <small>{formatPct(line.delta_pct, 1)}</small> : null}
      </span>
      <span role="cell" className={cn("fin-var-driver", driver?.startsWith("Driver unclear") && "is-unclear")}>{driver ?? <span className="fin-dim">Below threshold</span>}</span>
    </div>
  );
}

/* --------------------------------------------------------------- Payables */

const AGING_LABELS: Record<string, string> = { "0-30": "0–30 days", "31-60": "31–60 days", "61-90": "61–90 days", "90+": "Over 90 days" };

function PayablesView({ month }: { month: string }) {
  const query = useApRollforward(monthStart(month));
  const M = useMonthUsd(month);
  const data = query.data;
  const agingTotal = data ? data.aging.reduce((sum, bucket) => sum + bucket.amount, 0) : 0;
  const topMax = data ? Math.max(1, ...data.top_suppliers.map((s) => s.amount)) : 1;
  const sign: Record<string, string> = { additions: "+", payments: "−", adjustments: "−" };

  return (
    <QueryState query={query} empty={!data}>
      {data ? (
        <>
          <Panel
            title="Payables roll-forward"
            note="Approved payment requests not yet paid. Pending requests are not liabilities until approved."
            aside={<span className={cn("fin-chip", data.foot.pass ? "is-good" : "is-bad")}>{data.foot.pass ? <><CheckCircle2 aria-hidden /> Ties out</> : <><XCircle aria-hidden /> Gap {M(data.foot.unexplained_delta)}</>}</span>}
          >
            <ol className="fin-roll">
              {data.lines.map((line, index) => (
                <li key={line.code} className={cn(`is-${line.code}`)} style={{ ["--i" as string]: index }}>
                  <div>
                    <span>{sign[line.code] ? <i aria-hidden>{sign[line.code]}</i> : null}{rollLabel(line.code, line.label)}</span>
                    <small title={line.ties_to}>{rollSource(line.code, month)}</small>
                  </div>
                  <b className="fin-num">{M(line.amount)}</b>
                </li>
              ))}
            </ol>
            {data.flags.includes("adjustments_not_tracked") ? <p className="fin-foot">Rejections after approval carry no timestamp yet, so adjustments show as zero.</p> : null}
          </Panel>

          <div className="fin-grid">
            <Panel title="Aging" note={`${M(agingTotal)} open at the end of ${monthName(month)}, by age of the request.`}>
              <div className="fin-stack" role="img" aria-label={data.aging.map((b) => `${AGING_LABELS[b.bucket]} ${M(b.amount)}`).join(", ")}>
                {data.aging.map((bucket) => (
                  <span key={bucket.bucket} className={`is-${bucket.bucket.replace("+", "p")}`} style={{ flexGrow: bucket.amount || 0.0001 }} />
                ))}
              </div>
              <ul className="fin-aging">
                {data.aging.map((bucket) => (
                  <li key={bucket.bucket}>
                    <i className={`is-${bucket.bucket.replace("+", "p")}`} aria-hidden />
                    <span>{AGING_LABELS[bucket.bucket]}</span>
                    <span className="fin-dim">{bucket.count} req.</span>
                    <b className="fin-num">{M(bucket.amount)}</b>
                  </li>
                ))}
              </ul>
              {data.overdue.count > 0 ? (
                <p className="fin-foot is-bad">{data.overdue.count} requests ({M(data.overdue.amount)}) are older than {data.overdue.days_threshold} days.</p>
              ) : null}
            </Panel>
            <Panel title="Largest balances" note="Suppliers by open amount at month end.">
              <ol className="fin-rank">
                {data.top_suppliers.map((supplier, index) => (
                  <li key={supplier.supplier_id ?? supplier.supplier_name} style={{ ["--i" as string]: index }}>
                    <span className="fin-rank-fill" style={{ transform: `scaleX(${supplier.amount / topMax})` }} aria-hidden />
                    <span className="fin-rank-name">{supplier.supplier_name}</span>
                    <span className="fin-dim">{supplier.count}</span>
                    <b className="fin-num">{M(supplier.amount)}</b>
                  </li>
                ))}
              </ol>
            </Panel>
          </div>
        </>
      ) : null}
    </QueryState>
  );
}

/** Where each roll-forward line comes from, in words; the raw query stays in the tooltip. */
function rollSource(code: string, month: string): string {
  const start = `1 ${monthName(month, true)}`;
  const next = `1 ${monthName(addMonths(month, 1), true)}`;
  return (
    {
      opening: `Approved requests raised before ${start} and unpaid on that day.`,
      additions: `Approved requests raised from ${start} to month end.`,
      payments: "Approved requests marked paid during the month.",
      adjustments: "Requests rejected after approval during the month.",
      closing_computed: "Opening plus new requests, less payments and adjustments. Never plugged.",
      closing_actual: `Approved requests raised before ${next} and unpaid on that day.`,
    } as Record<string, string>
  )[code] ?? "";
}

function rollLabel(code: string, fallback: string): string {
  return (
    {
      opening: "Opening balance",
      additions: "New approved requests",
      payments: "Payments made",
      adjustments: "Adjustments",
      closing_computed: "Closing balance, computed",
      closing_actual: "Closing balance, per requests",
    } as Record<string, string>
  )[code] ?? fallback;
}

/* --------------------------------------------------------------- Accruals */

const ACCRUAL_FLAGS: Record<string, string> = {
  no_history: "No classified history yet; the basis needs at least one complete month.",
  no_current_bookings: "Nothing booked this month yet.",
  future_period: "Future month.",
};

function AccrualsView({ month }: { month: string }) {
  const query = useAccrualSchedule(monthStart(month));
  const { usd } = useFx();
  const data = query.data;
  const total = data?.policies.reduce((sum, p) => sum + (p.accrual ?? 0), 0) ?? 0;
  return (
    <QueryState query={query} empty={!data}>
      {data ? (
        <Panel
          title="Accrual schedule"
          note="Drafts for controller approval. Nothing is posted to the ledger; each entry reverses on day 1 of next month."
          aside={<span className="fin-chip">Draft — not posted</span>}
        >
          <div className="fin-acc">
            {data.policies.map((policy, index) => <AccrualRow key={policy.code} policy={policy} index={index} month={month} />)}
          </div>
          <div className="fin-acc-total">
            <span>Total proposed accruals</span>
            <b className="fin-num"><CountUp value={usd(total, month)} format={D} /></b>
          </div>
        </Panel>
      ) : null}
    </QueryState>
  );
}

function AccrualRow({ policy, index, month }: { policy: FinanceAccrualPolicy; index: number; month: string }) {
  const [open, setOpen] = useState(false);
  const M = useMonthUsd(month);
  return (
    <div className="fin-acc-row" style={{ ["--i" as string]: index }}>
      <div className="fin-acc-main">
        <div>
          <b>{policy.name_en}</b>
          <small>{policy.basis_method === "payroll_last_month" ? "Basis: last month's payroll" : "Basis: average of the last three months"}</small>
        </div>
        <dl>
          <div><dt>Basis</dt><dd className="fin-num">{M(policy.basis)}</dd></div>
          <div><dt>Booked</dt><dd className="fin-num">{M(policy.already_booked)}</dd></div>
          <div><dt>Accrue</dt><dd className="fin-num is-strong">{M(policy.accrual)}</dd></div>
        </dl>
      </div>
      {policy.flags.length ? <p className="fin-acc-flags">{policy.flags.map((flag) => ACCRUAL_FLAGS[flag] ?? flag).join(" ")}</p> : null}
      {policy.draft_je ? (
        <>
          <button type="button" className="fin-link fin-press" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? "Hide journal entry" : "Show draft journal entry"}
          </button>
          <div className={cn("fin-je", open && "is-open")} aria-hidden={!open}>
            <div className="fin-je-inner">
              <div><span>Dr {policy.draft_je.debit}</span><b className="fin-num">{M(policy.draft_je.amount)}</b></div>
              <div className="is-cr"><span>Cr {policy.draft_je.credit}</span><b className="fin-num">{M(policy.draft_je.amount)}</b></div>
              <p>{policy.draft_je.memo}</p>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ Close */

const CHECK_ICON = { pass: CheckCircle2, warn: AlertTriangle, fail: XCircle, info: Info };

function CloseView({ month, query }: { month: string; query: ReturnType<typeof useCloseChecklist> }) {
  const data = query.data;
  const progress = data ? closeProgress(data.checks) : null;
  return (
    <QueryState query={query} empty={!data}>
      {data && progress ? (
        <Panel title={`Close checklist · ${monthName(month)}`} note="Read-only checks. Fix the source records; the list updates on reload.">
          <div className="fin-progress">
            <div className="fin-progress-top">
              <span><b className="fin-num">{progress.pass}</b> of {progress.total} checks pass</span>
              <span className="fin-dim">{progress.attention ? `${progress.attention} need attention` : "Ready for review"}</span>
            </div>
            <div className="fin-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.pass}>
              <span style={{ transform: `scaleX(${progress.total ? progress.pass / progress.total : 0})` }} />
            </div>
          </div>
          <ul className="fin-checks">
            {data.checks.map((check, index) => <CheckRow key={check.code} check={check} index={index} month={month} />)}
          </ul>
        </Panel>
      ) : null}
    </QueryState>
  );
}

function CheckRow({ check, index, month }: { check: FinanceCloseCheck; index: number; month: string }) {
  const Icon = CHECK_ICON[check.status];
  const M = useMonthUsd(month);
  return (
    <li className={`fin-check is-${check.status}`} style={{ ["--i" as string]: index }}>
      <Icon aria-hidden />
      <div>
        <b>{check.title_en}</b>
        <p>{checkDetail(check, M)}</p>
      </div>
      <span className="sr-only">Status: {check.status}</span>
    </li>
  );
}

function checkDetail(check: FinanceCloseCheck, M: (vnd: number | null | undefined) => string): string {
  const v = (check.value ?? {}) as Record<string, number | boolean | null>;
  const n = (key: string) => (typeof v[key] === "number" ? (v[key] as number) : null);
  switch (check.code) {
    case "REVENUE_CONTROLLED":
      return `${n("approved_lines") ?? 0} approved lines, ${M(n("approved_amount"))}${n("pending_lines") ? `; ${n("pending_lines")} still pending` : ""}.`;
    case "EXPENSE_COVERAGE":
      return `${formatPct(n("classified_pct"), 0) ?? "—"} of ${M(n("expense_total"))} classified; target ${formatPct(n("target"), 0) ?? "—"}.`;
    case "REVIEW_QUEUE":
      return n("line_count") ? `${n("line_count")} lines (${M(n("amount"))}) waiting for classification review.` : "Nothing waiting for review.";
    case "PAYROLL_RECORDED":
      return n("payout_count") ? `${n("payout_count")} payouts, ${M(n("amount"))}.` : "No salary payout recorded for this month.";
    case "PAYROLL_DOUBLE_COUNT":
      return n("c6_expense_lines") ? `${n("c6_expense_lines")} payroll expense lines overlap the payouts; check before closing.` : "Payouts and payroll expense lines do not overlap.";
    case "AP_OVERDUE":
      return n("count") ? `${n("count")} approved requests (${M(n("amount"))}) unpaid for more than ${n("days_threshold")} days.` : "No approved request is overdue.";
    case "AP_ROLLFORWARD_FOOT":
      return v.pass ? "Opening plus activity ties to the closing balance." : `Unexplained gap of ${M(n("unexplained_delta"))}.`;
    case "LEGACY_CATEGORIES":
      return n("line_count") ? `${n("line_count")} lines (${M(n("amount"))}) still on retired categories.` : "Nothing left on retired categories.";
    case "BUDGET":
      return "No budget is set, so variance compares with last month only.";
    case "COLLECTIONS":
      return "Customer collections are not recorded yet, so receivables are not reported.";
    default:
      return check.detail_en;
  }
}

