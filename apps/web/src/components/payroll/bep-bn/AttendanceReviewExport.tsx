import { useMemo, useState } from "react";
import { Check, Download, Users } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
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
          Chọn nhóm rồi xuất Excel gửi trưởng nhóm kiểm tra. File có trang Tổng hợp (mỗi người một dòng) và Chi tiết theo ngày.
          {approved ? "" : " Chưa duyệt nên file ghi “Bản xem trước — chưa duyệt”."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <GroupChips groups={groups} selected={selected} onChange={setSelected} counts={counts} />
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-sm text-muted-foreground">
            {selected.length === 0 ? "Tất cả nhóm" : selected.join(", ")} · {total} nhân viên
          </span>
          <Button variant="outline" className="gap-2 self-start" onClick={exportFile} disabled={total === 0}>
            <Download className="h-4 w-4" />
            Xuất bảng chấm công
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
