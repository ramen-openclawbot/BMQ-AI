import { useMemo, useState } from "react";
import { AlertTriangle, Check, Download, Eye, Users } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import {
  attendanceReviewFileName,
  buildAttendanceReviewRows,
  buildAttendanceReviewWorkbook,
  groupsPresent,
} from "@/lib/payroll-bn/attendance-review-export.ts";
import type { IssueReview } from "@/lib/payroll-bn/issue-review.ts";
import type { PayrollGroup } from "@/lib/payroll-bn/types.ts";
import type { BepBnPeriodData } from "./types";

/**
 * Multi-select group pills. An empty selection means every group, shown as the
 * "Tất cả" pill being active.
 */
export function GroupChips({
  groups,
  selected,
  onChange,
  counts,
}: {
  groups: readonly PayrollGroup[];
  selected: readonly PayrollGroup[];
  onChange: (next: PayrollGroup[]) => void;
  counts?: Map<string, number>;
}) {
  const all = selected.length === 0;
  const toggle = (group: PayrollGroup) => {
    const next = selected.includes(group) ? selected.filter((item) => item !== group) : [...selected, group];
    // Picking every group is the same as "Tất cả".
    onChange(next.length === groups.length ? [] : next);
  };
  const pill = (active: boolean) =>
    cn(
      "inline-flex h-9 items-center gap-1.5 rounded-full border px-3.5 text-sm transition-colors",
      active ? "border-foreground bg-foreground text-background" : "border-border bg-background text-foreground hover:bg-muted",
    );
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label="Chọn nhóm nhân viên">
      <button type="button" className={pill(all)} aria-pressed={all} onClick={() => onChange([])}>
        {all ? <Check className="h-3.5 w-3.5" /> : null}
        Tất cả
      </button>
      {groups.map((group) => {
        const active = selected.includes(group);
        return (
          <button key={group} type="button" className={pill(active)} aria-pressed={active} onClick={() => toggle(group)}>
            {active ? <Check className="h-3.5 w-3.5" /> : null}
            {group}
            {counts?.has(group) ? <span className={cn("tabular-nums", active ? "opacity-70" : "text-muted-foreground")}>{counts.get(group)}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

export function groupCounts(employees: readonly { group: string }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const employee of employees) counts.set(employee.group, (counts.get(employee.group) ?? 0) + 1);
  return counts;
}

/** Step "gửi duyệt": export the attendance of the chosen groups before approval. */
export function AttendanceReviewExportCard({
  data,
  issueReviews,
  approved,
}: {
  data: BepBnPeriodData;
  issueReviews: IssueReview[];
  approved: boolean;
}) {
  const { toast } = useToast();
  const [selected, setSelected] = useState<PayrollGroup[]>([]);
  const groups = useMemo(() => groupsPresent(data.employees), [data.employees]);
  const counts = useMemo(() => groupCounts(data.employees), [data.employees]);
  const total = selected.length === 0 ? data.employees.length : selected.reduce((sum, group) => sum + (counts.get(group) ?? 0), 0);

  const [open, setOpen] = useState(false);
  const sheets = useMemo(
    () =>
      open
        ? buildAttendanceReviewRows({
            period: data.period,
            employees: data.employees,
            rows: data.rows,
            measures: data.measures,
            adjustments: data.adjustments,
            issueReviews,
            groups: selected,
            approved,
          })
        : null,
    [open, data, issueReviews, selected, approved],
  );
  const warnings = useMemo(() => attendanceWarnings(data, selected), [data, selected]);

  const exportFile = () => {
    try {
      const sheets = buildAttendanceReviewRows({
        period: data.period,
        employees: data.employees,
        rows: data.rows,
        measures: data.measures,
        adjustments: data.adjustments,
        issueReviews,
        groups: selected,
        approved,
      });
      const bytes = buildAttendanceReviewWorkbook(sheets);
      const url = URL.createObjectURL(
        new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = attendanceReviewFileName(data.period, selected);
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      toast({
        title: "Không xuất được bảng chấm công",
        description: error instanceof Error ? error.message : "Vui lòng thử lại.",
        variant: "destructive",
      });
    }
  };

  if (groups.length === 0) return null;

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Users className="h-4 w-4" />
          Xuất bảng chấm công để duyệt
        </CardTitle>
        <CardDescription>
          Chọn nhóm, bấm Xem để kiểm tra ngay trên màn hình (Tổng hợp và Chi tiết theo ngày). Đúng rồi mới xuất file Excel gửi trưởng nhóm.
          {approved ? "" : " Chưa duyệt nên file ghi “Bản xem trước — chưa duyệt”."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <GroupChips groups={groups} selected={selected} onChange={setSelected} counts={counts} />
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-sm text-muted-foreground">
            {selected.length === 0 ? "Tất cả nhóm" : selected.join(", ")} · {total} nhân viên
          </span>
          <Button className="gap-2 self-start" onClick={() => setOpen(true)} disabled={total === 0}>
            <Eye className="h-4 w-4" />
            Xem bảng chấm công
          </Button>
        </div>
        {warnings.length > 0 ? <WarningList warnings={warnings} /> : null}
      </CardContent>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="flex max-h-[92vh] w-[calc(100vw-1rem)] max-w-5xl flex-col gap-3 p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>Bảng chấm công · {selected.length === 0 ? "Tất cả nhóm" : selected.join(", ")}</DialogTitle>
            <DialogDescription>
              {data.period.name} · {total} nhân viên · {approved ? "Đã duyệt" : "Bản xem trước — chưa duyệt"}. Xem đúng rồi mới xuất file.
            </DialogDescription>
          </DialogHeader>
          {warnings.length > 0 ? <WarningList warnings={warnings} /> : null}
          {sheets ? (
            <Tabs defaultValue="summary" className="flex min-h-0 flex-1 flex-col">
              <TabsList className="grid w-full grid-cols-2 sm:w-80">
                <TabsTrigger value="summary">Tổng hợp</TabsTrigger>
                <TabsTrigger value="daily">Chi tiết theo ngày</TabsTrigger>
              </TabsList>
              <TabsContent value="summary" className="min-h-0 flex-1">
                <SheetTable rows={sheets.summary} stickyColumns={0} wrapColumns={[8, 9]} />
              </TabsContent>
              <TabsContent value="daily" className="min-h-0 flex-1">
                <SheetTable rows={sheets.daily} stickyColumns={2} />
              </TabsContent>
            </Tabs>
          ) : null}
          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="outline" onClick={() => setOpen(false)}>
              Đóng
            </Button>
            <Button className="gap-2" onClick={exportFile} disabled={total === 0}>
              <Download className="h-4 w-4" />
              Xuất file Excel
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

interface AttendanceWarning {
  tone: "error" | "warn";
  text: string;
}

const MACHINE_CODE = /^[A-Za-z0-9]+$/;

/** Problems that make the sheet look empty or wrong, scoped to the chosen groups. */
export function attendanceWarnings(data: BepBnPeriodData, groups: readonly PayrollGroup[]): AttendanceWarning[] {
  const inScope = data.employees.filter((employee) => groups.length === 0 || groups.includes(employee.group));
  const punched = new Set(data.rows.filter((row) => row.checkIn || row.checkOut).map((row) => row.employeeCode));
  const warnings: AttendanceWarning[] = [];
  if (punched.size === 0) {
    warnings.push({
      tone: "error",
      text: "Kỳ này chưa có dữ liệu chấm công. Bấm “Lấy chấm công GPS” hoặc upload file máy chấm công trước khi xem và duyệt.",
    });
    return warnings;
  }
  const oddCodes = inScope.filter((employee) => !MACHINE_CODE.test(employee.code));
  if (oddCodes.length > 0) {
    warnings.push({
      tone: "warn",
      text: `Mã nhân viên không giống mã máy chấm công: ${oddCodes.map((e) => `${e.name} (“${e.code}”)`).join(", ")}. Sửa mã ở tab Nhân viên để khớp chấm công.`,
    });
  }
  const noPunch = inScope.filter(
    (employee) => MACHINE_CODE.test(employee.code) && employee.group !== "Giao hàng" && employee.group !== "Văn phòng" && !punched.has(employee.code),
  );
  if (noPunch.length > 0) {
    warnings.push({
      tone: "warn",
      text: `Không có lượt chấm công nào trong kỳ: ${noPunch.map((e) => e.name).join(", ")}.`,
    });
  }
  return warnings;
}

function WarningList({ warnings }: { warnings: AttendanceWarning[] }) {
  return (
    <div className="space-y-2">
      {warnings.map((warning) => (
        <div
          key={warning.text}
          role={warning.tone === "error" ? "alert" : undefined}
          className={cn(
            "flex items-start gap-2 rounded-lg border px-3 py-2 text-sm",
            warning.tone === "error" ? "border-destructive/40 bg-destructive/10 text-destructive" : "border-amber-400/60 bg-amber-50 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200",
          )}
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{warning.text}</span>
        </div>
      ))}
    </div>
  );
}

/** Renders a sheet (title, status, header, rows) as a scrollable table. */
function SheetTable({ rows, stickyColumns, wrapColumns = [] }: { rows: (string | number)[][]; stickyColumns: number; wrapColumns?: number[] }) {
  const header = rows[2] ?? [];
  const body = rows.slice(3);
  const stickyLeft = [0, 4.5];
  const cellClass = (index: number, head = false) =>
    cn(
      "border-b border-r px-2 py-1.5 text-left align-top",
      wrapColumns.includes(index) ? "min-w-[14rem] whitespace-normal" : "whitespace-nowrap",
      index < stickyColumns && "sticky z-10",
      index < stickyColumns && (head ? "bg-muted" : "bg-background"),
      index === stickyColumns - 1 && "shadow-[1px_0_0_hsl(var(--border))]",
    );
  const stickyStyle = (index: number) => (index < stickyColumns ? { left: `${stickyLeft[index]}rem` } : undefined);
  const tone = (value: string | number) => {
    const text = String(value);
    if (text.includes("(KT)")) return "text-destructive";
    if (text.includes("?")) return "text-amber-700 font-medium";
    if (text.includes("(Lễ)")) return "text-sky-700";
    return "";
  };
  return (
    <div className="max-h-[60vh] overflow-auto rounded-lg border text-xs sm:text-sm">
      <table className="w-max min-w-full border-separate border-spacing-0">
        <thead className="sticky top-0 z-20">
          <tr>
            {header.map((cell, index) => (
              <th key={index} className={cn(cellClass(index, true), "bg-muted font-medium text-muted-foreground", index === 0 && stickyColumns > 1 && "min-w-[4.5rem]")} style={stickyStyle(index)}>
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, rowIndex) =>
            row.length === 0 ? (
              <tr key={rowIndex}>
                <td colSpan={header.length} className="h-3" />
              </tr>
            ) : (
              <tr key={rowIndex} className="hover:bg-muted/40">
                {header.map((_, index) => (
                  <td key={index} className={cn(cellClass(index), "tabular-nums", tone(row[index] ?? ""), index === 0 && stickyColumns > 1 && "min-w-[4.5rem]")} style={stickyStyle(index)}>
                    {row[index] ?? ""}
                  </td>
                ))}
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}
