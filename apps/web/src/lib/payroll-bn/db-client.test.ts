import assert from "node:assert/strict";
import test from "node:test";

import {
  addAdjustment,
  addDeliveryExtra,
  createPeriod,
  deleteDeliveryExtra,
  getDeliveryUnitsByDay,
  describeDbError,
  deleteEmployeeBankAccount,
  deleteEmployeeContact,
  deleteEmployeeShift,
  ensurePeriodForRows,
  fetchEmployeeBankAccounts,
  fetchEmployeeContacts,
  fetchPublishedPayslipCount,
  getCurrentPeriod,
  getPeriodScheduleSummary,
  importAttendance,
  importGpsAttendance,
  listEmployeeShifts,
  listIssueReviews,
  listPeriods,
  loadPeriodData,
  loadPreviousCatalog,
  lockPeriod,
  normalizePayslipPhone,
  normalizeShiftStart,
  openPeriod,
  previewGpsAttendance,
  publishPayslips,
  setAttendanceApproved,
  setDeliveryUnitBase,
  setPeriodStandardDays,
  syncGpsAttendanceForPeriod,
  upsertEmployee,
  upsertEmployeeBankAccount,
  upsertEmployeeContact,
  upsertEmployeeShift,
  upsertIssueReview,
} from "./db-client.ts";
import { normalizeDeliveryUnits } from "./db-client.ts";
import type { BepBnClient } from "./db-client.ts";
import type { AttendanceRow, PayrollEmployee } from "./types.ts";
import type { PayslipRecord } from "./payslip.ts";

// ---------------------------------------------------------------------------
// Minimal fake Supabase client
// ---------------------------------------------------------------------------

interface FakeResult {
  data: unknown;
  error: { code?: string; message?: string } | null;
}

type TableHandler = (
  op: string,
  payload: unknown,
  options: unknown,
  filters: [string, unknown][],
) => FakeResult;
type RpcHandler = (args: Record<string, unknown> | undefined) => FakeResult;

interface FakeClientOptions {
  tables?: Record<string, TableHandler>;
  rpc?: Record<string, RpcHandler>;
  calls?: { table: string; op: string }[];
}

function createFakeClient(options: FakeClientOptions = {}): BepBnClient {
  const calls = options.calls;

  const from = (table: string) => {
    let op: string | null = null;
    let payload: unknown;
    let upsertOptions: unknown;
    const filters: [string, unknown][] = [];

    const run = (): FakeResult => {
      const effectiveOp = op ?? "select";
      if (calls) calls.push({ table, op: effectiveOp });
      const handler = options.tables?.[table];
      return handler
        ? handler(effectiveOp, payload, upsertOptions, filters)
        : { data: [], error: null };
    };

    const query: any = {
      select: () => {
        op = op ?? "select";
        return query;
      },
      insert: (values: unknown) => {
        op = "insert";
        payload = values;
        return query;
      },
      upsert: (values: unknown, settings?: unknown) => {
        op = "upsert";
        payload = values;
        upsertOptions = settings;
        return query;
      },
      update: (values: unknown) => {
        op = "update";
        payload = values;
        return query;
      },
      delete: () => {
        op = "delete";
        return query;
      },
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        return query;
      },
      order: () => query,
      limit: () => query,
      maybeSingle: () => Promise.resolve(run()),
      single: () => Promise.resolve(run()),
      then: (resolve: (value: FakeResult) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(run()).then(resolve, reject),
    };

    return query;
  };

  const rpc = (name: string, args?: Record<string, unknown>) => {
    if (calls) calls.push({ table: `rpc:${name}`, op: "rpc" });
    const handler = options.rpc?.[name];
    return Promise.resolve(handler ? handler(args) : { data: null, error: null });
  };

  return { from, rpc } as unknown as BepBnClient;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const DOMAIN_ROW: AttendanceRow = {
  employeeCode: "E01",
  employeeName: "Nguyễn Văn A",
  date: "2026-08-03",
  checkIn: "08:00:00",
  checkOut: "17:30:00",
  department: "Bếp bánh",
};

const DOMAIN_EMPLOYEE: PayrollEmployee = {
  code: "E01",
  name: "Nguyễn Văn A",
  group: "Bếp bánh",
  employmentType: "official",
  monthlySalary: 10000000,
  hourlyRate: null,
  overtimeRate: 30000,
  allowance: 500000,
  standardDaysOverride: null,
  startDate: "2025-01-01",
  endDate: null,
};

const PERIOD_ROW = {
  id: "period-1",
  period_code: "T08.2026",
  period_name: "Tháng 8/2026",
  date_from: "2026-08-01",
  date_to: "2026-08-31",
  default_standard_days: 26,
  standard_days_by_group: { "Văn phòng": 22 },
  holidays: [],
  rules_config: {},
  status: "draft",
  attendance_approved_at: null,
  attendance_approved_by: null,
};

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

test("listPeriods maps rows into summary objects", async () => {
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: (op) => {
        assert.equal(op, "select");
        return {
          data: [
            PERIOD_ROW,
            { ...PERIOD_ROW, id: "period-2", period_code: "T09.2026", status: "locked" },
          ],
          error: null,
        };
      },
    },
  });

  const periods = await listPeriods(client);
  assert.deepEqual(periods, [
    {
      id: "period-1",
      code: "T08.2026",
      name: "Tháng 8/2026",
      dateFrom: "2026-08-01",
      dateTo: "2026-08-31",
      status: "draft",
    },
    {
      id: "period-2",
      code: "T09.2026",
      name: "Tháng 8/2026",
      dateFrom: "2026-08-01",
      dateTo: "2026-08-31",
      status: "locked",
    },
  ]);
});

test("loadPeriodData maps the period, catalogue, attendance, imports and adjustments", async () => {
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: () => ({ data: PERIOD_ROW, error: null }),
      payroll_bn_period_employees: () => ({
        data: [
          {
            id: "employee-1",
            period_id: "period-1",
            employee_code: "E01",
            employee_name: "Nguyễn Văn A",
            group_name: "Bếp bánh",
            employment_type: "official",
            monthly_salary: "10000000",
            hourly_rate: null,
            overtime_rate: 30000,
            allowance: 500000,
            standard_days_override: null,
            start_date: "2025-01-01",
            end_date: null,
          },
        ],
        error: null,
      }),
      payroll_bn_attendance_rows: () => ({
        data: [
          {
            id: "row-1",
            period_id: "period-1",
            employee_code: "E01",
            employee_name: "Nguyễn Văn A",
            work_date: "2026-08-03",
            check_in: "08:00:00",
            check_out: "17:30:00",
            department: "Bếp bánh",
          },
        ],
        error: null,
      }),
      payroll_bn_attendance_imports: () => ({
        data: [
          {
            id: "import-1",
            period_id: "period-1",
            file_name: "T08.xlsx",
            sha256: "a".repeat(64),
            row_count: 12,
            imported_at: "2026-09-01T00:00:00.000Z",
          },
        ],
        error: null,
      }),
      payroll_bn_adjustments: () => ({
        data: [
          {
            id: "adjustment-1",
            period_id: "period-1",
            employee_code: "E01",
            field: "work_days",
            old_value: 25,
            new_value: 26.5,
            reason: "Chốt lương",
            actor: "12345678-90ab-cdef-1234-567890abcdef",
            created_at: "2026-09-01T03:04:05.000Z",
          },
        ],
        error: null,
      }),
    },
  });

  const data = await loadPeriodData(client, "period-1");
  assert.ok(data);
  assert.equal(data.id, "period-1");
  assert.equal(data.period.code, "T08.2026");
  assert.deepEqual(data.measures, {});
  assert.equal(data.attendanceApprovedAt, null);
  assert.equal(data.employees.length, 1);
  assert.equal(data.employees[0].code, "E01");
  assert.equal(data.rows.length, 1);
  assert.equal(data.rows[0].checkIn, "08:00:00");
  assert.deepEqual(data.imports, [
    {
      id: "import-1",
      fileName: "T08.xlsx",
      sha256: "a".repeat(64),
      rowCount: 12,
      importedAt: "2026-09-01T00:00:00.000Z",
      source: "machine",
    },
  ]);
  assert.equal(data.adjustments[0].actor, "12345678");
});

test("loadPeriodData returns null when the period does not exist", async () => {
  const client = createFakeClient({
    tables: { payroll_bn_periods: () => ({ data: null, error: null }) },
  });

  assert.equal(await loadPeriodData(client, "missing"), null);
});

test("loadPeriodData applies confirmed mission bonuses by employee code", async () => {
  const calls: { table: string; op: string }[] = [];
  const client = createFakeClient({
    calls,
    tables: {
      payroll_bn_periods: () => ({ data: PERIOD_ROW, error: null }),
      payroll_bn_period_employees: () => ({
        data: [
          {
            id: "employee-1",
            period_id: "period-1",
            employee_code: "E01",
            employee_name: "Nguyễn Văn A",
            group_name: "Bếp bánh",
            employment_type: "official",
            monthly_salary: "10000000",
            hourly_rate: null,
            overtime_rate: 30000,
            allowance: 500000,
            standard_days_override: null,
            start_date: "2025-01-01",
            end_date: null,
          },
        ],
        error: null,
      }),
    },
    rpc: {
      list_payroll_mission_bonus_for_period: (args) => {
        assert.equal(args?.p_period_id, "period-1");
        return {
          data: [
            { employee_code: "E01", amount_vnd: "250000" },
            { employee_code: "NOT-IN-PERIOD", amount_vnd: 999 },
          ],
          error: null,
        };
      },
    },
  });

  const data = await loadPeriodData(client, "period-1");
  assert.ok(data);
  assert.equal(data.employees.length, 1);
  assert.equal(data.employees[0].missionBonus, 250000);
  assert.ok(
    calls.some((call) => call.table === "rpc:list_payroll_mission_bonus_for_period"),
  );
});

test("loadPeriodData never adds a mission bonus to a locked period", async () => {
  const calls: { table: string; op: string }[] = [];
  const client = createFakeClient({
    calls,
    tables: {
      payroll_bn_periods: () => ({ data: { ...PERIOD_ROW, status: "locked" }, error: null }),
      payroll_bn_period_employees: () => ({
        data: [
          {
            id: "employee-1",
            period_id: "period-1",
            employee_code: "E01",
            employee_name: "Nguyễn Văn A",
            group_name: "Bếp bánh",
            employment_type: "official",
            monthly_salary: "10000000",
            hourly_rate: null,
            overtime_rate: 30000,
            allowance: 500000,
            standard_days_override: null,
            start_date: "2025-01-01",
            end_date: null,
          },
        ],
        error: null,
      }),
    },
    rpc: {
      list_payroll_mission_bonus_for_period: () => {
        throw new Error("a locked period must keep its stored snapshot");
      },
    },
  });

  const data = await loadPeriodData(client, "period-1");
  assert.ok(data);
  assert.equal(data.period.status, "locked");
  assert.equal(data.employees[0].missionBonus, undefined);
  assert.ok(
    !calls.some((call) => call.table === "rpc:list_payroll_mission_bonus_for_period"),
  );
});

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

test("importAttendance reports a duplicate file as alreadyImported", async () => {
  const sha256 = "a".repeat(64);
  const client = createFakeClient({
    rpc: {
      payroll_bn_import_attendance: (args) => {
        assert.equal(args?._period_id, "period-1");
        assert.equal(args?._sha256, sha256);
        assert.equal(args?._file_name, "T08.xlsx");
        assert.deepEqual(args?._rows, [
          {
            employee_code: "E01",
            employee_name: "Nguyễn Văn A",
            work_date: "2026-08-03",
            check_in: "08:00:00",
            check_out: "17:30:00",
            department: "Bếp bánh",
            shift: null,
            late_minutes: null,
            early_minutes: null,
          },
        ]);
        return { data: [{ import_id: "import-1", inserted_rows: 0, already_imported: true }], error: null };
      },
    },
  });

  const result = await importAttendance(client, {
    periodId: "period-1",
    fileName: "T08.xlsx",
    sha256,
    rows: [DOMAIN_ROW],
  });

  assert.deepEqual(result, { alreadyImported: true, insertedRows: 0 });
});

test("importAttendance returns the inserted row count for a new file", async () => {
  const client = createFakeClient({
    rpc: {
      payroll_bn_import_attendance: () => ({
        data: [{ import_id: "import-2", inserted_rows: 12, already_imported: false }],
        error: null,
      }),
    },
  });

  const result = await importAttendance(client, {
    periodId: "period-1",
    fileName: "T08.xlsx",
    sha256: "a".repeat(64),
    rows: [DOMAIN_ROW],
  });

  assert.deepEqual(result, { alreadyImported: false, insertedRows: 12 });
});

test("importAttendance turns a locked-period error into a Vietnamese message", async () => {
  const client = createFakeClient({
    rpc: {
      payroll_bn_import_attendance: () => ({
        data: null,
        error: { code: "55006", message: "payroll_bn_period_locked" },
      }),
    },
  });

  await assert.rejects(
    () =>
      importAttendance(client, {
        periodId: "period-1",
        fileName: "T08.xlsx",
        sha256: "a".repeat(64),
        rows: [DOMAIN_ROW],
      }),
    /Kỳ lương đã chốt, không thể thay đổi\./,
  );
});

// ---------------------------------------------------------------------------
// Adjustments
// ---------------------------------------------------------------------------

test("addAdjustment rejects an empty reason before calling the DB", async () => {
  const calls: { table: string; op: string }[] = [];
  const client = createFakeClient({
    calls,
    tables: {
      payroll_bn_adjustments: () => {
        throw new Error("the DB must not be called");
      },
    },
  });

  await assert.rejects(
    () =>
      addAdjustment(client, "period-1", {
        employeeCode: "E01",
        field: "work_days",
        value: 24,
        reason: "   ",
      }),
    /Bắt buộc ghi lý do điều chỉnh\./,
  );

  assert.equal(calls.length, 0);
});

test("addAdjustment trims the reason and inserts the adjustment", async () => {
  let inserted: Record<string, unknown> | null = null;
  const calls: { table: string; op: string }[] = [];
  const client = createFakeClient({
    calls,
    tables: {
      payroll_bn_adjustments: (op, payload) => {
        assert.equal(op, "insert");
        inserted = payload as Record<string, unknown>;
        return { data: null, error: null };
      },
    },
  });

  await addAdjustment(client, "period-1", {
    employeeCode: "E01",
    field: "exclude_overtime",
    value: null,
    reason: "  Chốt lương  ",
  });

  assert.deepEqual(inserted, {
    period_id: "period-1",
    employee_code: "E01",
    field: "exclude_overtime",
    new_value: null,
    reason: "Chốt lương",
  });
  assert.deepEqual(calls, [
    { table: "payroll_bn_period_employees", op: "select" },
    { table: "payroll_bn_adjustments", op: "insert" },
  ]);
});

// ---------------------------------------------------------------------------
// Lock / create / upsert
// ---------------------------------------------------------------------------

test("lockPeriod reports a permission error", async () => {
  const client = createFakeClient({
    rpc: {
      payroll_bn_set_period_locked: () => ({
        data: null,
        error: { code: "42501", message: "insufficient_privilege: owner required" },
      }),
    },
  });

  await assert.rejects(() => lockPeriod(client, "period-1"), /Bạn không có quyền thực hiện thao tác này\./);
});

test("createPeriod returns the new id and sends the insert row", async () => {
  let inserted: Record<string, unknown> | null = null;
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: (op, payload) => {
        assert.equal(op, "insert");
        inserted = payload as Record<string, unknown>;
        return { data: { id: "new-period" }, error: null };
      },
    },
  });

  const id = await createPeriod(client, {
    code: "T10.2026",
    name: "Tháng 10/2026",
    dateFrom: "2026-10-01",
    dateTo: "2026-10-31",
    standardDaysByGroup: { "Văn phòng": 22, "Bếp bánh": 27, "Bếp Tân Tạo": 26, "Bán hàng": 26, "Kho BN": 27, "Giao hàng": 26 },
    holidays: ["2026-10-01"],
  });

  assert.equal(id, "new-period");
  assert.deepEqual(inserted, {
    period_code: "T10.2026",
    period_name: "Tháng 10/2026",
    date_from: "2026-10-01",
    date_to: "2026-10-31",
    standard_days_by_group: { "Văn phòng": 22, "Bếp bánh": 27, "Bếp Tân Tạo": 26, "Bán hàng": 26, "Kho BN": 27, "Giao hàng": 26 },
    holidays: ["2026-10-01"],
  });
});

test("upsertEmployee upserts on period_id + employee_code", async () => {
  let upserted: Record<string, unknown> | null = null;
  let settings: unknown = null;
  const client = createFakeClient({
    tables: {
      payroll_bn_period_employees: (op, payload, options) => {
        assert.equal(op, "upsert");
        upserted = payload as Record<string, unknown>;
        settings = options;
        return { data: null, error: null };
      },
    },
  });

  await upsertEmployee(client, "period-1", DOMAIN_EMPLOYEE);

  assert.equal(upserted?.period_id, "period-1");
  assert.equal(upserted?.employee_code, "E01");
  assert.equal(upserted?.monthly_salary, 10000000);
  assert.equal(upserted && "daily_rate" in upserted, false);
  assert.deepEqual(settings, { onConflict: "period_id,employee_code" });
});

// ---------------------------------------------------------------------------
// Error messages
// ---------------------------------------------------------------------------

test("describeDbError maps lock, permission, missing period and duplicate day", () => {
  assert.equal(
    describeDbError({ code: "55006", message: "payroll_bn_period_locked" }),
    "Kỳ lương đã chốt, không thể thay đổi.",
  );
  assert.equal(
    describeDbError({ code: "42501", message: "insufficient_privilege: payroll edit required" }),
    "Bạn không có quyền thực hiện thao tác này.",
  );
  assert.equal(
    describeDbError({ code: "P0002", message: "payroll_bn_period_not_found" }),
    "Không tìm thấy kỳ lương.",
  );
  assert.equal(
    describeDbError({ code: "23505", message: "payroll_bn_duplicate_employee_day" }),
    "Trùng ngày chấm công của cùng một nhân viên trong file.",
  );
  assert.equal(
    describeDbError({ code: "22023", message: "payroll_bn_date_out_of_period_or_missing_key" }),
    "Có dòng chấm công nằm ngoài khoảng ngày của kỳ hoặc thiếu mã nhân viên/ngày.",
  );
});

// ---------------------------------------------------------------------------
// Issue reviews / attendance approval
// ---------------------------------------------------------------------------

test("loadPeriodData exposes the attendance approval timestamp", async () => {
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: () => ({
        data: { ...PERIOD_ROW, attendance_approved_at: "2026-09-02T10:00:00.000Z" },
        error: null,
      }),
      payroll_bn_period_employees: () => ({ data: [], error: null }),
      payroll_bn_attendance_rows: () => ({ data: [], error: null }),
      payroll_bn_attendance_imports: () => ({ data: [], error: null }),
      payroll_bn_adjustments: () => ({ data: [], error: null }),
    },
  });

  const data = await loadPeriodData(client, "period-1");
  assert.equal(data?.attendanceApprovedAt, "2026-09-02T10:00:00.000Z");
});

test("listIssueReviews maps rows and orders by work date", async () => {
  const client = createFakeClient({
    tables: {
      payroll_bn_issue_reviews: (op) => {
        assert.equal(op, "select");
        return {
          data: [
            {
              id: "review-1",
              period_id: "period-1",
              employee_code: "E01",
              work_date: "2026-09-03",
              issue_code: "missing_check_out",
              decision: "excluded",
              note: "chốt lương",
            },
          ],
          error: null,
        };
      },
    },
  });

  assert.deepEqual(await listIssueReviews(client, "period-1"), [
    {
      employeeCode: "E01",
      workDate: "2026-09-03",
      issueCode: "missing_check_out",
      decision: "excluded",
      note: "chốt lương",
    },
  ]);
});

test("upsertIssueReview trims the note and upserts on the unique key", async () => {
  let payload: Record<string, unknown> | null = null;
  let settings: unknown = null;
  const client = createFakeClient({
    tables: {
      payroll_bn_issue_reviews: (op, values, options) => {
        assert.equal(op, "upsert");
        payload = values as Record<string, unknown>;
        settings = options;
        return { data: null, error: null };
      },
    },
  });

  await upsertIssueReview(client, "period-1", {
    employeeCode: "E01",
    workDate: "2026-09-03",
    issueCode: "missing_check_out",
    decision: "excluded",
    note: "  chốt lương  ",
  });

  assert.deepEqual(payload, {
    period_id: "period-1",
    employee_code: "E01",
    work_date: "2026-09-03",
    issue_code: "missing_check_out",
    decision: "excluded",
    note: "chốt lương",
  });
  assert.deepEqual(settings, {
    onConflict: "period_id,employee_code,work_date,issue_code",
  });
});

test("upsertIssueReview rejects an exclusion without a note before calling the DB", async () => {
  const calls: { table: string; op: string }[] = [];
  const client = createFakeClient({
    calls,
    tables: {
      payroll_bn_issue_reviews: () => {
        throw new Error("the DB must not be called");
      },
    },
  });

  await assert.rejects(
    () =>
      upsertIssueReview(client, "period-1", {
        employeeCode: "E01",
        workDate: "2026-09-03",
        issueCode: "missing_check_out",
        decision: "excluded",
        note: "   ",
      }),
    /Bắt buộc ghi ghi chú khi loại bỏ dòng chấm công\./,
  );

  assert.equal(calls.length, 0);
});

test("setAttendanceApproved forwards the period and the flag to the RPC", async () => {
  let args: Record<string, unknown> | undefined;
  const client = createFakeClient({
    rpc: {
      payroll_bn_set_attendance_approved: (input) => {
        args = input;
        return { data: null, error: null };
      },
    },
  });

  await setAttendanceApproved(client, "period-1", true);
  assert.deepEqual(args, { _period_id: "period-1", _approved: true });

  await setAttendanceApproved(client, "period-1", false);
  assert.deepEqual(args, { _period_id: "period-1", _approved: false });
});

test("setAttendanceApproved sends the loaded import marker when provided", async () => {
  let args: Record<string, unknown> | undefined;
  const client = createFakeClient({
    rpc: {
      payroll_bn_set_attendance_approved: (input) => {
        args = input;
        return { data: null, error: null };
      },
    },
  });

  await setAttendanceApproved(
    client,
    "period-1",
    true,
    "2026-12-10T05:10:00.000Z",
  );
  assert.deepEqual(args, {
    _period_id: "period-1",
    _approved: true,
    _known_imported_at: "2026-12-10T05:10:00.000Z",
  });

  await setAttendanceApproved(client, "period-1", true, null);
  assert.deepEqual(args, {
    _period_id: "period-1",
    _approved: true,
    _known_imported_at: null,
  });
});

test("setAttendanceApproved explains a stale-data rejection", async () => {
  const client = createFakeClient({
    rpc: {
      payroll_bn_set_attendance_approved: () => ({
        data: null,
        error: { code: "40001", message: "payroll_bn_attendance_data_changed" },
      }),
    },
  });

  await assert.rejects(
    () => setAttendanceApproved(client, "period-1", true, null),
    /Dữ liệu chấm công vừa thay đổi\. Vui lòng tải lại và kiểm tra trước khi duyệt\./,
  );
});

test("setPeriodStandardDays updates only an open period with the chosen days", async () => {
  let payload: unknown;
  let filters: [string, unknown][] = [];
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: (op, values, _settings, applied) => {
        assert.equal(op, "update");
        payload = values;
        filters = applied ?? [];
        return { data: [{ id: "period-1" }], error: null };
      },
    },
  });

  await setPeriodStandardDays(client, "period-1", { "Văn phòng": 22, "Bếp bánh": 27, "Kho BN": 27, "Giao hàng": 26 });
  assert.deepEqual(payload, { standard_days_by_group: { "Văn phòng": 22, "Bếp bánh": 27, "Kho BN": 27, "Giao hàng": 26 } });
  assert.deepEqual(filters, [
    ["id", "period-1"],
    ["status", "draft"],
  ]);
});

test("setPeriodStandardDays rejects invalid days before writing", async () => {
  const calls: { table: string; op: string }[] = [];
  const client = createFakeClient({ calls });
  await assert.rejects(() => setPeriodStandardDays(client, "p", { "Bếp bánh": 0 }), /lớn hơn 0/);
  await assert.rejects(() => setPeriodStandardDays(client, "p", { "Bếp bánh": 32 }), /không quá 31/);
  await assert.rejects(() => setPeriodStandardDays(client, "p", { "Bếp bánh": Number.NaN }), /lớn hơn 0/);
  await assert.rejects(() => setPeriodStandardDays(client, "p", {}), /Chưa nhập/);
  assert.equal(calls.length, 0);
});

test("setPeriodStandardDays fails when no open period was updated", async () => {
  const client = createFakeClient({
    tables: { payroll_bn_periods: () => ({ data: [], error: null }) },
  });
  await assert.rejects(() => setPeriodStandardDays(client, "locked", { "Bếp bánh": 27 }), /đã chốt/);
});

// ---------------------------------------------------------------------------
// Previous catalogue / period discovery
// ---------------------------------------------------------------------------

test("loadPreviousCatalog returns the catalogue of the latest earlier period", async () => {
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: () => ({
        data: [
          { id: "period-2", date_from: "2026-09-01" },
          { id: "period-1", date_from: "2026-08-01" },
        ],
        error: null,
      }),
      payroll_bn_period_employees: () => ({
        data: [
          {
            period_id: "period-1",
            employee_code: "E01",
            employee_name: "Nguyễn Văn A",
            group_name: "Bếp bánh",
            employment_type: "official",
            monthly_salary: 10000000,
            hourly_rate: null,
            overtime_rate: 30000,
            allowance: 500000,
            standard_days_override: null,
            start_date: "2025-01-01",
            end_date: null,
          },
        ],
        error: null,
      }),
    },
  });

  const catalog = await loadPreviousCatalog(client, "period-2");
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].code, "E01");
  assert.equal(catalog[0].monthlySalary, 10000000);
  // Mapped against the previous period's start date, so the row is still active.
  assert.equal(catalog[0].terminated, false);
});

test("loadPreviousCatalog returns [] when there is no earlier period", async () => {
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: () => ({
        data: [{ id: "period-1", date_from: "2026-08-01" }],
        error: null,
      }),
    },
  });

  assert.deepEqual(await loadPreviousCatalog(client, "period-1"), []);
});

test("ensurePeriodForRows returns the existing period for the month", async () => {
  let inserted = false;
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: (op) => {
        if (op === "insert") {
          inserted = true;
          return { data: { id: "created" }, error: null };
        }
        return { data: { id: "existing-period" }, error: null };
      },
    },
  });

  const id = await ensurePeriodForRows(client, [DOMAIN_ROW]);
  assert.equal(id, "existing-period");
  assert.equal(inserted, false);
});

test("ensurePeriodForRows creates the period with the derived code and standard days", async () => {
  let payload: Record<string, unknown> | null = null;
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: (op, values) => {
        if (op === "insert") {
          payload = values as Record<string, unknown>;
          return { data: { id: "new-period" }, error: null };
        }
        return { data: null, error: null };
      },
    },
  });

  const id = await ensurePeriodForRows(client, [
    { ...DOMAIN_ROW, date: "2026-09-03" },
    { ...DOMAIN_ROW, date: "2026-09-27" },
  ]);

  assert.equal(id, "new-period");
  assert.deepEqual(payload, {
    period_code: "T09.2026",
    period_name: "Kỳ lương tháng 09/2026 — Bếp BN",
    date_from: "2026-09-01",
    date_to: "2026-09-30",
    standard_days_by_group: { "Văn phòng": 22, "Bếp bánh": 26, "Bếp Tân Tạo": 26, "Bán hàng": 26, "Kho BN": 26, "Giao hàng": 26 },
    holidays: [],
  });
});

test("ensurePeriodForRows rejects rows spanning two months", async () => {
  const client = createFakeClient({});
  await assert.rejects(
    () =>
      ensurePeriodForRows(client, [
        { ...DOMAIN_ROW, date: "2026-09-30" },
        { ...DOMAIN_ROW, date: "2026-10-01" },
      ]),
    /trải qua nhiều tháng/,
  );
});

test("ensurePeriodForRows rejects an empty file", async () => {
  const client = createFakeClient({});
  await assert.rejects(() => ensurePeriodForRows(client, []), /Không có ngày chấm công/);
});

// ---------------------------------------------------------------------------
// Payslip portal: contacts + publishing
// ---------------------------------------------------------------------------

const SAMPLE_PAYSLIP: PayslipRecord = {
  employee_code: "E01",
  employee_name: "Nguyễn Văn A",
  group_name: "Bếp bánh",
  period_name: "Kỳ lương tháng 09/2026 — Bếp BN",
  date_from: "2026-09-01",
  date_to: "2026-09-30",
  net_pay: 7192000,
  note: "Chốt lương",
  lines: [{ key: "gross_pay", label: "Tổng thu nhập", value: 7192307.69, unit: "vnd" }],
};

test("normalizePayslipPhone accepts Vietnamese mobiles and rejects the rest", () => {
  assert.equal(normalizePayslipPhone("0901234567"), "84901234567");
  assert.equal(normalizePayslipPhone("+84 90 123 4567"), "84901234567");
  assert.equal(normalizePayslipPhone("84901234567"), "84901234567");
  assert.equal(normalizePayslipPhone("0084901234567"), "84901234567");
  assert.equal(normalizePayslipPhone("0281234567"), null); // landline prefix
  assert.equal(normalizePayslipPhone("12345"), null);
  assert.equal(normalizePayslipPhone(""), null);
});

test("fetchEmployeeContacts maps rows and orders by code", async () => {
  let ordered = false;
  const client = createFakeClient({
    tables: {
      payroll_bn_employee_contacts: (op) => {
        assert.equal(op, "select");
        ordered = true;
        return {
          data: [
            { employee_code: "E01", phone_normalized: "84901234567", active: true },
            { employee_code: "E02", phone_normalized: "84987654321", active: false },
          ],
          error: null,
        };
      },
    },
  });

  assert.deepEqual(await fetchEmployeeContacts(client), [
    { employeeCode: "E01", phone: "84901234567", active: true },
    { employeeCode: "E02", phone: "84987654321", active: false },
  ]);
  assert.equal(ordered, true);
});

test("upsertEmployeeContact normalises the phone and upserts on employee_code", async () => {
  let payload: Record<string, unknown> | null = null;
  let settings: unknown = null;
  const client = createFakeClient({
    tables: {
      payroll_bn_employee_contacts: (op, values, options) => {
        assert.equal(op, "upsert");
        payload = values as Record<string, unknown>;
        settings = options;
        return { data: null, error: null };
      },
    },
  });

  await upsertEmployeeContact(client, { employeeCode: " E01 ", phone: "090 123 4567", active: true });

  assert.deepEqual(payload, {
    employee_code: "E01",
    phone_normalized: "84901234567",
    active: true,
  });
  assert.deepEqual(settings, { onConflict: "employee_code" });
});

test("upsertEmployeeContact rejects invalid input before calling the DB", async () => {
  const calls: { table: string; op: string }[] = [];
  const client = createFakeClient({
    calls,
    tables: {
      payroll_bn_employee_contacts: () => {
        throw new Error("the DB must not be called");
      },
    },
  });

  await assert.rejects(
    () => upsertEmployeeContact(client, { employeeCode: "E01", phone: "abc", active: true }),
    /Số điện thoại không hợp lệ/,
  );
  assert.equal(calls.length, 0);
});

test("deleteEmployeeContact deletes the contact by employee_code", async () => {
  let filters: [string, unknown][] = [];
  const client = createFakeClient({
    tables: {
      payroll_bn_employee_contacts: (op, _payload, _options, received) => {
        assert.equal(op, "delete");
        filters = received;
        return { data: null, error: null };
      },
    },
  });

  await deleteEmployeeContact(client, "E01");
  assert.deepEqual(filters, [["employee_code", "E01"]]);
});

test("listEmployeeShifts maps rows to HH:MM and orders by code", async () => {
  let ordered = false;
  const client = createFakeClient({
    tables: {
      payroll_bn_employee_shifts: (op) => {
        assert.equal(op, "select");
        ordered = true;
        return {
          data: [
            { employee_code: "E01", shift_start: "08:00:00" },
            { employee_code: "E02", shift_start: "07:30:00" },
          ],
          error: null,
        };
      },
    },
  });

  assert.deepEqual(await listEmployeeShifts(client), [
    { employeeCode: "E01", shiftStart: "08:00" },
    { employeeCode: "E02", shiftStart: "07:30" },
  ]);
  assert.equal(ordered, true);
});

test("normalizeShiftStart accepts HH:MM and rejects invalid times", () => {
  assert.equal(normalizeShiftStart("08:00"), "08:00");
  assert.equal(normalizeShiftStart(" 00:00 "), "00:00");
  assert.equal(normalizeShiftStart("23:59"), "23:59");

  for (const invalid of ["7h", "25:00", "24:00", "08:60", "8:00", "07:00:00", ""]) {
    assert.equal(normalizeShiftStart(invalid), null, `must reject ${JSON.stringify(invalid)}`);
  }
});

test("upsertEmployeeShift validates and upserts on employee_code", async () => {
  let payload: Record<string, unknown> | null = null;
  let settings: unknown = null;
  const client = createFakeClient({
    tables: {
      payroll_bn_employee_shifts: (op, values, options) => {
        assert.equal(op, "upsert");
        payload = values as Record<string, unknown>;
        settings = options;
        return { data: null, error: null };
      },
    },
  });

  await upsertEmployeeShift(client, { employeeCode: " E01 ", shiftStart: " 08:00 " });

  assert.deepEqual(payload, { employee_code: "E01", shift_start: "08:00" });
  assert.deepEqual(settings, { onConflict: "employee_code" });
});

test("upsertEmployeeShift rejects invalid times before calling the DB", async () => {
  const calls: { table: string; op: string }[] = [];
  const client = createFakeClient({
    calls,
    tables: {
      payroll_bn_employee_shifts: () => {
        throw new Error("the DB must not be called");
      },
    },
  });

  for (const shiftStart of ["7h", "25:00"]) {
    await assert.rejects(
      () => upsertEmployeeShift(client, { employeeCode: "E01", shiftStart }),
      /Giờ vào ca không hợp lệ/,
    );
  }
  assert.equal(calls.length, 0);
});

test("deleteEmployeeShift deletes the shift by employee_code", async () => {
  let filters: [string, unknown][] = [];
  const client = createFakeClient({
    tables: {
      payroll_bn_employee_shifts: (op, _payload, _options, received) => {
        assert.equal(op, "delete");
        filters = received;
        return { data: null, error: null };
      },
    },
  });

  await deleteEmployeeShift(client, "E01");
  assert.deepEqual(filters, [["employee_code", "E01"]]);
});

test("publishPayslips sends the payload to the RPC and returns the row count", async () => {
  let args: Record<string, unknown> | undefined;
  const client = createFakeClient({
    rpc: {
      payroll_bn_publish_payslips: (input) => {
        args = input;
        return { data: 18, error: null };
      },
    },
  });

  const count = await publishPayslips(client, "period-1", [SAMPLE_PAYSLIP]);
  assert.equal(count, 18);
  assert.equal(args?._period_id, "period-1");
  assert.deepEqual(args?._payslips, [SAMPLE_PAYSLIP]);
});

test("publishPayslips maps owner, not-locked and invalid-employee errors", async () => {
  const cases: [{ code: string; message: string }, RegExp][] = [
    [{ code: "42501", message: "payroll_bn_publish_owner_only" }, /Chỉ chủ sở hữu mới được phát hành phiếu lương\./],
    [{ code: "55006", message: "payroll_bn_period_not_locked" }, /Chỉ phát hành được phiếu lương của kỳ đã chốt\./],
    [
      { code: "22023", message: "payroll_bn_payslip_employee_not_in_period" },
      /Có nhân viên không thuộc kỳ lương/,
    ],
  ];

  for (const [error, pattern] of cases) {
    const client = createFakeClient({
      rpc: { payroll_bn_publish_payslips: () => ({ data: null, error }) },
    });
    await assert.rejects(() => publishPayslips(client, "period-1", [SAMPLE_PAYSLIP]), pattern);
  }
});

test("fetchPublishedPayslipCount counts the period's payslips", async () => {
  let filters: [string, unknown][] = [];
  const client = createFakeClient({
    tables: {
      payroll_bn_payslips: (op, _payload, _options, received) => {
        assert.equal(op, "select");
        filters = received;
        return { data: [{ id: "a" }, { id: "b" }], error: null };
      },
    },
  });

  assert.equal(await fetchPublishedPayslipCount(client, "period-1"), 2);
  assert.deepEqual(filters, [["period_id", "period-1"]]);
});

// ---------------------------------------------------------------------------
// GPS attendance preview / import / schedule summary
// ---------------------------------------------------------------------------

test("previewGpsAttendance sends the period/date range and maps the preview", async () => {
  const client = createFakeClient({
    rpc: {
      preview_payroll_bn_gps_attendance: (args) => {
        assert.equal(args?._period_id, "period-1");
        assert.equal(args?._from, "2026-11-01");
        assert.equal(args?._to, "2026-11-10");
        return {
          data: {
            period_id: "period-1",
            from: "2026-11-01",
            to: "2026-11-10",
            rows: [
              {
                employee_code: "E01",
                employee_name: "Nguyễn Văn A",
                department: "Bếp bánh",
                work_date: "2026-11-03",
                check_in: "08:10:00",
                check_out: "17:00:00",
                shift: null,
                late_minutes: 10,
                early_minutes: null,
                scheduled_shift_code: "SANG",
                scheduled_start: "08:00",
                has_override: false,
                already_in_period: false,
              },
            ],
            skipped_codes: ["OUT-1"],
            totals: {
              rows: 1,
              employees: 1,
              days_missing_out: 0,
              already_in_period: 0,
              to_insert: 1,
            },
          },
          error: null,
        };
      },
    },
  });

  const preview = await previewGpsAttendance(client, "period-1", "2026-11-01", "2026-11-10");
  assert.equal(preview.periodId, "period-1");
  assert.equal(preview.rows[0].employeeCode, "E01");
  assert.equal(preview.rows[0].lateMinutes, 10);
  assert.equal(preview.rows[0].scheduledStart, "08:00");
  assert.equal(preview.rows[0].alreadyInPeriod, false);
  assert.deepEqual(preview.skippedCodes, ["OUT-1"]);
  assert.equal(preview.totals.toInsert, 1);
});

test("importGpsAttendance maps inserted rows, skipped rows and skipped codes", async () => {
  const client = createFakeClient({
    rpc: {
      import_payroll_bn_gps_attendance: (args) => {
        assert.equal(args?._period_id, "period-1");
        assert.equal(args?._from, "2026-11-01");
        assert.equal(args?._to, "2026-11-10");
        return {
          data: {
            import_id: "import-gps",
            inserted_rows: 5,
            skipped_existing: 1,
            already_imported: false,
            skipped_codes: ["OUT-1"],
          },
          error: null,
        };
      },
    },
  });

  const result = await importGpsAttendance(client, "period-1", "2026-11-01", "2026-11-10");
  assert.deepEqual(result, {
    importId: "import-gps",
    insertedRows: 5,
    skippedExisting: 1,
    alreadyImported: false,
    skippedCodes: ["OUT-1"],
  });
});

test("importGpsAttendance turns locked and bad-range errors into Vietnamese messages", async () => {
  const locked = createFakeClient({
    rpc: {
      import_payroll_bn_gps_attendance: () => ({
        data: null,
        error: { code: "55006", message: "payroll_bn_period_locked" },
      }),
    },
  });
  await assert.rejects(
    () => importGpsAttendance(locked, "period-1", "2026-11-01", "2026-11-10"),
    /Kỳ lương đã chốt, không thể thay đổi\./,
  );

  const invalid = createFakeClient({
    rpc: {
      preview_payroll_bn_gps_attendance: () => ({
        data: null,
        error: { code: "22023", message: "payroll_bn_gps_range_invalid" },
      }),
    },
  });
  await assert.rejects(
    () => previewGpsAttendance(invalid, "period-1", "2026-11-10", "2026-11-01"),
    /Khoảng ngày lấy chấm công GPS không hợp lệ hoặc nằm ngoài kỳ lương\./,
  );
});

test("syncGpsAttendanceForPeriod calls the on-open RPC with only the period id", async () => {
  const calls: { table: string; op: string }[] = [];
  const client = createFakeClient({
    calls,
    rpc: {
      payroll_bn_sync_gps_attendance_for_period: (args) => {
        assert.equal(args?._period_id, "period-1");
        assert.deepEqual(Object.keys(args ?? {}), ["_period_id"]);
        return {
          data: {
            import_id: "import-gps",
            inserted_rows: 3,
            skipped_existing: 1,
            already_imported: false,
            skipped_codes: [],
          },
          error: null,
        };
      },
    },
  });

  assert.equal(await syncGpsAttendanceForPeriod(client, "period-1"), 3);
  assert.deepEqual(calls, [
    { table: "rpc:payroll_bn_sync_gps_attendance_for_period", op: "rpc" },
  ]);
});

test("syncGpsAttendanceForPeriod treats approved/locked skips as zero and surfaces errors", async () => {
  const approved = createFakeClient({
    rpc: {
      payroll_bn_sync_gps_attendance_for_period: () => ({
        data: { skipped: "approved" },
        error: null,
      }),
    },
  });
  assert.equal(await syncGpsAttendanceForPeriod(approved, "period-1"), 0);

  const denied = createFakeClient({
    rpc: {
      payroll_bn_sync_gps_attendance_for_period: () => ({
        data: null,
        error: { code: "42501", message: "insufficient_privilege: payroll edit required" },
      }),
    },
  });
  await assert.rejects(
    () => syncGpsAttendanceForPeriod(denied, "period-1"),
    /Bạn không có quyền thực hiện thao tác này\./,
  );
});

test("getPeriodScheduleSummary sends the period id and maps counts/details", async () => {
  const client = createFakeClient({
    rpc: {
      get_payroll_bn_period_schedule_summary: (args) => {
        assert.equal(args?._period_id, "period-1");
        return {
          data: {
            period_id: "period-1",
            date_from: "2026-11-01",
            date_to: "2026-11-30",
            covered_from: "2026-11-02",
            covered_to: "2026-11-15",
            employees: [
              {
                employee_code: "E01",
                employee_name: "Nguyễn Văn A",
                group_name: "Bếp bánh",
                scheduled_days: 3,
                off_days: 1,
                worked_days: 2,
                worked_scheduled: 2,
                no_show_days: 1,
                unscheduled_days: 0,
                late_days: 1,
                late_minutes_total: 10,
                missing_out_days: 1,
                approved_leaves: 1,
                approved_changes: 0,
                details: [
                  {
                    work_date: "2026-11-03",
                    kind: "late",
                    shift_start: "08:00",
                    check_in: "08:10:00",
                    check_out: "17:00:00",
                    minutes_late: 10,
                  },
                ],
              },
            ],
            totals: {
              employees: 1,
              scheduled_days: 3,
              off_days: 1,
              worked_days: 2,
              worked_scheduled: 2,
              no_show_days: 1,
              unscheduled_days: 0,
              late_days: 1,
              late_minutes_total: 10,
              missing_out_days: 1,
              approved_leaves: 1,
              approved_changes: 0,
            },
          },
          error: null,
        };
      },
    },
  });

  const summary = await getPeriodScheduleSummary(client, "period-1");
  assert.equal(summary.periodId, "period-1");
  assert.equal(summary.coveredFrom, "2026-11-02");
  assert.equal(summary.employees[0].employeeCode, "E01");
  assert.equal(summary.employees[0].lateDays, 1);
  assert.equal(summary.employees[0].lateMinutesTotal, 10);
  assert.equal(summary.employees[0].details[0].kind, "late");
  assert.equal(summary.totals.approvedLeaves, 1);
});

test("describeDbError maps the GPS range error", () => {
  assert.equal(
    describeDbError({ code: "22023", message: "payroll_bn_gps_range_invalid" }),
    "Khoảng ngày lấy chấm công GPS không hợp lệ hoặc nằm ngoài kỳ lương.",
  );
});

test("loadPeriodData marks a gps import source and defaults missing to machine", async () => {
  let call = 0;
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: () => ({ data: PERIOD_ROW, error: null }),
      payroll_bn_period_employees: () => ({ data: [], error: null }),
      payroll_bn_attendance_rows: () => ({ data: [], error: null }),
      payroll_bn_attendance_imports: () => {
        call += 1;
        return {
          data: [
            {
              id: "import-gps",
              period_id: "period-1",
              file_name: "GPS 01/11 – 10/11",
              sha256: "c".repeat(64),
              row_count: 5,
              imported_at: "2026-11-10T00:00:00.000Z",
              source: "gps",
            },
            {
              id: "import-old",
              period_id: "period-1",
              file_name: "T08.xlsx",
              sha256: "d".repeat(64),
              row_count: 12,
              imported_at: "2026-09-01T00:00:00.000Z",
            },
          ],
          error: null,
        };
      },
      payroll_bn_adjustments: () => ({ data: [], error: null }),
      payroll_bn_issue_reviews: () => ({ data: [], error: null }),
    },
  });

  const data = await loadPeriodData(client, "period-1");
  assert.ok(data);
  assert.equal(call >= 1, true);
  assert.equal(data.imports[0].source, "gps");
  assert.equal(data.imports[1].source, "machine");
});

// ---------------------------------------------------------------------------
// Open current period / current-period probe
// ---------------------------------------------------------------------------

test("openPeriod sends the requested month and maps the created period", async () => {
  const client = createFakeClient({
    rpc: {
      payroll_bn_open_period: (args) => {
        assert.equal(args?._month, "2026-11-01");
        return {
          data: {
            period_id: "period-11",
            period_code: "T11.2026",
            created: true,
            copied_employees: 12,
            source_period_code: "T10.2026",
          },
          error: null,
        };
      },
    },
  });

  assert.deepEqual(await openPeriod(client, "2026-11-01"), {
    periodId: "period-11",
    periodCode: "T11.2026",
    created: true,
    copiedEmployees: 12,
    sourcePeriodCode: "T10.2026",
  });
});

test("openPeriod sends null when no month is given and maps an existing period", async () => {
  let seen: unknown = "unset";
  const client = createFakeClient({
    rpc: {
      payroll_bn_open_period: (args) => {
        seen = args?._month;
        return {
          data: {
            period_id: "period-11",
            period_code: "T11.2026",
            created: false,
            copied_employees: 0,
          },
          error: null,
        };
      },
    },
  });

  assert.deepEqual(await openPeriod(client), {
    periodId: "period-11",
    periodCode: "T11.2026",
    created: false,
    copiedEmployees: 0,
    sourcePeriodCode: null,
  });
  assert.equal(seen, null);
});

test("getCurrentPeriod maps month, period and latest code", async () => {
  const client = createFakeClient({
    rpc: {
      get_payroll_bn_current_period: () => ({
        data: {
          month: "2026-11-01",
          period: {
            id: "period-11",
            period_code: "T11.2026",
            period_name: "Kỳ lương tháng 11/2026 — Bếp BN",
            date_from: "2026-11-01",
            date_to: "2026-11-30",
            status: "draft",
            employees: 12,
          },
          latest_period_code: "T11.2026",
        },
        error: null,
      }),
    },
  });

  assert.deepEqual(await getCurrentPeriod(client), {
    month: "2026-11-01",
    period: {
      id: "period-11",
      code: "T11.2026",
      name: "Kỳ lương tháng 11/2026 — Bếp BN",
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
      status: "draft",
      employees: 12,
    },
    latestPeriodCode: "T11.2026",
  });
});

test("getCurrentPeriod tolerates a missing period and fields", async () => {
  const client = createFakeClient({
    rpc: {
      get_payroll_bn_current_period: () => ({
        data: { month: "2026-11-01", period: null },
        error: null,
      }),
    },
  });

  assert.deepEqual(await getCurrentPeriod(client), {
    month: "2026-11-01",
    period: null,
    latestPeriodCode: null,
  });
});

test("openPeriod and getCurrentPeriod map month errors to Vietnamese messages", async () => {
  const future = createFakeClient({
    rpc: {
      payroll_bn_open_period: () => ({
        data: null,
        error: { code: "22023", message: "payroll_bn_period_month_in_future" },
      }),
    },
  });
  await assert.rejects(
    () => openPeriod(future, "2026-12-01"),
    /Không thể mở kỳ lương của tháng trong tương lai\./,
  );

  const past = createFakeClient({
    rpc: {
      get_payroll_bn_current_period: () => ({
        data: null,
        error: { code: "22023", message: "payroll_bn_period_month_in_past" },
      }),
    },
  });
  await assert.rejects(
    () => getCurrentPeriod(past),
    /Không thể mở kỳ lương của tháng trước kỳ gần nhất\./,
  );
});


test("loadPeriodData reads delivery units per day and delivery extras", async () => {
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: () => ({ data: PERIOD_ROW, error: null }),
      payroll_bn_period_employees: () => ({
        data: [
          {
            id: "employee-1",
            period_id: "period-1",
            employee_code: "DUYEN",
            employee_name: "Duyên",
            group_name: "Giao hàng",
            employment_type: "delivery",
            monthly_salary: "2000000",
            delivery_unit_base: "2000000",
            start_date: null,
            end_date: null,
          },
        ],
        error: null,
      }),
      payroll_bn_delivery_extras: () => ({
        data: [
          {
            id: "extra-1",
            period_id: "period-1",
            employee_code: "DUYEN",
            amount: "150000",
            note: "Phát sinh điểm xa",
            work_date: "2026-08-12",
            created_at: "2026-08-31T10:00:00.000Z",
          },
          {
            id: "extra-2",
            period_id: "period-1",
            employee_code: "DUYEN",
            amount: 840000,
            note: "Phụ phí",
            work_date: null,
            created_at: "2026-08-31T11:00:00.000Z",
          },
        ],
        error: null,
      }),
    },
    rpc: {
      delivery_units_by_day: (args) => {
        assert.deepEqual(args, { p_from: "2026-08-01", p_to: "2026-08-31" });
        return {
          data: [
            { employee_code: "DUYEN", delivery_date: "2026-08-03", units: "1.50" },
            { employee_code: "DUYEN", delivery_date: "2026-08-04", units: 2 },
            { employee_code: "TUAN", delivery_date: "2026-08-03", units: 0.5 },
          ],
          error: null,
        };
      },
    },
  });

  const data = await loadPeriodData(client, "period-1");
  assert.ok(data);
  assert.deepEqual(data.deliveryUnitsByDay, [
    { employeeCode: "DUYEN", deliveryDate: "2026-08-03", units: 1.5 },
    { employeeCode: "DUYEN", deliveryDate: "2026-08-04", units: 2 },
    { employeeCode: "TUAN", deliveryDate: "2026-08-03", units: 0.5 },
  ]);
  assert.deepEqual(data.deliveryUnits, { DUYEN: 3.5, TUAN: 0.5 });
  assert.equal(data.deliveryExtraRows.length, 2);
  assert.deepEqual(data.deliveryExtras, { DUYEN: 990_000 });
  // The totals ride on the employee row so existing computePayroll call sites
  // get delivery pay without passing extra maps.
  assert.equal(data.employees[0].deliveryUnits, 3.5);
  assert.equal(data.employees[0].deliveryExtras, 990_000);
});

test("getDeliveryUnitsByDay reads the RPC and skips rows without an employee or date", async () => {
  const client = createFakeClient({
    rpc: {
      delivery_units_by_day: () => ({
        data: [
          { employee_code: "DUYEN", delivery_date: "2026-09-01", units: 1.25 },
          { employee_code: "", delivery_date: "2026-09-01", units: 1 },
          { employee_code: "TUAN", delivery_date: null, units: 1 },
        ],
        error: null,
      }),
    },
  });
  assert.deepEqual(await getDeliveryUnitsByDay(client, "2026-09-01", "2026-09-30"), [
    { employeeCode: "DUYEN", deliveryDate: "2026-09-01", units: 1.25 },
  ]);
});

test("delivery extras insert and delete go through the table and reject blank input", async () => {
  const calls: { table: string; op: string }[] = [];
  const inserted: unknown[] = [];
  const filters: [string, unknown][] = [];
  const client = createFakeClient({
    calls,
    tables: {
      payroll_bn_period_employees: () => ({
        data: [{
          employment_type: "delivery",
          group_name: "Giao hàng",
        }],
        error: null,
      }),
      payroll_bn_delivery_extras: (op, payload, _options, activeFilters) => {
        if (op === "insert") inserted.push(payload);
        if (op === "delete") filters.push(...activeFilters);
        return { data: null, error: null };
      },
    },
  });

  await addDeliveryExtra(client, "period-1", {
    employeeCode: "DUYEN",
    amount: 150_000,
    note: "Phát sinh điểm xa",
    workDate: "2026-09-12",
  });
  assert.deepEqual(inserted, [{
    period_id: "period-1",
    employee_code: "DUYEN",
    amount: 150_000,
    note: "Phát sinh điểm xa",
    work_date: "2026-09-12",
  }]);
  assert.deepEqual(calls, [
    { table: "payroll_bn_period_employees", op: "select" },
    { table: "payroll_bn_delivery_extras", op: "insert" },
  ]);

  await assert.rejects(
    () => addDeliveryExtra(client, "period-1", { employeeCode: "DUYEN", amount: 1, note: "  " }),
    /Bắt buộc ghi lý do phát sinh giao hàng\./,
  );

  await deleteDeliveryExtra(client, "extra-1");
  assert.deepEqual(filters, [["id", "extra-1"]]);
});

test("addDeliveryExtra rejects a non-delivery catalogue employee", async () => {
  const inserted: unknown[] = [];
  const client = createFakeClient({
    tables: {
      payroll_bn_period_employees: () => ({
        data: [{ employment_type: "official", group_name: "Bếp bánh" }],
        error: null,
      }),
      payroll_bn_delivery_extras: (_op, payload) => {
        inserted.push(payload);
        return { data: null, error: null };
      },
    },
  });

  await assert.rejects(
    () => addDeliveryExtra(client, "period-1", {
      employeeCode: "BN01",
      amount: 100_000,
      note: "not a driver",
    }),
    /Chỉ nhân viên nhóm Giao hàng mới có khoản phát sinh giao hàng\./,
  );
  assert.deepEqual(inserted, []);
});

test("setDeliveryUnitBase validates 0,25 steps and writes the period employee column", async () => {
  assert.equal(normalizeDeliveryUnits(0.25), 0.25);
  assert.equal(normalizeDeliveryUnits(0.3), null);
  assert.equal(normalizeDeliveryUnits(-0.25), null);
  assert.equal(normalizeDeliveryUnits(2_000_000), 2_000_000);

  const updates: unknown[] = [];
  const filters: [string, unknown][] = [];
  const client = createFakeClient({
    tables: {
      payroll_bn_period_employees: (op, payload, _options, activeFilters) => {
        if (op === "update") updates.push(payload);
        filters.push(...activeFilters);
        return { data: [{ id: "employee-1" }], error: null };
      },
    },
  });

  await setDeliveryUnitBase(client, "period-1", "DUYEN", 2_000_000);
  assert.deepEqual(updates, [{ delivery_unit_base: 2_000_000 }]);
  assert.deepEqual(filters, [["period_id", "period-1"], ["employee_code", "DUYEN"]]);

  await assert.rejects(
    () => setDeliveryUnitBase(client, "period-1", "DUYEN", 0.3),
    /bội của 0,25/,
  );
});


test("loadPeriodData tolerates the delivery migration not being applied yet", async () => {
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: () => ({ data: PERIOD_ROW, error: null }),
      payroll_bn_delivery_extras: () => ({
        data: null,
        error: {
          code: "PGRST205",
          message: "Could not find the table 'public.payroll_bn_delivery_extras' in the schema cache",
        },
      }),
    },
    rpc: {
      delivery_units_by_day: () => ({
        data: null,
        error: {
          code: "PGRST202",
          message:
            "Could not find the function public.delivery_units_by_day(p_from, p_to) in the schema cache",
        },
      }),
    },
  });

  const data = await loadPeriodData(client, "period-1");
  assert.ok(data);
  assert.deepEqual(data.deliveryUnits, {});
  assert.deepEqual(data.deliveryExtraRows, []);
  assert.deepEqual(data.deliveryUnitsByDay, []);
});

test("loadPeriodData still fails on a non-schema delivery error", async () => {
  const client = createFakeClient({
    tables: {
      payroll_bn_periods: () => ({ data: PERIOD_ROW, error: null }),
    },
    rpc: {
      delivery_units_by_day: () => ({
        data: null,
        error: { code: "42501", message: "insufficient_privilege: payroll view required" },
      }),
    },
  });

  await assert.rejects(
    () => loadPeriodData(client, "period-1"),
    /Bạn không có quyền thực hiện thao tác này\./,
  );
});


test("addAdjustment blocks non-net fields for a delivery employee", async () => {
  const inserted: unknown[] = [];
  const client = createFakeClient({
    tables: {
      payroll_bn_period_employees: () => ({
        data: [{ employment_type: "delivery", group_name: "Giao hàng" }],
        error: null,
      }),
      payroll_bn_adjustments: (_op, payload) => {
        inserted.push(payload);
        return { data: null, error: null };
      },
    },
  });

  await assert.rejects(
    () => addAdjustment(client, "period-1", {
      employeeCode: "DUYEN",
      field: "work_days",
      value: 20,
      reason: "not applicable",
    }),
    /chỉ nhận điều chỉnh Thực nhận/,
  );
  assert.deepEqual(inserted, []);

  await addAdjustment(client, "period-1", {
    employeeCode: "DUYEN",
    field: "net_pay",
    value: 1_000_000,
    reason: "manual net",
  });
  assert.equal(inserted.length, 1);
});

// ---------------------------------------------------------------------------
// Employee bank accounts (RPC-only, shared across every period)
// ---------------------------------------------------------------------------

test("fetchEmployeeBankAccounts calls the list RPC and maps rows", async () => {
  const calls: { table: string; op: string }[] = [];
  const client = createFakeClient({
    calls,
    rpc: {
      list_payroll_bn_employee_bank_accounts: () => ({
        data: [
          {
            employee_code: "E01",
            bank_name: "Vietcombank",
            account_number: "0123456789",
            account_holder: "NGUYEN VAN A",
            updated_at: "2026-12-11T09:30:00.000Z",
          },
        ],
        error: null,
      }),
    },
  });

  assert.deepEqual(await fetchEmployeeBankAccounts(client), [
    {
      employeeCode: "E01",
      bankName: "Vietcombank",
      accountNumber: "0123456789",
      accountHolder: "NGUYEN VAN A",
      updatedAt: "2026-12-11T09:30:00.000Z",
    },
  ]);
  assert.deepEqual(calls, [
    { table: "rpc:list_payroll_bn_employee_bank_accounts", op: "rpc" },
  ]);
});

test("upsertEmployeeBankAccount sends the employee code and account fields to the RPC", async () => {
  let args: Record<string, unknown> | undefined;
  const client = createFakeClient({
    rpc: {
      upsert_payroll_bn_employee_bank_account: (input) => {
        args = input;
        return { data: null, error: null };
      },
    },
  });

  await upsertEmployeeBankAccount(client, {
    employeeCode: " E01 ",
    bankName: "Vietcombank",
    accountNumber: "0123 456.789",
    accountHolder: "Nguyễn Văn A",
  });

  assert.deepEqual(args, {
    p_employee_code: "E01",
    p_bank_name: "Vietcombank",
    p_account_number: "0123 456.789",
    p_account_holder: "Nguyễn Văn A",
  });
});

test("upsertEmployeeBankAccount rejects a blank employee code before the DB", async () => {
  const calls: { table: string; op: string }[] = [];
  const client = createFakeClient({ calls });

  await assert.rejects(
    () =>
      upsertEmployeeBankAccount(client, {
        employeeCode: "   ",
        bankName: "Vietcombank",
        accountNumber: "0123456789",
        accountHolder: "Nguyễn Văn A",
      }),
    /Thiếu mã nhân viên\./,
  );
  assert.equal(calls.length, 0);
});

test("upsertEmployeeBankAccount maps invalid_bank_account to the Vietnamese message", async () => {
  const client = createFakeClient({
    rpc: {
      upsert_payroll_bn_employee_bank_account: () => ({
        data: null,
        error: { code: "22023", message: "invalid_bank_account" },
      }),
    },
  });

  await assert.rejects(
    () =>
      upsertEmployeeBankAccount(client, {
        employeeCode: "E01",
        bankName: "Vietcombank",
        accountNumber: "12ab",
        accountHolder: "Nguyễn Văn A",
      }),
    /Thông tin tài khoản ngân hàng không hợp lệ \(số tài khoản 6–20 chữ số\)\./,
  );
});

test("upsertEmployeeBankAccount points at an invalid bank name or holder", async () => {
  const cases: [{ code: string; message: string }, RegExp][] = [
    [
      { code: "22023", message: "invalid_bank_account: bank_name" },
      /Tên ngân hàng phải từ 2 đến 80 ký tự\./,
    ],
    [
      { code: "22023", message: "invalid_bank_account: account_holder" },
      /Tên chủ tài khoản phải từ 2 đến 120 ký tự\./,
    ],
  ];

  for (const [error, pattern] of cases) {
    const client = createFakeClient({
      rpc: {
        upsert_payroll_bn_employee_bank_account: () => ({ data: null, error }),
      },
    });
    await assert.rejects(
      () =>
        upsertEmployeeBankAccount(client, {
          employeeCode: "E01",
          bankName: "Vietcombank",
          accountNumber: "0123456789",
          accountHolder: "Nguyễn Văn A",
        }),
      pattern,
    );
  }
});

test("deleteEmployeeBankAccount sends the employee code to the delete RPC", async () => {
  let args: Record<string, unknown> | undefined;
  const client = createFakeClient({
    rpc: {
      delete_payroll_bn_employee_bank_account: (input) => {
        args = input;
        return { data: null, error: null };
      },
    },
  });

  await deleteEmployeeBankAccount(client, " E01 ");
  assert.deepEqual(args, { p_employee_code: "E01" });
});

test("describeDbError maps invalid bank account input", () => {
  assert.equal(
    describeDbError({ code: "22023", message: "invalid_bank_account" }),
    "Thông tin tài khoản ngân hàng không hợp lệ (số tài khoản 6–20 chữ số).",
  );
  assert.equal(
    describeDbError({ code: "22023", message: "invalid_bank_account: bank_name" }),
    "Tên ngân hàng phải từ 2 đến 80 ký tự.",
  );
  assert.equal(
    describeDbError({ code: "22023", message: "invalid_bank_account: account_holder" }),
    "Tên chủ tài khoản phải từ 2 đến 120 ký tự.",
  );
});
