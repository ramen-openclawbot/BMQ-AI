import { useCallback, useEffect, useState } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { PayslipSessionExpiredError } from "@/lib/payslip-portal/types";
import type { PayrollSalarySource, SalaryToDate } from "@/lib/payslip-portal/salary-api";

const vnd = (v: number) => `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 }).format(Math.round(v))} đ`;
const num = (v: number) => new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 2 }).format(v);
const month = (iso: string) => (iso ? String(Number(iso.slice(5, 7))) : "");

function rows(s: SalaryToDate): Array<[string, string]> {
  const b = s.breakdown;
  const out: Array<[string, string]> = [];
  if (s.kind === "official") {
    out.push(["Công đã làm", `${num(b.workDays ?? 0)} / ${num(b.standardDays ?? 0)} công`]);
    out.push(["Lương tháng", vnd(b.monthlySalary ?? 0)]);
  } else if (s.kind === "part_time") {
    out.push(["Giờ đã làm", `${num(b.hours ?? 0)} giờ`]);
    out.push(["Lương giờ", vnd(b.hourlyRate ?? 0)]);
  } else if (s.kind === "delivery_units") {
    out.push(["Công giao hàng tháng này", `${num(b.units ?? 0)} công`]);
    if (b.todayUnits) out.push(["Hôm nay", `+${num(b.todayUnits)} công`]);
    if (b.monthlySalaryToDate) out.push(["Lương cứng đến nay", vnd(b.monthlySalaryToDate)]);
  } else {
    out.push(["Lương cố định", `${vnd(b.monthlySalary ?? 0)}/tháng`]);
    out.push(["Số ngày đã qua", `${b.elapsedDays ?? 0}/${b.daysInMonth ?? 0} ngày`]);
  }
  if (b.lateDeductionVnd) out.push([`Trừ đi trễ (${b.lateMinutes ?? 0} phút)`, `−${vnd(b.lateDeductionVnd)}`]);
  if (b.missionBonusVnd) out.push(["Thưởng nhiệm vụ", `+${vnd(b.missionBonusVnd)}`]);
  return out;
}

function subline(s: SalaryToDate): string {
  const b = s.breakdown;
  if (s.kind === "official") return `${num(b.workDays ?? 0)}/${num(b.standardDays ?? 0)} công`;
  if (s.kind === "part_time") return `${num(b.hours ?? 0)} giờ · ${vnd(b.hourlyRate ?? 0)}/giờ`;
  if (s.kind === "delivery_units") return `${num(b.units ?? 0)} công giao hàng`;
  return `Lương cố định · ${b.elapsedDays ?? 0}/${b.daysInMonth ?? 0} ngày`;
}

export interface SalaryToDateCardProps {
  source: PayrollSalarySource;
  /** Bump to reload, e.g. after a check-in. */
  refreshSignal?: number;
  hidden?: boolean;
  onSessionExpired: (message: string) => void;
}

/** "Lương tạm tính đến hôm nay" for the signed-in employee; the server computes it. */
export function SalaryToDateCard({ source, refreshSignal = 0, hidden = false, onSessionExpired }: SalaryToDateCardProps) {
  const [data, setData] = useState<SalaryToDate | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await source.getSalaryToDate());
      setFailed(false);
    } catch (err) {
      if (err instanceof PayslipSessionExpiredError) {
        onSessionExpired(err.message);
        return;
      }
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [source, onSessionExpired]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  // Quiet when there is nothing to show: no period, not on the roster, or an error.
  if (!data && !loading) return null;
  if (failed && !data) return null;
  if (data && data.amountVnd === null) return null;

  const days = data ? (data.breakdown.elapsedDays ?? 0) : 0;
  const total = data ? (data.breakdown.daysInMonth ?? 0) : 0;
  const progress = data?.kind === "official" && data.breakdown.standardDays
    ? (data.breakdown.workDays ?? 0) / data.breakdown.standardDays
    : total > 0 ? days / total : 0;

  return (
    <section className="mt-6" aria-labelledby="salary-to-date-heading" data-salary-to-date>
      <div className="rounded-[24px] p-5 text-white shadow-[0_12px_28px_rgba(210,69,111,0.25)]" style={{ background: "linear-gradient(135deg, #e0578a 0%, #d2456f 100%)" }}>
        <p id="salary-to-date-heading" className="text-[13px] font-medium text-white/90">
          Lương tạm tính tháng {data ? month(data.asOf) : ""} · đến hôm nay
        </p>
        {loading && !data ? (
          <Loader2 className="mt-3 h-7 w-7 animate-spin text-white/80" aria-label="Đang tính lương" />
        ) : data ? (
          <>
            <p className="mt-1 text-[32px] font-extrabold leading-tight tracking-[-0.02em] tabular-nums" data-salary-amount>
              {hidden ? "•••••• đ" : vnd(data.amountVnd ?? 0)}
            </p>
            <p className="mt-1 text-[13px] text-white/90 tabular-nums">{subline(data)}</p>
            <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/30" aria-hidden="true">
              <div className="h-full rounded-full bg-white" style={{ width: `${Math.min(100, Math.max(2, progress * 100))}%` }} />
            </div>
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className="mt-3 flex items-center gap-1 text-[13px] font-semibold text-white/95"
              data-salary-toggle
            >
              {open ? "Ẩn cách tính" : "Xem cách tính"}
              <ChevronDown className={cn("h-4 w-4 transition-transform", open && "rotate-180")} />
            </button>
          </>
        ) : null}
      </div>
      {data && open ? (
        <div className="mt-3 rounded-[20px] bg-white px-4 ring-1 ring-[#eee8e5]" data-salary-breakdown>
          {rows(data).map(([label, value]) => (
            <div key={label} className="flex items-baseline justify-between gap-4 border-b border-[#f1ebe8] py-3 text-[14px] last:border-0">
              <span className="text-[#666263]">{label}</span>
              <span className="text-right font-semibold tabular-nums">{hidden ? "•••" : value}</span>
            </div>
          ))}
          <div className="flex items-baseline justify-between gap-4 py-3 text-[15px]">
            <span className="font-bold">Tạm tính</span>
            <span className="font-bold tabular-nums">{hidden ? "•••" : vnd(data.amountVnd ?? 0)}</span>
          </div>
        </div>
      ) : null}
      {data ? (
        <p className="mt-2 px-1 text-[12px] leading-5 text-[#8a7f83]">
          Số tạm tính theo chấm công đến hôm nay, chưa gồm khoản chốt cuối tháng. Lương chính thức xem ở phiếu lương.
        </p>
      ) : null}
    </section>
  );
}
