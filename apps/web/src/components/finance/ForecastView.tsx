import { useMemo, useState, type FormEvent } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, Info, RotateCw, Trash2, XCircle } from "lucide-react";
import { Link } from "react-router-dom";

import { useCashForecastInputs, useDeleteCashItem, useSaveCashItem, useSaveCashSettings } from "@/hooks/useFinance";
import { buildCashForecast } from "@/lib/finance/cash-forecast";
import type {
  FinanceCashForecastInputs,
  FinanceCashForecastResult,
  FinanceCashForecastWeek,
  FinanceCashItemDirection,
  FinanceCashSettings,
} from "@/lib/finance/types";
import { cn } from "@/lib/utils";

/**
 * Cash forecast: today's cash, expected money in and out week by week
 * (migration 20261211180000). Estimates only; nothing here changes the books.
 */

type Usd = (vnd: number | null | undefined) => string;

const vndFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const vnd = (value: number) => `${vndFormat.format(value)} ₫`;
const day = (value: string) =>
  new Date(`${value}T00:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const digits = (text: string): number | null => {
  const only = text.replace(/[^\d]/g, "");
  return only ? Number(only) : null;
};
const grouped = (text: string) => {
  const value = digits(text);
  return value === null ? "" : vndFormat.format(value);
};

function errorText(error: unknown): string {
  const message = (error as { message?: string })?.message ?? String(error);
  if (/insufficient_privilege|permission denied/i.test(message)) {
    return "You can view Finance but not change it. Ask the owner for Cost classification edit access.";
  }
  return message;
}

export function ForecastView({ usd }: { usd: Usd }) {
  const query = useCashForecastInputs();
  const [weeks, setWeeks] = useState(8);

  if (query.isLoading) {
    return <div className="fin-loading" aria-busy="true" aria-label="Loading"><span /><span /><span /></div>;
  }
  if (query.error || !query.data) {
    const denied = /insufficient_privilege|permission/i.test((query.error as { message?: string })?.message ?? "");
    return (
      <div className="fin-error" role="alert">
        <XCircle aria-hidden />
        <div>
          <b>{denied ? "You don't have access to the cash forecast." : "Couldn't load the forecast."}</b>
          <p>{denied ? "Ask the owner for Finance view access." : "Nothing was changed. Check the connection and try again."}</p>
        </div>
        {!denied ? <button type="button" className="fin-btn fin-press" onClick={() => query.refetch()}><RotateCw aria-hidden /> Retry</button> : null}
      </div>
    );
  }
  return <Forecast inputs={query.data} weeks={weeks} setWeeks={setWeeks} usd={usd} />;
}

function Forecast({ inputs, weeks, setWeeks, usd }: { inputs: FinanceCashForecastInputs; weeks: number; setWeeks: (n: number) => void; usd: Usd }) {
  const result = useMemo(() => buildCashForecast(inputs, { weeks }), [inputs, weeks]);
  const hasBalance = result.weeks[0]?.closing !== null;
  const scale = Math.max(1, ...result.weeks.map((week) => Math.abs((hasBalance ? week.closing : week.net) ?? 0)));
  const short = result.weeks.find((week) => week.start === result.firstShortWeek);
  const excluded = result.excludedPayables;

  return (
    <>
      <CashToday inputs={inputs} stale={result.openingBalanceStale} hasBalance={hasBalance} />

      {hasBalance && result.lowest ? (
        <div className={cn("fin-bank-msg", short ? "is-bad" : "is-good")} role="status" data-forecast-verdict>
          {short ? <AlertTriangle aria-hidden /> : <CheckCircle2 aria-hidden />}
          <p>
            {short ? (
              <><b>Cash drops below your {vnd(inputs.settings.min_cash)} minimum in the week of {day(short.start)}.</b> Lowest point: {vnd(result.lowest.closing)}, week of {day(result.lowest.start)}.</>
            ) : (
              <><b>Cash stays above your minimum for {weeks} weeks.</b> Lowest point: {vnd(result.lowest.closing)}, week of {day(result.lowest.start)}.</>
            )}
          </p>
        </div>
      ) : null}

      <section className="fin-panel">
        <div className="fin-panel-h">
          <div>
            <h2>{hasBalance ? "Cash at the end of each week" : "Money in minus money out"}</h2>
            <p>An estimate from today, whatever month is selected above. Tap a week for the detail.</p>
          </div>
          <div className="fin-bank-sides fin-fc-range" role="group" aria-label="Forecast length">
            {[8, 13].map((n) => (
              <button key={n} type="button" className="fin-press" aria-pressed={weeks === n} onClick={() => setWeeks(n)}>{n} weeks</button>
            ))}
          </div>
        </div>
        <ul className="fin-bank-list">
          {result.weeks.map((week) => <WeekRow key={week.start} week={week} scale={scale} hasBalance={hasBalance} usd={usd} />)}
        </ul>
      </section>

      <Expected inputs={inputs} usd={usd} />

      {excluded.count > 0 ? (
        <div className="fin-notice" role="note" data-forecast-excluded>
          <Info aria-hidden />
          <p>
            <b>{excluded.count} old payment requests ({vnd(excluded.total)}) are not counted.</b> They're still marked pending after{" "}
            {inputs.settings.pending_max_age_days} days. <Link to="/payment-requests">Review them in Payment requests</Link>.
          </p>
        </div>
      ) : null}

      <Assumptions inputs={inputs} result={result} />
    </>
  );
}

function CashToday({ inputs, stale, hasBalance }: { inputs: FinanceCashForecastInputs; stale: boolean; hasBalance: boolean }) {
  const save = useSaveCashSettings();
  const [editing, setEditing] = useState(false);
  const [amount, setAmount] = useState("");
  const { settings, bank_balance: bank } = inputs;
  const value = digits(amount);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value === null) return;
    save.mutate(
      { ...settings, opening_cash: value, opening_date: inputs.today },
      { onSuccess: () => { setEditing(false); setAmount(""); } },
    );
  };

  if (hasBalance && !editing) {
    return (
      <section className="fin-panel fin-fc-cash">
        <div>
          <span>Cash you have</span>
          <b className="fin-num">{vnd(settings.opening_cash ?? 0)}</b>
          <small>bank and cash box, entered {settings.opening_date === inputs.today ? "today" : day(settings.opening_date ?? inputs.today)}</small>
        </div>
        <button type="button" className="fin-btn fin-press" onClick={() => setEditing(true)}>Update</button>
      </section>
    );
  }

  return (
    <section className="fin-panel">
      <div className="fin-panel-h">
        <div>
          <h2>How much cash do you have today?</h2>
          <p>
            Bank accounts plus the cash box. {stale && settings.opening_date ? `The last figure is from ${day(settings.opening_date)}, too old to use.` : "Without it the forecast can't show a balance."}
          </p>
        </div>
      </div>
      <form className="fin-bank-note fin-fc-cashform" onSubmit={submit}>
        <input inputMode="numeric" value={amount} placeholder="Amount in ₫" aria-label="Cash you have today" onChange={(e) => { setAmount(grouped(e.target.value)); save.reset(); }} />
        <button type="submit" className="fin-bank-primary fin-press" disabled={value === null || save.isPending}>{save.isPending ? "Saving…" : "Save"}</button>
        {editing ? <button type="button" className="fin-btn fin-press" onClick={() => setEditing(false)}>Cancel</button> : null}
      </form>
      {bank && bank.amount > 0 ? (
        <button type="button" className="fin-fc-suggest fin-press" onClick={() => setAmount(vndFormat.format(Math.round(bank.amount)))}>
          Use the bank statement balance: {vnd(bank.amount)}{bank.date ? ` on ${day(bank.date)}` : ""}
        </button>
      ) : null}
      {save.error ? <p className="fin-tone-bad" role="alert">{errorText(save.error)}</p> : null}
    </section>
  );
}

function WeekRow({ week, scale, hasBalance, usd }: { week: FinanceCashForecastWeek; scale: number; hasBalance: boolean; usd: Usd }) {
  const [open, setOpen] = useState(false);
  const main = (hasBalance ? week.closing : week.net) ?? 0;
  const bad = hasBalance ? week.belowMin === true : week.net < 0;
  const moneyOut = week.outSuppliers + week.outPayroll + week.outOther;
  const detail: [string, number][] = [
    ["Business customers", week.inB2b],
    ["Dealers, shops and other income", week.inOther],
    ["Suppliers and running costs", -week.outSuppliers],
    ["Salaries", -week.outPayroll],
    ["Other expected payments", -week.outOther],
  ];
  return (
    <li data-week-row>
      <button type="button" className="fin-fc-week fin-press" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="fin-fc-dates">{day(week.start)} – {day(week.end)}</span>
        <b className={cn("fin-num", bad && "is-bad")}>{usd(main)}</b>
        <ChevronDown aria-hidden className={cn(open && "is-open")} />
        <span className="fin-fc-track" aria-hidden><i className={cn(bad && "is-bad")} style={{ transform: `scaleX(${Math.max(0.01, Math.abs(main) / scale)})` }} /></span>
        <small>In {usd(week.inSales)} · out {usd(moneyOut)}</small>
      </button>
      {open ? (
        <dl className="fin-fc-detail">
          {detail.filter(([, amount]) => amount !== 0).map(([label, amount]) => (
            <div key={label}><dt>{label}</dt><dd className="fin-num">{amount > 0 ? "+" : "−"}{vnd(Math.abs(amount))}</dd></div>
          ))}
          <div className="is-total"><dt>{hasBalance ? "Cash at end of week" : "Change this week"}</dt><dd className="fin-num">{main < 0 ? "−" : ""}{vnd(Math.abs(main))}</dd></div>
        </dl>
      ) : null}
    </li>
  );
}

function Expected({ inputs, usd }: { inputs: FinanceCashForecastInputs; usd: Usd }) {
  const save = useSaveCashItem();
  const remove = useDeleteCashItem();
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [direction, setDirection] = useState<FinanceCashItemDirection>("out");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState("");
  const [monthly, setMonthly] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const value = digits(amount);
  const valid = label.trim().length > 0 && value !== null && value > 0 && date !== "";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    save.mutate(
      { label: label.trim(), direction, amount: value!, due_date: date, repeat: monthly ? "monthly" : "none" },
      { onSuccess: () => { setLabel(""); setAmount(""); setDate(""); setMonthly(false); setOpen(false); } },
    );
  };
  const items = inputs.items.filter((item) => item.repeat === "monthly" || item.due_date >= inputs.today);

  return (
    <section className="fin-panel">
      <div className="fin-panel-h">
        <div>
          <h2>Expected payments and income</h2>
          <p>Add what the history can't know: Tết bonus, taxes, a loan, a big order.</p>
        </div>
        <button type="button" className="fin-btn fin-press" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{open ? "Close" : "Add"}</button>
      </div>
      {open ? (
        <form className="fin-bank-drawer fin-fc-form" onSubmit={submit} aria-label="Add expected item">
          <label className="fin-dealer-field"><span>What is it</span><input value={label} maxLength={120} placeholder="Tết bonus" onChange={(e) => setLabel(e.target.value)} /></label>
          <label className="fin-dealer-field"><span>Type</span>
            <select value={direction} onChange={(e) => setDirection(e.target.value as FinanceCashItemDirection)}>
              <option value="out">Money out</option>
              <option value="in">Money in</option>
            </select>
          </label>
          <label className="fin-dealer-field"><span>Amount (₫)</span><input inputMode="numeric" value={amount} onChange={(e) => setAmount(grouped(e.target.value))} /></label>
          <label className="fin-dealer-field"><span>Date</span><input type="date" value={date} min={inputs.today} onChange={(e) => setDate(e.target.value)} /></label>
          <label className="fin-dealer-check"><input type="checkbox" checked={monthly} onChange={(e) => setMonthly(e.target.checked)} /><span>Every month</span></label>
          <button type="submit" className="fin-bank-primary fin-press" disabled={!valid || save.isPending}>{save.isPending ? "Saving…" : "Add to forecast"}</button>
          {save.error ? <p className="fin-tone-bad" role="alert">{errorText(save.error)}</p> : null}
        </form>
      ) : null}
      {items.length ? (
        <ul className="fin-bank-list">
          {items.map((item) => (
            <li key={item.id} className="fin-bank-row">
              <span className="fin-bank-date">{day(item.due_date)}</span>
              <div className="fin-bank-what">
                <span>{item.label}</span>
                <small>{item.direction === "in" ? "Money in" : "Money out"}{item.repeat === "monthly" ? " · every month" : ""}</small>
              </div>
              <div className="fin-bank-amount">
                <b className="fin-num">{item.direction === "in" ? "+" : "−"}{usd(item.amount)}</b>
                <small className="fin-num">{vnd(item.amount)}</small>
              </div>
              <button
                type="button"
                className="fin-btn fin-press fin-bank-open"
                disabled={remove.isPending}
                onClick={() => (confirming === item.id ? remove.mutate(item.id) : setConfirming(item.id))}
              >
                <Trash2 aria-hidden /> {confirming === item.id ? "Confirm" : "Remove"}
              </button>
            </li>
          ))}
        </ul>
      ) : !open ? <p className="fin-dim fin-fc-none">Nothing added yet.</p> : null}
      {remove.error ? <p className="fin-tone-bad" role="alert">{errorText(remove.error)}</p> : null}
    </section>
  );
}

function Assumptions({ inputs, result }: { inputs: FinanceCashForecastInputs; result: FinanceCashForecastResult }) {
  const save = useSaveCashSettings();
  const { settings } = inputs;
  const a = result.assumptions;
  const [min, setMin] = useState(vndFormat.format(settings.min_cash));
  const [b2b, setB2b] = useState(String(settings.b2b_delay_days));
  const [other, setOther] = useState(String(settings.other_delay_days));
  const [payroll, setPayroll] = useState(settings.payroll_monthly_override === null ? "" : vndFormat.format(settings.payroll_monthly_override));
  const [days, setDays] = useState(settings.payroll_days.join(", "));
  const [age, setAge] = useState(String(settings.pending_max_age_days));
  const payDays = days.split(/[^\d]+/).filter(Boolean).map(Number);
  const within = (text: string, max: number) => /^\d+$/.test(text.trim()) && Number(text) <= max;
  const valid = digits(min) !== null && within(b2b, 90) && within(other, 90) && within(age, 365)
    && payDays.length >= 1 && payDays.length <= 4 && payDays.every((d) => d >= 1 && d <= 28);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    const next: FinanceCashSettings = {
      ...settings,
      min_cash: digits(min)!,
      b2b_delay_days: Number(b2b),
      other_delay_days: Number(other),
      payroll_monthly_override: digits(payroll),
      payroll_days: payDays,
      pending_max_age_days: Number(age),
    };
    save.mutate(next);
  };

  return (
    <details className="fin-panel fin-bank-fold">
      <summary>How this is estimated</summary>
      <ul className="fin-notes">
        <li>Business customers: about {vnd(a.weeklySalesB2b)} of sales a week, paid {settings.b2b_delay_days} days later.</li>
        <li>Dealers, shops and others: about {vnd(a.weeklySalesOther)} a week, paid after {settings.other_delay_days} days.</li>
        <li>Suppliers and running costs: the higher of requests falling due and the recent average of {vnd(a.weeklySupplierRunRate)} a week.</li>
        <li>Salaries: {vnd(a.payrollMonthly)} a month, paid on day {settings.payroll_days.join(" and ")}.</li>
      </ul>
      <form className="fin-fc-settings" onSubmit={submit} aria-label="Forecast settings">
        <label className="fin-dealer-field"><span>Warn me below (₫)</span><input inputMode="numeric" value={min} onChange={(e) => { setMin(grouped(e.target.value)); save.reset(); }} /></label>
        <label className="fin-dealer-field"><span>Salaries per month (₫)</span><input inputMode="numeric" value={payroll} placeholder={`Estimate: ${vndFormat.format(a.payrollMonthly)}`} onChange={(e) => { setPayroll(grouped(e.target.value)); save.reset(); }} /></label>
        <label className="fin-dealer-field"><span>Pay days of the month</span><input value={days} onChange={(e) => { setDays(e.target.value); save.reset(); }} /></label>
        <label className="fin-dealer-field"><span>Business customers pay after (days)</span><input inputMode="numeric" value={b2b} onChange={(e) => { setB2b(e.target.value); save.reset(); }} /></label>
        <label className="fin-dealer-field"><span>Others pay after (days)</span><input inputMode="numeric" value={other} onChange={(e) => { setOther(e.target.value); save.reset(); }} /></label>
        <label className="fin-dealer-field"><span>Count pending requests up to (days old)</span><input inputMode="numeric" value={age} onChange={(e) => { setAge(e.target.value); save.reset(); }} /></label>
        <button type="submit" className="fin-bank-primary fin-press" disabled={!valid || save.isPending}>{save.isPending ? "Saving…" : "Save settings"}</button>
        {save.isSuccess ? <p className="fin-tone-good" role="status">Saved.</p> : null}
        {save.error ? <p className="fin-tone-bad" role="alert">{errorText(save.error)}</p> : null}
      </form>
    </details>
  );
}
