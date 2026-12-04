import { useCallback, useEffect, useState } from "react";
import { ArrowLeftRight, Loader2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { PayslipSessionExpiredError } from "@/lib/payslip-portal/types";
import type {
  DeliveryTransfer,
  DeliveryTransferBoard,
  PayrollDeliveryTransferSource,
} from "@/lib/payslip-portal/delivery-transfer-api";

const number = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 2 });
const WEEKDAYS = ["Chủ nhật", "Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy"];

function dayLabel(iso: string): string {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}`;
}
function shortDate(iso: string): string {
  const [, m, d] = iso.split("-");
  return `${d}/${m}`;
}
function nextDay(iso: string): string {
  const t = Date.parse(`${iso}T00:00:00Z`) + 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}
function timeLabel(value: string | null): string {
  if (!value) return "";
  return new Date(value).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Ho_Chi_Minh" });
}

function Sheet({ title, labelId, onClose, busy, children }: { title: string; labelId: string; onClose: () => void; busy?: boolean; children: React.ReactNode }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
  }, [busy, onClose]);
  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-[rgba(33,29,30,0.38)]" onClick={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby={labelId} className="max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-t-[28px] bg-[#fefbf9] px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-2.5">
        <div className="mx-auto mb-4 h-1.5 w-11 rounded-full bg-[#ddd3cf]" />
        <div className="flex items-start justify-between gap-3">
          <h3 id={labelId} className="text-[22px] font-extrabold leading-tight tracking-[-0.01em]">{title}</h3>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Đóng" className="-mr-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[#eadfe3] bg-white text-[#80566a] disabled:opacity-50">
            <X className="h-5 w-5" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function SummaryRows({ rows }: { rows: Array<[string, string]> }) {
  return (
    <div className="mt-4 rounded-[18px] bg-white px-4 ring-1 ring-[#eee8e5]">
      {rows.map(([label, value]) => (
        <div key={label} className="flex items-baseline justify-between gap-4 border-b border-[#f1ebe8] py-3 text-[15px] last:border-0">
          <span className="text-[#666263]">{label}</span>
          <span className="text-right font-semibold tabular-nums">{value}</span>
        </div>
      ))}
    </div>
  );
}

const PRIMARY = "flex h-[52px] flex-1 items-center justify-center gap-2 rounded-[16px] text-[16px] font-bold text-white disabled:opacity-60";
const SECONDARY = "flex h-[52px] flex-1 items-center justify-center rounded-[16px] border border-[#eadfe3] bg-white text-[16px] font-semibold text-[#3a3033] disabled:opacity-60";

export interface DeliveryTransferControlsProps {
  source: PayrollDeliveryTransferSource;
  today: string;
  /** Pending stops of today in the driver's own list (to enable the button). */
  todayPending: number;
  onChanged: (message: string) => void;
  onSessionExpired: (message: string) => void;
}

/**
 * Chuyển đơn: the driver hands all pending stops of today or tomorrow to another
 * delivery employee; the recipient must accept. The server owns every rule.
 */
export function DeliveryTransferControls({ source, today, todayPending, onChanged, onSessionExpired }: DeliveryTransferControlsProps) {
  const [board, setBoard] = useState<DeliveryTransferBoard | null>(null);
  const [picking, setPicking] = useState(false);
  const [date, setDate] = useState(today);
  const [toCode, setToCode] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [incomingOpen, setIncomingOpen] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tomorrow = nextDay(today);

  const handle = useCallback((err: unknown, fallback: string) => {
    if (err instanceof PayslipSessionExpiredError) {
      onSessionExpired(err.message);
      return;
    }
    setError(err instanceof Error ? err.message : fallback);
  }, [onSessionExpired]);

  const load = useCallback(async () => {
    try {
      setBoard(await source.getTransfers());
    } catch (err) {
      if (err instanceof PayslipSessionExpiredError) onSessionExpired(err.message);
    }
  }, [source, onSessionExpired]);

  useEffect(() => {
    void load();
  }, [load]);

  const incoming = (board?.incoming ?? []).filter((t) => t.status === "pending" && !dismissed.includes(t.id));
  const autoIncoming = incoming[0] ?? null;
  const shownIncoming = incoming.find((t) => t.id === incomingOpen) ?? autoIncoming;
  const pendingOut = (board?.outgoing ?? []).filter((t) => t.status === "pending");
  const acceptedOut = (board?.outgoing ?? []).filter((t) => t.status === "accepted");
  const declinedOut = (board?.outgoing ?? []).filter((t) => t.status === "declined" && t.deliveryDate >= today);
  const drivers = board?.drivers ?? [];
  const selected = drivers.find((d) => d.code === toCode) ?? null;
  const pendingFor = (iso: string) => (iso === today ? todayPending : null);

  const closeAll = () => {
    if (busy) return;
    setPicking(false);
    setConfirming(false);
    setError(null);
  };

  const send = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      await source.requestTransfer({ toEmployeeCode: selected.code, deliveryDate: date });
      setPicking(false);
      setConfirming(false);
      onChanged(`Đã gửi yêu cầu cho ${selected.name}. Chờ người nhận đồng ý.`);
      await load();
    } catch (err) {
      handle(err, "Không gửi được yêu cầu.");
    } finally {
      setBusy(false);
    }
  };

  const respond = async (transfer: DeliveryTransfer, accept: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const result = await source.respondTransfer(transfer.id, accept);
      setDismissed((list) => [...list, transfer.id]);
      setIncomingOpen(null);
      onChanged(accept
        ? `Đã nhận ${result.movedPoints} điểm giao thay ${transfer.fromName} ngày ${shortDate(transfer.deliveryDate)}.`
        : `Đã từ chối yêu cầu của ${transfer.fromName}.`);
      await load();
    } catch (err) {
      handle(err, "Không trả lời được yêu cầu.");
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (transfer: DeliveryTransfer) => {
    setBusy(true);
    try {
      await source.cancelTransfer(transfer.id);
      onChanged("Đã huỷ yêu cầu chuyển đơn.");
      await load();
    } catch (err) {
      handle(err, "Không huỷ được yêu cầu.");
    } finally {
      setBusy(false);
    }
  };

  const tasksOf = (t: DeliveryTransfer) => t.tasks;
  const qtyLabel = (t: DeliveryTransfer) => `${t.points} điểm · ${number.format(t.quantity)} bánh`;

  return (
    <div className="mt-4 space-y-3" data-delivery-transfer>
      {pendingOut.map((t) => (
        <div key={t.id} className="flex items-center gap-3 rounded-[18px] bg-[#fff4c7] px-4 py-3 text-[14px] text-[#4a3b00]">
          <div className="min-w-0 flex-1">
            <p className="font-bold">Đang chờ {t.toName} đồng ý</p>
            <p className="mt-0.5">{dayLabel(t.deliveryDate)} · {qtyLabel(t)}</p>
          </div>
          <button type="button" disabled={busy} onClick={() => void cancel(t)} className="h-10 shrink-0 rounded-xl border border-[#e8d58f] bg-white px-3 text-[14px] font-semibold">Huỷ</button>
        </div>
      ))}
      {acceptedOut.map((t) => (
        <p key={t.id} className="rounded-[18px] bg-[#f1edea] px-4 py-3 text-[14px] text-[#4b4547]">
          Đã chuyển {t.movedPoints || t.points} điểm ngày {shortDate(t.deliveryDate)} cho <b>{t.toName}</b>. Công các điểm này không tính cho bạn.
        </p>
      ))}
      {declinedOut.map((t) => (
        <p key={t.id} className="rounded-[18px] bg-red-50 px-4 py-3 text-[14px] text-red-800">
          {t.toName} không đồng ý giao thay ngày {shortDate(t.deliveryDate)}. Các điểm vẫn là của bạn; có thể chọn người khác.
        </p>
      ))}
      {incoming.map((t) => (
        <button key={t.id} type="button" onClick={() => { setDismissed((l) => l.filter((x) => x !== t.id)); setIncomingOpen(t.id); }} className="flex w-full items-center gap-3 rounded-[18px] bg-[#fdeaf1] px-4 py-3 text-left text-[14px] text-[#6d2342] ring-1 ring-[#f6c9d8]">
          <ArrowLeftRight className="h-5 w-5 shrink-0" />
          <span className="min-w-0 flex-1"><b>{t.fromName}</b> nhờ giao thay {dayLabel(t.deliveryDate)} · {qtyLabel(t)}</span>
          <span className="font-semibold">Xem</span>
        </button>
      ))}

      <button
        type="button"
        onClick={() => { setDate(today); setToCode(null); setError(null); setPicking(true); }}
        disabled={!board || drivers.length === 0 || pendingOut.length > 0}
        className="flex h-[52px] w-full items-center justify-center gap-2 rounded-[16px] border border-[#eadfe3] bg-white text-[16px] font-semibold text-[#3a3033] disabled:opacity-50"
        data-delivery-transfer-open
      >
        <ArrowLeftRight className="h-5 w-5" />Chuyển đơn cho người khác
      </button>

      {picking && !confirming ? (
        <Sheet title="Chuyển đơn" labelId="transfer-pick-title" onClose={closeAll} busy={busy}>
          <p className="mt-1 text-[14px] text-[#666263]">Chọn ngày và người giao thay. Các điểm chưa giao của ngày đó sẽ được chuyển.</p>
          <p className="mt-4 text-[13px] font-bold">Ngày giao</p>
          <div className="mt-2 grid grid-cols-2 gap-2" role="radiogroup" aria-label="Ngày giao">
            {[[today, `Hôm nay ${shortDate(today)}`], [tomorrow, `Ngày mai ${shortDate(tomorrow)}`]].map(([iso, label]) => (
              <button key={iso} type="button" role="radio" aria-checked={date === iso} onClick={() => setDate(iso)}
                className={cn("h-11 rounded-full border text-[15px] font-semibold", date === iso ? "border-[#211d1e] bg-[#211d1e] text-white" : "border-[#eadfe3] bg-white")}>
                {label}
              </button>
            ))}
          </div>
          <p className="mt-4 text-[13px] font-bold">Chuyển cho</p>
          <div className="mt-2 space-y-2" role="radiogroup" aria-label="Người nhận">
            {drivers.map((d) => {
              const on = toCode === d.code;
              const count = date === today ? d.todayPendingPoints : d.tomorrowPendingPoints;
              return (
                <button key={d.code} type="button" role="radio" aria-checked={on} onClick={() => setToCode(d.code)}
                  className={cn("flex w-full items-center gap-3 rounded-[16px] border bg-white px-4 py-3 text-left", on ? "border-[#d6457a] bg-[#fdeef3] ring-1 ring-[#d6457a]" : "border-[#eee8e5]")}>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[16px] font-semibold">{d.name}</span>
                    <span className="block text-[13px] text-[#666263]">{date === today ? "Hôm nay" : "Ngày mai"} đang có {count} điểm</span>
                  </span>
                  <span className={cn("h-5 w-5 shrink-0 rounded-full border-2", on ? "border-[6px] border-[#d6457a]" : "border-[#cfc6c1]")} />
                </button>
              );
            })}
          </div>
          {pendingFor(date) === 0 ? <p className="mt-3 text-[13px] text-[#8a5a00]">Hôm nay bạn không còn điểm chưa giao.</p> : null}
          {error ? <p role="alert" className="mt-3 text-[14px] text-red-700">{error}</p> : null}
          <button type="button" disabled={!selected || busy} onClick={() => setConfirming(true)} className={cn(PRIMARY, "mt-5 w-full")} style={{ background: "#d6457a" }}>
            Tiếp tục
          </button>
        </Sheet>
      ) : null}

      {picking && confirming && selected ? (
        <Sheet title="Đồng ý chuyển đơn?" labelId="transfer-confirm-title" onClose={() => !busy && setConfirming(false)} busy={busy}>
          <p className="mt-1 text-[14px] text-[#666263]">{selected.name} cần bấm đồng ý thì đơn mới chuyển.</p>
          <SummaryRows rows={[
            ["Ngày giao", dayLabel(date)],
            ["Người nhận", selected.name],
            ["Điểm chuyển", date === today ? `${todayPending} điểm chưa giao` : "Tất cả điểm chưa giao"],
          ]} />
          <div className="mt-3 rounded-[16px] bg-[#fff5df] px-4 py-3 text-[14px] leading-relaxed text-[#7a5410]">
            Công giao ngày <b>{shortDate(date)}</b> của các điểm này <b>sẽ không tính vào lương của bạn</b> và được chuyển cho <b>{selected.name}</b>.
            <br />Từ {shortDate(nextDay(date))} các điểm vẫn giao cho bạn như cũ.
          </div>
          {error ? <p role="alert" className="mt-3 text-[14px] text-red-700">{error}</p> : null}
          <div className="mt-5 flex gap-2.5">
            <button type="button" disabled={busy} onClick={() => setConfirming(false)} className={SECONDARY}>Quay lại</button>
            <button type="button" disabled={busy} onClick={() => void send()} className={cn(PRIMARY, "flex-[1.4]")} style={{ background: "#d6457a" }} data-delivery-transfer-send>
              {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : null}Đồng ý chuyển
            </button>
          </div>
        </Sheet>
      ) : null}

      {shownIncoming && !picking ? (
        <Sheet title={`${shownIncoming.fromName} nhờ giao thay`} labelId="transfer-incoming-title" onClose={() => { setDismissed((l) => [...l, shownIncoming.id]); setIncomingOpen(null); setError(null); }} busy={busy}>
          <p className="mt-1 text-[14px] text-[#666263]">{dayLabel(shownIncoming.deliveryDate)}{shownIncoming.requestedAt ? ` · gửi lúc ${timeLabel(shownIncoming.requestedAt)}` : ""}</p>
          <SummaryRows rows={tasksOf(shownIncoming).length
            ? tasksOf(shownIncoming).map((task) => [task.destinationName, `${number.format(task.quantity)} bánh`] as [string, string])
            : [["Số điểm", qtyLabel(shownIncoming)]]} />
          <div className="mt-3 rounded-[16px] bg-[#e8f6ee] px-4 py-3 text-[14px] leading-relaxed text-[#135c37]">
            Giao xong, <b>công của {shownIncoming.points} điểm này{shownIncoming.units > 0 ? ` (+${number.format(shownIncoming.units)} công phát sinh)` : ""} được cộng vào lương của bạn</b>. Nếu ngày {shortDate(shownIncoming.deliveryDate)} bạn chưa có điểm nào, bạn được thêm công cơ bản.
            <br />Chỉ áp dụng ngày {shortDate(shownIncoming.deliveryDate)}.
          </div>
          {error ? <p role="alert" className="mt-3 text-[14px] text-red-700">{error}</p> : null}
          <div className="mt-5 flex gap-2.5">
            <button type="button" disabled={busy} onClick={() => void respond(shownIncoming, false)} className={SECONDARY}>Không đồng ý</button>
            <button type="button" disabled={busy} onClick={() => void respond(shownIncoming, true)} className={cn(PRIMARY, "flex-[1.4]")} style={{ background: "#1f8f55" }} data-delivery-transfer-accept>
              {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : null}Đồng ý giao
            </button>
          </div>
        </Sheet>
      ) : null}
    </div>
  );
}
