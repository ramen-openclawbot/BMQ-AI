import { useMemo, useState } from "react";
import { ArrowLeft, CheckCircle2, Download, Eye, FileText, Loader2, PencilLine } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { computePayroll } from "@/lib/payroll-bn/engine.ts";
import { buildPayrollNotes } from "@/lib/payroll-bn/notes.ts";
import { comparePayroll } from "@/lib/payroll-bn/compare.ts";
import type { IssueReview } from "@/lib/payroll-bn/issue-review.ts";
import { buildPayrollExportRows, buildPayrollWorkbook, formatChange, payrollExportFileName, withChangeColumn } from "@/lib/payroll-bn/export.ts";
import { rationalToNumber } from "@/lib/payroll-bn/money.ts";
import type { AdjustmentField, PayrollEmployeeLine } from "@/lib/payroll-bn/types.ts";
import type { BepBnDataSource, BepBnPeriodData } from "./types";
import { GroupChips, groupCounts } from "./AttendanceReviewExport";
import { groupsPresent } from "@/lib/payroll-bn/attendance-review-export.ts";
import type { PayrollGroup } from "@/lib/payroll-bn/types.ts";
import { ADJUSTMENT_LABELS, VALUELESS_ADJUSTMENTS, formatAdjustmentValue, formatVnd } from "./format";

interface PayrollDraftSectionProps {
  data: BepBnPeriodData;
  source: BepBnDataSource;
  canEdit: boolean;
  /** Reviewer decisions, so excluded missing check-out days reach the notes. */
  issueReviews: IssueReview[];
  /** Set before the attendance is approved: exports stay closed. */
  preview?: PayrollPreviewMode;
  /** Exports live in step 4 (PayrollExportDialog); hide the inline buttons. */
  hideExport?: boolean;
}

export interface PayrollPreviewMode {
  /** Unresolved attendance issues (approval needs 0); null when unknown. */
  pending: number | null;
  /** Saves the standard days and approves; null when not allowed here. */
  onApprove: (() => Promise<void>) | null;
  onBack: () => void;
}

export function PayrollDraftSection({ data, source, canEdit, issueReviews, preview, hideExport = false }: PayrollDraftSectionProps) {
  const { toast } = useToast();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [presetEmployee, setPresetEmployee] = useState<string | null>(null);
  const locked = data.period.status === "locked";
  const canAdjust = canEdit && !locked;

  const result = useMemo(
    () =>
      computePayroll({
        period: data.period,
        employees: data.employees,
        rows: data.rows,
        measures: data.measures,
        adjustments: data.adjustments,
      }),
    [data],
  );

  const notes = useMemo(
    () =>
      buildPayrollNotes(
        result.employees,
        data.adjustments,
        ADJUSTMENT_LABELS,
        issueReviews,
      ),
    [result.employees, data.adjustments, issueReviews],
  );

  const comparison = useMemo(
    () => comparePayroll(result, source.previousPayroll),
    [result, source.previousPayroll],
  );

  const exportRows = () =>
    withChangeColumn(
      buildPayrollExportRows(data.period, result, notes, data.employees),
      comparison,
      source.previousPeriodCode,
    );

  const download = (blob: Blob, fileName: string) => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const exportExcel = () => {
    const bytes = buildPayrollWorkbook(exportRows());
    download(
      new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
      payrollExportFileName(data.period),
    );
  };

  const [pdfBusy, setPdfBusy] = useState(false);
  const exportPdf = async () => {
    setPdfBusy(true);
    try {
      // jsPDF is loaded only when a PDF is requested.
      const { buildPayrollPdf } = await import("@/lib/payroll-bn/export-pdf.ts");
      const blob = await buildPayrollPdf(exportRows());
      download(blob, payrollExportFileName(data.period).replace(/\.xlsx$/, ".pdf"));
    } catch (error) {
      toast({
        title: "Không xuất được PDF",
        description: error instanceof Error ? error.message : "Vui lòng thử lại.",
        variant: "destructive",
      });
    } finally {
      setPdfBusy(false);
    }
  };

  const openAdjust = (employeeCode: string | null) => {
    setPresetEmployee(employeeCode);
    setDialogOpen(true);
  };

  const [approving, setApproving] = useState(false);
  // Group filter shared by the summary line and the employee list.
  const [selectedGroups, setSelectedGroups] = useState<PayrollGroup[]>([]);
  const filteredLines =
    selectedGroups.length === 0 ? result.employees : result.employees.filter((line) => selectedGroups.includes(line.group));
  const filteredTotal = filteredLines.reduce((sum, line) => sum + line.netPayRounded, 0n);
  const approveFromPreview = async () => {
    if (!preview?.onApprove) return;
    setApproving(true);
    try {
      await preview.onApprove();
    } finally {
      setApproving(false);
    }
  };

  return (
    <div className="space-y-4">
      {preview && !hideExport ? (
        <Card className="border-amber-400/60 bg-amber-50/60 dark:bg-amber-950/20">
          <CardContent className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5 text-sm">
              <Eye className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
              <div className="space-y-0.5">
                <p className="font-semibold">Bản xem trước — chưa duyệt</p>
                <p className="text-muted-foreground">
                  {preview.pending === null
                    ? "Tạm tính theo ngày công chuẩn đã lưu. Bấm Xem trước kỳ lương ở tab Chấm công để tính theo số đang nhập và duyệt từ đây."
                    : preview.pending > 0
                    ? `Còn ${preview.pending} vấn đề chấm công chưa xử lý. Số dưới đây tạm tính theo dữ liệu hiện tại.`
                    : "Kiểm tra từng người. Sai thì quay lại sửa chấm công hoặc Điều chỉnh; đúng thì Duyệt rồi mới xuất bảng lương."}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2 self-start sm:self-center">
              <Button variant="outline" className="gap-2" onClick={preview.onBack}>
                <ArrowLeft className="h-4 w-4" />
                Sửa chấm công
              </Button>
              {preview.onApprove ? (
                <Button className="gap-2" disabled={(preview.pending ?? 1) > 0 || approving} onClick={() => void approveFromPreview()}>
                  {approving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                  Duyệt bảng chấm công
                </Button>
              ) : null}
            </div>
          </CardContent>
        </Card>
      ) : null}
      <Card>
        <CardHeader className="flex flex-col gap-3 space-y-0 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <CardTitle className="text-base">{preview ? "Xem trước bảng lương" : "Bảng lương nháp"}</CardTitle>
            <CardDescription>
              {hideExport
                ? "Thực nhận làm tròn đến 1.000 đồng. Bấm vào một người để điều chỉnh (bắt buộc ghi lý do)."
                : <>{preview ? "Xuất Excel/PDF mở sau khi duyệt bảng chấm công. " : null}Xuất PDF hoặc Excel để xem bảng lương chi tiết, có cột ± % so kỳ trước. Thực nhận làm tròn đến 1.000 đồng ở bước cuối.</>}
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-2 self-start">
            {hideExport ? null : (<>
            <Button
              variant="outline"
              className="gap-2"
              onClick={exportExcel}
              disabled={Boolean(preview) || result.employees.length === 0}
            >
              <Download className="h-4 w-4" />
              Xuất Excel
            </Button>
            <Button
              variant="outline"
              className="gap-2"
              onClick={() => void exportPdf()}
              disabled={Boolean(preview) || result.employees.length === 0 || pdfBusy}
            >
              {pdfBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
              Xuất PDF
            </Button>
            </>)}
            {canAdjust ? (
              <Button variant="outline" className="gap-2" onClick={() => openAdjust(null)}>
                <PencilLine className="h-4 w-4" />
                Điều chỉnh
              </Button>
            ) : null}
          </div>
        </CardHeader>
        <CardContent>
          {result.employees.length === 0 ? (
            <p className="text-sm text-muted-foreground">Kỳ này chưa có danh mục nhân viên.</p>
          ) : (
            <p className="text-sm text-muted-foreground">
              {selectedGroups.length > 0 ? `${selectedGroups.join(", ")} · ` : ""}
              {filteredLines.length} nhân viên. Tổng thực nhận{" "}
              <span className="font-semibold text-foreground tabular-nums">{formatVnd(filteredTotal)}</span>
              {selectedGroups.length === 0 && comparison.total !== null ? (
                <>
                  {" · "}
                  <span
                    className={cn(
                      "font-medium tabular-nums",
                      comparison.total > 0 ? "text-emerald-600" : comparison.total < 0 ? "text-red-600" : "",
                    )}
                  >
                    {formatChange(comparison.total)}
                  </span>{" "}
                  so {source.previousPeriodCode}
                </>
              ) : null}
              .
            </p>
          )}
          {result.employees.length > 0 ? (
            <EmployeePreviewList
              selected={selectedGroups}
              onSelectedChange={setSelectedGroups}
              lines={result.employees}
              comparison={comparison.byEmployee}
              onAdjust={canAdjust ? (code) => openAdjust(code) : null}
            />
          ) : null}
        </CardContent>
      </Card>

      <AdjustmentLog data={data} />

      {canAdjust ? (
        <AdjustmentDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          data={data}
          source={source}
          lines={result.employees}
          presetEmployee={presetEmployee}
        />
      ) : null}
    </div>
  );
}

function AdjustmentLog({ data }: { data: BepBnPeriodData }) {
  const names = new Map(data.employees.map((employee) => [employee.code, employee.name]));
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Nhật ký điều chỉnh</CardTitle>
        <CardDescription>Mỗi điều chỉnh ghi người sửa, thời điểm, giá trị và lý do.</CardDescription>
      </CardHeader>
      <CardContent>
        {data.adjustments.length === 0 ? (
          <p className="text-sm text-muted-foreground">Chưa có điều chỉnh nào.</p>
        ) : (
          <ul className="divide-y text-sm">
            {data.adjustments.map((item, index) => (
              <li key={`${item.employeeCode}-${item.field}-${index}`} className="flex flex-col gap-0.5 py-2 sm:flex-row sm:gap-3">
                <span className="shrink-0 text-xs text-muted-foreground sm:w-36">{item.at.slice(0, 16).replace("T", " ")}</span>
                <span className="min-w-0">
                  <span className="font-medium">{names.get(item.employeeCode) ?? item.employeeCode}</span>
                  {" · "}
                  {ADJUSTMENT_LABELS[item.field]}
                  {item.value !== null && item.value !== undefined ? (
                    <>
                      {": "}
                      {item.oldValue !== null && item.oldValue !== undefined ? `${formatAdjustmentValue(item.oldValue)} → ` : ""}
                      {formatAdjustmentValue(item.value)}
                    </>
                  ) : null}
                  <span className="block text-muted-foreground">
                    {item.reason} — {item.actor}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

const CURRENT_VALUE_FIELD: Partial<Record<AdjustmentField, "actualWorkDays" | "workDays" | "partTimeHours" | "overtimeHours">> = {
  work_days: "actualWorkDays",
  paid_work_days: "workDays",
  part_time_hours: "partTimeHours",
  overtime_hours: "overtimeHours",
};

const ADJUSTABLE_FIELDS: AdjustmentField[] = [
  "work_days",
  "paid_work_days",
  "part_time_hours",
  "overtime_hours",
  "exclude_overtime",
  "exclude_holiday",
];

function AdjustmentDialog({
  open,
  onOpenChange,
  data,
  source,
  lines,
  presetEmployee,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: BepBnPeriodData;
  source: BepBnDataSource;
  lines: PayrollEmployeeLine[];
  presetEmployee: string | null;
}) {
  const { toast } = useToast();
  const [employeeCode, setEmployeeCode] = useState<string>("");
  const [field, setField] = useState<AdjustmentField>("work_days");
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [touched, setTouched] = useState(false);

  // The dialog is opened by the parent, so reset the draft whenever it opens.
  const [lastOpen, setLastOpen] = useState(open);
  if (open !== lastOpen) {
    setLastOpen(open);
    if (open) {
      setEmployeeCode(presetEmployee ?? "");
      setField("work_days");
      setValue("");
      setReason("");
      setTouched(false);
    }
  }

  const needsValue = !VALUELESS_ADJUSTMENTS.has(field);
  const currentLine = lines.find((line) => line.employeeCode === employeeCode);
  const currentField = CURRENT_VALUE_FIELD[field];
  const currentValue = currentLine && currentField ? rationalToNumber(currentLine[currentField]) : null;
  const numericValue = Number(value.replace(",", "."));
  const valueValid = !needsValue || (value.trim() !== "" && Number.isFinite(numericValue) && numericValue >= 0);
  const reasonValid = reason.trim().length > 0;
  const valid = employeeCode !== "" && valueValid && reasonValid;

  const submit = async () => {
    setTouched(true);
    if (!valid) return;
    setSaving(true);
    try {
      await source.addAdjustment(data.id, {
        employeeCode,
        field,
        value: needsValue ? numericValue : null,
        oldValue: currentValue,
        reason: reason.trim(),
      });
      toast({ title: "Đã lưu điều chỉnh" });
      onOpenChange(false);
    } catch (error) {
      toast({
        title: "Không lưu được điều chỉnh",
        description: error instanceof Error ? error.message : "Vui lòng thử lại.",
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Điều chỉnh bảng lương</DialogTitle>
          <DialogDescription>Bắt buộc ghi lý do. Lý do hiển thị ở cột Ghi chú và lưu vào nhật ký.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="bep-bn-adjust-employee">Nhân viên</Label>
            <Select value={employeeCode} onValueChange={setEmployeeCode}>
              <SelectTrigger id="bep-bn-adjust-employee">
                <SelectValue placeholder="Chọn nhân viên" />
              </SelectTrigger>
              <SelectContent>
                {data.employees
                  .filter((employee) => !employee.terminated)
                  .map((employee) => (
                    <SelectItem key={employee.code} value={employee.code}>
                      {employee.name} ({employee.code})
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
            {touched && employeeCode === "" ? <p className="text-xs text-destructive">Chọn nhân viên.</p> : null}
          </div>
          <div className="space-y-2">
            <Label htmlFor="bep-bn-adjust-field">Nội dung</Label>
            <Select value={field} onValueChange={(next) => setField(next as AdjustmentField)}>
              <SelectTrigger id="bep-bn-adjust-field">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ADJUSTABLE_FIELDS.map((item) => (
                  <SelectItem key={item} value={item}>
                    {ADJUSTMENT_LABELS[item]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {needsValue ? (
            <div className="space-y-2">
              <Label htmlFor="bep-bn-adjust-value">
                Giá trị mới
                {currentValue !== null ? (
                  <span className="ml-1 font-normal text-muted-foreground">(hiện tại {formatAdjustmentValue(currentValue)})</span>
                ) : null}
              </Label>
              <Input
                id="bep-bn-adjust-value"
                inputMode="decimal"
                value={value}
                onChange={(event) => setValue(event.target.value)}
                placeholder="Ví dụ 24,5"
              />
              {touched && !valueValid ? <p className="text-xs text-destructive">Nhập số không âm.</p> : null}
            </div>
          ) : null}
          <div className="space-y-2">
            <Label htmlFor="bep-bn-adjust-reason">Lý do</Label>
            <Textarea
              id="bep-bn-adjust-reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              rows={3}
              placeholder="Ví dụ: Chốt lương theo xác nhận của quản lý bếp"
            />
            {touched && !reasonValid ? <p className="text-xs text-destructive">Bắt buộc ghi lý do.</p> : null}
          </div>
        </div>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            Huỷ
          </Button>
          <Button onClick={() => void submit()} disabled={saving} className="gap-2">
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Lưu điều chỉnh
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const PREVIEW_QTY = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 2 });

/** On-screen check of every employee: work days, late minutes and net pay. */
function EmployeePreviewList({
  selected,
  onSelectedChange,
  lines,
  comparison,
  onAdjust,
}: {
  selected: PayrollGroup[];
  onSelectedChange: (next: PayrollGroup[]) => void;
  lines: PayrollEmployeeLine[];
  comparison: Map<string, number | null>;
  onAdjust: ((employeeCode: string) => void) | null;
}) {
  const groups = useMemo(() => groupsPresent(lines), [lines]);
  const counts = useMemo(() => groupCounts(lines), [lines]);
  const order = (group: string) => {
    const index = groups.indexOf(group as PayrollGroup);
    return index < 0 ? 99 : index;
  };
  const visible = lines
    .filter((line) => selected.length === 0 || selected.includes(line.group))
    .slice()
    .sort((a, b) => order(a.group) - order(b.group) || a.employeeCode.localeCompare(b.employeeCode));
  const subtotal = visible.reduce((sum, line) => sum + line.netPayRounded, 0n);

  const daysText = (line: PayrollEmployeeLine) => {
    if (line.group === "Giao hàng" || line.employmentType === "delivery") return `${PREVIEW_QTY.format(rationalToNumber(line.deliveryUnits))} công giao`;
    if (line.employmentType === "part_time") return `${PREVIEW_QTY.format(rationalToNumber(line.partTimeHours))} giờ`;
    return `${PREVIEW_QTY.format(rationalToNumber(line.workDays))}/${PREVIEW_QTY.format(rationalToNumber(line.standardDays))} ngày`;
  };

  return (
    <div className="mt-4 space-y-3">
      <GroupChips groups={groups} selected={selected} onChange={onSelectedChange} counts={counts} />
      <div className="overflow-hidden rounded-xl border">
        <div className="hidden grid-cols-[minmax(12rem,1fr)_7.5rem_6.5rem_8.5rem_5rem] gap-3 border-b bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground md:grid">
          <span>Nhân viên</span>
          <span className="text-right">Công</span>
          <span className="text-right">Đi trễ</span>
          <span className="text-right">Thực nhận</span>
          <span className="text-right">± kỳ trước</span>
        </div>
        <ul className="max-h-[520px] divide-y overflow-y-auto">
          {visible.map((line) => {
            const change = comparison.get(line.employeeCode) ?? null;
            const changeText = change === null ? "—" : formatChange(change);
            const big = change !== null && Math.abs(change) >= 20;
            const content = (
              <>
                <div className="min-w-0">
                  <p className="truncate font-medium">{line.employeeName}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {line.group} · Mã {line.employeeCode}
                  </p>
                </div>
                <div className="col-start-1 row-start-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-muted-foreground md:contents md:text-sm">
                  <span className="tabular-nums md:text-right md:text-foreground">{daysText(line)}</span>
                  <span className={cn("tabular-nums md:text-right", line.lateMinutesDeducted > 0 ? "text-amber-700" : "md:text-muted-foreground")}>
                    {line.lateMinutesDeducted > 0 ? `trễ ${line.lateMinutesDeducted} phút` : <span className="hidden md:inline">—</span>}
                  </span>
                </div>
                <span className="row-start-1 col-start-2 text-right font-semibold tabular-nums md:row-auto md:col-auto">{formatVnd(line.netPayRounded)}</span>
                <span
                  className={cn(
                    "row-start-2 col-start-2 text-right text-xs tabular-nums md:row-auto md:col-auto md:text-sm",
                    change === null ? "text-muted-foreground" : change > 0 ? "text-emerald-600" : change < 0 ? "text-red-600" : "",
                    big && "font-semibold",
                  )}
                >
                  {changeText}
                </span>
              </>
            );
            const rowClass =
              "grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-3 py-2.5 text-left text-sm md:grid-cols-[minmax(12rem,1fr)_7.5rem_6.5rem_8.5rem_5rem]";
            return (
              <li key={line.employeeCode}>
                {onAdjust ? (
                  <button type="button" className={cn(rowClass, "hover:bg-muted/60")} onClick={() => onAdjust(line.employeeCode)} title="Điều chỉnh">
                    {content}
                  </button>
                ) : (
                  <div className={rowClass}>{content}</div>
                )}
              </li>
            );
          })}
        </ul>
        <div className="flex items-center justify-between border-t bg-muted/40 px-3 py-2 text-sm">
          <span className="text-muted-foreground">{visible.length} nhân viên</span>
          <span className="font-semibold tabular-nums">{formatVnd(subtotal)}</span>
        </div>
      </div>
      {onAdjust ? <p className="text-xs text-muted-foreground">Bấm vào một người để điều chỉnh (bắt buộc ghi lý do).</p> : null}
    </div>
  );
}

function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function groupSlug(groups: readonly PayrollGroup[]): string {
  return groups
    .map((group) => group.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""))
    .join("-");
}

/** Step 4 — confirm which groups go into the payroll file, then Excel or PDF. */
export function PayrollExportDialog({
  open,
  onOpenChange,
  data,
  source,
  issueReviews,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: BepBnPeriodData;
  source: BepBnDataSource;
  issueReviews: IssueReview[];
}) {
  const { toast } = useToast();
  const [selected, setSelected] = useState<PayrollGroup[]>([]);
  const [format, setFormat] = useState<"xlsx" | "pdf">("xlsx");
  const [busy, setBusy] = useState(false);
  const groups = useMemo(() => groupsPresent(data.employees), [data.employees]);
  const counts = useMemo(() => groupCounts(data.employees), [data.employees]);
  const employees = useMemo(
    () => (selected.length === 0 ? data.employees : data.employees.filter((employee) => selected.includes(employee.group))),
    [data.employees, selected],
  );
  const result = useMemo(
    () =>
      computePayroll({
        period: data.period,
        employees,
        rows: data.rows,
        measures: data.measures,
        adjustments: data.adjustments,
      }),
    [data, employees],
  );

  const run = async () => {
    setBusy(true);
    try {
      const notes = buildPayrollNotes(result.employees, data.adjustments, ADJUSTMENT_LABELS, issueReviews);
      const full = comparePayroll(result, source.previousPayroll);
      // The period-level change only makes sense for every group together.
      const comparison = selected.length === 0 ? full : { ...full, total: null };
      const rows = withChangeColumn(buildPayrollExportRows(data.period, result, notes, employees), comparison, source.previousPeriodCode);
      const base = payrollExportFileName(data.period).replace(/\.xlsx$/, "");
      const name = selected.length === 0 ? base : `${base}-${groupSlug(selected)}`;
      if (format === "xlsx") {
        const bytes = buildPayrollWorkbook(rows);
        downloadBlob(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), `${name}.xlsx`);
      } else {
        const { buildPayrollPdf } = await import("@/lib/payroll-bn/export-pdf.ts");
        downloadBlob(await buildPayrollPdf(rows), `${name}.pdf`);
      }
      onOpenChange(false);
    } catch (error) {
      toast({
        title: "Không xuất được bảng lương",
        description: error instanceof Error ? error.message : "Vui lòng thử lại.",
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  const pill = (active: boolean) =>
    cn(
      "inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-full border px-4 text-sm font-medium transition-colors",
      active ? "border-foreground bg-foreground text-background" : "border-border bg-background hover:bg-muted",
    );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] w-[calc(100vw-1rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Xuất bảng lương</DialogTitle>
          <DialogDescription>{data.period.name}. Chọn nhóm nhân viên và định dạng file.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <p className="text-sm font-medium">Nhóm nhân viên</p>
            <GroupChips groups={groups} selected={selected} onChange={setSelected} counts={counts} />
          </div>
          <div className="space-y-2">
            <p className="text-sm font-medium">Định dạng</p>
            <div className="flex gap-2" role="group" aria-label="Định dạng file">
              <button type="button" className={pill(format === "xlsx")} aria-pressed={format === "xlsx"} onClick={() => setFormat("xlsx")}>
                <Download className="h-4 w-4" />
                Excel
              </button>
              <button type="button" className={pill(format === "pdf")} aria-pressed={format === "pdf"} onClick={() => setFormat("pdf")}>
                <FileText className="h-4 w-4" />
                PDF
              </button>
            </div>
          </div>
          <div className="rounded-xl bg-muted/60 px-4 py-3 text-sm">
            <p className="text-muted-foreground">{selected.length === 0 ? "Tất cả nhóm" : selected.join(", ")}</p>
            <p className="mt-0.5">
              <span className="font-semibold tabular-nums">{result.employees.length}</span> nhân viên · Tổng thực nhận{" "}
              <span className="font-semibold tabular-nums">{formatVnd(result.total.netPayRounded)}</span>
            </p>
          </div>
        </div>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Huỷ
          </Button>
          <Button className="gap-2" onClick={() => void run()} disabled={busy || result.employees.length === 0}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            Xuất {format === "xlsx" ? "Excel" : "PDF"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
