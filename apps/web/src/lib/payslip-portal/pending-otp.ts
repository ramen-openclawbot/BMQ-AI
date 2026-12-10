// Remembers a payslip OTP request across reloads so the employee lands back on
// the "Nhập mã OTP" step within the 10-minute lifetime of the code.
//
// Only phone numbers and send times are stored. The OTP itself never touches
// the browser: the server keeps only its hash.

export const PAYSLIP_PENDING_OTP_STORAGE_KEY = "bmq.payslip.pendingOtp.v1";
export const PAYSLIP_RECENT_OTP_SENDS_STORAGE_KEY = "bmq.payslip.recentOtpSends.v1";
export const PAYSLIP_PENDING_OTP_TTL_MS = 10 * 60 * 1000;
/** Mirrors the server's resend cooldown: no new code is issued inside it. */
export const PAYSLIP_PENDING_OTP_RESEND_COOLDOWN_MS = 60 * 1000;

export interface PendingPayslipOtp {
  phone: string;
  sentAt: string;
}

interface PendingOtpStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** normalized phone -> sentAt, kept only for the 60s resend cooldown. */
type RecentOtpSends = Record<string, string>;

// localStorage access itself can throw in private mode, so every touch of it is
// guarded. An unavailable store simply behaves as "nothing pending".
function getStorage(): PendingOtpStorage | null {
  try {
    const candidate = (globalThis as { localStorage?: PendingOtpStorage }).localStorage;
    if (candidate && typeof candidate.getItem === "function") return candidate;
    return null;
  } catch {
    return null;
  }
}

/**
 * Same normalisation as the server's normalizePayslipPhone, used only to decide
 * whether two entries are the same number. Invalid input falls back to the
 * trimmed string so unrelated bad values never compare equal.
 */
export function normalizePendingOtpPhone(phone: string): string {
  const raw = phone.trim();
  if (!raw) return "";

  let digits = raw.replace(/[^\d+]/g, "");
  if (digits.startsWith("+84")) digits = `84${digits.slice(3)}`;
  digits = digits.replace(/\D/g, "");

  if (digits.startsWith("0084")) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = `84${digits.slice(1)}`;

  return /^84(3|5|7|8|9)\d{8}$/.test(digits) ? digits : raw;
}

function readRecentOtpSends(storage: PendingOtpStorage): RecentOtpSends {
  try {
    const raw = storage.getItem(PAYSLIP_RECENT_OTP_SENDS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    const sends: RecentOtpSends = {};
    for (const [phone, sentAt] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof sentAt === "string") sends[phone] = sentAt;
    }
    return sends;
  } catch {
    return {};
  }
}

function writeRecentOtpSends(storage: PendingOtpStorage, sends: RecentOtpSends): void {
  try {
    if (Object.keys(sends).length === 0) storage.removeItem(PAYSLIP_RECENT_OTP_SENDS_STORAGE_KEY);
    else storage.setItem(PAYSLIP_RECENT_OTP_SENDS_STORAGE_KEY, JSON.stringify(sends));
  } catch {
    // Best effort only; the pending record still drives the OTP step.
  }
}

function pruneRecentOtpSends(sends: RecentOtpSends, now: Date): RecentOtpSends {
  const nowMs = now.getTime();
  const pruned: RecentOtpSends = {};
  for (const [phone, sentAt] of Object.entries(sends)) {
    const sentAtMs = new Date(sentAt).getTime();
    const age = nowMs - sentAtMs;
    if (Number.isFinite(sentAtMs) && age >= 0 && age < PAYSLIP_PENDING_OTP_RESEND_COOLDOWN_MS) {
      pruned[phone] = sentAt;
    }
  }
  return pruned;
}

function readAndPruneRecentOtpSends(storage: PendingOtpStorage, now: Date): RecentOtpSends {
  const sends = pruneRecentOtpSends(readRecentOtpSends(storage), now);
  writeRecentOtpSends(storage, sends);
  return sends;
}

function parsePendingOtp(raw: string, now: Date): PendingPayslipOtp | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const row = parsed as Record<string, unknown>;
  const phone = typeof row.phone === "string" ? row.phone.trim() : "";
  const sentAt = typeof row.sentAt === "string" ? new Date(row.sentAt).getTime() : NaN;
  if (!phone || !Number.isFinite(sentAt)) return null;

  const age = now.getTime() - sentAt;
  // A future timestamp is malformed too. The server treats the code as expired
  // at exactly sentAt + 10 minutes, so match that boundary here.
  if (age < 0 || age >= PAYSLIP_PENDING_OTP_TTL_MS) return null;

  return { phone, sentAt: row.sentAt as string };
}

export function savePendingOtp(phone: string, now: Date = new Date()): void {
  const value = phone.trim();
  if (!value) return;

  const storage = getStorage();
  if (!storage) return;

  const normalized = normalizePendingOtpPhone(value);
  const recent = readAndPruneRecentOtpSends(storage, now);

  let stored: PendingPayslipOtp | null = null;
  try {
    const raw = storage.getItem(PAYSLIP_PENDING_OTP_STORAGE_KEY);
    if (raw) stored = parsePendingOtp(raw, now);
  } catch {
    stored = null;
  }

  // A request inside the server's 60s cooldown reuses the previous code even
  // after "Đổi số điện thoại" or a reload, so keep the original sentAt instead
  // of sliding the resume window forward.
  const previous = stored && normalizePendingOtpPhone(stored.phone) === normalized
    ? stored.sentAt
    : recent[normalized];

  let sentAt = now.toISOString();
  if (previous) {
    const age = now.getTime() - new Date(previous).getTime();
    if (Number.isFinite(age) && age >= 0 && age < PAYSLIP_PENDING_OTP_RESEND_COOLDOWN_MS) {
      sentAt = previous;
    }
  }

  try {
    storage.setItem(
      PAYSLIP_PENDING_OTP_STORAGE_KEY,
      JSON.stringify({ phone: value, sentAt } satisfies PendingPayslipOtp),
    );
  } catch {
    // Storage full or blocked; the OTP step still works for this page view.
  }

  recent[normalized] = sentAt;
  writeRecentOtpSends(storage, recent);
}

export function loadPendingOtp(now: Date = new Date()): PendingPayslipOtp | null {
  const storage = getStorage();
  if (!storage) return null;

  // Housekeeping: recent-send hints only matter for the 60s cooldown.
  readAndPruneRecentOtpSends(storage, now);

  let raw: string | null;
  try {
    raw = storage.getItem(PAYSLIP_PENDING_OTP_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;

  const pending = parsePendingOtp(raw, now);
  if (!pending) {
    // A rejected record is forgotten too, so an abandoned phone number does not
    // linger in localStorage after its code has expired.
    clearPendingOtp();
    return null;
  }
  return pending;
}

export function clearPendingOtp(): void {
  const storage = getStorage();
  if (!storage) return;

  try {
    storage.removeItem(PAYSLIP_PENDING_OTP_STORAGE_KEY);
  } catch {
    // Nothing useful to do when the browser blocks storage.
  }
  try {
    storage.removeItem(PAYSLIP_RECENT_OTP_SENDS_STORAGE_KEY);
  } catch {
    // Nothing useful to do when the browser blocks storage.
  }
}

/**
 * Clears the resumable step ("Đổi số điện thoại") while keeping the recent send
 * time, because the server may still be inside its 60s cooldown for this number.
 */
export function clearPendingOtpForPhoneChange(): void {
  const storage = getStorage();
  if (!storage) return;

  try {
    storage.removeItem(PAYSLIP_PENDING_OTP_STORAGE_KEY);
  } catch {
    // Nothing useful to do when the browser blocks storage.
  }
}
