import { useState } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  PayslipSessionExpiredError,
  type PayrollDayOff,
  type PayrollDayOffCount,
} from "@/lib/payslip-portal/types";

const BRAND_GRADIENT = { background: "linear-gradient(90deg, #dc4f78 0%, #dc527a 100%)" };
export const ISO_DAY_LABELS = ["T2", "T3", "T4", "T5", "T6", "T7", "CN"];

export function isoDayLabel(isoDow: number): string {
  return ISO_DAY_LABELS[isoDow - 1] ?? "";
}

/**
 * One-time sheet: the employee picks one fixed weekly day off and sends it for
 * approval. Weekdays already full for the employee's group are disabled.
 */
export function DayOffSheet({
  counts,
  rejected,
  onSubmit,
  onSkip,
  onSessionExpired,
}: {
  counts: PayrollDayOffCount[];
  rejected: boolean;
  onSubmit: (isoDow: number) => Promise<PayrollDayOff | null>;
  onSkip: () => void;
  onSessionExpired: (message: string) => void;
}) {
  const [choice, setChoice] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const countFor = (isoDow: number) => counts.find((item) => item.isoDow === isoDow) ?? null;

  const submit = async () => {
    if (choice === null) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(choice);
    } catch (err) {
      if (err instanceof PayslipSessionExpiredError) {
        onSessionExpired(err.message);
        return;
      }
      setError(err instanceof Error ? err.message : "Không gửi được. Vui lòng thử lại.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-[rgba(20,9,13,0.55)] sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="day-off-title"
      data-day-off-sheet
    >
      <div className="w-full max-w-md rounded-t-[28px] bg-white px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3 shadow-xl sm:rounded-[28px]">
        <div className="mx-auto mb-4 h-[5px] w-[42px] rounded-full bg-[#e5dcdf]" />
        <h2 id="day-off-title" className="text-[22px] font-extrabold tracking-[-0.01em]">Ngày nghỉ của bạn</h2>
        <p className="mt-1 text-[13px] leading-5 text-[#666263]">
          {rejected
            ? "Ngày nghỉ bạn chọn trước đó chưa được duyệt. Vui lòng chọn lại."
            : "Chọn 1 ngày nghỉ cố định mỗi tuần. Giờ vào ca hằng ngày do quản lý xếp theo công việc."}
        </p>

        <p className="mt-5 text-[13px] font-extrabold text-[#4d4850]">Ngày nghỉ cố định</p>
        <div className="mt-2 grid grid-cols-7 gap-1.5">
          {ISO_DAY_LABELS.map((label, index) => {
            const isoDow = index + 1;
            const count = countFor(isoDow);
            const full = count !== null && count.max > 0 && count.taken >= count.max;
            const selected = choice === isoDow;
            return (
              <button
                key={label}
                type="button"
                disabled={full || busy}
                onClick={() => setChoice(isoDow)}
                aria-pressed={selected}
                data-day-off-option={isoDow}
                className={cn(
                  "rounded-[14px] py-2.5 text-center text-[14px] font-extrabold transition-colors",
                  selected
                    ? "bg-[#211d1e] text-white"
                    : full
                      ? "text-[#c9c2c4] ring-[1.5px] ring-inset ring-[#f1ebe9]"
                      : "text-[#211d1e] ring-[1.5px] ring-inset ring-[#eee8e5]",
                )}
              >
                {label}
                <span className={cn("block text-[10px] font-semibold", selected ? "text-[#cfc8ca]" : full ? "text-[#d8d2d4]" : "text-[#85808a]")}>
                  {full ? "đủ" : count ? `${count.taken}/${count.max}` : ""}
                </span>
              </button>
            );
          })}
        </div>
        <p className="mt-3 rounded-[14px] bg-[#f7f3f1] px-3 py-2.5 text-[12px] leading-5 text-[#666263]">
          Số nhỏ = số người đã chọn nghỉ / tối đa. Ngày đủ người thì không chọn được.
        </p>
        <p className="mt-2 flex gap-2 rounded-[14px] bg-[#fff6e6] px-3 py-2.5 text-[12px] leading-5 text-[#7a4b00]">
          <span aria-hidden>⏰</span>
          <span>Vào sau giờ ca được xếp là <b>tự động trừ giờ công</b>.</span>
        </p>

        {error ? <p className="mt-3 rounded-2xl bg-red-50 px-4 py-2 text-sm text-red-700">{error}</p> : null}

        <button
          type="button"
          onClick={submit}
          disabled={choice === null || busy}
          className="mt-4 flex h-[52px] w-full items-center justify-center gap-2 rounded-2xl text-[17px] font-extrabold text-white disabled:opacity-50"
          style={BRAND_GRADIENT}
          data-day-off-submit
        >
          {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : null}
          Gửi duyệt
        </button>
        <button
          type="button"
          onClick={onSkip}
          disabled={busy}
          className="mt-2 h-11 w-full rounded-2xl text-[15px] font-bold text-[#666263]"
          data-day-off-skip
        >
          Bỏ qua, không đăng ký ngày nghỉ
        </button>
        <p className="text-center text-[11.5px] leading-4 text-[#85808a]">Khi cần nghỉ, dùng “Báo nghỉ đột xuất” ở mục Ca làm.</p>
      </div>
    </div>
  );
}
