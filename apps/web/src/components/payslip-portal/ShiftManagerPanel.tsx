import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, Loader2, Lock } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  PayslipSessionExpiredError,
  type PayrollShiftManagerBoard,
  type PayrollShiftManagerEmployee,
  type PayrollShiftSource,
  type PayrollShiftType,
} from "@/lib/payslip-portal/types";
import { isoDayLabel } from "./DayOffSheet";

const BRAND_GRADIENT = { background: "linear-gradient(90deg, #dc4f78 0%, #dc527a 100%)" };
const WEEKDAYS = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
/** Groups a shift manager may own; the server decides which ones are allowed. */
const GROUPS: { name: string; label: string }[] = [
  { name: "Bếp bánh", label: "Bếp bánh" },
  { name: "Bếp Tân Tạo", label: "Bếp Tân Tạo" },
  { name: "Bán hàng", label: "Bán hàng" },
  { name: "Kho BN", label: "Đóng gói (Kho Q7)" },
];
const HOUR_TONES: Record<number, string> = {
  5: "bg-[#e0ecff] text-[#0b5bd7]",
  6: "bg-[#fde8ee] text-[#c2416a]",
  7: "bg-[#ecfdf3] text-[#1f9d50]",
  8: "bg-[#fff1d6] text-[#9a5b00]",
  9: "bg-[#ede9fe] text-[#6d28d9]",
};

function addDays(date: string, days: number): string {
  const value = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
function todayVietnam(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function mondayOf(date: string): string {
  const dow = new Date(`${date.slice(0, 10)}T00:00:00Z`).getUTCDay() || 7;
  return addDays(date, 1 - dow);
}
function weekday(date: string): string {
  const value = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(value.getTime()) ? "" : WEEKDAYS[value.getUTCDay()];
}
function dayMonth(date: string): string {
  const [, m = "", d = ""] = date.slice(0, 10).split("-");
  return d && m ? `${d}/${m}` : date;
}
function shortName(name: string): string {
  const parts = name.trim().split(/\s+/);
  return parts.length <= 2 ? name : parts.slice(-2).join(" ");
}
function shiftShort(types: PayrollShiftType[], code: string | null): string {
  if (code === null) return "Off";
  const type = types.find((item) => item.code === code);
  if (!type) return code;
  const [h = "", m = "00"] = type.startTime.split(":");
  const hour = Number(h);
  return m === "00" ? `${hour}h` : `${hour}h${m}`;
}
function shiftTone(types: PayrollShiftType[], code: string | null): string {
  if (code === null) return "bg-[#211d1e] text-white";
  const type = types.find((item) => item.code === code);
  const hour = type ? Number(type.startTime.split(":")[0]) : NaN;
  return HOUR_TONES[hour] ?? "bg-[#f2f3f5] text-[#4d4850]";
}
function timeOf(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value.slice(11, 16);
  return new Intl.DateTimeFormat("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
}

type Picked = { employee: PayrollShiftManagerEmployee; workDate: string } | null;

/**
 * "Xếp ca" for a shift manager on luong.banhmique.vn: weekly grid per group,
 * fixed day-off and change/leave approvals, and a read-only late list. Late
 * minutes are deducted by payroll automatically; nothing here can change them.
 */
export function ShiftManagerPanel({
  source,
  onSessionExpired,
}: {
  source: PayrollShiftSource;
  onSessionExpired: (message: string) => void;
}) {
  const today = todayVietnam();
  const thisWeek = mondayOf(today);
  const [weekStart, setWeekStart] = useState(() => addDays(thisWeek, 7));
  const [allowed, setAllowed] = useState<string[] | null>(null);
  const [group, setGroup] = useState<string>(GROUPS[0].name);
  const [board, setBoard] = useState<PayrollShiftManagerBoard | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [picked, setPicked] = useState<Picked>(null);

  const fail = useCallback(
    (err: unknown, fallback: string) => {
      if (err instanceof PayslipSessionExpiredError) {
        onSessionExpired(err.message);
        return;
      }
      setError(err instanceof Error ? err.message : fallback);
    },
    [onSessionExpired],
  );

  // Find which groups this manager owns: the server refuses the others.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const ok: string[] = [];
      for (const item of GROUPS) {
        try {
          const result = await source.getManagerBoard(thisWeek, item.name);
          if (result) ok.push(item.name);
        } catch (err) {
          if (err instanceof PayslipSessionExpiredError) {
            onSessionExpired(err.message);
            return;
          }
        }
      }
      if (cancelled) return;
      setAllowed(ok);
      if (ok.length > 0) setGroup(ok[0]);
    })();
    return () => {
      cancelled = true;
    };
  }, [source, thisWeek, onSessionExpired]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setBoard(await source.getManagerBoard(weekStart, group));
    } catch (err) {
      fail(err, "Không tải được lịch ca.");
    } finally {
      setLoading(false);
    }
  }, [source, weekStart, group, fail]);

  useEffect(() => {
    if (allowed && allowed.includes(group)) void load();
  }, [allowed, group, load]);

  const run = async (key: string, action: () => Promise<string | null>) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const message = await action();
      await load();
      if (message) setNotice(message);
    } catch (err) {
      fail(err, "Không lưu được. Vui lòng thử lại.");
    } finally {
      setBusy(null);
    }
  };

  const published = board?.week?.status === "published";
  const dates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);
  const locked = (date: string) => published && date <= today;
  const missing = board ? board.employees.reduce((n, e) => n + e.entries.filter((x) => !x.hasEntry).length, 0) : 0;
  const pendingCount = board ? board.pendingDayOffs.length + board.pendingRequests.length : 0;

  if (allowed === null || allowed.length === 0) return null;

  const types = board?.shiftTypes ?? [];
  const pickedEntry = picked ? picked.employee.entries.find((e) => e.workDate === picked.workDate) ?? null : null;

  return (
    <section className="mt-6" aria-labelledby="shift-manager-heading" data-shift-manager>
      <h2 id="shift-manager-heading" className="text-[28px] font-extrabold leading-tight tracking-[-0.02em]">Xếp ca</h2>
      <p className="mt-1 text-[13px] text-[#666263]">
        Tuần {dayMonth(weekStart)} – {dayMonth(addDays(weekStart, 6))} · {published ? "đã công bố" : "chưa công bố"}
      </p>

      <div className="mt-3 flex rounded-[14px] bg-[#efe8e6] p-[3px]" role="tablist">
        {[thisWeek, addDays(thisWeek, 7)].map((start) => (
          <button
            key={start}
            type="button"
            role="tab"
            aria-selected={weekStart === start}
            onClick={() => {
              setPicked(null);
              setNotice(null);
              setWeekStart(start);
            }}
            className={cn("flex-1 rounded-[11px] py-2 text-[13px] font-bold", weekStart === start ? "bg-white text-[#211d1e] shadow-sm" : "text-[#666263]")}
          >
            {start === thisWeek ? "Tuần này" : "Tuần sau"}
          </button>
        ))}
      </div>

      {allowed.length > 1 ? (
        <div className="mt-2 flex rounded-[14px] bg-[#efe8e6] p-[3px]" role="tablist">
          {GROUPS.filter((item) => allowed.includes(item.name)).map((item) => (
            <button
              key={item.name}
              type="button"
              role="tab"
              aria-selected={group === item.name}
              onClick={() => {
                setPicked(null);
                setNotice(null);
                setGroup(item.name);
              }}
              className={cn("flex-1 rounded-[11px] py-2 text-[13px] font-bold", group === item.name ? "bg-white text-[#211d1e] shadow-sm" : "text-[#666263]")}
              data-shift-manager-group={item.name}
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}

      <div className="mt-3 grid grid-cols-3 gap-2">
        <Stat value={missing} label="Ô chưa xếp" hot={missing > 0} />
        <Stat value={pendingCount} label="Chờ duyệt" hot={pendingCount > 0} />
        <Stat value={board?.late.length ?? 0} label="Đi trễ tuần" />
      </div>

      {error ? <p className="mt-3 rounded-2xl bg-red-50 px-4 py-2 text-sm text-red-700" role="alert">{error}</p> : null}
      {notice ? (
        <p role="status" className="mt-3 flex items-start gap-2 rounded-2xl bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> {notice}
        </p>
      ) : null}

      <div className="mt-3 rounded-[22px] bg-white p-3 ring-1 ring-[#eee8e5]">
        {loading && !board ? (
          <div className="flex justify-center py-8 text-[#85808a]"><Loader2 className="h-5 w-5 animate-spin" /></div>
        ) : board && board.employees.length > 0 ? (
          <div>
            <table className="w-full table-fixed border-separate border-spacing-y-1 text-[11.5px]" data-shift-grid>
              <thead>
                <tr>
                  <th className="w-[64px] min-[380px]:w-[84px]" />
                  {dates.map((date) => (
                    <th key={date} className="px-0.5 text-center text-[10.5px] font-bold text-[#85808a]">
                      {weekday(date)}
                      <span className="block font-medium">{dayMonth(date).slice(0, 2)}</span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {board.employees.map((employee) => (
                  <tr key={employee.employeeCode}>
                    <td className="truncate pr-1 text-[11.5px] font-bold min-[380px]:text-[12px]">{shortName(employee.employeeName)}</td>
                    {dates.map((date) => {
                      const entry = employee.entries.find((item) => item.workDate === date);
                      const isLocked = locked(date);
                      const isPicked = picked?.employee.employeeCode === employee.employeeCode && picked.workDate === date;
                      const has = entry?.hasEntry ?? false;
                      return (
                        <td key={date} className="px-0.5 text-center">
                          <button
                            type="button"
                            disabled={isLocked || busy !== null}
                            onClick={() => setPicked(isPicked ? null : { employee, workDate: date })}
                            aria-label={`${employee.employeeName} ${weekday(date)} ${dayMonth(date)}`}
                            data-shift-cell={`${employee.employeeCode}:${date}`}
                            className={cn(
                              "h-8 w-full min-w-0 rounded-[8px] text-[10.5px] font-extrabold min-[380px]:text-[11px]",
                              has ? shiftTone(types, entry?.shiftCode ?? null) : "bg-white text-[#9a5b00] ring-[1.5px] ring-inset ring-[#f2b84b]",
                              isPicked && "ring-2 ring-[#dc4f78]",
                              isLocked && "opacity-60",
                            )}
                          >
                            {has ? shiftShort(types, entry?.shiftCode ?? null) : "–"}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
                <tr>
                  <td className="pt-1 text-[10.5px] text-[#85808a]">Đi làm</td>
                  {dates.map((date) => {
                    const row = board.staffing.find((item) => item.workDate === date);
                    return (
                      <td key={date} className={cn("pt-1 text-center text-[10.5px]", row?.belowMinStaff ? "font-extrabold text-[#b91c1c]" : "text-[#85808a]")}>
                        {row ? row.staff : ""}
                      </td>
                    );
                  })}
                </tr>
              </tbody>
            </table>
          </div>
        ) : (
          <p className="py-6 text-center text-[13px] text-[#85808a]">Chưa có nhân viên trong nhóm này.</p>
        )}

        {picked && board ? (
          <div className="mt-2 rounded-[18px] p-3 shadow-[0_10px_30px_rgba(0,0,0,0.12)] ring-1 ring-[#eee8e5]" data-shift-picker>
            <p className="text-[12px] font-bold text-[#666263]">
              {picked.employee.employeeName} · {weekday(picked.workDate)} {dayMonth(picked.workDate)} — chọn giờ vào
            </p>
            <div className="mt-2 grid grid-cols-3 gap-1.5">
              {[...types.map((type) => type.code as string | null), null].map((code) => {
                const selected = pickedEntry?.hasEntry === true && pickedEntry.shiftCode === code;
                return (
                  <button
                    key={code ?? "off"}
                    type="button"
                    disabled={busy !== null}
                    onClick={() =>
                      run("cell", async () => {
                        await source.managerSetEntry({ employeeCode: picked.employee.employeeCode, workDate: picked.workDate, shiftCode: code });
                        setPicked(null);
                        return null;
                      })
                    }
                    className={cn(
                      "h-10 rounded-[12px] text-[14px] font-extrabold",
                      selected ? "bg-[#211d1e] text-white" : "text-[#211d1e] ring-[1.5px] ring-inset ring-[#eee8e5]",
                    )}
                  >
                    {shiftShort(types, code)}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="mt-3 grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={busy !== null || !board}
            onClick={() =>
              run("copy", async () => {
                const result = await source.managerCopyWeek(weekStart, group);
                return `Đã chép ${result?.cellsAdded ?? 0} ô từ tuần trước.`;
              })
            }
            className="h-11 rounded-[14px] bg-white text-[14px] font-extrabold text-[#4d4850] ring-1 ring-inset ring-[#e5dcdf] disabled:opacity-50"
            data-shift-copy
          >
            {busy === "copy" ? <Loader2 className="mx-auto h-4 w-4 animate-spin" /> : "Chép tuần trước"}
          </button>
          <button
            type="button"
            disabled={busy !== null || !board || published}
            onClick={() => run("publish", async () => {
              await source.managerPublishWeek(weekStart);
              return "Đã công bố lịch. Từ giờ vào sau giờ ca sẽ bị trừ giờ công.";
            })}
            className="h-11 rounded-[14px] text-[14px] font-extrabold text-white disabled:opacity-50"
            style={BRAND_GRADIENT}
            data-shift-publish
          >
            {busy === "publish" ? <Loader2 className="mx-auto h-4 w-4 animate-spin" /> : published ? "Đã công bố" : "Công bố lịch"}
          </button>
        </div>
      </div>

      {board && (board.pendingDayOffs.length > 0 || board.pendingRequests.length > 0) ? (
        <>
          <h3 className="mt-6 text-[18px] font-extrabold">Chờ duyệt</h3>
          {board.pendingDayOffs.map((item) => (
            <Card key={`d-${item.employeeCode}`}>
              <Head name={item.employeeName} sub={`Ngày nghỉ cố định`} tag="Ngày nghỉ" tone="bg-[#e9f1fd] text-[#0b5bd7]" />
              <div className="mt-2.5 flex items-center gap-2 text-[14px] font-bold">
                <span className="rounded-xl bg-[#211d1e] px-2.5 py-1.5 text-white">Nghỉ {isoDayLabel(item.isoDow)} hằng tuần</span>
              </div>
              <Decide
                busy={busy === `do-${item.employeeCode}`}
                disabled={busy !== null}
                onDecide={(approve) => run(`do-${item.employeeCode}`, async () => {
                  await source.managerDecideDayOff(item.employeeCode, approve);
                  return approve ? `Đã duyệt ngày nghỉ của ${item.employeeName}.` : `Đã từ chối; ${item.employeeName} sẽ chọn lại.`;
                })}
              />
            </Card>
          ))}
          {board.pendingRequests.map((item) => (
            <Card key={item.id}>
              <Head
                name={item.employeeName ?? item.employeeCode ?? ""}
                sub={`${weekday(item.workDate)} ${dayMonth(item.workDate)}`}
                tag={item.kind === "leave" ? "Xin nghỉ" : "Đổi ca"}
                tone={item.kind === "leave" ? "bg-[#fde8ee] text-[#c2416a]" : "bg-[#f3e8ff] text-[#7c3aed]"}
              />
              <div className="mt-2.5 flex items-center gap-2 text-[14px] font-bold">
                <span className="rounded-xl bg-[#f7f3f1] px-2.5 py-1.5">{shiftShort(types, item.fromShiftCode)}</span>
                <span className="text-[#b9b2b4]">→</span>
                <span className="rounded-xl bg-[#211d1e] px-2.5 py-1.5 text-white">{item.kind === "leave" ? "Nghỉ" : shiftShort(types, item.toShiftCode)}</span>
              </div>
              {item.reason ? <p className="mt-2 text-[12.5px] leading-5 text-[#666263]">“{item.reason}”</p> : null}
              <Decide
                busy={busy === `rq-${item.id}`}
                disabled={busy !== null || locked(item.workDate)}
                onDecide={(approve) => run(`rq-${item.id}`, async () => {
                  await source.managerDecideRequest(item.id, approve);
                  return approve ? "Đã duyệt." : "Đã từ chối.";
                })}
              />
            </Card>
          ))}
        </>
      ) : null}

      <h3 className="mt-6 text-[18px] font-extrabold">
        Đi trễ tuần này <span className="text-[12px] font-semibold text-[#85808a]">· app tự trừ</span>
      </h3>
      <div className="mt-2 rounded-[22px] bg-white px-4 py-1 ring-1 ring-[#eee8e5]" data-shift-late>
        {board && board.late.length > 0 ? (
          board.late.map((item) => (
            <div key={`${item.employeeCode}-${item.workDate}`} className="flex items-center justify-between gap-3 border-t border-[#f1ebe9] py-2.5 text-[13px] first:border-t-0">
              <div className="min-w-0">
                <p className="truncate font-semibold">{item.employeeName}</p>
                <p className="text-[11.5px] text-[#85808a]">
                  {weekday(item.workDate)} {dayMonth(item.workDate)} · ca {item.shiftStart.slice(0, 5)} · vào {timeOf(item.checkInAt)}
                </p>
              </div>
              <b className="whitespace-nowrap text-[#b91c1c]">−{item.minutesLate ?? 0} phút</b>
            </div>
          ))
        ) : (
          <p className="py-3 text-[13px] text-[#85808a]">Chưa có ai đi trễ trong tuần.</p>
        )}
      </div>
      <p className="mt-2 flex items-center gap-1.5 text-[11.5px] text-[#85808a]">
        <Lock className="h-3.5 w-3.5" /> Chỉ xem. Giờ trễ trừ tự động theo ca đã công bố.
      </p>
    </section>
  );
}

function Stat({ value, label, hot = false }: { value: number; label: string; hot?: boolean }) {
  return (
    <div className="rounded-2xl bg-white px-3 py-2.5 ring-1 ring-[#eee8e5]">
      <p className={cn("text-[24px] font-black leading-none", hot && "text-[#c2416a]")}>{value}</p>
      <p className="mt-1 text-[11px] text-[#85808a]">{label}</p>
    </div>
  );
}

function Card({ children }: { children: React.ReactNode }) {
  return <div className="mt-2.5 rounded-[22px] bg-white px-4 py-3.5 ring-1 ring-[#eee8e5]">{children}</div>;
}

function Head({ name, sub, tag, tone }: { name: string; sub: string; tag: string; tone: string }) {
  return (
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0">
        <p className="truncate text-[16px] font-extrabold">{name}</p>
        <p className="text-[11.5px] text-[#85808a]">{sub}</p>
      </div>
      <span className={cn("whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-extrabold", tone)}>{tag}</span>
    </div>
  );
}

function Decide({ busy, disabled, onDecide }: { busy: boolean; disabled: boolean; onDecide: (approve: boolean) => void }) {
  return (
    <div className="mt-3 grid grid-cols-2 gap-2">
      <button type="button" disabled={disabled} onClick={() => onDecide(false)} className="h-11 rounded-[14px] bg-white text-[15px] font-extrabold text-[#4d4850] ring-1 ring-inset ring-[#e5dcdf] disabled:opacity-50">
        Từ chối
      </button>
      <button type="button" disabled={disabled} onClick={() => onDecide(true)} className="flex h-11 items-center justify-center rounded-[14px] text-[15px] font-extrabold text-white disabled:opacity-50" style={BRAND_GRADIENT}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Duyệt"}
      </button>
    </div>
  );
}
