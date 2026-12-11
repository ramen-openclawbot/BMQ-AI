/* Chi lương (its own dialog, SalaryPayoutDialog): either pick a payroll Q7 period with published payslips, or
 * type a Lương lẻ list (BMQ staff outside bếp Q7). Both create the same private salary payout;
 * only owner / quyền Chi lương see this and the Zalo notice has no amount.
 */
import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Banknote, Check, Loader2, Plus, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSalaryPayout, useSalaryPayoutPeriodLines } from "@/hooks/useSalaryPayout";
import { buildPayoutSelection, exclusionErrorText, toExclusionPayload } from "@/lib/salary-exclusions";
import { cn } from "@/lib/utils";
import { useSalaryPayoutAttachments } from "@/hooks/useSalaryPayoutAttachments";
import { SalaryAttachmentPicker, toSalaryUploadInputs } from "@/components/payment-requests/SalaryAttachments";
import { validateManualSalaryPayout } from "@/lib/salary-manual-lines";
import { salaryPayMethodLabel, type SalaryPayMethod } from "@/lib/salary-pay-method";
import { LoadingState } from "@/components/ui/loading";
import "@/styles/bmq-pr-create.css";

const ERROR_TEXT: Record<string, string> = {
  payout_already_exists: "Kỳ lương này đã có phiếu chi lương cho nhóm này.",
  no_published_payslips: "Kỳ lương này chưa có phiếu lương của nhóm này.",
  invalid_scope: "Nhóm chi lương không hợp lệ.",
  insufficient_privilege: "Anh/chị chưa có quyền Chi lương.",
  duplicate_employee_code: "Có mã nhân viên bị trùng.",
  total_exceeds_limit: "Tổng tiền vượt hạn mức.",
};
const errorText = (err: unknown, fallback: string) => {
  const message = String((err as { message?: unknown })?.message ?? err ?? "");
  const code = Object.keys(ERROR_TEXT).find((k) => message.includes(k));
  return code ? ERROR_TEXT[code] : message || fallback;
};
const vnd = (value: number) => `${new Intl.NumberFormat("vi-VN").format(Math.round(value))} đ`;
const monthTitle = () => {
  const d = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date()); // YYYY-MM-DD
  return `Lương lẻ T${d.slice(5, 7)}/${d.slice(0, 4)}`;
};

interface Row {
  key: string;
  name: string;
  amount: string;
  note: string;
}
let seq = 0;
const newRow = (): Row => ({ key: `r${(seq += 1)}`, name: "", amount: "", note: "" });

export type SalaryKind = "q7" | "tan_tao" | "manual";

const SCOPE_LABEL: Record<"q7" | "tan_tao", { name: string; groups: string }> = {
  q7: { name: "Q7", groups: "Bếp bánh + Kho BN" },
  tan_tao: { name: "Tân Tạo", groups: "Bếp Tân Tạo + Giao hàng" },
};

interface Props {
  kind: SalaryKind;
  onKindChange: (kind: SalaryKind) => void;
  onDone: () => void;
}

export function SalaryPayoutCreate({ kind, onKindChange: setKind, onDone }: Props) {
  const navigate = useNavigate();
  const { periods, isLoadingPeriods, periodsError, create, createManual, setPayMethod } = useSalaryPayout(null);
  const [payMethod, setPayMethodChoice] = useState<SalaryPayMethod>("cash");
  const [picked, setPicked] = useState<string | null>(null);
  const scope: "q7" | "tan_tao" = kind === "tan_tao" ? "tan_tao" : "q7";
  // Checklist of the picked period: unticked employees are excluded with a reason.
  const { periodLines, isLoadingPeriodLines, periodLinesError } = useSalaryPayoutPeriodLines(picked, scope);
  const [excluded, setExcluded] = useState<Record<string, string>>({});
  const [exclTried, setExclTried] = useState(false);
  const selection = useMemo(() => buildPayoutSelection(periodLines, excluded), [periodLines, excluded]);
  const vndText = (n: number) => `${new Intl.NumberFormat("vi-VN").format(Math.round(n))} đ`;
  const pickPeriod = (id: string) => {
    setPicked(id);
    setExcluded({});
    setExclTried(false);
  };
  const toggleEmployee = (code: string) =>
    setExcluded((prev) => {
      const next = { ...prev };
      if (code in next) delete next[code];
      else next[code] = "";
      return next;
    });
  const [title, setTitle] = useState(monthTitle);
  const [rows, setRows] = useState<Row[]>([newRow()]);
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [docs, setDocs] = useState<File[]>([]);
  const { uploadSalaryAttachments } = useSalaryPayoutAttachments();
  const sessionRef = useRef(`${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  // Newest published period first; it is the only card, older ones sit in a dropdown.
  const published = periods
    .filter((p) => p.published_at && (scope === "tan_tao" ? p.has_tan_tao : p.has_q7))
    .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)));
  const [latestPeriod, ...olderPeriods] = published;
  const pickedOlder = olderPeriods.some((p) => p.period_id === picked) ? picked : "";

  const lines = useMemo(
    () =>
      rows
        .filter((r) => r.name.trim() || r.amount)
        .map((r) => ({ employee_name: r.name.trim(), amount: Number(r.amount || 0), note: r.note.trim() || null })),
    [rows],
  );
  const total = lines.reduce((s, l) => s + (Number.isFinite(l.amount) ? l.amount : 0), 0);
  const setRow = (key: string, patch: Partial<Row>) => {
    setErrors([]);
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };

  const finish = async (payoutId: string, number: string) => {
    // Chứng từ go up once the phiếu exists; a failed file never undoes the phiếu.
    if (docs.length) {
      try {
        const result = await uploadSalaryAttachments(payoutId, await toSalaryUploadInputs(docs));
        if (result.failed.length) toast.warning(`Chưa đính kèm được ${result.failed.length} chứng từ. Mở phiếu để thêm lại.`);
      } catch {
        toast.warning("Chưa đính kèm được chứng từ. Mở phiếu để thêm lại.");
      }
    }
    if (payMethod === "unc") {
      // The phiếu exists as cash first; a failed switch is fixable on the phiếu page while it is pending.
      try {
        await setPayMethod(payoutId, "unc");
      } catch {
        toast.warning("Chưa chọn được hình thức UNC. Mở phiếu để chọn lại.");
      }
    }
    toast.success(`Đã tạo ${number}. Nhóm Zalo đã được báo (không kèm số tiền).`);
    onDone();
    navigate(`/salary-payouts/${payoutId}`);
  };

  const saveQ7 = async () => {
    if (!picked) return;
    setExclTried(true);
    if (selection.errors.length) {
      toast.error(selection.errors[0].message);
      return;
    }
    setSaving(true);
    try {
      const result = await create(picked, toExclusionPayload(excluded), { scope });
      await finish(result.payout_id, result.payout_number);
    } catch (err) {
      const code = String((err as { message?: unknown })?.message ?? "");
      const known = ["invalid_exclusions", "reason_required", "unknown_employee_code", "no_employees_left"].find((k) => code.includes(k));
      toast.error(known ? exclusionErrorText(known) : errorText(err, "Chưa tạo được phiếu chi lương."));
    } finally {
      setSaving(false);
    }
  };

  const saveManual = async () => {
    const check = validateManualSalaryPayout({ title, lines });
    if (!check.valid) {
      setErrors(check.errors.map((e) => e.message));
      toast.error(check.errors[0].message);
      return;
    }
    setErrors([]);
    setSaving(true);
    try {
      const result = await createManual({ title: title.trim(), lines }, { sessionId: sessionRef.current });
      await finish(result.payout_id, result.payout_number);
    } catch (err) {
      const message = errorText(err, "Chưa tạo được phiếu lương lẻ.");
      setErrors([message]);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="d3-cs" aria-label="Chi lương" data-bmq-salary-create>
      <div className="d3-cpr-modes" role="tablist" aria-label="Loại chi lương">
        <button type="button" role="tab" aria-selected={kind === "q7"} className={kind === "q7" ? "is-on" : undefined} onClick={() => { setKind("q7"); setPicked(null); setExcluded({}); setExclTried(false); }} disabled={saving} data-bmq-salary-kind="q7">
          Bếp Q7
        </button>
        <button type="button" role="tab" aria-selected={kind === "tan_tao"} className={kind === "tan_tao" ? "is-on" : undefined} onClick={() => { setKind("tan_tao"); setPicked(null); setExcluded({}); setExclTried(false); }} disabled={saving} data-bmq-salary-kind="tan_tao">
          Bếp Tân Tạo
        </button>
        <button type="button" role="tab" aria-selected={kind === "manual"} className={kind === "manual" ? "is-on" : undefined} onClick={() => setKind("manual")} disabled={saving} data-bmq-salary-kind="manual">
          Lương lẻ
        </button>
      </div>

      {kind !== "manual" ? (
        <>
          <div className="d3-cs-head"><h3>Kỳ lương {SCOPE_LABEL[scope].name} đã công bố · {SCOPE_LABEL[scope].groups}</h3></div>
          {isLoadingPeriods ? (
            <LoadingState flat rows={2} label="Đang tải kỳ lương…" />
          ) : periodsError ? (
            <p className="d3-unc-ev-note is-bad"><TriangleAlert className="h-4 w-4" /> Không tải được bảng lương.</p>
          ) : published.length === 0 ? (
            <p className="d3-unc-ev-note">Chưa có kỳ lương nào công bố phiếu lương cho {SCOPE_LABEL[scope].groups}.</p>
          ) : (
            <>
              <ul className="d3-cpr-periods">
                <li key={latestPeriod.period_id}>
                  <button type="button" className={picked === latestPeriod.period_id ? "is-on" : undefined} onClick={() => pickPeriod(latestPeriod.period_id)} aria-pressed={picked === latestPeriod.period_id} data-bmq-salary-period={latestPeriod.period_id}>
                    <b>{latestPeriod.period_name}</b>
                    <small>Kỳ mới nhất · lấy lương thực nhận từ bảng lương</small>
                  </button>
                </li>
              </ul>
              {olderPeriods.length > 0 ? (
                <select
                  className="d3-cs-select mt-2"
                  value={pickedOlder}
                  onChange={(e) => { if (e.target.value) pickPeriod(e.target.value); }}
                  aria-label="Chọn kỳ lương cũ hơn"
                  data-bmq-salary-older-periods
                >
                  <option value="">Kỳ cũ hơn ({olderPeriods.length})…</option>
                  {olderPeriods.map((p) => (
                    <option key={p.period_id} value={p.period_id}>{p.period_name}</option>
                  ))}
                </select>
              ) : null}
            </>
          )}

          {picked && (
            <div className="d3-sal-pick" data-bmq-salary-employees>
              <div className="d3-cs-head">
                <h3>Nhân viên chi trong phiếu · {selection.employeeCount}/{periodLines.length}</h3>
              </div>
              {isLoadingPeriodLines ? (
                <LoadingState flat rows={4} label="Đang tải danh sách…" />
              ) : periodLinesError ? (
                <p className="d3-unc-ev-note is-bad"><TriangleAlert className="h-4 w-4" /> Không tải được danh sách nhân viên.</p>
              ) : periodLines.length === 0 ? (
                <p className="d3-unc-ev-note">Không còn nhân viên nào cần chi trong kỳ này: đã có phiếu chi lương, hoặc không có ai thuộc {SCOPE_LABEL[scope].groups}.</p>
              ) : (
                <ul className="d3-sal-pick-list">
                  {periodLines.map((l) => {
                    const off = l.employee_code in excluded;
                    const bad = exclTried && selection.errors.some((e) => e.employee_code === l.employee_code);
                    return (
                      <li key={l.employee_code} className={cn(off && "is-off")} data-bmq-salary-emp={off ? "off" : "on"}>
                        <label className="d3-sal-pick-row">
                          <input type="checkbox" className="sr-only" checked={!off} onChange={() => toggleEmployee(l.employee_code)} disabled={saving} aria-label={`Chi lương cho ${l.employee_name}`} />
                          <span className="d3-sal-pick-box" aria-hidden="true">{!off && <Check className="h-3.5 w-3.5" />}</span>
                          <b>{l.employee_name}</b>
                          <span className="d3-cs-amt">{vndText(l.net_pay)}</span>
                        </label>
                        {off && (
                          <div className="d3-sal-pick-why">
                            <Input
                              value={excluded[l.employee_code] ?? ""}
                              onChange={(e) => setExcluded((prev) => ({ ...prev, [l.employee_code]: e.target.value }))}
                              placeholder="Lý do bỏ: đã chi lẻ, trừ lương…"
                              maxLength={200}
                              aria-label={`Lý do bỏ ${l.employee_name}`}
                              className={cn(bad && "is-bad")}
                              data-bmq-salary-emp-reason
                            />
                            {bad && <small className="d3-cpr-note is-bad">Nhập lý do (3–200 ký tự)</small>}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {selection.excluded.length > 0 && (
                <p className="d3-unc-ev-note">Bỏ {selection.excluded.length} người, không tính vào tổng. Lý do được lưu trong phiếu.</p>
              )}
            </div>
          )}
        </>
      ) : (
        <>
          <label className="d3-cc-f">
            <span className="d3-unc-label">Tiêu đề phiếu</span>
            <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} data-bmq-salary-manual-title />
          </label>
          <div className="d3-cs-head"><h3>Nhân viên ngoài bếp Q7</h3></div>
          <ul className="d3-cpr-lines">
            {rows.map((r, idx) => (
              <li key={r.key} data-bmq-salary-manual-row={idx}>
                <div className="d3-cpr-line-top">
                  <span className="d3-cpr-tag">Người {idx + 1}</span>
                  <button type="button" className="d3-cs-x" aria-label="Bỏ dòng" onClick={() => setRows((prev) => (prev.length > 1 ? prev.filter((x) => x.key !== r.key) : [newRow()]))}>
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
                <Input value={r.name} onChange={(e) => setRow(r.key, { name: e.target.value })} placeholder="Họ tên nhân viên" maxLength={120} aria-label="Họ tên nhân viên" data-bmq-salary-manual-name />
                <div className="d3-cpr-line-row">
                  <Input
                    inputMode="numeric"
                    value={r.amount ? new Intl.NumberFormat("vi-VN").format(Number(r.amount)) : ""}
                    onChange={(e) => setRow(r.key, { amount: e.target.value.replace(/[^\d]/g, "") })}
                    placeholder="Số tiền"
                    aria-label="Số tiền"
                    data-bmq-salary-manual-amount
                  />
                  <Input value={r.note} onChange={(e) => setRow(r.key, { note: e.target.value })} placeholder="Ghi chú" maxLength={200} aria-label="Ghi chú" />
                </div>
              </li>
            ))}
          </ul>
          <Button type="button" variant="outline" className="h-11 w-full gap-2" onClick={() => setRows((prev) => [...prev, newRow()].slice(0, 50))} data-bmq-salary-manual-add>
            <Plus className="h-4 w-4" /> Thêm nhân viên
          </Button>
          {errors.length > 0 && (
            <p className="d3-ub-why is-bad" role="alert"><TriangleAlert className="h-3.5 w-3.5" /> {errors.join(" ")}</p>
          )}
        </>
      )}

      <div className="d3-cs-head"><h3>Hình thức chi</h3></div>
      <div className="d3-cpr-modes" role="group" aria-label="Hình thức chi" data-bmq-salary-method-pick>
        {(["cash", "unc"] as const).map((m) => (
          <button key={m} type="button" className={payMethod === m ? "is-on" : undefined} aria-pressed={payMethod === m} onClick={() => setPayMethodChoice(m)} disabled={saving} data-bmq-salary-method-choice={m}>
            {salaryPayMethodLabel(m)}
          </button>
        ))}
      </div>
      <p className="d3-prc-hint">{payMethod === "unc" ? "UNC: hệ thống chuyển thẳng cho nhân viên. Sau khi CEO xác nhận chứng từ, phiếu hoàn tất, kế toán không cần up bank slip." : "Tiền mặt: CEO chuyển cho kế toán, kế toán chi và up bank slip từng nhân viên."}</p>

      <SalaryAttachmentPicker files={docs} onChange={setDocs} disabled={saving} />

      <p className="d3-prc-hint">Tin Zalo chỉ có mã phiếu, tên kỳ lương và số nhân viên. Số tiền chỉ xem được trong app với quyền Chi lương.</p>
      <div className="d3-ub-foot">
        {kind === "q7" ? (
          <>
            <p>{picked ? <><b>{selection.employeeCount}</b> người · <b data-bmq-salary-create-total>{vndText(selection.totalAmount)}</b></> : "Chọn kỳ lương"}</p>
            <Button className="d3-ub-go" disabled={!picked || saving || isLoadingPeriodLines || selection.employeeCount === 0} onClick={() => void saveQ7()} data-bmq-salary-create-save>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Banknote className="h-4 w-4" />}
              Tạo phiếu chi lương
            </Button>
          </>
        ) : (
          <>
            <p>
              <b>{lines.length}</b> người · <b>{vnd(total)}</b>
            </p>
            <Button className="d3-ub-go" disabled={saving || lines.length === 0} onClick={() => void saveManual()} data-bmq-salary-manual-save>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Banknote className="h-4 w-4" />}
              Tạo phiếu lương lẻ
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
