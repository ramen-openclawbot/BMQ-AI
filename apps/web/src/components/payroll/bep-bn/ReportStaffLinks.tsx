import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import type { PayrollEmployee } from "@/lib/payroll-bn/types";

interface ReportStaffLink {
  id: string;
  full_name: string | null;
  active: boolean;
  location_name: string | null;
  payroll_employee_code: string | null;
}

type RpcClient = {
  rpc(name: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }>;
};
const client = supabase as unknown as RpcClient;

/**
 * Links each baocao.banhmique.vn report account to a payroll employee code, so
 * point-of-sale staff can check in on the report page. Owner / payroll.edit.
 */
export function ReportStaffLinks({ employees }: { employees: PayrollEmployee[] }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [saving, setSaving] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ["kiosk-report-staff-payroll-links"],
    queryFn: async (): Promise<ReportStaffLink[]> => {
      const { data, error } = await client.rpc("list_kiosk_report_staff_payroll_links");
      if (error) throw new Error(error.message);
      const staff = (data as { staff?: ReportStaffLink[] } | null)?.staff ?? [];
      return staff.filter((row) => row.active);
    },
  });

  const save = async (staffId: string, code: string | null) => {
    setSaving(staffId);
    const { error } = await client.rpc("set_kiosk_report_staff_payroll_employee", {
      p_staff_id: staffId,
      p_employee_code: code,
    });
    setSaving(null);
    if (error) {
      toast({
        title: "Không gắn được",
        description: /already_linked/.test(error.message) ? "Mã nhân viên này đã gắn cho tài khoản khác." : error.message,
        variant: "destructive",
      });
      return;
    }
    toast({ title: code ? "Đã gắn mã nhân viên" : "Đã bỏ gắn" });
    void queryClient.invalidateQueries({ queryKey: ["kiosk-report-staff-payroll-links"] });
  };

  const rows = query.data ?? [];
  if (query.isLoading || rows.length === 0) return null;
  const sorted = [...employees].sort((a, b) => a.name.localeCompare(b.name, "vi"));

  return (
    <div className="rounded-2xl border bg-card p-4 text-sm">
      <div className="mb-3 flex items-center gap-2">
        <Link2 className="h-4 w-4 text-muted-foreground" />
        <p className="font-semibold">Tài khoản trang báo cáo (baocao.banhmique.vn)</p>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">
        Gắn mỗi tài khoản báo cáo với một nhân viên trong bảng lương để nhân viên điểm bán chấm công ngay trên trang báo cáo.
      </p>
      <div className="divide-y">
        {rows.map((row) => (
          <div key={row.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2">
            <div className="min-w-[10rem] flex-1">
              <p className="truncate font-medium">{row.full_name ?? "—"}</p>
              <p className="truncate text-xs text-muted-foreground">{row.location_name ?? "—"}</p>
            </div>
            <select
              aria-label={`Nhân viên lương của ${row.full_name ?? ""}`}
              className="h-8 max-w-[12rem] rounded-md border bg-background px-2 text-xs"
              value={row.payroll_employee_code ?? ""}
              disabled={saving === row.id}
              onChange={(event) => void save(row.id, event.target.value || null)}
            >
              <option value="">Chưa gắn</option>
              {row.payroll_employee_code && !sorted.some((e) => e.code === row.payroll_employee_code) ? (
                <option value={row.payroll_employee_code}>{row.payroll_employee_code}</option>
              ) : null}
              {sorted.map((employee) => (
                <option key={employee.code} value={employee.code}>
                  {employee.name} · {employee.code}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>
    </div>
  );
}
