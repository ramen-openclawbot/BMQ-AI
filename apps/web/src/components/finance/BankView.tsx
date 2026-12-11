import { useRef, useState, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, FileSpreadsheet, RotateCw, Upload, XCircle } from "lucide-react";
import { useSearchParams } from "react-router-dom";

import { DealerView } from "@/components/finance/DealerView";
import { ForecastView } from "@/components/finance/ForecastView";
import { useBankLineCandidates, useBankReconciliation, useImportBankStatement, useSetBankMatch } from "@/hooks/useFinance";
import { parseBankStatementRows, type ParsedBankStatement } from "@/lib/finance/bank-statement";
import { monthEnd, monthStart, toMonthKey } from "@/lib/finance/format";
import { monthName } from "@/lib/finance/labels";
import type { FinanceBankMatchedRow, FinanceBankReconciliation, FinanceBankUnmatchedDebitRow } from "@/lib/finance/types";
import { cn } from "@/lib/utils";

/**
 * Bank reconciliation: the uploaded statement against bank-transfer payments,
 * salary payouts and cash top-ups (migration 20261210100000). Matching only
 * writes to the statement tables; payments and payroll are never changed.
 */

type Props = {
  month: string;
  /** VND of the selected month, shown in USD at that month's rate. */
  usd: (vnd: number | null | undefined) => string;
  onMonth: (month: string) => void;
};

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const vndFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const vnd = (value: number) => `${vndFormat.format(value)} ₫`;
const lineCount = (n: number) => `${n} line${n === 1 ? "" : "s"}`;
const day = (value: string) =>
  new Date(`${value}T00:00:00`).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });

const KIND_LABEL: Record<string, string> = {
  payment: "Payment",
  salary_payout_line: "Salary",
  cash_fund_topup: "Cash top-up",
  manual_note: "Explained",
};

type Preview = { fileName: string; sha: string; parsed: ParsedBankStatement };

async function readStatement(file: File): Promise<Preview> {
  if (file.size > MAX_FILE_BYTES) throw new Error("This file is larger than 5 MB. Export a shorter period.");
  const XLSX = await import("xlsx");
  const buffer = await file.arrayBuffer();
  // CSV cells stay as text so dd/mm dates are never re-read as mm/dd.
  const book = /\.csv$/i.test(file.name)
    ? XLSX.read(new TextDecoder("utf-8").decode(buffer), { type: "string", raw: true })
    : XLSX.read(buffer, { type: "array" });

  let headersSeen: string[] = [];
  for (const name of book.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(book.Sheets[name], { header: 1, raw: true, defval: null }) as unknown[][];
    const parsed = parseBankStatementRows(rows, { fileName: file.name });
    if (parsed.ok === true) {
      const digest = await crypto.subtle.digest("SHA-256", buffer);
      const sha = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
      return { fileName: file.name, sha, parsed };
    }
    if (!headersSeen.length) headersSeen = parsed.headersSeen;
  }
  const seen = headersSeen.slice(0, 3).join(" / ").slice(0, 200);
  throw new Error(
    `No transaction table found. The file needs a date column and debit/credit (or amount) columns.${seen ? ` First rows read: ${seen}` : ""}`,
  );
}

function errorText(error: unknown): string {
  const message = (error as { message?: string })?.message ?? String(error);
  if (/insufficient_privilege|permission denied/i.test(message)) {
    return "You can view Finance but not change it. Ask the owner for Cost classification edit access.";
  }
  if (/already_matched/i.test(message)) return "That record is already matched to another bank line.";
  return message;
}

export function BankView({ month, usd, onMonth }: Props) {
  const [params, setParams] = useSearchParams();
  const asked = params.get("side");
  const side = asked === "dealers" || asked === "forecast" ? asked : "statement";
  const show = (next: "statement" | "dealers" | "forecast") => {
    const query = new URLSearchParams(params);
    if (next !== "statement") query.set("side", next);
    else query.delete("side");
    setParams(query, { replace: true });
  };
  const query = useBankReconciliation(monthStart(month), monthEnd(month));
  const importer = useImportBankStatement();
  const input = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<{ text: string; month: string; warning?: string | null } | null>(null);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setProblem(null);
    setDone(null);
    setPreview(null);
    setReading(true);
    try {
      setPreview(await readStatement(file));
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setReading(false);
    }
  };

  const confirm = () => {
    if (!preview) return;
    setProblem(null);
    importer.mutate(
      { fileName: preview.fileName, fileSha256: preview.sha, parsed: preview.parsed },
      {
        onSuccess: (result) => {
          const parts = ((result as { chunks?: unknown[] })?.chunks ?? [result]) as Array<Record<string, unknown>>;
          const sum = (key: string) => parts.reduce((total, part) => total + Number(part?.[key] ?? 0), 0);
          const target = toMonthKey(preview.parsed.periodTo ?? monthStart(month));
          const warning = (result as { assignment_warning?: string | null })?.assignment_warning;
          setDone({
            month: target,
            warning: warning ? "The statement was saved, but dealer transfers weren't matched automatically. Assign them under Dealers." : null,
            text: parts.every((part) => part?.duplicate_file)
              ? "This file was already imported. Nothing was added."
              : `Imported ${lineCount(sum("inserted"))}${sum("duplicates") ? `, skipped ${sum("duplicates")} already on file` : ""}.`,
          });
          setPreview(null);
        },
        onError: (error) => setProblem(errorText(error)),
      },
    );
  };

  const data = query.data;
  const hasLines = Boolean(data && (data.summary.debit_count || data.summary.credit_count));

  const switcher = (
    <div className="fin-bank-sides" role="group" aria-label="Bank sections">
      <button type="button" className="fin-press" aria-pressed={side === "statement"} onClick={() => show("statement")}>Statement</button>
      <button type="button" className="fin-press" aria-pressed={side === "dealers"} onClick={() => show("dealers")}>Dealers</button>
      <button type="button" className="fin-press" aria-pressed={side === "forecast"} onClick={() => show("forecast")}>Forecast</button>
    </div>
  );

  if (side !== "statement") {
    return (
      <div className="fin-bank">
        {switcher}
        {side === "dealers" ? <DealerView month={month} usd={usd} /> : <ForecastView usd={usd} />}
      </div>
    );
  }

  return (
    <div className="fin-bank">
      {switcher}
      <section className="fin-panel">
        <div className="fin-panel-h">
          <div>
            <h2>Bank statement</h2>
            <p>Upload the bank's Excel or CSV export. Money out is matched to payments, salaries and cash top-ups.</p>
          </div>
          <button type="button" className="fin-bank-primary fin-press" disabled={reading || importer.isPending} onClick={() => input.current?.click()}>
            <Upload aria-hidden /> {reading ? "Reading…" : "Upload statement"}
          </button>
          <input
            ref={input}
            type="file"
            accept=".xlsx,.xls,.csv"
            className="sr-only"
            tabIndex={-1}
            aria-label="Bank statement file"
            onChange={(event) => {
              void pick(event.target.files?.[0]);
              event.target.value = "";
            }}
          />
        </div>

        {problem ? (
          <div className="fin-bank-msg is-bad" role="alert"><XCircle aria-hidden /><p>{problem}</p></div>
        ) : null}

        {done ? (
          <div className="fin-bank-msg is-good" role="status">
            <CheckCircle2 aria-hidden />
            <p>{done.text}</p>
            {done.month !== month ? (
              <button type="button" className="fin-btn fin-press" onClick={() => onMonth(done.month)}>Open {monthName(done.month)}</button>
            ) : null}
          </div>
        ) : null}

        {done?.warning ? (
          <div className="fin-bank-msg is-warn" role="status"><AlertTriangle aria-hidden /><p>{done.warning}</p></div>
        ) : null}

        {preview ? <PreviewCard preview={preview} busy={importer.isPending} onCancel={() => setPreview(null)} onImport={confirm} /> : null}

        {data?.summary.statements.length ? (
          <ul className="fin-bank-files">
            {data.summary.statements.map((statement) => (
              <li key={statement.id}>
                <FileSpreadsheet aria-hidden />
                <span>{statement.file_name}</span>
                <small>
                  {statement.period_from && statement.period_to ? `${day(statement.period_from)} – ${day(statement.period_to)}` : ""}
                  {statement.account_no ? ` · account …${String(statement.account_no).slice(-4)}` : ""}
                </small>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      {query.isLoading ? (
        <div className="fin-loading" aria-busy="true" aria-label="Loading"><span /><span /><span /></div>
      ) : query.error ? (
        <div className="fin-error" role="alert">
          <XCircle aria-hidden />
          <div><b>Couldn't load the reconciliation.</b><p>Nothing was changed. Check the connection and try again.</p></div>
          <button type="button" className="fin-btn fin-press" onClick={() => query.refetch()}><RotateCw aria-hidden /> Retry</button>
        </div>
      ) : data && hasLines ? (
        <Results data={data} usd={usd} />
      ) : (
        <p className="fin-empty">No bank transactions for {monthName(month)} yet.</p>
      )}
    </div>
  );
}

function PreviewCard({ preview, busy, onCancel, onImport }: { preview: Preview; busy: boolean; onCancel: () => void; onImport: () => void }) {
  const { parsed } = preview;
  const out = parsed.lines.filter((line) => line.direction === "debit");
  const inn = parsed.lines.filter((line) => line.direction === "credit");
  const total = (lines: typeof out) => lines.reduce((sum, line) => sum + line.amount, 0);
  return (
    <div className="fin-bank-preview" data-bank-preview>
      <b>{preview.fileName}</b>
      <p>
        {parsed.periodFrom && parsed.periodTo ? `${day(parsed.periodFrom)} – ${day(parsed.periodTo)}` : "Period unknown"}
        {parsed.accountNo ? ` · account ${parsed.accountNo}` : " · account number not found"}
      </p>
      <dl>
        <div><dt>Money out</dt><dd className="fin-num">{vnd(total(out))}</dd><small>{lineCount(out.length)}</small></div>
        <div><dt>Money in</dt><dd className="fin-num">{vnd(total(inn))}</dd><small>{lineCount(inn.length)}</small></div>
      </dl>
      {parsed.warnings.length ? (
        <div className="fin-bank-msg is-warn">
          <AlertTriangle aria-hidden />
          <div>
            <p>{parsed.warnings.length} row{parsed.warnings.length > 1 ? "s" : ""} need a look before importing:</p>
            <ul>{parsed.warnings.slice(0, 5).map((warning) => <li key={warning}>{warning}</li>)}</ul>
          </div>
        </div>
      ) : null}
      <div className="fin-bank-actions">
        <button type="button" className="fin-bank-primary fin-press" disabled={busy} onClick={onImport}>
          {busy ? "Importing…" : `Import ${lineCount(parsed.lines.length)}`}
        </button>
        <button type="button" className="fin-btn fin-press" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function Section({ title, count, note, children, tone }: { title: string; count: number; note: string; children: ReactNode; tone?: "bad" }) {
  return (
    <section className="fin-panel">
      <div className="fin-panel-h">
        <div>
          <h2>{title} <span className={cn("fin-bank-count", tone === "bad" && count > 0 && "is-bad")}>{count}</span></h2>
          <p>{note}</p>
        </div>
      </div>
      {children}
    </section>
  );
}

function Amount({ value, usd }: { value: number; usd: Props["usd"] }) {
  return (
    <div className="fin-bank-amount">
      <b className="fin-num">{usd(value)}</b>
      <small className="fin-num">{vnd(value)}</small>
    </div>
  );
}

function Results({ data, usd }: { data: FinanceBankReconciliation; usd: Props["usd"] }) {
  const { summary } = data;
  const review = summary.unmatched_count + summary.ambiguous_count;
  const missing = data.app_payments_not_in_bank;
  const doubles = data.suspected_double_payments;
  return (
    <>
      <div className="fin-bank-kpis" aria-label="Statement totals">
        <div><span>Money out</span><b className="fin-num">{usd(summary.debit_total)}</b><small>{lineCount(summary.debit_count)}</small></div>
        <div><span>Money in</span><b className="fin-num">{usd(summary.credit_total)}</b><small>{lineCount(summary.credit_count)}</small></div>
        <div><span>Matched</span><b className="fin-num">{summary.matched_count}<i> / {summary.debit_count}</i></b><small>{usd(summary.matched_amount)}</small></div>
        <div className={review ? "is-attention" : undefined}><span>To review</span><b className="fin-num">{review}</b><small>money-out lines</small></div>
      </div>

      <Section title="Money out to review" count={review} tone="bad" note="On the statement, but not tied to any record yet.">
        {data.unmatched_debits.length ? (
          <ul className="fin-bank-list">
            {data.unmatched_debits.map((line) => <ReviewRow key={line.id} line={line} usd={usd} />)}
          </ul>
        ) : <p className="fin-bank-clear"><CheckCircle2 aria-hidden /> Every money-out line has a record.</p>}
        {review > data.unmatched_debits.length ? <p className="fin-bank-more">Showing the first {data.unmatched_debits.length} of {review}.</p> : null}
      </Section>

      <Section title="Paid in the app, not on the statement" count={missing.length} tone="bad" note="Recorded as bank transfers inside the statement dates, with no matching bank line.">
        {missing.length ? (
          <ul className="fin-bank-list">
            {missing.map((payment) => (
              <li key={payment.id} className="fin-bank-row">
                <span className="fin-bank-date">{day(payment.payment_date)}</span>
                <div className="fin-bank-what">
                  <span>{payment.supplier_name ?? "No supplier"}</span>
                  <small>{[payment.payment_number, ...(payment.payment_request_numbers ?? [])].join(" · ")}</small>
                </div>
                <Amount value={payment.amount} usd={usd} />
              </li>
            ))}
          </ul>
        ) : <p className="fin-bank-clear"><CheckCircle2 aria-hidden /> Every recorded transfer is on the statement.</p>}
      </Section>

      <Section title="Possible double payments" count={doubles.length} tone="bad" note="Same amount to the same party within a week, or one request paid more than its total.">
        {doubles.length ? (
          <ul className="fin-bank-list">
            {doubles.map((group, index) => (
              <li key={`${group.kind}-${index}`} className="fin-bank-double">
                <b>
                  {group.kind === "same_payment_request"
                    ? `${group.payment_request_number ?? "A payment request"} paid ${group.count} times, ${usd(group.total_paid)} against ${usd(group.request_total)}`
                    : `${group.count} transfers of ${usd(group.amount)}`}
                </b>
                <ul>
                  {group.lines.map((line, i) => (
                    <li key={`${line.line_id ?? line.payment_id}-${i}`}>
                      {day(line.txn_date)} · {line.payment_number ?? line.description ?? line.counterparty ?? ""} · <span className="fin-num">{vnd(line.amount)}</span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        ) : <p className="fin-bank-clear"><CheckCircle2 aria-hidden /> Nothing looks paid twice.</p>}
      </Section>

      {data.matched.length ? (
        <details className="fin-panel fin-bank-fold">
          <summary>Matched and ignored <span className="fin-bank-count">{data.matched.length}</span></summary>
          <ul className="fin-bank-list">
            {data.matched.map((line) => <MatchedRow key={line.id} line={line} usd={usd} />)}
          </ul>
        </details>
      ) : null}

      {data.credits.length ? (
        <details className="fin-panel fin-bank-fold">
          <summary>Money in <span className="fin-bank-count">{summary.credit_count}</span></summary>
          <ul className="fin-bank-list">
            {data.credits.map((line) => (
              <li key={line.id} className="fin-bank-row">
                <span className="fin-bank-date">{day(line.txn_date)}</span>
                <div className="fin-bank-what"><span>{line.description || line.counterparty || "No description"}</span></div>
                <Amount value={line.amount} usd={usd} />
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

function ReviewRow({ line, usd }: { line: FinanceBankUnmatchedDebitRow; usd: Props["usd"] }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const candidates = useBankLineCandidates(open ? line.id : null);
  const setMatch = useSetBankMatch();
  const busy = setMatch.isPending;
  return (
    <li className={cn("fin-bank-item", open && "is-open")}>
      <div className="fin-bank-row">
        <span className="fin-bank-date">{day(line.txn_date)}</span>
        <div className="fin-bank-what">
          <span>{line.description || line.counterparty || "No description"}</span>
          {line.match_status === "ambiguous" ? <small className="fin-bank-flag">A record may fit. Please confirm.</small> : null}
        </div>
        <Amount value={line.amount} usd={usd} />
        <button type="button" className="fin-btn fin-press fin-bank-open" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? "Close" : "Review"}
        </button>
      </div>
      {open ? (
        <div className="fin-bank-drawer">
          {candidates.isLoading ? <p>Looking for records…</p> : candidates.error ? <p role="alert">{errorText(candidates.error)}</p> : candidates.data?.length ? (
            <ul>
              {candidates.data.map((candidate) => (
                <li key={`${candidate.kind}-${candidate.ref_id}`}>
                  <div>
                    <b>{candidate.label ?? KIND_LABEL[candidate.kind]}</b>
                    <small>{[candidate.party, day(candidate.record_date), KIND_LABEL[candidate.kind]].filter(Boolean).join(" · ")}</small>
                  </div>
                  <button
                    type="button"
                    className="fin-bank-primary fin-press"
                    disabled={busy}
                    onClick={() => setMatch.mutate({ lineId: line.id, action: "match", kind: candidate.kind, refId: candidate.ref_id })}
                  >
                    Match
                  </button>
                </li>
              ))}
            </ul>
          ) : <p>No payment, salary or top-up has this amount within 10 days.</p>}
          <div className="fin-bank-note">
            <input
              value={note}
              maxLength={300}
              placeholder="Or say what it was, e.g. bank fee"
              aria-label="What this transaction was"
              onChange={(event) => setNote(event.target.value)}
            />
            <button type="button" className="fin-btn fin-press" disabled={busy || !note.trim()} onClick={() => setMatch.mutate({ lineId: line.id, action: "note", note: note.trim() })}>
              Save as explained
            </button>
            <button type="button" className="fin-btn fin-press" disabled={busy || !note.trim()} onClick={() => setMatch.mutate({ lineId: line.id, action: "ignore", note: note.trim() })}>
              Ignore
            </button>
          </div>
          {setMatch.error ? <p className="fin-tone-bad" role="alert">{errorText(setMatch.error)}</p> : null}
        </div>
      ) : null}
    </li>
  );
}

function MatchedRow({ line, usd }: { line: FinanceBankMatchedRow; usd: Props["usd"] }) {
  const setMatch = useSetBankMatch();
  const how = line.match_status === "ignored"
    ? `Ignored · ${line.note ?? ""}`
    : line.match_kind === "manual_note"
      ? `Explained · ${line.note ?? ""}`
      : `${KIND_LABEL[line.match_kind ?? ""] ?? "Record"} ${line.ref_number ?? ""}`;
  return (
    <li className="fin-bank-row">
      <span className="fin-bank-date">{day(line.txn_date)}</span>
      <div className="fin-bank-what">
        <span>{line.description || line.counterparty || "No description"}</span>
        <small>{how}</small>
        {setMatch.error ? <small className="fin-tone-bad">{errorText(setMatch.error)}</small> : null}
      </div>
      <Amount value={line.amount} usd={usd} />
      <button type="button" className="fin-btn fin-press fin-bank-open" disabled={setMatch.isPending} onClick={() => setMatch.mutate({ lineId: line.id, action: "unmatch" })}>
        Undo
      </button>
    </li>
  );
}
