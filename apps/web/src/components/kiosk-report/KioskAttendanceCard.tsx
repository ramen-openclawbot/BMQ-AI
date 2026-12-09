import { useMemo, useState } from "react";
import { Clock3 } from "lucide-react";
import { AttendancePanel } from "@/components/payslip-portal/AttendancePanel";
import {
  createKioskReportAttendanceApi,
  KioskReportSessionExpiredError,
  type KioskReportAttendanceTodayPayload,
} from "@/lib/kiosk-report/attendance-api";
import {
  PayslipSessionExpiredError,
  type PayrollAttendanceSource,
} from "@/lib/payslip-portal/types";

const money = new Intl.NumberFormat("vi-VN");

function rethrow(error: unknown): never {
  if (error instanceof KioskReportSessionExpiredError) {
    throw new PayslipSessionExpiredError();
  }
  throw error;
}

export interface KioskAttendanceCardProps {
  onSessionExpired: (message: string) => void;
}

/**
 * "Chấm công hôm nay" on baocao.banhmique.vn. Reuses the luong.banhmique.vn
 * attendance panel (camera, consent, GPS) over the report-session endpoints,
 * and adds the month summary under it. Unmapped or disabled accounts get a
 * short notice instead of the panel; the daily report is never blocked.
 */
export function KioskAttendanceCard({ onSessionExpired }: KioskAttendanceCardProps) {
  const [payload, setPayload] = useState<KioskReportAttendanceTodayPayload | null>(null);

  const source = useMemo<PayrollAttendanceSource>(() => {
    const api = createKioskReportAttendanceApi();
    return {
      async getToday() {
        try {
          const data = await api.getToday();
          setPayload(data);
          return {
            employee: { code: data.employee.code ?? "", name: data.employee.name },
            gateEnabled: data.employee.mapped && data.gateEnabled,
            siteConfigured: data.siteConfigured,
            siteName: data.siteName,
            siteRadiusM: data.siteRadiusM,
            today: {
              workDate: data.today.workDate,
              status: data.today.status,
              message: data.today.message,
              events: data.today.events,
              consent: data.consent,
            },
            incompleteDays: [],
          };
        } catch (error) {
          return rethrow(error);
        }
      },
      async checkIn(input) {
        try {
          return await api.checkIn(input);
        } catch (error) {
          return rethrow(error);
        }
      },
      async acceptConsent(version) {
        try {
          return await api.acceptConsent(version);
        } catch (error) {
          return rethrow(error);
        }
      },
      async withdrawConsent() {
        try {
          return await api.withdrawConsent();
        } catch (error) {
          return rethrow(error);
        }
      },
    };
  }, []);

  const notice = payload && (!payload.employee.mapped || !payload.gateEnabled) ? payload.message : null;
  const showSummary = payload?.employee.mapped && payload.gateEnabled;

  return (
    <div className="mx-auto mb-4 max-w-md space-y-2 lg:mx-0" data-testid="kiosk-attendance">
      {notice ? (
        <div className="flex items-start gap-3 rounded-2xl border border-[#f0dfe5] bg-white px-4 py-3 text-sm text-[#69636b]">
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#fdeaf1] text-[#ec5b91]">
            <Clock3 className="h-4 w-4" />
          </span>
          <div>
            <p className="font-semibold text-[#20212d]">Chấm công hôm nay</p>
            <p className="mt-0.5">{notice}</p>
          </div>
        </div>
      ) : null}
      <AttendancePanel source={source} onSessionExpired={onSessionExpired} />
      {showSummary ? (
        <div className="flex items-center justify-between rounded-2xl border border-dashed border-[#f0dbe3] bg-white px-4 py-2.5 text-xs text-[#80566a]">
          <span>
            Tháng này: <b className="text-[#20212d]">{payload.monthWorkDays} công</b>
          </span>
          {payload.salary?.amountVnd != null ? (
            <span>
              Lương tạm tính: <b className="text-[#20212d]">{money.format(payload.salary.amountVnd)} đ</b>
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
