import { useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Info, RotateCw, XCircle } from "lucide-react";

import {
  useDealerAssignCredit,
  useDealerKeyPreview,
  useDealerReceivables,
  useDealerRecordCash,
  useDealerSetOpening,
  useDealerVoidCash,
} from "@/hooks/useFinance";
import { suggestPayerKey } from "@/lib/finance/dealer-receipts";
import { monthEnd } from "@/lib/finance/format";
import type {
  FinanceDealerPicker,
  FinanceDealerReceivableRow,
  FinanceDealerReceivables,
  FinanceDealerRecentReceipt,
  FinanceDealerToAssignRow,
} from "@/lib/finance/types";
import { cn } from "@/lib/utils";

/**
 * Dealer money: bank credits and cash tied to the paying dealer, and what each
 * dealer still owes (migration 20261211090000). Money is only assigned
 * automatically on a dealer phone or a payer text the user confirmed before.
 */

type Usd = (vnd: number | null | undefined) => string;

const vndFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const vnd = (value: number) => `${vndFormat.format(value)} ₫`;
const day = (value: string) =>
  new Date(`${value}T00:00:00`).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
const todayVN = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date());
/** "1.500.000", "1,500,000" and "-200000" all read as whole đồng. */
const parseVnd = (text: string): number | null => {
  const digits = text.replace(/[^\d]/g, "");
  if (!digits) return null;
  return text.trim().startsWith("-") ? -Number(digits) : Number(digits);
};

const ERRORS: Record<string, string> = {
  insufficient_privilege: "You can view Finance but not change it. Ask the owner for Cost classification edit access.",
  remember_key_not_distinctive: "That text is too general to remember. Use the payer's name, phone or account number.",
  remember_key_not_in_line: "That text is not in this transfer.",
  remember_key_too_short: "Use at least 6 characters.",
  opening_before_statement: "The start date can't be earlier than the first uploaded statement.",
  received_date_in_future: "The date can't be in the future.",
  invalid_amount: "Enter an amount above zero.",
};

function errorText(error: unknown): string {
  const message = (error as { message?: string })?.message ?? String(error);
  const known = Object.keys(ERRORS).find((code) => message.includes(code));
  if (known) return ERRORS[known];
  if (/permission denied/i.test(message)) return ERRORS.insufficient_privilege;
  return message;
}

export function DealerView({ month, usd }: { month: string; usd: Usd }) {
  const today = todayVN();
  const asOf = monthEnd(month) < today ? monthEnd(month) : today;
  const query = useDealerReceivables(asOf);

  if (query.isLoading) {
    return <div className="fin-loading" aria-busy="true" aria-label="Loading"><span /><span /><span /></div>;
  }
  if (query.error || !query.data) {
    const denied = /insufficient_privilege|permission/i.test((query.error as { message?: string })?.message ?? "");
    return (
      <div className="fin-error" role="alert">
        <XCircle aria-hidden />
        <div>
          <b>{denied ? "You don't have access to dealer balances." : "Couldn't load dealer balances."}</b>
          <p>{denied ? "Ask the owner for Finance view access." : "Nothing was changed. Check the connection and try again."}</p>
        </div>
        {!denied ? <button type="button" className="fin-btn fin-press" onClick={() => query.refetch()}><RotateCw aria-hidden /> Retry</button> : null}
      </div>
    );
  }
  return <Dealers data={query.data} usd={usd} />;
}

function Dealers({ data, usd }: { data: FinanceDealerReceivables; usd: Usd }) {
  const { totals, to_assign: waiting } = data;
  const rows = data.receivables;
  const receipts = data.recent_receipts.filter((receipt) => receipt.status !== "void");
  const accounts = data.statement_accounts ?? [];

  return (
    <>
      {!data.statement_through ? (
        <div className="fin-notice" role="note">
          <Info aria-hidden />
          <p><b>No bank statement uploaded yet.</b> Balances show sales minus cash you record. Upload a statement to count bank transfers.</p>
        </div>
      ) : data.effective_as_of < data.as_of ? (
        <div className="fin-notice" role="note">
          <Info aria-hidden />
          <p>
            <b>Balances run to {day(data.effective_as_of)}</b>, the last day covered by{" "}
            {accounts.length > 1 ? "every bank account" : "the uploaded statement"}. Upload newer statements to bring them forward.
          </p>
        </div>
      ) : null}
      {data.cash_after_statement_count > 0 ? (
        <div className="fin-notice" role="note">
          <Info aria-hidden />
          <p>{data.cash_after_statement_count} cash receipt{data.cash_after_statement_count > 1 ? "s" : ""} ({vnd(data.cash_after_statement)}) dated after that day will count once a newer statement is uploaded.</p>
        </div>
      ) : null}

      <div className="fin-bank-kpis" aria-label="Dealer totals">
        <div><span>Still owed</span><b className="fin-num">{usd(totals.balance)}</b><small>{totals.dealer_count} dealers</small></div>
        <div><span>Sales</span><b className="fin-num">{usd(totals.sales)}</b><small>to {day(data.effective_as_of)}</small></div>
        <div><span>Received</span><b className="fin-num">{usd(totals.received)}</b><small>bank and cash</small></div>
        <div className={waiting.length ? "is-attention" : undefined}><span>To assign</span><b className="fin-num">{waiting.length}{data.to_assign_truncated ? "+" : ""}</b><small>money-in lines</small></div>
      </div>

      {data.statement_through ? (
        <section className="fin-panel">
          <div className="fin-panel-h">
            <div>
              <h2>Money in to assign <span className={cn("fin-bank-count", waiting.length > 0 && "is-bad")}>{waiting.length}</span></h2>
              <p>Say who paid. The app can remember the payer for next time.</p>
            </div>
          </div>
          {waiting.length ? (
            <ShowMore items={waiting} step={15} render={(line) => <AssignRow key={line.line_id} line={line} dealers={data.dealers} usd={usd} />} />
          ) : <p className="fin-bank-clear"><CheckCircle2 aria-hidden /> Every transfer in is assigned.</p>}
        </section>
      ) : null}

      <section className="fin-panel">
        <div className="fin-panel-h">
          <div>
            <h2>Who still owes</h2>
            <p>Old debt + sales − money received. Tap a dealer to add old debt or record cash.</p>
          </div>
        </div>
        {totals.without_opening > 0 ? (
          <div className="fin-bank-msg is-warn fin-dealer-warn">
            <AlertTriangle aria-hidden />
            <p>{totals.without_opening} dealer{totals.without_opening > 1 ? "s have" : " has"} no old debt entered, so their balance only covers the period shown.</p>
          </div>
        ) : null}
        {rows.length ? (
          <ShowMore items={rows} step={15} render={(row) => <BalanceRow key={row.customer_id} row={row} statementFrom={data.statement_from} usd={usd} />} />
        ) : <p className="fin-empty">No dealer sales in this period.</p>}
        {data.unattributed_sales > 0 ? (
          <p className="fin-bank-more">{vnd(data.unattributed_sales)} of dealer sales couldn't be tied to a dealer and isn't in this list.</p>
        ) : null}
      </section>

      {receipts.length ? (
        <details className="fin-panel fin-bank-fold">
          <summary>Recent money received <span className="fin-bank-count">{receipts.length}</span></summary>
          <ShowMore items={receipts} step={20} render={(receipt) => <ReceiptRow key={receipt.id} receipt={receipt} usd={usd} />} />
        </details>
      ) : null}
    </>
  );
}

function ShowMore<T>({ items, step, render }: { items: T[]; step: number; render: (item: T) => ReactNode }) {
  const [count, setCount] = useState(step);
  return (
    <>
      <ul className="fin-bank-list">{items.slice(0, count).map(render)}</ul>
      {items.length > count ? (
        <button type="button" className="fin-btn fin-press fin-dealer-more" onClick={() => setCount((n) => n + step)}>
          Show {Math.min(step, items.length - count)} more of {items.length}
        </button>
      ) : null}
    </>
  );
}

function Money({ value, usd, tone }: { value: number; usd: Usd; tone?: "bad" | "good" }) {
  return (
    <div className="fin-bank-amount">
      <b className={cn("fin-num", tone === "bad" && "fin-tone-bad", tone === "good" && "fin-tone-good")}>{usd(value)}</b>
      <small className="fin-num">{vnd(value)}</small>
    </div>
  );
}

type Choice = { customerId: string | null; notDealer: boolean };

function AssignRow({ line, dealers, usd }: { line: FinanceDealerToAssignRow; dealers: FinanceDealerPicker[]; usd: Usd }) {
  const suggestedKey = suggestPayerKey(line.description, line.counterparty);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [remember, setRemember] = useState(Boolean(suggestedKey));
  const [key, setKey] = useState(suggestedKey ?? "");
  const assign = useDealerAssignCredit();
  const ready = Boolean(choice && (choice.notDealer || choice.customerId));
  const wantsKey = ready && remember && key.trim().length >= 6;
  const preview = useDealerKeyPreview(wantsKey ? key.trim() : null, choice?.customerId ?? null, line.line_id);
  const keyProblem = remember && ready ? (key.trim().length < 6 ? ERRORS.remember_key_too_short : preview.error ? errorText(preview.error) : null) : null;
  const others = preview.data?.matching_lines ?? 0;

  const confirm = () => {
    if (!choice || !ready) return;
    assign.mutate({
      lineId: line.line_id,
      action: choice.notDealer ? "not_dealer" : "assign",
      customerId: choice.customerId,
      rememberKey: remember ? key.trim() : null,
    });
  };

  return (
    <li className="fin-bank-item" data-assign-row>
      <div className="fin-bank-row">
        <span className="fin-bank-date">{day(line.txn_date)}</span>
        <div className="fin-bank-what"><span>{line.description || line.counterparty || "No description"}</span></div>
        <Money value={line.amount} usd={usd} />
        <button type="button" className="fin-btn fin-press fin-bank-open" aria-expanded={Boolean(choice)} onClick={() => setChoice(choice ? null : { customerId: null, notDealer: false })}>
          {choice ? "Close" : "Assign"}
        </button>
      </div>
      {!choice && line.suggestions.length ? (
        <div className="fin-dealer-chips">
          {line.suggestions.map((suggestion) => (
            <button key={suggestion.customer_id} type="button" className="fin-dealer-chip fin-press" onClick={() => setChoice({ customerId: suggestion.customer_id, notDealer: false })}>
              {suggestion.customer_name}
              <small>{suggestion.reason === "name" ? "name matches" : "amount matches"}</small>
            </button>
          ))}
        </div>
      ) : null}
      {choice ? (
        <div className="fin-bank-drawer">
          <label className="fin-dealer-field">
            <span>Paid by</span>
            <select
              value={choice.notDealer ? "none" : choice.customerId ?? ""}
              onChange={(event) => setChoice(event.target.value === "none" ? { customerId: null, notDealer: true } : { customerId: event.target.value || null, notDealer: false })}
            >
              <option value="">Choose a dealer…</option>
              <option value="none">Not a dealer</option>
              {dealers.map((dealer) => <option key={dealer.id} value={dealer.id}>{dealer.name}</option>)}
            </select>
          </label>
          <label className="fin-dealer-check">
            <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
            <span>Remember this payer next time</span>
          </label>
          {remember ? (
            <label className="fin-dealer-field">
              <span>Recognise transfers containing</span>
              <input value={key} maxLength={120} placeholder="Payer name, phone or account number" onChange={(event) => setKey(event.target.value)} />
            </label>
          ) : null}
          {keyProblem ? <p className="fin-tone-bad" role="alert">{keyProblem}</p> : null}
          {wantsKey && preview.data ? (
            <p className="fin-dim" data-key-preview>{others ? `Also assigns ${others} other transfer${others > 1 ? "s" : ""} with this text.` : "No other transfer has this text yet."}</p>
          ) : null}
          <div className="fin-bank-actions">
            <button type="button" className="fin-bank-primary fin-press" disabled={!ready || assign.isPending || Boolean(keyProblem) || (wantsKey && preview.isLoading)} onClick={confirm}>
              {assign.isPending ? "Saving…" : "Confirm"}
            </button>
          </div>
          {assign.error ? <p className="fin-tone-bad" role="alert">{errorText(assign.error)}</p> : null}
        </div>
      ) : null}
    </li>
  );
}

function BalanceRow({ row, statementFrom, usd }: { row: FinanceDealerReceivableRow; statementFrom: string | null; usd: Usd }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="fin-bank-item" data-balance-row>
      <button type="button" className="fin-dealer-row fin-press" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <div className="fin-bank-what">
          <span>{row.customer_name}</span>
          <small>
            Sales {usd(row.sales)} · paid {usd(row.received)} · since {day(row.start_date)}
          </small>
          {row.opening_pending ? (
            <small className="fin-bank-flag">Old debt {vnd(row.opening_pending_amount)} starts {row.opening_pending_start_date ? day(row.opening_pending_start_date) : "later"}</small>
          ) : row.has_opening ? (
            <small>Includes old debt {vnd(row.opening_balance)}</small>
          ) : (
            <small className="fin-bank-flag">Old debt not entered</small>
          )}
        </div>
        <Money value={row.balance} usd={usd} tone={row.balance > 0 ? "bad" : "good"} />
      </button>
      {open ? (
        <div className="fin-bank-drawer fin-dealer-forms">
          <CashForm customerId={row.customer_id} />
          <OpeningForm row={row} statementFrom={statementFrom} />
        </div>
      ) : null}
    </li>
  );
}

function CashForm({ customerId }: { customerId: string }) {
  const record = useDealerRecordCash();
  const [date, setDate] = useState(todayVN);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  // One key per entry: a double tap or a retry can't record the cash twice.
  const [entry, setEntry] = useState(() => crypto.randomUUID());
  const value = parseVnd(amount);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!value || value <= 0) return;
    record.mutate(
      { customerId, date, amount: value, note: note.trim() || null, idempotencyKey: entry },
      { onSuccess: () => { setAmount(""); setNote(""); setEntry(crypto.randomUUID()); } },
    );
  };
  return (
    <form onSubmit={submit} aria-label="Record cash received">
      <b>Cash received</b>
      <label className="fin-dealer-field"><span>Amount (₫)</span><input inputMode="numeric" value={amount} placeholder="1.500.000" onChange={(e) => { setAmount(e.target.value); record.reset(); }} /></label>
      <label className="fin-dealer-field"><span>Date</span><input type="date" value={date} max={todayVN()} onChange={(e) => setDate(e.target.value)} /></label>
      <label className="fin-dealer-field"><span>Note (optional)</span><input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} /></label>
      <button type="submit" className="fin-bank-primary fin-press" disabled={!value || value <= 0 || !date || record.isPending}>
        {record.isPending ? "Saving…" : value && value > 0 ? `Record ${vnd(value)}` : "Record cash"}
      </button>
      {record.isSuccess ? <p className="fin-tone-good" role="status">Cash recorded.</p> : null}
      {record.error ? <p className="fin-tone-bad" role="alert">{errorText(record.error)}</p> : null}
    </form>
  );
}

function OpeningForm({ row, statementFrom }: { row: FinanceDealerReceivableRow; statementFrom: string | null }) {
  const save = useDealerSetOpening();
  const [date, setDate] = useState(row.opening_pending_start_date ?? row.start_date);
  const current = row.opening_pending ? row.opening_pending_amount : row.has_opening ? row.opening_balance : null;
  const [amount, setAmount] = useState(current === null ? "" : vndFormat.format(current));
  const value = parseVnd(amount);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value === null) return;
    save.mutate({ customerId: row.customer_id, startDate: date, amount: value });
  };
  return (
    <form onSubmit={submit} aria-label="Old debt">
      <b>Old debt</b>
      <label className="fin-dealer-field"><span>Owed at the start of (date)</span><input type="date" value={date} min={statementFrom ?? undefined} onChange={(e) => setDate(e.target.value)} /></label>
      <label className="fin-dealer-field"><span>Amount (₫), use − if they prepaid</span><input inputMode="text" value={amount} placeholder="0" onChange={(e) => { setAmount(e.target.value); save.reset(); }} /></label>
      <button type="submit" className="fin-btn fin-press" disabled={value === null || !date || save.isPending}>{save.isPending ? "Saving…" : "Save old debt"}</button>
      {save.isSuccess ? <p className="fin-tone-good" role="status">Saved.</p> : null}
      {save.error ? <p className="fin-tone-bad" role="alert">{errorText(save.error)}</p> : null}
    </form>
  );
}

function ReceiptRow({ receipt, usd }: { receipt: FinanceDealerRecentReceipt; usd: Usd }) {
  const undo = useDealerAssignCredit();
  const voidCash = useDealerVoidCash();
  const [removing, setRemoving] = useState(false);
  const [reason, setReason] = useState("");
  const how = receipt.source === "cash"
    ? `Cash${receipt.note ? ` · ${receipt.note}` : ""}`
    : receipt.match_reason === "phone"
      ? "Bank · matched by phone"
      : receipt.auto
        ? "Bank · remembered payer"
        : "Bank · assigned by hand";
  const failed = undo.error ?? voidCash.error;
  return (
    <li className="fin-bank-item">
      <div className="fin-bank-row">
        <span className="fin-bank-date">{day(receipt.received_date)}</span>
        <div className="fin-bank-what">
          <span>{receipt.status === "not_dealer" ? "Not a dealer" : receipt.customer_name ?? "Unknown dealer"}</span>
          <small>{how}</small>
          {failed ? <small className="fin-tone-bad">{errorText(failed)}</small> : null}
        </div>
        <Money value={receipt.amount} usd={usd} />
        <button
          type="button"
          className="fin-btn fin-press fin-bank-open"
          disabled={undo.isPending || voidCash.isPending || (receipt.source === "bank" && !receipt.line_id)}
          onClick={() => (receipt.source === "cash" ? setRemoving((v) => !v) : undo.mutate({ lineId: receipt.line_id!, action: "undo" }))}
        >
          {receipt.source === "cash" ? (removing ? "Keep" : "Remove") : "Undo"}
        </button>
      </div>
      {removing ? (
        <div className="fin-bank-drawer">
          <div className="fin-bank-note">
            <input value={reason} maxLength={200} placeholder="Why remove it? e.g. wrong amount" aria-label="Reason for removing" onChange={(e) => setReason(e.target.value)} />
            <button type="button" className="fin-btn fin-press" disabled={!reason.trim() || voidCash.isPending} onClick={() => voidCash.mutate({ receiptId: receipt.id, reason: reason.trim() })}>Remove cash</button>
          </div>
        </div>
      ) : null}
    </li>
  );
}
