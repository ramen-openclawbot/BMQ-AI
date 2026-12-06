import { useMemo } from "react";
import PayslipPortal from "@/pages/PayslipPortal";
import { createPayslipApiSource } from "@/lib/payslip-portal/api";
import { createPayrollAttendanceApi } from "@/lib/payslip-portal/attendance-api";
import { createPayrollMissionApi } from "@/lib/payslip-portal/mission-api";
import { createPayrollShiftApi } from "@/lib/payslip-portal/shift-api";
import { createPayrollDeliveryApi } from "@/lib/payslip-portal/delivery-api";
import { createPayrollDeliveryTransferApi } from "@/lib/payslip-portal/delivery-transfer-api";
import { createPayrollSalaryApi } from "@/lib/payslip-portal/salary-api";

/** luong.banhmique.vn: the employee payslip + attendance portal against the live Edge Functions. */
export default function PayslipPortalHost() {
  const source = useMemo(() => createPayslipApiSource(), []);
  const attendance = useMemo(() => createPayrollAttendanceApi(), []);
  const missions = useMemo(() => createPayrollMissionApi(), []);
  const shifts = useMemo(() => createPayrollShiftApi(), []);
  const deliveries = useMemo(() => createPayrollDeliveryApi(), []);
  const deliveryTransfers = useMemo(() => createPayrollDeliveryTransferApi(), []);
  const salary = useMemo(() => createPayrollSalaryApi(), []);
  return <PayslipPortal source={source} attendance={attendance} missions={missions} shifts={shifts} deliveries={deliveries} deliveryTransfers={deliveryTransfers} salary={salary} />;
}
