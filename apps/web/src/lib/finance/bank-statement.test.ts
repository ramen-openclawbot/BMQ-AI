import { test } from "node:test";
import assert from "node:assert/strict";

import {
  normalizeVnText,
  parseBankStatementRows,
  parseVnAmount,
  parseVnDate,
  type ParsedBankStatement,
} from "./bank-statement.ts";

function expectOk(result: ReturnType<typeof parseBankStatementRows>): ParsedBankStatement {
  if (!result.ok) {
    const failure = result as { error: string };
    throw new Error(`expected ok, got ${failure.error}`);
  }
  return result as ParsedBankStatement;
}

// VCB-like: title rows, account/opening labels above the table, accented
// Vietnamese headers, separate debit/credit columns and a closing label below.
const VCB_ROWS: unknown[][] = [
  ["SAO KÊ TÀI KHOẢN - VIETCOMBANK"],
  ["Số tài khoản", "0123456789"],
  ["Số dư đầu kỳ", "10.000.000"],
  [],
  [
    "Ngày giao dịch",
    "Số tham chiếu",
    "Số tiền ghi nợ",
    "Số tiền ghi có",
    "Số dư",
    "Mô tả",
  ],
  ["01/12/2026", "FT20261201001", "2.500.000", "", "7.500.000", "Thanh toan NCC A"],
  ["02/12/2026", "FT20261202002", "", "5.000.000", "12.500.000", "Thu tien khach"],
  ["Tổng cộng", "", "2.500.000", "5.000.000", "", ""],
  ["Số dư cuối kỳ", "", "", "", "12.500.000", ""],
];

// Techcombank-like: English headers, Debit/Credit, dd/mm/yyyy hh:mm[:ss].
const TECHCOMBANK_ROWS: unknown[][] = [
  ["TECHCOMBANK", "Transaction Statement"],
  ["Account number", "19001234567"],
  [
    "Transaction date",
    "Reference",
    "Debit",
    "Credit",
    "Balance",
    "Transaction details",
  ],
  ["05/12/2026 09:30", "TXN-20261205", "1,200,000", "", "8,800,000", "Payment supplier B"],
  ["06/12/2026 14:15:22", "TXN-20261206", "", "2,000,000", "10,800,000", "Customer transfer"],
];

// ACB-like: diacritic-free headers and one signed "Số tiền" column where a
// leading '-' means money out.
const ACB_ROWS: unknown[][] = [
  ["ACB - SAO KE TAI KHOAN"],
  ["So tai khoan: 999888777"],
  ["Ngay giao dich", "So but toan", "So tien", "Dien giai", "So du"],
  ["07/12/2026", "ACB-001", "-1.500.000", "Rut tien mat", "5.000.000"],
  ["08/12/2026", "ACB-002", "750.000", "Thu tien khach", "5.750.000"],
  ["Tong cong", "", "-750.000", "", ""],
];

// MB-like: Excel serial dates, "Phát sinh Nợ"/"Phát sinh Có", and a total row
// at the end. 46365 = 2026-12-09 and 46366 = 2026-12-10.
const MB_ROWS: unknown[][] = [
  ["MB BANK", "SAO KE TAI KHOAN"],
  ["Số tài khoản", "8888999900"],
  [
    "Ngày giao dịch",
    "Số chứng từ",
    "Phát sinh Nợ",
    "Phát sinh Có",
    "Số dư",
    "Nội dung",
  ],
  [46365, "MB-001", "3.000.000", "", "7.000.000", "Chi phi van chuyen"],
  [46366, "MB-002", "", "1.000.000", "8.000.000", "Khach thanh toan"],
  ["Tổng cộng", "", "3.000.000", "1.000.000", "", ""],
  ["Số dư cuối kỳ", "", "", "", "8.000.000", ""],
];

test("VCB-like layout: metadata, period, directions and balances", () => {
  const parsed = expectOk(parseBankStatementRows(VCB_ROWS, { fileName: "VCB_sao_ke.xlsx" }));

  assert.equal(parsed.bankHint, "vietcombank");
  assert.equal(parsed.accountNo, "0123456789");
  assert.equal(parsed.openingBalance, 10_000_000);
  assert.equal(parsed.closingBalance, 12_500_000);
  assert.equal(parsed.periodFrom, "2026-12-01");
  assert.equal(parsed.periodTo, "2026-12-02");
  assert.equal(parsed.lines.length, 2);
  assert.equal(parsed.warnings.length, 0);

  const [outgoing, incoming] = parsed.lines;
  assert.equal(outgoing.txnDate, "2026-12-01");
  assert.equal(outgoing.direction, "debit");
  assert.equal(outgoing.amount, 2_500_000);
  assert.equal(outgoing.reference, "FT20261201001");
  assert.equal(outgoing.description, "Thanh toan NCC A");
  assert.equal(outgoing.balance, 7_500_000);

  assert.equal(incoming.txnDate, "2026-12-02");
  assert.equal(incoming.direction, "credit");
  assert.equal(incoming.amount, 5_000_000);
  assert.equal(incoming.balance, 12_500_000);

  assert.ok(parsed.lines.every((line) => line.amount > 0));
});

test("Techcombank-like layout: English headers, times and comma amounts", () => {
  const parsed = expectOk(parseBankStatementRows(TECHCOMBANK_ROWS));

  assert.equal(parsed.bankHint, "techcombank");
  assert.equal(parsed.accountNo, "19001234567");
  assert.equal(parsed.lines.length, 2);

  assert.equal(parsed.lines[0].txnDate, "2026-12-05");
  assert.equal(parsed.lines[0].direction, "debit");
  assert.equal(parsed.lines[0].amount, 1_200_000);
  assert.equal(parsed.lines[0].balance, 8_800_000);
  assert.equal(parsed.lines[0].description, "Payment supplier B");

  assert.equal(parsed.lines[1].txnDate, "2026-12-06");
  assert.equal(parsed.lines[1].direction, "credit");
  assert.equal(parsed.lines[1].amount, 2_000_000);
  assert.equal(parsed.lines[1].balance, 10_800_000);
});

test("ACB-like layout: one signed amount column, '-' is a debit", () => {
  const parsed = expectOk(parseBankStatementRows(ACB_ROWS));

  assert.equal(parsed.bankHint, "acb");
  assert.equal(parsed.accountNo, "999888777");
  assert.equal(parsed.lines.length, 2);
  assert.equal(parsed.warnings.length, 0);
  assert.equal(parsed.periodFrom, "2026-12-07");
  assert.equal(parsed.periodTo, "2026-12-08");

  assert.equal(parsed.lines[0].direction, "debit");
  assert.equal(parsed.lines[0].amount, 1_500_000);
  assert.equal(parsed.lines[0].balance, 5_000_000);

  assert.equal(parsed.lines[1].direction, "credit");
  assert.equal(parsed.lines[1].amount, 750_000);
});

test("MB-like layout: Excel serial dates, accented headers and total row", () => {
  const parsed = expectOk(parseBankStatementRows(MB_ROWS));

  assert.equal(parsed.bankHint, "mb");
  assert.equal(parsed.accountNo, "8888999900");
  assert.equal(parsed.closingBalance, 8_000_000);
  assert.equal(parsed.periodFrom, "2026-12-09");
  assert.equal(parsed.periodTo, "2026-12-10");
  assert.equal(parsed.lines.length, 2);

  assert.equal(parsed.lines[1].txnDate, "2026-12-10");
  assert.equal(parsed.lines[1].direction, "credit");
  assert.equal(parsed.lines[1].amount, 1_000_000);
});

test("identical repeats get distinct fingerprints; both-sided rows warn", () => {
  const rows: unknown[][] = [
    ["Ngày giao dịch", "Số tham chiếu", "Ghi nợ", "Ghi có", "Mô tả"],
    ["09/12/2026", "REF1", "100.000", "", "Same-day repeat"],
    ["09/12/2026", "REF1", "100.000", "", "Same-day repeat"],
    ["10/12/2026", "BOTH", "10.000", "20.000", "Both debit and credit"],
    ["11/12/2026", "ZERO", "0", "", "Zero amount"],
  ];

  const parsed = expectOk(parseBankStatementRows(rows));

  assert.equal(parsed.lines.length, 2);
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0], /both debit and credit/i);
  assert.notEqual(parsed.lines[0].fingerprint, parsed.lines[1].fingerprint);
  assert.match(parsed.lines[1].fingerprint, /#2$/);
  assert.equal(parsed.lines[0].fingerprint.endsWith("#2"), false);
});

test("header not found returns the rows that were inspected", () => {
  const result = parseBankStatementRows([["Hello"], ["World"], ["No headers here"]]);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error, "header_not_found");
  assert.equal(result.headersSeen.length, 3);
  assert.match(result.headersSeen[0], /Hello/);
});

test("header without any data rows returns no_lines", () => {
  const result = parseBankStatementRows([
    ["Ngày giao dịch", "Số tiền", "Mô tả"],
    ["not a date", "1.000", "ignored"],
  ]);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error, "no_lines");
});

test("header aliases match case/diacritic-insensitively and prefer exact columns", () => {
  const rows: unknown[][] = [
    ["Số dư đầu kỳ", "10.000.000"],
    ["NGÀY GIAO DỊCH", "Số tiền GHI NỢ", "Số tiền GHI CÓ", "Số dư", "NỘI DUNG"],
    ["12/12/2026", "1.000.000", "", "9.000.000", "Chi NCC"],
    ["Số dư cuối kỳ", "", "", "", "9.000.000"],
  ];

  const parsed = expectOk(parseBankStatementRows(rows));
  assert.equal(parsed.openingBalance, 10_000_000);
  assert.equal(parsed.closingBalance, 9_000_000);
  assert.equal(parsed.lines[0].direction, "debit");
  assert.equal(parsed.lines[0].balance, 9_000_000);
});

test("parseVnAmount accepts Vietnamese and English number formats", () => {
  const cases: Array<[unknown, number | null]> = [
    [1234567, 1234567],
    ["1.234.567", 1_234_567],
    ["1,234,567", 1_234_567],
    ["1 234 567", 1_234_567],
    ["1.234.567,00", 1_234_567],
    ["1,234,567.00", 1_234_567],
    ["(1.234)", -1_234],
    ["-1.234", -1_234],
    ["+1.234", 1_234],
    ["1,234.56", 1_235],
    ["1.234,56", 1_235],
    ["", null],
    ["abc", null],
    [null, null],
  ];

  for (const [input, expected] of cases) {
    assert.equal(parseVnAmount(input), expected, `parseVnAmount(${String(input)})`);
  }
});

test("parseVnDate accepts Excel serials, Date objects and Vietnamese formats", () => {
  assert.equal(parseVnDate(46365), "2026-12-09");
  assert.equal(parseVnDate(new Date(2026, 11, 1)), "2026-12-01");
  assert.equal(parseVnDate("01/12/2026"), "2026-12-01");
  assert.equal(parseVnDate("01-12-2026"), "2026-12-01");
  assert.equal(parseVnDate("01/12/2026 09:30"), "2026-12-01");
  assert.equal(parseVnDate("01/12/2026 09:30:45"), "2026-12-01");
  assert.equal(parseVnDate("2026-12-01"), "2026-12-01");
  assert.equal(parseVnDate("05/01/26"), "2026-01-05");
  assert.equal(parseVnDate("01/13/2026"), null);
  assert.equal(parseVnDate("13/01/2026"), "2026-01-13");
  assert.equal(parseVnDate("31/02/2026"), null);
  assert.equal(parseVnDate("not a date"), null);
});

test("normalizeVnText strips accents, đ and repeated spaces", () => {
  assert.equal(normalizeVnText("  Ngày   GIAO dịch  "), "ngay giao dich");
  assert.equal(normalizeVnText("Đối tác"), "doi tac");
  assert.equal(normalizeVnText(null), "");
});

test("signed-only exports with no negative amounts warn about direction", () => {
  const rows: unknown[][] = [
    ["Ngày giao dịch", "Số tiền", "Mô tả"],
    ["01/12/2026", "1.000.000", "Thu tien khach"],
    ["02/12/2026", "2.000.000", "Thu tien khach 2"],
  ];

  const parsed = expectOk(parseBankStatementRows(rows));

  assert.equal(parsed.lines.length, 2);
  assert.ok(parsed.lines.every((line) => line.direction === "credit"));
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0], /negative|debit direction/i);
});

test("fingerprint is stable when only one export carries an account label", () => {
  const dataRows: unknown[][] = [
    ["Ngày giao dịch", "Số tiền ghi nợ", "Mô tả"],
    ["01/12/2026", "1.000.000", "Chi NCC A"],
  ];

  const withLabel = expectOk(
    parseBankStatementRows([["Số tài khoản", "0123456789"], ...dataRows]),
  );
  const withoutLabel = expectOk(parseBankStatementRows(dataRows));
  const explicit = expectOk(
    parseBankStatementRows(dataRows, { accountNo: "0123456789" }),
  );

  assert.equal(withLabel.accountNo, "0123456789");
  assert.equal(withoutLabel.accountNo, null);
  assert.equal(explicit.accountNo, "0123456789");
  assert.equal(withLabel.lines[0].fingerprint, withoutLabel.lines[0].fingerprint);
  assert.equal(withLabel.lines[0].fingerprint, explicit.lines[0].fingerprint);
});

test("two-digit years parse; month-first dates are rejected with a warning", () => {
  const rows: unknown[][] = [
    ["Ngày giao dịch", "Số tiền ghi nợ", "Mô tả"],
    ["05/01/26", "1.000.000", "January fifth"],
    ["01/13/2026", "2.000.000", "Month-first typo"],
  ];

  const parsed = expectOk(parseBankStatementRows(rows));
  assert.equal(parsed.lines.length, 1);
  assert.equal(parsed.lines[0].txnDate, "2026-01-05");
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0], /Row 3/);
});

test("closing balance survives a 'Số dư cuối' balance column header", () => {
  const rows: unknown[][] = [
    ["Số tài khoản", "0123456789"],
    ["Ngày", "Ghi nợ", "Ghi có", "Số dư cuối", "Nội dung"],
    ["01/12/2026", "1.000.000", "", "9.000.000", "Chi NCC"],
    ["Số dư cuối kỳ: 9.000.000"],
  ];

  const parsed = expectOk(parseBankStatementRows(rows));
  assert.equal(parsed.accountNo, "0123456789");
  assert.equal(parsed.closingBalance, 9_000_000);
});

test("balance keeps identical same-day repeats distinct and stable across exports", () => {
  const header = ["Ngày giao dịch", "Ghi nợ", "Số dư", "Mô tả"];
  const fileA: unknown[][] = [
    header,
    ["12/12/2026", "1.000.000", "9.000.000", "Chi NCC"],
    ["12/12/2026", "1.000.000", "8.000.000", "Chi NCC"],
  ];
  const fileB: unknown[][] = [
    header,
    ["12/12/2026", "1.000.000", "8.000.000", "Chi NCC"],
  ];

  const a = expectOk(parseBankStatementRows(fileA));
  const b = expectOk(parseBankStatementRows(fileB));
  assert.notEqual(a.lines[0].fingerprint, a.lines[1].fingerprint);
  assert.equal(b.lines[0].fingerprint, a.lines[1].fingerprint);
});

test("rows with an amount but an invalid date or amount warn and are skipped", () => {
  const rows: unknown[][] = [
    ["Ngày giao dịch", "Số tiền ghi nợ", "Mô tả"],
    ["01/12/2026", "1.000.000", "Good row"],
    ["not-a-date", "2.000.000", "Bad date with amount"],
    ["02/12/2026", "abc", "Bad amount"],
  ];

  const parsed = expectOk(parseBankStatementRows(rows));

  assert.equal(parsed.lines.length, 1);
  assert.equal(parsed.warnings.length, 2);
  assert.match(parsed.warnings[0], /Row 3/);
  assert.match(parsed.warnings[0], /date/i);
  assert.match(parsed.warnings[1], /Row 4/);
  assert.match(parsed.warnings[1], /debit|amount/i);
});
