/**
 * Pure helpers for remembering a dealer payer phrase from a bank credit.
 *
 * This module has no runtime imports so it can be executed directly by
 * `node --experimental-strip-types` (and by the Finance UI bundle).
 */

const collapse = (value: string | null | undefined): string =>
  String(value ?? "").replace(/\s+/g, " ").trim();

const hasLetter = (value: string): boolean => /[A-Za-zÀ-ỹ]/u.test(value);

const asciiWords = (value: string): string[] =>
  value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);

const GENERIC_PHRASES = new Set([
  "chuyen tien",
  "chuyen khoan",
  "thanh toan",
  "thanh toan tien hang",
  "tien hang",
  "giao dich",
  "phi giao dich",
  "phi chuyen tien",
  "noi dung",
  "transfer",
  "payment",
  "bank fee",
  "content",
  "ck",
  "gd",
  "ft",
]);

/** Removed as whole phrases so names such as Thanh, Dung or Toan survive. */
const BOILERPLATE_PHRASES =
  / (thanh toan|noi dung|chi nhanh|tai khoan|chuyen tien|chuyen khoan|don hang|tien hang|ngan hang)(?= )/g;

const BOILERPLATE_WORDS = new Set([
  "gd",
  "ck",
  "ft",
  "txn",
  "ref",
  "trace",
  "seq",
  "id",
  "so",
  "tien",
  "phi",
  "giao",
  "dich",
  "chuyen",
  "khoan",
  "hang",
  "transfer",
  "payment",
  "bank",
  "fee",
  "vnd",
  "nd",
  "noi",
  "content",
  "thang",
  "ngay",
  "don",
  "mua",
  "hom",
  "nay",
  "mbvcb",
  "vcb",
  "tcb",
  "acb",
  "bidv",
  "ctg",
  "tpb",
  "vpb",
  "stb",
  "hdb",
  "shb",
  "eib",
  "ocb",
  "msb",
  "lpb",
  "cong",
  "ty",
  "tnhh",
  "mtv",
  "cp",
  "co",
  "phan",
  "ngan",
  "ibft",
  "den",
  "toi",
  "nhanh",
  "tm",
  "dv",
]);

const PRODUCT_WORDS = new Set([
  "banh",
  "mi",
  "banhmi",
  "bread",
  "com",
  "ga",
  "nuong",
  "ngot",
  "kem",
  "tra",
  "ca",
  "phe",
  "sua",
  "duong",
  "bot",
  "nhan",
  "trung",
  "thit",
  "heo",
  "bo",
  "chay",
  "man",
  "hop",
  "goi",
  "thanh",
]);

const DATE_TOKEN_PATTERN =
  /^\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}$|^\d{4}[\/.\-]\d{2}[\/.\-]\d{2}$/;
const AMOUNT_TOKEN_PATTERN = /^\d{1,3}(?:[.,]\d{3})+(?:\s*(?:vnd|vnđ|đ|d))?$/i;
const PURE_NUMBER_PATTERN = /^\d+$/;

/** Vietnamese mobile number (0/84 + 3|5|7|8|9 + 8 digits). */
const PHONE_PATTERN = /(?:^|[^\d])((?:\+?84|0)(?:3|5|7|8|9)(?:[\s.\-]?\d){8})(?!\d)/;

/** Explicitly labelled payer account: TK / STK / TAI KHOAN / ACCOUNT. */
const LABELLED_ACCOUNT_PATTERN =
  /(?:\bTK\b|\bSTK\b|\bTAI\s+KHOAN\b|\bTÀI\s+KHOẢN\b|\bACCOUNT\b)\s*[:#]?\s*(\d(?:[\d\s.\-]{4,}\d))/i;

/** "CT TU <acct> <NAME> TOI ..." (also CT TU <acct> <NAME>). */
const CT_TU_PATTERN = /\bCT\s+TU\s+(?:(\d[\d\s.\-]{4,}\d)\s+)?(.+?)(?=\s+TOI\b|\s+TAI\b|$)/i;

/** "MBVCB.<ref>.<content>.CT tu ..." */
const MBVCB_PATTERN =
  /\bMBVCB(?:[.\s]+[A-Za-z]{0,3}\d{4,}[A-Za-z0-9]*)+[.\s]+(.+?)(?=[.\s]+CT\s+TU\b|$)/i;

/** "ND: <content>" / "NOI DUNG: <content>". */
const ND_PATTERN = /\b(?:ND|NOI\s+DUNG|CONTENT)\s*[:\-]\s*(.+)$/i;

const trimToken = (token: string): string =>
  token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

/**
 * A token that must not be part of a remembered payer phrase: dates, amounts,
 * account numbers, phones, transaction references or any other long digit run.
 */
function isVolatileToken(token: string): boolean {
  const cleaned = trimToken(token);
  if (!cleaned) return true;
  if (PURE_NUMBER_PATTERN.test(cleaned)) return true;
  if (DATE_TOKEN_PATTERN.test(cleaned)) return true;
  if (AMOUNT_TOKEN_PATTERN.test(cleaned)) return true;
  const digits = cleaned.replace(/[^\d]/g, "");
  return digits.length >= 4;
}

function isNumericKeyShape(value: string): boolean {
  const digits = value.replace(/[^\d]/g, "");
  if (digits.length < 6 || digits.length > 20) return false;
  if (/^(0[35789]\d{8}|84[35789]\d{8})$/.test(digits)) return true;
  if (/^(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(digits)) return false;
  if (/^(0[1-9]|[12]\d|3[01])(0[1-9]|1[0-2])(19|20)\d{2}$/.test(digits)) return false;
  if (/^\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(digits)) return false;
  if (/^\d{4,9}0{3,}$/.test(digits)) return false;
  return true;
}

function isStablePhrase(value: string): boolean {
  const cleaned = collapse(value);
  if (cleaned.length < 6 || !hasLetter(cleaned)) return false;

  const words = asciiWords(cleaned);
  if (words.length === 0) return false;
  if (GENERIC_PHRASES.has(words.join(" "))) return false;

  // Company/transfer/bank boilerplate does not identify a payer. Require two
  // non-boilerplate words and at least one that is not a product word, so
  // "cong ty tnhh" and "banh mi" are rejected while "tran trung duong" stays.
  const distinctive = ` ${words.join(" ")} `
    .replace(BOILERPLATE_PHRASES, "")
    .split(" ")
    .filter((word) => word && !BOILERPLATE_WORDS.has(word) && !/^\d+$/.test(word));
  if (distinctive.length < 2) return false;
  return distinctive.some((word) => !PRODUCT_WORDS.has(word));
}

/**
 * Return the longest contiguous run of non-volatile words. Cutting on dates,
 * amounts and references (instead of deleting them and joining the remainder)
 * keeps the result a real substring of the normalized bank text, which the
 * server requires for a remembered key.
 */
function longestStableSegment(value: string | null | undefined): string | null {
  const tokens = collapse(value).split(" ").filter(Boolean);
  let best: string | null = null;
  let current: string[] = [];

  const flush = () => {
    if (current.length === 0) return;
    const candidate = trimToken(current.join(" "));
    if (isStablePhrase(candidate) && (!best || candidate.length > best.length)) {
      best = candidate;
    }
    current = [];
  };

  for (const token of tokens) {
    if (isVolatileToken(token)) {
      flush();
    } else {
      current.push(token);
    }
  }
  flush();

  return best;
}

/**
 * Suggest the stable text worth remembering for this bank credit.
 *
 * Priority:
 *   1. the counterparty name when it contains a stable phrase;
 *   2. the payer name from CT TU / MBVCB / ND patterns;
 *   3. a payer phone or explicitly labelled payer account;
 *   4. the longest stable payer phrase.
 *
 * Numbers in the `TOI ...` receiver segment are ignored. A bare transaction
 * reference, date or amount is never returned. When nothing stable can be
 * extracted the result is null.
 */
export function suggestPayerKey(
  description: string | null | undefined,
  counterparty: string | null | undefined,
): string | null {
  const counterpartyKey = longestStableSegment(counterparty);
  if (counterpartyKey) return counterpartyKey;

  const text = collapse(description);
  if (!text) return null;

  // "TOI ..." is the receiving side (our account / phone), not the payer.
  const toi = /\s+TOI\b/i.exec(text);
  const payerText = toi ? text.slice(0, toi.index).trim() : text;
  if (!payerText) return null;

  // The payer name after "CT tu" beats the free-text memo: a memo such as
  // "gui anh nhe" is written by many different payers.
  const ctTu = CT_TU_PATTERN.exec(payerText);
  const ctTuName = ctTu ? longestStableSegment(ctTu[2] || "") : null;
  if (ctTuName) return ctTuName;

  const mbvcb = MBVCB_PATTERN.exec(payerText);
  if (mbvcb) {
    const content = longestStableSegment(mbvcb[1] || "");
    if (content) return content;
  }

  if (ctTu) {
    // The optional account group can split an account written with spaces
    // ("0123 456" + "789"), so try the joined text first.
    const joinedText = collapse([ctTu[1], ctTu[2]].filter(Boolean).join(" "));
    if (
      joinedText.replace(/[^\d]/g, "").length >= 6
      && /^[\d\s.\-]+$/.test(joinedText)
      && isNumericKeyShape(joinedText)
    ) {
      return joinedText;
    }
    const accountText = collapse(ctTu[1] || "");
    if (
      accountText.replace(/[^\d]/g, "").length >= 6
      && isNumericKeyShape(accountText)
    ) {
      return accountText;
    }
  }

  const nd = ND_PATTERN.exec(payerText);
  if (nd) {
    const content = longestStableSegment(nd[1] || "");
    if (content) return content;
  }

  const phone = PHONE_PATTERN.exec(payerText);
  if (phone) return collapse(phone[1]);

  const account = LABELLED_ACCOUNT_PATTERN.exec(payerText);
  if (account) {
    const value = collapse(account[1]);
    if (isNumericKeyShape(value)) return value;
  }

  // Generic fallback: drop a leading bank code / reference, then keep the
  // longest stable payer phrase.
  const stripped = payerText
    .replace(
      /^\s*(?:MBVCB|VCB|TCB|ACB|BIDV|CTG|TPB|VPB|STB|HDB|SHB|EIB|OCB|MSB|LPB|CAKE|TIMO)\b[.\s:]*/i,
      "",
    )
    .replace(/^\s*(?:FT|TXN|REF|TRACE|SEQ|ID)\s*[:#]?\s*[A-Z0-9.\-]+\s+/i, "")
    .replace(/^\s*[A-Z0-9]{8,}\s+/i, "");

  return longestStableSegment(stripped);
}
