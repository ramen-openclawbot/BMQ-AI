import { useEffect, useMemo, useRef, useState } from "react";
import { CalendarDays, CheckCircle2, ChevronDown, Eye, FileSpreadsheet, Loader2, Pencil, ShieldCheck, Upload, Users } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { AttendanceParseError, parseAttendanceFile, type AttendanceFileParseResult } from "@/lib/payroll-bn/attendance-parser.ts";
import { detectAnomalies, type Anomaly } from "@/lib/payroll-bn/anomalies.ts";
import { selectReviewItems, checkReviewSelectionSnapshot, summarizePendingIssues, type ReviewSelection } from "@/lib/payroll-bn/review-selection.ts";
import { issueKey, requiresReview, reviewKey } from "@/lib/payroll-bn/issue-review.ts";
import type { AttendanceRow } from "@/lib/payroll-bn/types.ts";
import type { BepBnDataSource, BepBnPeriodData } from "./types";
import { ANOMALY_LABELS, datesBetween, formatDayMonth, formatTime } from "./format";
import { GpsAttendanceImportCard, ScheduleCompareCard } from "./GpsAttendanceImport";

// The month is taken from the file itself, so parsing accepts any date and the
// data layer refuses a file that spans two months.
const ANY_DATE = { dateFrom: "2000-01-01", dateTo: "2099-12-31" };

interface PendingFile {
  fileName: string;
  parsed: AttendanceFileParseResult;
  month: string;
}

/** Step 1 — upload. Creates the month's period and catalogue automatically. */
export function UploadCard({
  source,
  canEdit,
  onImported,
}: {
  source: BepBnDataSource;
  canEdit: boolean;
  onImported: (periodId: string) => void;
}) {
  const { toast } = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<PendingFile | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [parsing, setParsing] = useState(false);
  const [saving, setSaving] = useState(false);

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setParseError(null);
    setPending(null);
    setParsing(true);
    try {
      const parsed = await parseAttendanceFile(new Uint8Array(await file.arrayBuffer()), ANY_DATE);
      const months = [...new Set(parsed.rows.map((row) => row.date.slice(0, 7)))].sort();
      if (months.length !== 1) {
        throw new AttendanceParseError(
          "date_out_of_period",
          months.length === 0 ? "File không có ngày chấm công nào." : "File có ngày của nhiều tháng; mỗi lần chỉ nhập một tháng.",
        );
      }
      const [year, month] = months[0].split("-");
      setPending({ fileName: file.name, parsed, month: `${month}/${year}` });
    } catch (error) {
      setParseError(error instanceof AttendanceParseError ? error.message : "Không đọc được file chấm công.");
    } finally {
      setParsing(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const handleSave = async () => {
    if (!pending) return;
    setSaving(true);
    try {
      const result = await source.importFile({
        fileName: pending.fileName,
        sha256: pending.parsed.sha256,
        rows: pending.parsed.rows,
      });
      const added = result.addedEmployees > 0 ? ` Đã thêm ${result.addedEmployees} nhân viên vào danh mục.` : "";
      toast({
        title: result.alreadyImported ? "File này đã được nhập trước đó" : `Đã nhập chấm công tháng ${pending.month}`,
        description: (result.alreadyImported ? "Không tạo bản ghi trùng." : `${result.insertedRows} dòng đã lưu.`) + added,
      });
      setPending(null);
      onImported(result.periodId);
    } catch (error) {
      toast({
        title: "Không lưu được chấm công",
        description: error instanceof Error ? error.message : "Vui lòng thử lại.",
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <FileSpreadsheet className="h-4 w-4" />
          Upload bảng chấm công
        </CardTitle>
        <CardDescription>
          File xuất từ máy chấm công (.xls hoặc .xlsx). Hệ thống tự nhận tháng, tạo kỳ lương và thêm nhân viên mới vào danh mục.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            ref={inputRef}
            type="file"
            accept=".xls,.xlsx"
            disabled={!canEdit || parsing || saving}
            onChange={(event) => void handleFile(event.target.files?.[0])}
            className="sm:max-w-sm"
            aria-label="Chọn file chấm công"
          />
          {pending ? (
            <div className="flex gap-2">
              <Button onClick={() => void handleSave()} disabled={saving} className="gap-2">
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                Lưu tháng {pending.month}
              </Button>
              <Button variant="outline" onClick={() => setPending(null)} disabled={saving}>
                Huỷ
              </Button>
            </div>
          ) : null}
          {parsing ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /> : null}
        </div>
        {!canEdit ? <p className="text-sm text-muted-foreground">Chỉ người có quyền sửa lương mới upload được.</p> : null}
        {parseError ? (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {parseError}
          </div>
        ) : null}
        {pending ? (
          <div className="rounded-md border border-blue-500/30 bg-blue-50/40 px-3 py-2 text-sm dark:bg-blue-950/10">
            <p className="font-medium break-all">{pending.fileName}</p>
            <p className="text-muted-foreground">
              Tháng {pending.month} · {pending.parsed.rows.length} dòng ·{" "}
              {new Set(pending.parsed.rows.map((row) => row.employeeCode)).size} mã nhân viên · chưa lưu
            </p>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

interface AttendanceSectionProps {
  data: BepBnPeriodData;
  source: BepBnDataSource;
  canEdit: boolean;
  onOpenEmployees: () => void;
  onApproved: () => void;
  /** Opens the payroll preview with the standard days currently typed. */
  onPreview?: (preview: PayrollPreviewRequest) => void;
}

export interface PayrollPreviewRequest {
  /** Standard days per group as typed (unsaved values included). */
  standardDays: Record<string, number>;
  /** Issues still waiting for a decision. */
  pending: number;
  /** Saves the typed days and approves; null when the user cannot approve. */
  approve: (() => Promise<void>) | null;
}

/** Steps 2–3 — see the attendance, decide each issue, approve. */
export function AttendanceSection({ data, source, canEdit, onOpenEmployees, onApproved, onPreview }: AttendanceSectionProps) {
  const anomalies = useMemo(
    () => detectAnomalies({ period: data.period, employees: data.employees, rows: data.rows }),
    [data.period, data.employees, data.rows],
  );
  const unknownCodes = useMemo(
    () => new Set(anomalies.filter((item) => item.code === "unknown_employee").map((item) => item.employeeCode)),
    [anomalies],
  );

  return (
    <div className="space-y-4">
      <ImportHistory data={data} />
      <GpsAttendanceImportCard data={data} canEdit={canEdit} approved={Boolean(source.attendanceApprovedAt)} />
      {unknownCodes.size > 0 ? (
        <Card className="border-amber-500/40">
          <CardContent className="flex flex-col gap-2 py-3 text-sm sm:flex-row sm:items-center sm:justify-between">
            <span>
              {unknownCodes.size} mã chấm công chưa có trong danh mục nhân viên: {[...unknownCodes].sort().join(", ")}.
            </span>
            <Button variant="outline" size="sm" className="gap-2 self-start" onClick={onOpenEmployees}>
              <Users className="h-4 w-4" />
              Mở tab Nhân viên
            </Button>
          </CardContent>
        </Card>
      ) : null}
      <IssueReviewCard data={data} source={source} canEdit={canEdit} anomalies={anomalies} onApproved={onApproved} onPreview={onPreview} />
      <ScheduleCompareCard periodId={data.id} />
      <AttendanceGrid data={data} rows={data.rows} anomalies={anomalies} />
    </div>
  );
}

/** Step 1 — where the attendance comes from (GPS auto-sync), plus the old machine upload under "Nâng cao". */
export function AttendanceSourceStep({
  data,
  source,
  canEdit,
  onOpenEmployees,
  onImported,
}: {
  data: BepBnPeriodData;
  source: BepBnDataSource;
  canEdit: boolean;
  onOpenEmployees: () => void;
  onImported: (periodId: string) => void;
}) {
  const [advanced, setAdvanced] = useState(false);
  const anomalies = useMemo(
    () => detectAnomalies({ period: data.period, employees: data.employees, rows: data.rows }),
    [data.period, data.employees, data.rows],
  );
  const unknownCodes = useMemo(
    () => new Set(anomalies.filter((item) => item.code === "unknown_employee").map((item) => item.employeeCode)),
    [anomalies],
  );
  const punched = data.rows.filter((row) => row.checkIn || row.checkOut);
  const people = new Set(punched.map((row) => row.employeeCode)).size;
  const lastDate = punched.reduce((max, row) => (row.date > max ? row.date : max), "");
  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="space-y-1 py-4 text-sm">
          <p className="font-medium">
            {punched.length === 0
              ? "Kỳ này chưa có dữ liệu chấm công."
              : `Đã có chấm công đến ${formatDayMonth(lastDate)} · ${people} người · ${punched.length} lượt ngày`}
          </p>
          <p className="text-muted-foreground">
            Gồm GPS và máy chấm công. Xem trước theo ngày để kiểm tra riêng GPS.
          </p>
        </CardContent>
      </Card>
      {unknownCodes.size > 0 ? (
        <Card className="border-amber-500/40">
          <CardContent className="flex flex-col gap-2 py-3 text-sm sm:flex-row sm:items-center sm:justify-between">
            <span>
              {unknownCodes.size} mã chấm công chưa có trong danh mục nhân viên: {[...unknownCodes].sort().join(", ")}.
            </span>
            <Button variant="outline" size="sm" className="gap-2 self-start" onClick={onOpenEmployees}>
              <Users className="h-4 w-4" />
              Mở tab Nhân viên
            </Button>
          </CardContent>
        </Card>
      ) : null}
      <GpsAttendanceImportCard data={data} canEdit={canEdit} approved={Boolean(source.attendanceApprovedAt)} />
      <div>
        <button
          type="button"
          onClick={() => setAdvanced((value) => !value)}
          aria-expanded={advanced}
          className="flex w-full items-center justify-between gap-2 rounded-xl border bg-card px-4 py-3 text-left text-sm font-medium text-muted-foreground hover:bg-muted/40"
        >
          Nâng cao · upload file máy chấm công
          <ChevronDown className={cn("h-4 w-4 transition-transform", advanced && "rotate-180")} aria-hidden />
        </button>
        {advanced ? (
          <div className="mt-3 space-y-3">
            <ImportHistory data={data} />
            <UploadCard source={source} canEdit={canEdit} onImported={onImported} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** "Công cụ khác" — schedule comparison and the full-month attendance grid. */
export function AttendanceTools({ data }: { data: BepBnPeriodData }) {
  const anomalies = useMemo(
    () => detectAnomalies({ period: data.period, employees: data.employees, rows: data.rows }),
    [data.period, data.employees, data.rows],
  );
  return (
    <div className="space-y-4">
      <ScheduleCompareCard periodId={data.id} />
      <AttendanceGrid data={data} rows={data.rows} anomalies={anomalies} />
    </div>
  );
}

function ImportHistory({ data }: { data: BepBnPeriodData }) {
  if (data.imports.length === 0) return null;
  return (
    <p className="text-sm text-muted-foreground">
      Nguồn chấm công đã nhập:{" "}
      {data.imports.map((item, index) => (
        <span key={item.id}>
          {index > 0 ? "; " : ""}
          <span className="font-medium text-foreground break-all">{item.fileName}</span> ({item.rowCount} dòng,{" "}
          {item.importedAt.slice(0, 16).replace("T", " ")})
        </span>
      ))}
    </p>
  );
}

const BULK_CONCURRENCY = 6;

const GROUP_ORDER = ["Bếp bánh", "Bếp Tân Tạo", "Bán hàng", "Kho BN", "Giao hàng", "Văn phòng"];

/** Groups shown in the standard-days picker: those of the catalogue, then any already set. */
function standardDayGroups(data: BepBnPeriodData): string[] {
  const present = new Set<string>(data.employees.map((employee) => employee.group));
  for (const group of Object.keys(data.period.standardDaysByGroup ?? {})) present.add(group);
  return [...present].sort((a, b) => {
    const ia = GROUP_ORDER.indexOf(a);
    const ib = GROUP_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b, "vi");
  });
}

function savedStandardDays(data: BepBnPeriodData, group: string): number {
  return data.period.standardDaysByGroup?.[group] ?? data.period.defaultStandardDays;
}

function parseDays(text: string): number | null {
  const value = Number(text.trim().replace(",", "."));
  return Number.isFinite(value) && value > 0 && value <= 31 ? value : null;
}

export function IssueReviewCard({
  data,
  source,
  canEdit,
  anomalies,
  onApproved,
  onPreview,
  mode = "all",
  onDraftDays,
}: {
  data: BepBnPeriodData;
  source: BepBnDataSource;
  canEdit: boolean;
  anomalies: Anomaly[];
  onApproved: () => void;
  onPreview?: (preview: PayrollPreviewRequest) => void;
  /** "issues" = step 2 (decisions only); "approve" = step 3 (standard days + approval). */
  mode?: "all" | "issues" | "approve";
  /** Step 3: typed (unsaved) standard days so the payroll preview follows them; null = saved values. */
  onDraftDays?: (days: Record<string, number> | null) => void;
}) {
  const [editDays, setEditDays] = useState(false);
  const { toast } = useToast();
  const [onlyPending, setOnlyPending] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [excluding, setExcluding] = useState<Anomaly | null>(null);
  const [note, setNote] = useState("");
  const [noteTouched, setNoteTouched] = useState(false);
  const groups = useMemo(() => standardDayGroups(data), [data]);
  const savedKey = groups.map((group) => `${group}:${savedStandardDays(data, group)}`).join("|");
  const [daysDraft, setDaysDraft] = useState<Record<string, string>>({});
  const [daysKey, setDaysKey] = useState(savedKey);
  if (daysKey !== savedKey) {
    // The period was reloaded with new values: drop the local edits.
    setDaysKey(savedKey);
    setDaysDraft({});
    setEditDays(false);
  }
  const daysText = (group: string) => daysDraft[group] ?? String(savedStandardDays(data, group));
  const daysInvalid = groups.some((group) => parseDays(daysText(group)) === null);
  const daysChanged = groups.some((group) => parseDays(daysText(group)) !== savedStandardDays(data, group));

  const locked = data.period.status === "locked";
  const approved = Boolean(source.attendanceApprovedAt);
  // A period with no punch at all must not be approved: payroll would be 0 công.
  const noAttendance = !data.rows.some((row) => row.checkIn || row.checkOut);
  const canDecide = canEdit && !locked && !approved;
  const reviewable = useMemo(() => anomalies.filter(requiresReview), [anomalies]);
  const reviews = useMemo(() => new Map(source.issueReviews.map((item) => [reviewKey(item), item])), [source.issueReviews]);
  const summary = summarizePendingIssues(anomalies, source.issueReviews);
  const [filters, setFilters] = useState(["", "", ""]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selectedKeys,setSelectedKeys] = useState(new Set<string>());
  const [batch,setBatch] = useState<ReviewSelection|null>(null);
  const [feedback,setFeedback] = useState("");
  const groupOf = new Map(data.employees.map(e=>[e.code,e.group]));
  const fields = (item:Anomaly) => [groupOf.get(item.employeeCode) ?? "Chưa phân nhóm",item.date ?? "",item.code];
  const distinct = [...new Map(reviewable.map(item=>[issueKey(item),item])).values()];
  const visible = distinct.filter(item=>(!onlyPending || !reviews.has(issueKey(item))) &&
    fields(item).every((value,i)=> !filters[i] || filters[i]===value))
    .sort((a,b)=>a.employeeCode.localeCompare(b.employeeCode)||String(a.date).localeCompare(String(b.date)));
  const choices = {period:data.period, anomalies, reviews:source.issueReviews, selectedKeys,
    visibleKeys:new Set(visible.map(issueKey)), reviewsError:source.issueReviewsError,
    reviewsLoaded:!source.issueReviewsLoading && !source.issueReviewsRetrying && !source.issueReviewsPaused};
  const selection = selectReviewItems(choices);
  const punch = new Map(data.rows.map(row=>[row.employeeCode+"|"+row.date,row]));
  const timeLabel = (item:Anomaly) => {
    const row=punch.get(item.employeeCode+"|"+item.date);
    return `${item.date ? formatDayMonth(item.date) : ""} · ${row?.checkIn?.slice(0,5) || "--:--"} → ${row?.checkOut?.slice(0,5) || "--:--"}`;
  };
  const employeeNames = useMemo(
    () => new Map(data.employees.map((employee) => [employee.code, employee.name.trim()])),
    [data.employees],
  );
  const employeeLabel = (item: Anomaly) =>
    `${employeeNames.get(item.employeeCode) || item.employeeName?.trim() || "Chưa có tên"} · Mã ${item.employeeCode}`;

  const decide = async (item: Anomaly, decision: "accepted" | "excluded", reason?: string) => {
    await source.reviewIssue(data.id, {
      employeeCode: item.employeeCode,
      workDate: item.date as string,
      issueCode: item.code,
      decision,
      note: reason ?? null,
    });
  };

  const run = async (key: string, action: () => Promise<void>, success?: string) => {
    setBusy(key);
    try {
      await action();
      if (success) toast({ title: success });
    } catch (error) {
      toast({
        title: "Không lưu được",
        description: error instanceof Error ? error.message : "Vui lòng thử lại.",
        variant: "destructive",
      });
    } finally {
      setBusy(null);
    }
  };

  const sending = useRef(false);
  const confirmBatch = () => {
    if (!batch || !canDecide || busy || sending.current) return;
    const check = checkReviewSelectionSnapshot({...choices,snapshot:batch});
    setBatch(null);
    if (!check.ok || !check.selection.issueCount) {
      setFeedback(check.ok === false ? check.message : "Chưa chọn dòng nào.");
      return;
    }
    const queue=check.selection.items;
    sending.current=true;
    setFeedback("");
    void run("bulk",async()=>{
      let saved=0;
      try {
        for (let i=0;i<queue.length;i+=BULK_CONCURRENCY) {
          const results=await Promise.allSettled(queue.slice(i,i+BULK_CONCURRENCY).map(row=>decide(row.anomaly,"accepted")));
          saved+=results.filter(r=>r.status==="fulfilled").length;
          if(results.some(r=>r.status==="rejected")) break;
        }
        setSelectedKeys(new Set());
        setFeedback(saved===queue.length ? "Đã chấp nhận "+saved+" vấn đề." :
          "Đã xác nhận lưu "+saved+"/"+queue.length+". Kiểm tra lại danh sách trước khi chọn tiếp.");
      } finally {sending.current=false;}
    });
  };

  const confirmExclude = () => {
    setNoteTouched(true);
    if (!excluding || note.trim() === "") return;
    const item = excluding;
    void run(issueKey(item), async () => {
      await decide(item, "excluded", note.trim());
      setExcluding(null);
    });
  };

  const approve = () =>
    run(
      "approve",
      async () => {
        if (daysInvalid) throw new Error("Ngày công chuẩn phải lớn hơn 0 và không quá 31.");
        if (noAttendance) throw new Error("Kỳ này chưa có dữ liệu chấm công.");
        if (daysChanged) {
          const chosen: Record<string, number> = { ...(data.period.standardDaysByGroup ?? {}) };
          for (const group of groups) chosen[group] = parseDays(daysText(group)) as number;
          await source.setStandardDays(data.id, chosen);
        }
        await source.setAttendanceApproved(data.id, true);
        onApproved();
      },
      "Đã duyệt bảng chấm công — bảng lương đã được tạo",
    );

  const draftKey = groups.map((group) => `${group}:${daysText(group)}`).join("|");
  useEffect(() => {
    if (!onDraftDays) return;
    if (!daysChanged || daysInvalid) {
      onDraftDays(null);
      return;
    }
    const chosen: Record<string, number> = { ...(data.period.standardDaysByGroup ?? {}) };
    for (const group of groups) chosen[group] = parseDays(daysText(group)) as number;
    onDraftDays(chosen);
    // draftKey captures every typed value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, daysChanged, daysInvalid]);

  const showIssues = mode !== "approve";
  const showApproval = mode !== "issues";

  const openPreview = () => {
    if (!onPreview || daysInvalid) return;
    const standardDays: Record<string, number> = { ...(data.period.standardDaysByGroup ?? {}) };
    for (const group of groups) standardDays[group] = parseDays(daysText(group)) as number;
    onPreview({
      standardDays,
      pending: summary.pending,
      approve: canEdit && !locked && !approved && !noAttendance ? approve : null,
    });
  };

  return (
    <Card>
      <CardHeader className="p-3 sm:p-4">
        <CardTitle className="text-base flex flex-wrap items-center gap-2">
          {mode === "approve" ? <CheckCircle2 className="h-4 w-4" /> : <ShieldCheck className="h-4 w-4" />}
          {mode === "approve" ? "Ngày công chuẩn & duyệt" : onlyPending ? "Cần xử lý" : "Tất cả vấn đề"}
          {showIssues ? (
            <>
              <span className="rounded-md bg-warning/70 px-2 py-1 text-xs">{summary.pending} vấn đề</span>
              {summary.total > 0 && <Button className="ml-auto h-10 md:hidden" variant="outline" size="sm"
                aria-expanded={filtersOpen} onClick={()=>setFiltersOpen(!filtersOpen)}>Bộ lọc{filters.some(Boolean) ? " •" : ""}</Button>}
            </>
          ) : null}
        </CardTitle>
        {showApproval && <CardDescription>Kiểm tra ngày công chuẩn và bảng lương bên dưới trước khi duyệt.</CardDescription>}
      </CardHeader>
      <CardContent className="space-y-3 px-3 pb-3 sm:px-4">
        {showApproval && groups.length > 0 ? (
          <div className="space-y-2 rounded-md border px-3 py-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-medium">
                <CalendarDays className="h-4 w-4" />
                Ngày công chuẩn
              </div>
              {!approved && !locked && canEdit && !editDays && !daysChanged ? (
                <Button variant="ghost" size="sm" className="h-8 gap-1.5 px-2" onClick={() => setEditDays(true)}>
                  <Pencil className="h-3.5 w-3.5" />
                  Sửa
                </Button>
              ) : null}
            </div>
            {approved || locked || !canEdit || (!editDays && !daysChanged) ? (
              <p className="text-sm text-muted-foreground">
                {groups.map((group) => `${group}: ${savedStandardDays(data, group)}`).join(" · ")}
                {approved && !locked && canEdit ? " — bỏ duyệt để sửa." : ""}
              </p>
            ) : (
              <>
                <div className="grid grid-cols-3 gap-2">
                  {groups.map((group) => {
                    const invalid = parseDays(daysText(group)) === null;
                    return (
                      <div key={group} className="space-y-1">
                        <Label htmlFor={`bep-bn-std-${group}`} className="text-xs font-normal text-muted-foreground">
                          {group}
                        </Label>
                        <Input
                          id={`bep-bn-std-${group}`}
                          inputMode="decimal"
                          value={daysText(group)}
                          disabled={busy !== null}
                          aria-invalid={invalid}
                          className={cn("h-10 text-base tabular-nums", invalid && "border-destructive")}
                          onChange={(event) => setDaysDraft((prev) => ({ ...prev, [group]: event.target.value }))}
                        />
                      </div>
                    );
                  })}
                </div>
                <p className={cn("text-xs", daysInvalid ? "text-destructive" : "text-muted-foreground")}>
                  {daysInvalid
                    ? "Nhập số ngày lớn hơn 0 và không quá 31."
                    : "Lương tháng chia cho số ngày này. Kiểm tra trước khi duyệt; số mới được lưu khi bấm duyệt."}
                </p>
              </>
            )}
          </div>
        ) : null}
        {showApproval ? (
        <div className="flex flex-col gap-3 rounded-md border bg-muted/40 px-3 py-3 sm:flex-row sm:items-center sm:justify-between">
          {approved ? (
            <span className="flex items-center gap-2 text-sm">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              Đã duyệt bảng chấm công lúc {String(source.attendanceApprovedAt).slice(0, 16).replace("T", " ")}.
            </span>
          ) : (
            <span className={cn("text-sm", noAttendance && "font-medium text-destructive")}>
              {noAttendance
                ? "Kỳ này chưa có dữ liệu chấm công. Lấy chấm công GPS hoặc upload file máy chấm công trước khi duyệt."
                : summary.pending > 0
                ? `Còn ${summary.pending} vấn đề chưa xử lý ở bước 2. Xử lý hết để duyệt.`
                : mode === "approve"
                ? "Kiểm tra toàn bộ bảng lương trước khi duyệt."
                : "Đã xử lý hết. Bấm Xem trước kỳ lương để kiểm tra từng người; đúng thì Duyệt."}
            </span>
          )}
          <div className="flex flex-wrap gap-2">
            {mode === "all" && !approved && onPreview ? (
              <Button variant="outline" disabled={daysInvalid || busy !== null} onClick={openPreview} className="gap-2">
                <Eye className="h-4 w-4" />
                Xem trước kỳ lương
              </Button>
            ) : null}
            {!approved && canEdit && !locked ? (
              <Button disabled={noAttendance || summary.pending > 0 || daysInvalid || busy !== null} onClick={() => void approve()} className="gap-2">
                {busy === "approve" ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                Duyệt bảng chấm công
              </Button>
            ) : null}
            {approved && canEdit && !locked ? (
              <Button
                variant="outline"
                disabled={busy !== null}
                onClick={() => void run("unapprove", () => source.setAttendanceApproved(data.id, false), "Đã bỏ duyệt, có thể sửa lại")}
              >
                Bỏ duyệt để sửa
              </Button>
            ) : null}
          </div>
        </div>
        ) : null}

        {showIssues && summary.total > 0 && <div className={cn("items-center justify-between gap-3 md:flex", filtersOpen ? "grid" : "hidden")}>
          <div className="flex items-center gap-2">
            <Switch id="bep-bn-only-pending" checked={onlyPending} onCheckedChange={v=>{setOnlyPending(v);setSelectedKeys(new Set());}} />
            <Label htmlFor="bep-bn-only-pending" className="text-sm font-normal">
              Chỉ hiện chưa xử lý
            </Label>
          </div>
          <div className="grid min-w-0 grid-cols-3 gap-2 md:w-3/5">
            {["Nhóm","Ngày","Loại lỗi"].map((label,i)=><label key={label} className="min-w-0 text-xs font-medium text-muted-foreground"><span className="sr-only">{label}</span>
              <select className="mt-1 block h-11 w-full min-w-0 truncate rounded-lg border bg-background px-2 text-sm text-foreground" value={filters[i]} disabled={!!busy}
                onChange={e=>{setFilters(filters.map((v,j)=>i===j?e.target.value:v));setSelectedKeys(new Set());setFeedback("");}}>
                <option value="">{label}</option>
                {[...new Set(distinct.map(item=>fields(item)[i]))].sort().map(value=><option key={value} value={value}>
                  {i===2 ? ANOMALY_LABELS[value as Anomaly["code"]] : i===1 ? formatDayMonth(value) : value}
                </option>)}
              </select>
            </label>)}
          </div>
          </div>}
          {showIssues && summary.total>0 && <>
          {feedback && <p role="status" className="text-sm font-medium">{feedback}</p>}
          <Dialog open={!!batch} onOpenChange={open=>{if(!open)setBatch(null);}}>
            <DialogContent className="max-h-[90dvh] w-[94vw] overflow-y-auto sm:max-w-lg">
              <DialogHeader><DialogTitle>Chấp nhận công · {data.period.code}</DialogTitle>
              <DialogDescription>{batch?.employeeCount} người · {batch?.employeeDayCount} ngày công · {batch?.issueCount} vấn đề. Giữ nguyên công cho các dòng dưới đây.</DialogDescription></DialogHeader>
              <ul className="max-h-[45dvh] divide-y overflow-auto text-sm">{batch?.items.map(row=><li key={row.key} className="py-2">
                <b>{employeeLabel(row.anomaly)}</b><p>{timeLabel(row.anomaly)} · {ANOMALY_LABELS[row.issueCode]}</p>
              </li>)}</ul>
              <DialogFooter className="gap-2"><Button variant="outline" onClick={()=>setBatch(null)}>Quay lại</Button>
              <Button onClick={confirmBatch} disabled={!!busy}>Chấp nhận {batch?.issueCount} vấn đề</Button></DialogFooter>
            </DialogContent>
          </Dialog>
        </>}
        {!showIssues ? null : summary.total === 0 ? (
          <p className="text-sm text-muted-foreground">Không có vấn đề nào cần xử lý.</p>
        ) : visible.length === 0 ? (
          <p className="text-sm text-muted-foreground">{summary.pending ? "Không có dòng phù hợp. Hãy đổi bộ lọc." : "Đã xử lý hết các vấn đề."}</p>
        ) : (
          <ul className="space-y-2 lg:space-y-0 lg:divide-y lg:rounded-lg lg:border">
            <li aria-hidden="true" className="hidden rounded-t-lg bg-muted px-3 py-3 text-xs font-semibold lg:grid lg:grid-cols-[minmax(0,1.4fr)_4rem_4rem_4rem_minmax(0,1fr)_13rem] lg:gap-2">
              <span>Nhân viên</span><span>Ngày</span><span>Vào</span><span>Ra</span><span>Vấn đề</span><span>{canDecide && "Hành động"}</span>
            </li>
            {visible.map(item => {
              const key = issueKey(item);
              const review = reviews.get(key);
              const row = punch.get(item.employeeCode+"|"+item.date);
              return (
                <li key={key} className={cn("grid grid-cols-2 items-center gap-2 rounded-xl border p-3 text-sm tabular-nums lg:grid-cols-[minmax(0,1.4fr)_4rem_4rem_4rem_minmax(0,1fr)_13rem] lg:rounded-none lg:border-0 lg:border-t",
                  selectedKeys.has(key) && !review && "border-primary/30 bg-primary/10")}>
                  <label className="col-start-1 col-end-3 row-start-1 flex min-w-0 items-center gap-2 pr-14 lg:col-auto lg:row-auto lg:pr-0">
                      {canDecide && !review && <input type="checkbox" className="h-5 w-5 shrink-0 accent-primary" aria-label={"Chọn "+employeeLabel(item)+" "+item.date+" "+ANOMALY_LABELS[item.code]}
                        disabled={!!busy} checked={selectedKeys.has(key)} onChange={()=>{const next=new Set(selectedKeys);if(next.has(key))next.delete(key);else next.add(key);setSelectedKeys(next);setFeedback("");}}/>}
                    <span><strong className="block">{employeeLabel(item)}</strong><span className="text-xs text-muted-foreground">{fields(item)[0]}</span></span>
                  </label>
                  <span className="pointer-events-none col-start-2 row-start-1 self-start text-right lg:col-auto lg:row-auto lg:self-center lg:text-left">{item.date && formatDayMonth(item.date)}</span>
                  <span><span className="block text-xs text-muted-foreground lg:sr-only">Vào</span>{row?.checkIn?.slice(0,5) || "—"}</span>
                  <span className="border-l pl-3 lg:border-0 lg:pl-0"><span className="block text-xs text-muted-foreground lg:sr-only">Ra</span>{row?.checkOut?.slice(0,5) || "—"}</span>
                  <div className="col-span-2 row-start-2 space-y-1 text-xs lg:col-span-1 lg:row-auto">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className={cn("font-medium",item.severity==="error" && "text-destructive")}><span className="mr-1 inline-block h-2.5 w-2.5 rounded-full bg-warning ring-1 ring-foreground/20"/>{ANOMALY_LABELS[item.code]}</span>
                      {review ? (
                        <Badge variant="secondary">{review.decision === "accepted" ? "Đã chấp nhận" : "Không tính ngày này"}</Badge>
                      ) : null}
                    </div>
                    {item.code !== "missing_check_out" && item.code !== "missing_check_in" ? <p className="mt-1">{item.detail}</p> : null}
                    {review?.note ? <p className="text-xs text-muted-foreground">Lý do: {review.note}</p> : null}
                  </div>
                  {canDecide ? (
                    <div className="col-span-2 grid grid-cols-2 gap-2 lg:col-span-1 [&_button]:h-11 [&_button]:px-1 lg:[&_button]:h-9">
                      <Button
                        size="sm"
                        variant={review?.decision === "accepted" ? "secondary" : "default"}
                        disabled={busy !== null}
                        onClick={() => void run(key, () => decide(item, "accepted"))}
                      >
                        {busy === key ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Chấp nhận"}
                      </Button>
                      <Button
                        size="sm"
                        variant={review?.decision === "excluded" ? "secondary" : "outline"}
                        disabled={busy !== null}
                        onClick={() => {
                          setExcluding(item);
                          setNote(review?.note ?? "");
                          setNoteTouched(false);
                        }}
                      >
                        Không tính
                      </Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {showIssues && <>
          {canDecide && summary.pending>0 && <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-1 border-t bg-card py-2 pb-[max(.5rem,env(safe-area-inset-bottom))]">
            <Button variant="ghost" className="px-1 text-xs" disabled={!!busy || !visible.some(item=>!reviews.has(issueKey(item)))} onClick={()=>{
              const pendingKeys=visible.map(issueKey).filter(key=>!reviews.has(key));
              setSelectedKeys(new Set(selection.issueCount===pendingKeys.length?[]:pendingKeys));
            }}>{selection.issueCount && selection.issueCount===visible.filter(item=>!reviews.has(issueKey(item))).length?"Bỏ chọn":"Chọn tất cả"}</Button>
            <Button className="h-11" disabled={!selection.issueCount || !!busy} onClick={()=>setBatch(selection)}>
              {busy==="bulk"?"Đang lưu…":"Xem lại ("+selection.issueCount+")"}</Button>
          </div>}
        </>}
      </CardContent>

      <Dialog open={excluding !== null} onOpenChange={(open) => (!open ? setExcluding(null) : undefined)}>
        <DialogContent className="max-h-[90dvh] w-[94vw] overflow-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Không tính ngày này</DialogTitle>
            <DialogDescription className="break-words">
              {excluding ? (
                <>
                  <span className="mb-1 block font-medium text-foreground">{employeeLabel(excluding)}</span>
                  <span>{excluding.detail}</span>
                </>
              ) : null}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="bep-bn-exclude-note">Lý do</Label>
            <Textarea
              id="bep-bn-exclude-note"
              rows={3}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="Ví dụ: quên chấm công, đã xác nhận nghỉ"
            />
            {noteTouched && note.trim() === "" ? <p className="text-xs text-destructive">Bắt buộc ghi lý do.</p> : null}
          </div>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="outline" onClick={() => setExcluding(null)}>
              Huỷ
            </Button>
            <Button onClick={confirmExclude} disabled={busy !== null}>
              Lưu
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

function AttendanceGrid({ data, rows, anomalies }: { data: BepBnPeriodData; rows: AttendanceRow[]; anomalies: Anomaly[] }) {
  const dates = useMemo(() => datesBetween(data.period.dateFrom, data.period.dateTo), [data.period]);
  const holidays = useMemo(() => new Set(data.period.holidays), [data.period.holidays]);
  const names = useMemo(() => new Map(data.employees.map((employee) => [employee.code, employee.name])), [data.employees]);

  const byEmployee = useMemo(() => {
    const map = new Map<string, Map<string, AttendanceRow>>();
    for (const row of rows) {
      const days = map.get(row.employeeCode) ?? new Map<string, AttendanceRow>();
      days.set(row.date, row);
      map.set(row.employeeCode, days);
    }
    return map;
  }, [rows]);

  const flagged = useMemo(() => {
    const map = new Map<string, Anomaly["severity"]>();
    for (const item of anomalies) {
      // Unknown codes are shown on the name cell; colouring every day would hide real flags.
      if (!item.date || item.code === "unknown_employee") continue;
      const key = `${item.employeeCode}|${item.date}`;
      if (map.get(key) !== "error") map.set(key, item.severity);
    }
    return map;
  }, [anomalies]);

  const codes = [...byEmployee.keys()].sort();

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Xem trước chấm công</CardTitle>
        <CardDescription>Nhân viên × ngày, giờ vào – giờ ra. Ô viền vàng/đỏ là có cờ bất thường; cột tô nền là ngày lễ.</CardDescription>
      </CardHeader>
      <CardContent>
        {codes.length === 0 ? (
          <p className="text-sm text-muted-foreground">Chưa có dữ liệu chấm công. Chọn file để xem trước.</p>
        ) : (
          <div className="max-h-[480px] overflow-auto rounded-md border">
            <table className="w-max border-collapse text-xs">
              <thead className="text-xs [&_th]:sticky [&_th]:top-0 [&_th]:z-20 [&_th]:bg-card [&_th]:shadow-[inset_0_-1px_0_hsl(var(--border))] [&_th:first-child]:z-30">
                <tr>
                  <th className="left-0 min-w-[132px] px-2 py-2 text-left font-medium">Nhân viên</th>
                  {dates.map((date) => (
                    <th
                      key={date}
                      className={cn("min-w-[64px] px-1 py-2 text-center font-medium", holidays.has(date) && "bg-primary/10")}
                    >
                      {formatDayMonth(date)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {codes.map((code) => {
                  const days = byEmployee.get(code)!;
                  const firstRow = days.values().next().value as AttendanceRow | undefined;
                  return (
                    <tr key={code} className="border-t">
                      <td className="sticky left-0 z-10 bg-card px-2 py-1.5">
                        <div className="font-medium">{code}</div>
                        <div className="max-w-[120px] truncate text-muted-foreground">{names.get(code) ?? firstRow?.employeeName ?? "Không có trong danh mục"}</div>
                      </td>
                      {dates.map((date) => {
                        const row = days.get(date);
                        const severity = flagged.get(`${code}|${date}`);
                        return (
                          <td
                            key={date}
                            className={cn(
                              "px-1 py-1 text-center tabular-nums",
                              holidays.has(date) && "bg-primary/5",
                            )}
                          >
                            {row && (row.checkIn || row.checkOut) ? (
                              <div
                                className={cn(
                                  "rounded border px-1 py-0.5 leading-tight",
                                  severity === "error"
                                    ? "border-destructive bg-destructive/10"
                                    : severity === "warning"
                                      ? "border-amber-500 bg-amber-500/10"
                                      : "border-transparent",
                                )}
                              >
                                <div>{formatTime(row.checkIn)}</div>
                                <div className="text-muted-foreground">{formatTime(row.checkOut)}</div>
                              </div>
                            ) : (
                              <span className="text-muted-foreground/50">·</span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
