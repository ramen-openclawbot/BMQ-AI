// Pure bank-statement parser.
//
// It intentionally has no runtime imports so `node --experimental-strip-types`
// can execute the companion test without a bundler. The UI passes the raw 2D
// cell array from any common Vietnamese bank export (VCB, Techcombank, ACB, MB,
// BIDV, VietinBank, TPBank, VPBank); this file normalizes it into statement
// lines and metadata. It never reads files, calls the network or touches the
// database.

export type BankStatementDirection = "debit" | "credit";

export interface BankStatementLine {
  lineNo: number;
  txnDate: string;
  direction: BankStatementDirection;
  amount: number;
  description: string;
  reference: string | null;
  counterparty: string | null;
  balance: number | null;
  fingerprint: string;
}

export interface ParsedBankStatement {
  ok: true;
  bankHint: string | null;
  accountNo: string | null;
  openingBalance: number | null;
  closingBalance: number | null;
  periodFrom: string | null;
  periodTo: string | null;
  lines: BankStatementLine[];
  warnings: string[];
}

export interface BankStatementParseFailure {
  ok: false;
  error: "header_not_found" | "no_lines";
  headersSeen: string[];
}

export type BankStatementParseResult = ParsedBankStatement | BankStatementParseFailure;

type HeaderRole =
  | "date"
  | "debit"
  | "credit"
  | "signed"
  | "description"
  | "reference"
  | "balance"
  | "counterparty";

type ColumnMap = Record<HeaderRole, number | null>;

const HEADER_ALIASES: Record<HeaderRole, string[]> = {
  date: [
    "ngay giao dich",
    "ngay gd",
    "ngay hieu luc",
    "transaction date",
    "ngay",
    "date",
    "posting date",
  ],
  debit: [
    "ghi no",
    "so tien ghi no",
    "no",
    "debit",
    "rut ra",
    "so tien rut",
    "phat sinh no",
  ],
  credit: [
    "ghi co",
    "so tien ghi co",
    "co",
    "credit",
    "gui vao",
    "phat sinh co",
  ],
  signed: ["so tien", "amount"],
  description: [
    "noi dung",
    "mo ta",
    "dien giai",
    "noi dung giao dich",
    "description",
    "details",
    "transaction details",
  ],
  reference: [
    "so tham chieu",
    "ma giao dich",
    "so ct",
    "reference",
    "ref",
    "transaction no",
    "so but toan",
  ],
  balance: ["so du", "balance", "so du cuoi"],
  counterparty: [
    "ten doi ung",
    "tai khoan doi ung",
    "doi tac",
    "beneficiary",
    "ten tk doi ung",
  ],
};

const ROLE_ORDER: HeaderRole[] = [
  "date",
  "debit",
  "credit",
  "signed",
  "description",
  "reference",
  "balance",
  "counterparty",
];

const HEADER_SCAN_LIMIT = 40;

/** Lower-case, strip Vietnamese accents/diacritics, đ -> d, collapse spaces. */
export function normalizeVnText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Parse a number from a Vietnamese or English bank cell.
 *
 * Accepts `1234567`, `1.234.567`, `1,234,567`, `1 234 567`, `1.234.567,00`,
 * `1,234,567.00`, `(1.234)`, `-1.234` and `+1.234`. The result is rounded to an
 * integer VND amount; invalid cells return null.
 */
export function parseVnAmount(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return normalizeZero(Math.round(value));
  }
  if (value === null || value === undefined || value instanceof Date) return null;

  let text = String(value).trim();
  if (!text) return null;

  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }

  text = text.replace(/\u2212/g, "-");
  if (/^\s*-/.test(text)) negative = true;
  text = text.replace(/^[+\-\s]+/, "");
  text = text.replace(/[^0-9.,]/g, "");

  if (!/\d/.test(text)) return null;

  const dotCount = (text.match(/\./g) ?? []).length;
  const commaCount = (text.match(/,/g) ?? []).length;

  let decimalSeparator: "." | "," | null = null;
  if (dotCount > 0 && commaCount > 0) {
    const last = Math.max(text.lastIndexOf("."), text.lastIndexOf(","));
    const separator = text[last] as "." | ",";
    const digitsAfter = text.length - last - 1;
    // A final group of 1-2 digits is a decimal part; 3 digits is a thousands
    // group in the other convention (e.g. 1.234,567 is treated as 1234567).
    if (digitsAfter >= 1 && digitsAfter <= 2) decimalSeparator = separator;
  } else if (dotCount + commaCount === 1) {
    const separator = dotCount === 1 ? "." : ",";
    const index = text.indexOf(separator);
    const digitsAfter = text.length - index - 1;
    if (digitsAfter >= 1 && digitsAfter <= 2) decimalSeparator = separator;
  }

  let numeric: number;
  if (decimalSeparator) {
    const index = text.lastIndexOf(decimalSeparator);
    const integerPart = text.slice(0, index).replace(/[.,]/g, "") || "0";
    const fractionPart = text.slice(index + 1).replace(/[.,]/g, "");
    numeric = Number(`${integerPart}.${fractionPart}`);
  } else {
    numeric = Number(text.replace(/[.,]/g, ""));
  }

  if (!Number.isFinite(numeric)) return null;
  const rounded = Math.round(numeric);
  return normalizeZero(negative ? -rounded : rounded);
}

/**
 * Parse a bank date cell into `YYYY-MM-DD`.
 *
 * Accepts Excel serial numbers, JS Date objects, `dd/mm/yyyy`,
 * `dd-mm-yyyy`, `dd/mm/yyyy hh:mm[:ss]` and `yyyy-mm-dd` (optionally followed
 * by a time). Invalid dates return null.
 */
export function parseVnDate(value: unknown): string | null {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    // xlsx usually yields local midnight for date-only cells, while callers
    // frequently construct UTC midnight. Prefer UTC only for exact UTC
    // midnight so both shapes normalize to the intended calendar date.
    const utcMidnight =
      value.getUTCHours() === 0 &&
      value.getUTCMinutes() === 0 &&
      value.getUTCSeconds() === 0 &&
      value.getUTCMilliseconds() === 0;
    if (utcMidnight) {
      return buildIsoDate(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
    }
    return buildIsoDate(value.getFullYear(), value.getMonth() + 1, value.getDate());
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0 || value > 100000) return null;
    // Excel serial date, with 1899-12-30 as the day-zero epoch.
    const millis = Math.round(value * 86_400_000);
    const date = new Date(Date.UTC(1899, 11, 30) + millis);
    if (Number.isNaN(date.getTime())) return null;
    return buildIsoDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
  }

  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;

  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/.exec(text);
  if (iso) return buildIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  const vn = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2}|\d{4})(?:\s+.*)?$/.exec(text);
  if (vn) {
    let year = Number(vn[3]);
    if (vn[3].length === 2) year = year < 70 ? 2000 + year : 1900 + year;

    // Vietnamese exports are strictly day-first. A month above 12 is rejected
    // (null) so a mixed or mistyped column is reported instead of silently
    // importing the transaction on the wrong date.
    const day = Number(vn[1]);
    const month = Number(vn[2]);

    return buildIsoDate(year, month, day);
  }

  return null;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function buildIsoDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || year < 1900 || year > 2200) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function emptyColumnMap(): ColumnMap {
  return {
    date: null,
    debit: null,
    credit: null,
    signed: null,
    description: null,
    reference: null,
    balance: null,
    counterparty: null,
  };
}

function mapHeaderRow(row: unknown[]): ColumnMap {
  const normalized = row.map((cell) => normalizeVnText(cell));
  const map = emptyColumnMap();
  const used = new Set<number>();

  // Exact aliases always win over contains-matches. This keeps a real "Số dư"
  // column from being shadowed by a "Số dư đầu kỳ" label.
  for (const role of ROLE_ORDER) {
    const aliases = HEADER_ALIASES[role];
    for (let column = 0; column < normalized.length; column += 1) {
      if (used.has(column)) continue;
      const cell = normalized[column];
      if (cell && aliases.includes(cell)) {
        map[role] = column;
        used.add(column);
        break;
      }
    }
  }

  // Contains-matches cover decorated headers such as "Số tiền ghi nợ (VND)".
  // Short aliases ("no", "co") are only matched exactly to avoid false hits.
  for (const role of ROLE_ORDER) {
    if (map[role] !== null) continue;
    for (const alias of HEADER_ALIASES[role]) {
      if (alias.length < 4) continue;
      let matched = false;
      for (let column = 0; column < normalized.length; column += 1) {
        if (used.has(column)) continue;
        const cell = normalized[column];
        if (!cell || cell === alias || !cell.includes(alias)) continue;
        if (
          role === "balance" &&
          (cell.includes("dau ky") || cell.includes("dau ngay") || cell.includes("opening"))
        ) {
          continue;
        }
        map[role] = column;
        used.add(column);
        matched = true;
        break;
      }
      if (matched) break;
    }
  }

  return map;
}

function rowSummary(row: unknown[]): string {
  return row
    .map((cell) => (cell === null || cell === undefined ? "" : String(cell).trim()))
    .filter((cell) => cell.length > 0)
    .join(" | ");
}

interface HeaderMatch {
  index: number;
  columns: ColumnMap;
}

function findHeader(rows: unknown[][]): { header: HeaderMatch | null; headersSeen: string[] } {
  const headersSeen: string[] = [];
  const limit = Math.min(rows.length, HEADER_SCAN_LIMIT);

  for (let index = 0; index < limit; index += 1) {
    const row = Array.isArray(rows[index]) ? rows[index] : [];
    const summary = rowSummary(row);
    if (summary) headersSeen.push(summary);

    const columns = mapHeaderRow(row);
    const hasDate = columns.date !== null;
    const hasMovement =
      columns.debit !== null || columns.credit !== null || columns.signed !== null;
    if (hasDate && hasMovement) return { header: { index, columns }, headersSeen };
  }

  return { header: null, headersSeen };
}

function cellRaw(row: unknown[], column: number | null): unknown {
  if (column === null) return undefined;
  return row[column];
}

function cellText(row: unknown[], column: number | null): string {
  const value = cellRaw(row, column);
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function cellNullable(row: unknown[], column: number | null): string | null {
  const text = cellText(row, column);
  return text ? text : null;
}

function isTotalRow(row: unknown[]): boolean {
  let checked = 0;
  for (const cell of row) {
    const normalized = normalizeVnText(cell);
    if (!normalized) continue;
    checked += 1;
    if (
      /^(tong|tong cong|cong|cong no|total|total amount|subtotal|sub total)$/.test(normalized) ||
      /^(tong cong|total amount|subtotal)\b/.test(normalized)
    ) {
      return true;
    }
    if (checked >= 4) break;
  }
  return false;
}

function rowHasAmountSignal(row: unknown[], columns: ColumnMap): boolean {
  for (const column of [columns.debit, columns.credit, columns.signed]) {
    if (column === null) continue;
    const raw = cellText(row, column);
    if (!raw) continue;
    const value = parseVnAmount(cellRaw(row, column));
    if (value === null || value !== 0) return true;
  }
  return false;
}

interface LabelMatch {
  raw: string;
  value: string | null;
}

function splitLabelAndValue(raw: string): { label: string; value: string | null } {
  const separatorIndex = raw.search(/[:：]/);
  if (separatorIndex < 0) return { label: raw, value: null };
  return {
    label: raw.slice(0, separatorIndex),
    value: raw.slice(separatorIndex + 1).trim() || null,
  };
}

function findLabelValue(rows: unknown[][], aliases: string[]): LabelMatch | null {
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!Array.isArray(row)) continue;
    const nonEmptyCells = row.filter(
      (cell) => cell !== null && cell !== undefined && String(cell).trim() !== "",
    ).length;

    for (let column = 0; column < row.length; column += 1) {
      const raw = row[column] === null || row[column] === undefined ? "" : String(row[column]).trim();
      if (!raw) continue;
      const { label, value } = splitLabelAndValue(raw);
      const normalized = normalizeVnText(label);
      const matches = aliases.some(
        (alias) => normalized === alias || normalized.startsWith(`${alias} `),
      );
      if (!matches) continue;

      if (value) return { raw, value };
      for (let next = column + 1; next < row.length; next += 1) {
        const candidate = row[next];
        if (candidate === null || candidate === undefined) continue;
        const text = String(candidate).trim();
        if (!text) continue;
        return { raw, value: text };
      }

      // Some exports put the label alone on one row and the value on the next.
      if (nonEmptyCells === 1) {
        const nextRow = rows[rowIndex + 1];
        if (Array.isArray(nextRow)) {
          for (let offset = 0; offset <= 2; offset += 1) {
            const candidate = nextRow[column + offset];
            if (candidate === null || candidate === undefined) continue;
            const text = String(candidate).trim();
            if (!text) continue;
            return { raw, value: text };
          }
        }
      }
    }
  }
  return null;
}

function extractAccountNo(value: string | null): string | null {
  if (!value) return null;
  const inline = value.replace(/^[:\s]+/, "").trim();
  const match = /([0-9][0-9\s-]{3,}[0-9])/.exec(inline);
  if (match) return match[1].replace(/[\s-]/g, "");
  if (/^\d{4,}$/.test(inline)) return inline;
  return null;
}

const BANK_HINTS: Array<{ hint: string; pattern: RegExp }> = [
  { hint: "vietcombank", pattern: /\bvietcombank\b|\bvcb\b/ },
  { hint: "techcombank", pattern: /\btechcombank\b|\btcb\b/ },
  { hint: "vietinbank", pattern: /\bvietinbank\b|\bctg\b/ },
  { hint: "bidv", pattern: /\bbidv\b/ },
  { hint: "tpbank", pattern: /\btpbank\b|\btpb\b/ },
  { hint: "vpbank", pattern: /\bvpbank\b|\bvpb\b/ },
  { hint: "acb", pattern: /\bacb\b/ },
  { hint: "mb", pattern: /\bmb\b|\bmbbank\b|\bmb bank\b/ },
];

function detectBankHint(rows: unknown[][], fileName: string | undefined): string | null {
  const parts: string[] = [];
  if (fileName) parts.push(fileName);
  for (const row of rows.slice(0, 12)) {
    if (!Array.isArray(row)) continue;
    for (const cell of row) {
      if (cell !== null && cell !== undefined) parts.push(String(cell));
    }
  }
  const text = normalizeVnText(parts.join(" "));
  if (!text) return null;
  for (const bank of BANK_HINTS) {
    if (bank.pattern.test(text)) return bank.hint;
  }
  return null;
}

function baseFingerprint(
  txnDate: string,
  direction: BankStatementDirection,
  amount: number,
  reference: string | null,
  description: string,
  balance: number | null,
): string {
  const referencePart = normalizeVnText(reference);
  const descriptionPart = normalizeVnText(description).slice(0, 80);
  // The account label is free-form and may be missing from one export of the
  // same account, so it is deliberately not part of the fingerprint. The
  // server scopes uniqueness by the statement account instead, which lets two
  // accounts share a transaction shape without colliding and still dedupes
  // overlapping exports of one account.
  // The running balance after the transaction (when the export has one) keeps
  // identical same-day repeats distinct without depending on where an export
  // starts, so overlapping exports dedupe on the same keys.
  const balancePart = balance === null ? "" : `|b${balance}`;
  return `${txnDate}|${direction}|${amount}|${referencePart || descriptionPart}${balancePart}`;
}

/**
 * Parse a 2D spreadsheet export into normalized statement lines.
 *
 * The first 40 rows are scanned for a header containing a date column and
 * either debit/credit columns or a single signed amount column. Data rows are
 * read below that header. Totals, blank rows, rows without a date and rows
 * whose amount is zero are skipped; rows with unparseable amounts or a missing
 * date are reported in `warnings` instead of disappearing silently.
 *
 * Pass `opts.accountNo` when the caller knows the account explicitly; it
 * overrides the parsed label and becomes the server-side account scope. The
 * fingerprint itself stays account-free so a re-export with a missing label
 * still deduplicates against the earlier file of the same account.
 */
export function parseBankStatementRows(
  rows: unknown[][],
  opts: { fileName?: string; accountNo?: string } = {},
): BankStatementParseResult {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { ok: false, error: "header_not_found", headersSeen: [] };
  }

  const { header, headersSeen } = findHeader(rows);
  if (!header) {
    return { ok: false, error: "header_not_found", headersSeen };
  }

  const { columns } = header;
  const explicitAccountNo = opts.accountNo?.trim() || null;
  // Labels live above the table or in footer rows below it. Excluding parsed
  // data rows keeps a transaction description such as "So tai khoan nguoi
  // nhan ..." from being mistaken for an account/balance label.
  const labelRows = rows.filter(
    (row, index) =>
      index < header.index ||
      (index > header.index && parseVnDate(cellRaw(row, columns.date)) === null),
  );
  const accountLabel = findLabelValue(labelRows, ["so tai khoan", "account number", "account no", "so tk"]);
  const accountNo = explicitAccountNo ?? extractAccountNo(accountLabel?.value ?? null);
  const openingLabel = findLabelValue(labelRows, [
    "so du dau ky",
    "opening balance",
    "so du dau ngay",
  ]);
  const closingLabel = findLabelValue(labelRows, [
    "so du cuoi ky",
    "closing balance",
    "so du cuoi ngay",
    "so du cuoi",
  ]);
  const openingBalance = parseVnAmount(openingLabel?.value ?? null);
  const closingBalance = parseVnAmount(closingLabel?.value ?? null);

  const lines: BankStatementLine[] = [];
  const warnings: string[] = [];
  const fingerprintCounts = new Map<string, number>();
  let sawNegativeSigned = false;

  for (let rowIndex = header.index + 1; rowIndex < rows.length; rowIndex += 1) {
    const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : [];
    const summary = rowSummary(row);
    if (!summary) continue;

    if (isTotalRow(row)) continue;

    const dateRaw = cellText(row, columns.date);
    const txnDate = parseVnDate(cellRaw(row, columns.date));
    if (!txnDate) {
      if (rowHasAmountSignal(row, columns)) {
        warnings.push(
          `Row ${rowIndex + 1}: invalid or missing date "${dateRaw || "(blank)"}" with an amount; skipped`,
        );
      }
      continue;
    }

    const debitRaw = cellText(row, columns.debit);
    const creditRaw = cellText(row, columns.credit);
    const signedRaw = cellText(row, columns.signed);
    const debitValue = parseVnAmount(cellRaw(row, columns.debit));
    const creditValue = parseVnAmount(cellRaw(row, columns.credit));
    const signedValue = parseVnAmount(cellRaw(row, columns.signed));

    const amountProblems: string[] = [];
    if (debitRaw && debitValue === null) amountProblems.push(`debit "${debitRaw}"`);
    if (creditRaw && creditValue === null) amountProblems.push(`credit "${creditRaw}"`);
    if (signedRaw && signedValue === null) amountProblems.push(`amount "${signedRaw}"`);
    if (amountProblems.length > 0) {
      warnings.push(
        `Row ${rowIndex + 1}: could not parse ${amountProblems.join(", ")}; skipped`,
      );
      continue;
    }

    const debitAmount = debitValue === null ? 0 : Math.abs(debitValue);
    const creditAmount = creditValue === null ? 0 : Math.abs(creditValue);

    let direction: BankStatementDirection;
    let amount: number;

    if (columns.debit !== null || columns.credit !== null) {
      if (debitAmount > 0 && creditAmount > 0) {
        warnings.push(
          `Row ${rowIndex + 1}: both debit and credit are non-zero; skipped (${summary})`,
        );
        continue;
      }
      if (debitAmount > 0) {
        direction = "debit";
        amount = debitAmount;
      } else if (creditAmount > 0) {
        direction = "credit";
        amount = creditAmount;
      } else {
        continue;
      }
    } else if (columns.signed !== null && signedValue !== null && signedValue !== 0) {
      // A single signed amount column uses '-' for money out (debit).
      if (signedValue < 0) sawNegativeSigned = true;
      direction = signedValue < 0 ? "debit" : "credit";
      amount = Math.abs(signedValue);
    } else {
      continue;
    }

    if (!Number.isFinite(amount) || amount <= 0) continue;
    amount = Math.round(amount);

    const description = cellText(row, columns.description);
    const reference = cellNullable(row, columns.reference);
    const counterparty = cellNullable(row, columns.counterparty);
    const balance = parseVnAmount(cellRaw(row, columns.balance));

    const base = baseFingerprint(txnDate, direction, amount, reference, description, balance);
    const seen = fingerprintCounts.get(base) ?? 0;
    const nextCount = seen + 1;
    fingerprintCounts.set(base, nextCount);
    const fingerprint = nextCount === 1 ? base : `${base}#${nextCount}`;

    lines.push({
      lineNo: lines.length + 1,
      txnDate,
      direction,
      amount,
      description,
      reference,
      counterparty,
      balance,
      fingerprint,
    });
  }

  if (lines.length === 0) {
    return { ok: false, error: "no_lines", headersSeen };
  }

  const signedOnly =
    columns.signed !== null && columns.debit === null && columns.credit === null;
  if (signedOnly && !sawNegativeSigned) {
    warnings.push(
      "Signed amount column has no negative values; debit direction could not be inferred from the sign. Add a Debit/Credit column or verify the direction column before importing.",
    );
  }

  const dates = lines.map((line) => line.txnDate).sort();

  return {
    ok: true,
    bankHint: detectBankHint(rows, opts.fileName),
    accountNo,
    openingBalance,
    closingBalance,
    periodFrom: dates[0] ?? null,
    periodTo: dates[dates.length - 1] ?? null,
    lines,
    warnings,
  };
}
