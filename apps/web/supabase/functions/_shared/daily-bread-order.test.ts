import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDailyBreadOrderCorrectionMessage,
  buildDailyBreadOrderMessage,
  buildWarehouseKioskBreadDispatchCorrectionMessage,
  buildWarehouseKioskBreadDispatchMessage,
  extractKioskBreadOrderNoteProposal,
  forecastVehicleBread,
  isVehicleLocationClosed,
  nextVietnamDateKey,
  selectLatestVietjetQuantity,
} from "./daily-bread-order.ts";
import * as dailyBreadOrder from "./daily-bread-order.ts";

test("formats the warehouse kiosk bread dispatch from automatic orders plus report shortages and exchanges", () => {
  const message = buildWarehouseKioskBreadDispatchMessage({
    orderDate: "2026-08-18",
    locations: [
      { locationCode: "HCM001-BV", locationName: "91 Bùi Viện", orderQuantity: 100, shortageQuantity: 6, returnsQuantity: 11, wasteQuantity: 0 },
      { locationCode: "HCM002-PVC", locationName: "213 Phạm Văn Chí", orderQuantity: 120, shortageQuantity: 4, returnsQuantity: 0, wasteQuantity: 0 },
      { locationCode: "HCM003-BVĐ", locationName: "323 Bến Vân Đồn", orderQuantity: 100, shortageQuantity: 2, returnsQuantity: 0, wasteQuantity: 1 },
      { locationCode: "HCM004-BHN", locationName: "276 Bùi Hữu Nghĩa", orderQuantity: 140, shortageQuantity: 0, returnsQuantity: 0, wasteQuantity: 0 },
      { locationCode: "HCM005-TN", locationName: "230 Thống Nhất", orderQuantity: 80, shortageQuantity: 0, returnsQuantity: 0, wasteQuantity: 0 },
    ],
  });

  assert.equal(message, [
    "ĐẶT BÁNH 18/8",
    "",
    "Bùi Viện: đặt 100 que | bù 6 | đổi 11",
    "Bùi Hữu Nghĩa: đặt 140 que",
    "Bến Vân Đồn: đặt 100 que | bù 2 | đổi 1",
    "Phạm Văn Chí: đặt 120 que | bù 4",
    "Thống Nhất: đặt 80 que",
    "",
    "Tổng đặt mới: 540 que",
    "Tổng bù: 12 que",
    "Tổng đổi: 12 que",
    "KHO CẦN GIAO: 564 QUE",
  ].join("\n"));
});

test("marks warehouse dispatch locations whose quantity comes from the staff DAT note", () => {
  const message = buildWarehouseKioskBreadDispatchMessage({
    orderDate: "2026-09-28",
    locations: [
      {
        locationCode: "HCM004-BHN",
        locationName: "276 Bùi Hữu Nghĩa",
        orderQuantity: 77,
        shortageQuantity: 0,
        returnsQuantity: 0,
        wasteQuantity: 0,
        staffNoteOrderOverride: { reportId: "cutoff", quantity: 77 },
      },
      { locationCode: "HCM005-TN", locationName: "230 Thống Nhất", orderQuantity: 80, shortageQuantity: 0, returnsQuantity: 0, wasteQuantity: 0 },
    ],
  });

  assert.match(message, /Bùi Hữu Nghĩa: đặt 77 que \| theo ghi chú DAT/);
  assert.match(message, /Thống Nhất: đặt 80 que$/m);
});

test("closes BV and PVC only when the target delivery date is lunar day 30", () => {
  assert.equal(isVehicleLocationClosed("HCM001-BV", "2026-08-12"), true);
  assert.equal(isVehicleLocationClosed("HCM002-PVC", "2026-08-12"), true);
  assert.equal(isVehicleLocationClosed("HCM003-BVĐ", "2026-08-12"), false);
  assert.equal(isVehicleLocationClosed("HCM001-BV", "2026-08-13"), false);
});

test("forecast marks closed locations as zero and keeps the reason auditable", () => {
  const result = forecastVehicleBread([{
    locationId: "bv",
    locationCode: "HCM001-BV",
    reports: [{ reportDate: "2026-08-11", soldQuantity: 200, closingQuantity: 0 }],
  }], "2026-08-12");

  assert.equal(result.totalQuantity, 0);
  assert.equal(result.locations[0].recommendedQuantity, 0);
  assert.equal(result.locations[0].closureReason, "lunar_day_30_monthly_off");
});

test("forecasts every active reporting location from peak recent sales with stock and safety guard", () => {
  const result = forecastVehicleBread([
    {
      locationId: "a",
      locationCode: "HCM-A",
      reports: [
        { reportDate: "2026-08-09", soldQuantity: 80, closingQuantity: 25 },
        { reportDate: "2026-08-10", soldQuantity: 100, closingQuantity: 20 },
      ],
    },
    {
      locationId: "b",
      locationCode: "HCM-B",
      reports: [{ reportDate: "2026-08-10", soldQuantity: 55, closingQuantity: 10 }],
    },
  ]);

  assert.equal(result.totalQuantity, 140);
  assert.deepEqual(result.locations.map((row) => ({
    code: row.locationCode,
    quantity: row.recommendedQuantity,
    decision: row.roundingDecision,
  })), [
    { code: "HCM-A", quantity: 80, decision: "round_down_existing_stock_buffer" },
    { code: "HCM-B", quantity: 60, decision: "round_up_to_prevent_peak_stockout" },
  ]);
  assert.equal(result.formulaVersion, "peak-7d-plus-10pct-minus-closing-smart-round20-lunar-off-v3");
});

test("rounds a 100-versus-120 decision up only when stock is too low", () => {
  const result = forecastVehicleBread([
    {
      locationId: "low-stock",
      locationCode: "HCM-LOW",
      reports: [{ reportDate: "2026-08-20", soldQuantity: 100, closingQuantity: 0 }],
    },
    {
      locationId: "has-stock",
      locationCode: "HCM-STOCK",
      reports: [{ reportDate: "2026-08-20", soldQuantity: 100, closingQuantity: 10 }],
    },
    {
      locationId: "some-stock",
      locationCode: "HCM-SOME",
      reports: [{ reportDate: "2026-08-20", soldQuantity: 100, closingQuantity: 5 }],
    },
  ]);

  assert.deepEqual(result.locations.map((row) => ({
    code: row.locationCode,
    closing: row.latestClosingQuantity,
    net: row.netDemandQuantity,
    lower: row.lowerBatchQuantity,
    upper: row.upperBatchQuantity,
    quantity: row.recommendedQuantity,
    decision: row.roundingDecision,
  })), [
    { code: "HCM-LOW", closing: 0, net: 110, lower: 100, upper: 120, quantity: 120, decision: "round_up_to_preserve_low_stock_safety" },
    { code: "HCM-STOCK", closing: 10, net: 100, lower: 100, upper: 100, quantity: 100, decision: "exact_20_stick_batch" },
    { code: "HCM-SOME", closing: 5, net: 105, lower: 100, upper: 120, quantity: 120, decision: "round_up_to_preserve_low_stock_safety" },
  ]);
});

test("rounds down from 120 to 100 when existing stock already protects peak sales", () => {
  const result = forecastVehicleBread([{
    locationId: "bhn",
    locationCode: "HCM004-BHN",
    reports: [
      { reportDate: "2026-08-20", soldQuantity: 148, closingQuantity: 89 },
      { reportDate: "2026-08-16", soldQuantity: 183, closingQuantity: 19 },
    ],
  }]);

  assert.equal(result.locations[0].peakSoldQuantity, 183);
  assert.equal(result.locations[0].protectedDemandQuantity, 201.3);
  assert.ok(Math.abs(result.locations[0].netDemandQuantity - 112.3) < 1e-9);
  assert.equal(result.locations[0].lowerBatchQuantity, 100);
  assert.equal(result.locations[0].upperBatchQuantity, 120);
  assert.equal(result.locations[0].recommendedQuantity, 100);
  assert.equal(result.locations[0].roundingDecision, "round_down_existing_stock_buffer");
});

test("uses the fixed BHN inbound policy from the 2026-09-19 service date without subtracting closing stock", () => {
  const result = forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: [
      { reportDate: "2026-09-18", soldQuantity: 91, closingQuantity: 89 },
      { reportDate: "2026-09-17", soldQuantity: 183, closingQuantity: 19 },
    ],
  }], "2026-09-19");

  assert.equal(result.totalQuantity, 160);
  assert.equal(result.locations[0].latestClosingQuantity, 89);
  assert.equal(result.locations[0].netDemandQuantity, 160);
  assert.equal(result.locations[0].recommendedQuantity, 160);
  assert.equal(result.locations[0].roundingDecision, "fixed_daily_inbound_policy");
  assert.deepEqual(result.locations[0].fixedInboundPolicy, {
    policyCode: "fixed-daily-inbound-bhn-bmq-001-v1",
    skuCode: "BMQ-001",
    quantity: 160,
    effectiveFromServiceDate: "2026-09-19",
    effectiveFromCutoffDate: "2026-09-18",
  });
});

test("uses the dynamic BHN policy from the 2026-09-28 service date with exact cutoff report only", () => {
  const result = forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: [
      { reportId: "exact", reportDate: "2026-09-27", reportUpdatedAt: "2026-09-27T16:25:00Z", soldQuantity: 91, closingQuantity: 89, breadRowPresent: true },
      { reportId: "stale", reportDate: "2026-09-26", soldQuantity: 183, closingQuantity: 19, breadRowPresent: true },
    ],
  }], "2026-09-28");

  assert.equal(result.totalQuantity, 40);
  assert.equal(result.formulaVersion, "bhn-exact-date-sold-120pct-minus-saleable-closing-round20-v1");
  assert.equal(result.locations[0].peakSoldQuantity, 91);
  assert.equal(result.locations[0].latestClosingQuantity, 89);
  assert.equal(result.locations[0].protectedDemandQuantity, 109.2);
  assert.equal(result.locations[0].netDemandQuantity, 20.200000000000003);
  assert.equal(result.locations[0].recommendedQuantity, 40);
  assert.equal(result.locations[0].roundingDecision, "dynamic_exact_report_round_up_to_batch");
  assert.deepEqual(result.locations[0].dynamicInboundPolicy, {
    policyCode: "dynamic-daily-order-bhn-bmq-001-v1",
    skuCode: "BMQ-001",
    formulaMethod: "exact_day_multiplier",
    windowSize: 7,
    stdMultiplier: 0,
    minReports: 3,
    demandMultiplier: 1.2,
    batchSize: 20,
    effectiveFromServiceDate: "2026-09-28",
    effectiveFromCutoffDate: "2026-09-27",
  });
});

test("zeros BHN dynamic order when the exact cutoff report is missing and never falls back stale", () => {
  const result = forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: [
      { reportId: "stale", reportDate: "2026-09-26", soldQuantity: 183, closingQuantity: 19, breadRowPresent: true },
    ],
  }], "2026-09-28");

  assert.equal(result.totalQuantity, 0);
  assert.equal(result.locations[0].recommendedQuantity, 0);
  assert.equal(result.locations[0].roundingDecision, "dynamic_exact_report_missing");
  assert.deepEqual(result.warnings, ["HCM004-BHN:exact_cutoff_bread_report_missing:2026-09-27"]);
});

test("zeros BHN dynamic order when exact cutoff report has no bread inventory row", () => {
  const result = forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: [
      { reportId: "exact", reportDate: "2026-09-27", soldQuantity: 0, closingQuantity: 0, breadRowPresent: false },
    ],
  }], "2026-09-28");

  assert.equal(result.totalQuantity, 0);
  assert.equal(result.locations[0].recommendedQuantity, 0);
  assert.equal(result.locations[0].latestReportSource, null);
  assert.equal(result.locations[0].roundingDecision, "dynamic_exact_bread_row_missing");
  assert.deepEqual(result.warnings, ["HCM004-BHN:exact_cutoff_bread_inventory_row_missing:2026-09-27"]);
});

test("uses the BHN window mean plus 1.5 population std policy from the 2026-10-10 service date", () => {
  const result = forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: [
      { reportId: "r7", reportDate: "2026-10-09", soldQuantity: 121, closingQuantity: 0, breadRowPresent: true },
      { reportId: "r6", reportDate: "2026-10-08", soldQuantity: 90, closingQuantity: 0, breadRowPresent: true },
      { reportId: "r5", reportDate: "2026-10-07", soldQuantity: 117, closingQuantity: 0, breadRowPresent: true },
      { reportId: "r4", reportDate: "2026-10-06", soldQuantity: 47, closingQuantity: 0, breadRowPresent: true },
      { reportId: "r3", reportDate: "2026-10-05", soldQuantity: 92, closingQuantity: 0, breadRowPresent: true },
      { reportId: "r2", reportDate: "2026-10-04", soldQuantity: 75, closingQuantity: 0, breadRowPresent: true },
      { reportId: "r1", reportDate: "2026-10-03", soldQuantity: 108, closingQuantity: 0, breadRowPresent: true },
    ],
  }], "2026-10-10");

  assert.equal(result.locations[0].windowReportCount, 7);
  assert.ok(Math.abs(result.locations[0].windowMean! - 92.85714285714286) < 1e-9);
  assert.ok(Math.abs(result.locations[0].windowStd! - 24.0085) < 0.01);
  assert.ok(Math.abs(result.locations[0].protectedDemandQuantity - 128.87) < 0.05);
  assert.equal(result.locations[0].recommendedQuantity, 140);
  assert.equal(result.locations[0].roundingDecision, "dynamic_window_mean_std_round_up_to_batch");
  assert.equal(result.locations[0].dynamicInboundPolicy?.policyCode, "dynamic-daily-order-bhn-bmq-001-v2");
  assert.equal(result.locations[0].dynamicInboundPolicy?.formulaMethod, "window_mean_plus_k_std");
  assert.equal(result.locations[0].dynamicInboundPolicy?.windowSize, 7);
  assert.equal(result.locations[0].dynamicInboundPolicy?.stdMultiplier, 1.5);
  assert.equal(result.locations[0].dynamicInboundPolicy?.minReports, 3);
});

test("does not cap the BHN window order above the old 140 batch", () => {
  const reports = [200, 210, 190, 205, 195, 200, 190].map((soldQuantity, index) => ({
    reportId: `r${index}`,
    reportDate: `2026-10-${String(9 - index).padStart(2, "0")}`,
    soldQuantity,
    closingQuantity: 0,
    breadRowPresent: true,
  }));
  const result = forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports,
  }], "2026-10-10");

  assert.ok(result.locations[0].recommendedQuantity > 140);
  assert.equal(result.locations[0].roundingDecision, "dynamic_window_mean_std_round_up_to_batch");
});

test("selects v1 exact policy for delivery 2026-10-09 and v2 window policy for 2026-10-10", () => {
  const forecastFor = (deliveryDate: string) => forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: [{
      reportId: "cutoff",
      reportDate: deliveryDate === "2026-10-09" ? "2026-10-08" : "2026-10-09",
      soldQuantity: 100,
      closingQuantity: 0,
      breadRowPresent: true,
    }],
  }], deliveryDate);

  const v1 = forecastFor("2026-10-09");
  const v2 = forecastFor("2026-10-10");
  assert.equal(v1.locations[0].dynamicInboundPolicy?.policyCode, "dynamic-daily-order-bhn-bmq-001-v1");
  assert.equal(v1.locations[0].dynamicInboundPolicy?.formulaMethod, "exact_day_multiplier");
  assert.equal(v1.locations[0].recommendedQuantity, 120);
  assert.equal(v2.locations[0].dynamicInboundPolicy?.policyCode, "dynamic-daily-order-bhn-bmq-001-v2");
  assert.equal(v2.locations[0].dynamicInboundPolicy?.formulaMethod, "window_mean_plus_k_std");
});

test("falls back to the v1 multiplier formula when the BHN window has fewer than 3 reports", () => {
  const result = forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: [
      { reportId: "cutoff", reportDate: "2026-10-09", soldQuantity: 100, closingQuantity: 0, breadRowPresent: true },
      { reportId: "older", reportDate: "2026-10-08", soldQuantity: 50, closingQuantity: 0, breadRowPresent: true },
    ],
  }], "2026-10-10");

  assert.equal(result.locations[0].windowReportCount, 2);
  assert.equal(result.locations[0].protectedDemandQuantity, 120);
  assert.equal(result.locations[0].recommendedQuantity, 120);
  assert.equal(result.locations[0].roundingDecision, "dynamic_exact_report_round_up_to_batch");
  assert.deepEqual(result.warnings, ["HCM004-BHN:dynamic_window_insufficient_reports:2"]);
});

test("keeps the exact cutoff report and bread-row warnings for the BHN window policy", () => {
  const missingReport = forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: [{ reportId: "stale", reportDate: "2026-10-08", soldQuantity: 100, closingQuantity: 0, breadRowPresent: true }],
  }], "2026-10-10");
  const missingBreadRow = forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: [{ reportId: "cutoff", reportDate: "2026-10-09", soldQuantity: 0, closingQuantity: 0, breadRowPresent: false }],
  }], "2026-10-10");

  assert.equal(missingReport.locations[0].roundingDecision, "dynamic_exact_report_missing");
  assert.deepEqual(missingReport.warnings, ["HCM004-BHN:exact_cutoff_bread_report_missing:2026-10-09"]);
  assert.equal(missingBreadRow.locations[0].roundingDecision, "dynamic_exact_bread_row_missing");
  assert.deepEqual(missingBreadRow.warnings, ["HCM004-BHN:exact_cutoff_bread_inventory_row_missing:2026-10-09"]);
});

test("keeps lunar day 30 closure ahead of the window policy", () => {
  const result = forecastVehicleBread([{
    locationId: "bhn-window",
    locationCode: "HCM001-BV",
    reports: [{ reportDate: "2026-08-11", soldQuantity: 200, closingQuantity: 0, breadRowPresent: true, noteOrderQuantity: 77 }],
  }], "2026-08-12", [], [{
    policyCode: "test-window-policy",
    locationId: "bhn-window",
    locationCode: "HCM001-BV",
    skuCode: "BMQ-001",
    demandMultiplier: 1.2,
    batchSize: 20,
    formulaMethod: "window_mean_plus_k_std",
    windowSize: 7,
    stdMultiplier: 1.5,
    minReports: 3,
    effectiveFromServiceDate: "2026-08-01",
    effectiveFromCutoffDate: "2026-07-31",
  }]);

  assert.equal(result.locations[0].recommendedQuantity, 77);
  assert.equal(result.locations[0].roundingDecision, "staff_note_order_override");
  assert.equal(result.locations[0].closureReason, null);
});

test("lunar day 30: an explicit staff note lifts the closure, no note keeps it closed", () => {
  const withNote = forecastVehicleBread([{
    locationId: "a12801e6-e576-4638-8304-e94e697ff3c2",
    locationCode: "HCM001-BV",
    reports: [{ reportId: "bv-0712", reportDate: "2026-12-07", soldQuantity: 115, closingQuantity: 59, breadRowPresent: true, noteOrderQuantity: 60 }],
  }], "2026-12-08");
  assert.equal(withNote.totalQuantity, 60);
  assert.equal(withNote.locations[0].recommendedQuantity, 60);
  assert.equal(withNote.locations[0].closureReason, null);
  assert.deepEqual(withNote.locations[0].staffNoteOrderOverride, { reportId: "bv-0712", quantity: 60 });

  const noNote = forecastVehicleBread([{
    locationId: "a12801e6-e576-4638-8304-e94e697ff3c2",
    locationCode: "HCM001-BV",
    reports: [{ reportId: "bv-0712", reportDate: "2026-12-07", soldQuantity: 115, closingQuantity: 59, breadRowPresent: true }],
  }], "2026-12-08");
  assert.equal(noNote.totalQuantity, 0);
  assert.equal(noNote.locations[0].closureReason, "lunar_day_30_monthly_off");

  // A note on an older report than the cutoff day never lifts the closure.
  const staleNote = forecastVehicleBread([{
    locationId: "a12801e6-e576-4638-8304-e94e697ff3c2",
    locationCode: "HCM001-BV",
    reports: [{ reportId: "bv-0706", reportDate: "2026-12-06", soldQuantity: 115, closingQuantity: 59, breadRowPresent: true, noteOrderQuantity: 60 }],
  }], "2026-12-08");
  assert.equal(staleNote.locations[0].closureReason, "lunar_day_30_monthly_off");
  assert.equal(staleNote.totalQuantity, 0);
});

test("uses the 7-day formula when the cutoff note is not 20+ above it", () => {
  const result = forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: [
      { reportId: "cutoff", reportDate: "2026-10-09", soldQuantity: 121, closingQuantity: 0, breadRowPresent: true, noteOrderQuantity: 77 },
      { reportId: "older", reportDate: "2026-10-08", soldQuantity: 90, closingQuantity: 0, breadRowPresent: true },
    ],
  }], "2026-10-10");

  assert.equal(result.locations[0].recommendedQuantity, 160);
  assert.notEqual(result.locations[0].roundingDecision, "staff_note_order_override");
  assert.deepEqual(result.locations[0].staffNoteOrderIgnored, {
    reportId: "cutoff",
    quantity: 77,
    formulaQuantity: 160,
    reason: "below_formula_plus_margin",
  });
});

test("a BHN note replaces the 7-day formula only when it is at least 20 sticks higher", () => {
  const week = (note: number | null) => forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: ["2026-10-10", "2026-10-09", "2026-10-08", "2026-10-07", "2026-10-06", "2026-10-05", "2026-10-04"].map((reportDate, i) => ({
      reportId: reportDate,
      reportDate,
      soldQuantity: 100,
      closingQuantity: 0,
      breadRowPresent: true,
      noteOrderQuantity: i === 0 ? note : null,
    })),
  }], "2026-10-11").locations[0];

  assert.equal(week(null).recommendedQuantity, 100, "formula: mean 100, std 0");
  assert.equal(week(119).recommendedQuantity, 100, "19 above keeps the formula");
  assert.equal(week(119).staffNoteOrderIgnored?.quantity, 119);
  assert.equal(week(100).recommendedQuantity, 100, "equal keeps the formula");
  assert.equal(week(60).recommendedQuantity, 100, "a lower note never cuts the formula");

  const over = week(120);
  assert.equal(over.recommendedQuantity, 120, "20 above uses the note");
  assert.equal(over.roundingDecision, "staff_note_order_override");
  assert.equal(over.formulaRecommendedQuantity, 100);
  assert.equal(over.staffNoteOrderOverride?.quantity, 120);
});

test("keeps the generic formula for BHN before the fixed policy cutoff and for other kiosks after it", () => {
  const bhnBeforeCutoff = forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: [{ reportDate: "2026-09-17", soldQuantity: 183, closingQuantity: 89 }],
  }], "2026-09-18");
  const otherKiosk = forecastVehicleBread([{
    locationId: "other-location",
    locationCode: "HCM999-OTHER",
    reports: [{ reportDate: "2026-09-18", soldQuantity: 183, closingQuantity: 89 }],
  }], "2026-09-19");

  assert.equal(bhnBeforeCutoff.locations[0].recommendedQuantity, 100);
  assert.equal(bhnBeforeCutoff.locations[0].roundingDecision, "round_down_existing_stock_buffer");
  assert.equal(otherKiosk.locations[0].recommendedQuantity, 100);
  assert.equal(otherKiosk.locations[0].roundingDecision, "round_down_existing_stock_buffer");
});

test("keeps closure gates ahead of fixed inbound policies", () => {
  const result = forecastVehicleBread([{
    locationId: "policy-location",
    locationCode: "HCM001-BV",
    reports: [{ reportDate: "2026-08-11", soldQuantity: 200, closingQuantity: 0 }],
  }], "2026-08-12", [{
    policyCode: "test-fixed-policy",
    locationId: "policy-location",
    locationCode: "HCM001-BV",
    skuCode: "BMQ-001",
    quantity: 160,
    effectiveFromServiceDate: "2026-08-01",
    effectiveFromCutoffDate: "2026-07-31",
  }]);

  assert.equal(result.totalQuantity, 0);
  assert.equal(result.locations[0].roundingDecision, "lunar_day_30_monthly_off");
  assert.equal(result.locations[0].fixedInboundPolicy, undefined);
});

test("uses fixed inbound for an active location with no report history while closure still wins", () => {
  const policy = [{
    policyCode: "test-fixed-policy",
    locationId: "policy-location",
    locationCode: "HCM001-BV",
    skuCode: "BMQ-001",
    quantity: 160,
    effectiveFromServiceDate: "2026-08-01",
    effectiveFromCutoffDate: "2026-07-31",
  }];
  const open = forecastVehicleBread([{
    locationId: "policy-location",
    locationCode: "HCM001-BV",
    reports: [],
  }], "2026-08-13", policy);
  const closed = forecastVehicleBread([{
    locationId: "policy-location",
    locationCode: "HCM001-BV",
    reports: [],
  }], "2026-08-12", policy);

  assert.equal(open.locations[0].recommendedQuantity, 160);
  assert.equal(open.locations[0].roundingDecision, "fixed_daily_inbound_policy");
  assert.equal(closed.locations[0].recommendedQuantity, 0);
  assert.equal(closed.locations[0].roundingDecision, "lunar_day_30_monthly_off");
});

test("applies the cutoff-day DAT note quantity before fixed and dynamic policy", () => {
  const result = forecastVehicleBread([{
    locationId: "8b353493-c3cb-436e-80f7-a9a1d1a57cd3",
    locationCode: "HCM004-BHN",
    reports: [
      { reportId: "cutoff", reportDate: "2026-09-27", soldQuantity: 91, closingQuantity: 89, noteOrderQuantity: 77 },
      { reportId: "stale", reportDate: "2026-09-26", soldQuantity: 183, closingQuantity: 19 },
    ],
  }], "2026-09-28");

  assert.equal(result.totalQuantity, 77);
  assert.equal(result.locations[0].recommendedQuantity, 77);
  assert.equal(result.locations[0].roundingDecision, "staff_note_order_override");
  assert.deepEqual(result.locations[0].staffNoteOrderOverride, { reportId: "cutoff", quantity: 77 });
  assert.equal(result.locations[0].latestReportDate, "2026-09-27");
});

test("ignores a DAT note that is not on the cutoff day", () => {
  const result = forecastVehicleBread([{
    locationId: "other",
    locationCode: "HCM999-OTHER",
    reports: [
      { reportId: "older", reportDate: "2026-09-26", soldQuantity: 100, closingQuantity: 0, noteOrderQuantity: 77 },
    ],
  }], "2026-09-28");

  assert.notEqual(result.locations[0].roundingDecision, "staff_note_order_override");
  assert.equal(result.locations[0].staffNoteOrderOverride, undefined);
});

test("a cutoff-day DAT note lifts the lunar day 30 closure (owner 08/12/2026)", () => {
  const result = forecastVehicleBread([{
    locationId: "bv",
    locationCode: "HCM001-BV",
    reports: [
      { reportId: "cutoff", reportDate: "2026-08-11", soldQuantity: 200, closingQuantity: 0, noteOrderQuantity: 77 },
    ],
  }], "2026-08-12");

  assert.equal(result.totalQuantity, 77);
  assert.equal(result.locations[0].recommendedQuantity, 77);
  assert.equal(result.locations[0].roundingDecision, "staff_note_order_override");
  assert.equal(result.locations[0].closureReason, null);
  assert.deepEqual(result.locations[0].staffNoteOrderOverride, { reportId: "cutoff", quantity: 77 });
});

test("extracts only explicit auditable kiosk bread-order requests from free-text notes", () => {
  assert.deepEqual(extractKioskBreadOrderNoteProposal("Đặt bánh 180 que dùm em"), {
    quantity: 180,
    rawText: "Đặt bánh 180 que dùm em",
    evidenceText: "Đặt bánh 180 que",
    parserRule: "explicit-dat-quantity-v2",
    confidence: "explicit",
    requiresConfirmation: false,
  });
  assert.deepEqual(extractKioskBreadOrderNoteProposal("dat banh mi 160"), {
    quantity: 160,
    rawText: "dat banh mi 160",
    evidenceText: "dat banh mi 160",
    parserRule: "explicit-dat-quantity-v2",
    confidence: "explicit",
    requiresConfirmation: false,
  });
  assert.equal(extractKioskBreadOrderNoteProposal("Hotline 0909123456, doanh thu 1400000"), null);
  assert.equal(extractKioskBreadOrderNoteProposal("Hôm nay bán 160 bánh"), null);
  assert.equal(extractKioskBreadOrderNoteProposal("Đặt bánh 160 và 180"), null);
});

test("reads the order quantity when staff also write stock figures beside it (Bùi Viện notes)", () => {
  const quantity = (note: string) => extractKioskBreadOrderNoteProposal(note)?.quantity ?? null;
  assert.equal(quantity("Hôm nay  tồn cuối còn 35   Mai  nhập  100 que"), 100);
  assert.equal(quantity("Tồn cuối của hôm nay còn 10  trên ap  bi sai  mai  nhập 100"), 100);
  assert.equal(quantity("Mai nhập 100 que"), 100);
  assert.equal(quantity("Bán 80 que, tồn 20, đặt 120"), 120);
});

test("does not turn receipts on a past date or an explicit 'mai không' into an order", () => {
  const quantity = (note: string) => extractKioskBreadOrderNoteProposal(note)?.quantity ?? null;
  assert.equal(
    quantity("Tồn của ngày 11  là không  que   Ngày 12  nhập  120 que   Bán  còn  tồn  90 que  mai không"),
    null,
  );
  assert.equal(quantity("Mai  ko  nhập  bánh"), null);
  assert.equal(quantity("Nhập 120 que mai không"), null);
  assert.equal(quantity("Đặt bánh 160 và 180"), null);
  assert.equal(quantity("Tồn 35, bán 80 và 90"), null);
});

test("accepts DAT, Đặt, Order and Nhập bread-note forms case and diacritic insensitively", () => {
  const accepted: Array<[string, number]> = [
    ["DAT 30", 30],
    ["dat 40 que", 40],
    ["Đặt 25", 25],
    ["Đặt bánh mì 160", 160],
    ["Đặt bánh (mì) 45", 45],
    ["Order bánh 120", 120],
    ["Order (bánh) 90", 90],
    ["dat 30 cây", 30],
    ["dat 1000", 1000],
    ["Dat 30, thiếu 5", 30],
    ["dat 30 dat 30", 30],
    ["Ngày mai nhập 140 que", 140],
    ["Ngày mai nhập cho cô 120 que", 120],
    ["NHAP 60", 60],
    ["nhap banh 90", 90],
    ["Ngày mai nhập cho cô 80 vì sáng thứ 7 và chủ nhứt j bán được", 80],
  ];
  for (const [note, expected] of accepted) {
    const proposal = extractKioskBreadOrderNoteProposal(note);
    assert.ok(proposal, `expected a proposal for: ${note}`);
    assert.equal(proposal.quantity, expected, note);
    assert.equal(proposal.parserRule, "explicit-dat-quantity-v2", note);
    assert.equal(proposal.requiresConfirmation, false, note);
  }
});

test("rejects non-integers, out-of-range and ambiguous DAT quantities", () => {
  const rejected = [
    "dat 0",
    "dat 1001",
    "dat 3.5",
    "dat 30 thiếu 20",
    "dat 5 thiếu 20",
    "dat banh 160, dat banh 180",
    "dat 30, doanh thu 1400000",
    "Đặt bánh 160 và 180",
    "Hôm nay bán 160 bánh",
    "bán đạt 120 que",
    "ĐẠT 120",
    "chưa đặt 60 vì hết pate",
    "không đặt 50",
    "không nhập 50",
    "nhập 120 và đặt 140",
  ];
  for (const note of rejected) {
    assert.equal(extractKioskBreadOrderNoteProposal(note), null, note);
  }
});

test("does not create vehicle demand for an active location without submitted bread reports", () => {
  const result = forecastVehicleBread([{ locationId: "new", locationCode: "HCM-NEW", reports: [] }]);
  assert.equal(result.totalQuantity, 0);
  assert.deepEqual(result.warnings, ["HCM-NEW:no_submitted_bread_report"]);
});

test("subtracts an exact negative latest closing so deficits increase the vehicle order", () => {
  const result = forecastVehicleBread([{
    locationId: "negative",
    locationCode: "HCM-NEG",
    reports: [{ reportDate: "2026-08-10", soldQuantity: 100, closingQuantity: -10 }],
  }]);

  assert.equal(result.locations[0].latestClosingQuantity, -10);
  assert.equal(result.totalQuantity, 120);
});

test("uses exact quantity from the latest VietJet cumulative email for target service date", () => {
  const result = selectLatestVietjetQuantity([
    {
      inboxId: "older",
      receivedAt: "2026-08-09T08:00:00Z",
      productionItems: [{ service_date: "2026-08-11", product_code: "40000294", qty: 188 }],
    },
    {
      inboxId: "latest",
      receivedAt: "2026-08-10T08:00:00Z",
      productionItems: [{ service_date: "2026-08-11", product_code: "40000294", qty: 196 }],
    },
    {
      inboxId: "other-product",
      receivedAt: "2026-08-10T09:00:00Z",
      productionItems: [{ service_date: "2026-08-11", product_code: "OTHER", qty: 999 }],
    },
  ], "2026-08-11");

  assert.equal(result.quantity, 196);
  assert.equal(result.inboxId, "latest");
});

test("supplier message orders dealer exchange and makeup from the bakery and audits the credit", () => {
  const message = buildDailyBreadOrderMessage({
    orderDate: "2026-08-11",
    dealerOrderedQuantity: 1460,
    dealerExchangeQuantity: 12,
    dealerMakeupQuantity: 20,
    vehicleQuantity: 600,
    vietjetQuantity: 196,
  });

  assert.match(message, /• Đại lý: 1\.460 que/);
  assert.match(message, /• Điểm bán: 600 que/);
  assert.match(message, /• Đổi, trả: 12 que/);
  assert.match(message, /• Bù: 20 que/);
  assert.match(message, /• Tổng khấu trừ: 32 que/);
  assert.match(message, /• Số lượng tính tiền: 2\.068 que/);
  assert.match(message, /2️⃣ BÁNH MÌ VIETJET/);
  assert.doesNotMatch(message, /SKU RIÊNG/);
  assert.doesNotMatch(message, /Hai SKU được đặt hàng/);
  assert.doesNotMatch(message, /không cộng gộp số lượng/);
  assert.match(message, /• Ghi nhận công nợ: 200/);
  assert.doesNotMatch(message, /Coop/);
  assert.doesNotMatch(message, /tồn nội bộ/i);
});

test("Mầm non May keeps 597 as revenue demand and rounds only the supplier order", () => {
  const parseMamNonMayEmailOrder = (dailyBreadOrder as unknown as {
    parseMamNonMayEmailOrder?: (input: { sender: string; subject: string; body: string; receivedAt: string }) => unknown;
  }).parseMamNonMayEmailOrder || (() => null);

  assert.deepEqual(parseMamNonMayEmailOrder({
    sender: "mi@bmq.vn",
    subject: "Mầm Non Canada ( CTY May )",
    body: "Bánh mì pate : 597 que",
    receivedAt: "2026-09-02T12:28:03.000Z",
  }), {
    customerName: "Mầm non May",
    serviceDate: "2026-09-03",
    orderedQuantity: 597,
    revenueQuantity: 597,
    supplierQuantity: 600,
    warehouseSurplusQuantity: 3,
  });
});

test("Mầm non May parser rejects near-miss subjects", () => {
  const parseMamNonMayEmailOrder = (dailyBreadOrder as unknown as {
    parseMamNonMayEmailOrder?: (input: { sender: string; subject: string; body: string; receivedAt: string }) => unknown;
  }).parseMamNonMayEmailOrder || (() => null);
  const base = {
    sender: "mi@bmq.vn",
    body: "Bánh mì pate : 597 que",
    receivedAt: "2026-09-02T12:28:03.000Z",
  };

  assert.equal(parseMamNonMayEmailOrder({ ...base, subject: "Mầm Non Canada" }), null);
  assert.equal(parseMamNonMayEmailOrder({ ...base, subject: "CTY May" }), null);
  assert.equal(parseMamNonMayEmailOrder({ ...base, subject: "Mầm Non Canada - lớp Lá (CTY May)" }), null);
  assert.equal(parseMamNonMayEmailOrder({ ...base, subject: "Đơn Mầm Non Canada (CTY May) bổ sung" }), null);
});

test("supplier message includes exact Mầm non demand before whole-order batch rounding", () => {
  const input = {
    orderDate: "2026-09-03",
    dealerOrderedQuantity: 1940,
    dealerExchangeQuantity: 39,
    dealerMakeupQuantity: 8,
    vehicleQuantity: 220,
    mamNonOrderedQuantity: 597,
    vietjetQuantity: 215,
  } as Parameters<typeof buildDailyBreadOrderMessage>[0] & { mamNonOrderedQuantity: number };
  const message = buildDailyBreadOrderMessage(input);

  assert.match(message, /• Mầm non May: 597 que/);
  assert.match(message, /• Cộng đặt mới: 2\.757 que/);
  assert.match(message, /• Nhu cầu thực tế: 2\.804 que/);
  assert.match(message, /• Điều chỉnh đủ mẻ: \+16 que/);
  assert.match(message, /• Tổng giao: 2\.820 que/);
  assert.match(message, /• Số lượng tính tiền: 2\.773 que/);
});

test("includes kiosk exchange and makeup in bakery payable credit", () => {
  const message = buildDailyBreadOrderMessage({
    orderDate: "2026-08-25",
    dealerOrderedQuantity: 1760,
    dealerExchangeQuantity: 70,
    dealerMakeupQuantity: 23,
    vehicleQuantity: 360,
    vehicleExchangeQuantity: 2,
    vehicleMakeupQuantity: 0,
    vietjetQuantity: 180,
  });

  assert.equal(message, [
    "📦 ĐƠN ĐẶT HÀNG BMQ",
    "Ngày giao: 25/08/2026",
    "NCC: BMQ - HKD Tuyết Anh",
    "",
    "━━━━━━━━━━━━━━",
    "1️⃣ BÁNH MÌ QUE BMQ",
    "━━━━━━━━━━━━━━",
    "",
    "ĐẶT MỚI",
    "• Đại lý: 1.760 que",
    "• Điểm bán: 360 que",
    "• Cộng đặt mới: 2.120 que",
    "",
    "ĐỔI / BÙ / TRẢ",
    "• Đổi, trả: 72 que",
    "  └ Đại lý 70 · Điểm bán 2",
    "• Bù: 23 que",
    "• Tổng khấu trừ: 95 que",
    "",
    "NCC CẦN GIAO",
    "• Nhu cầu thực tế: 2.215 que",
    "• Điều chỉnh đủ mẻ: +5 que",
    "• Tổng giao: 2.220 que",
    "",
    "GHI NHẬN CÔNG NỢ NCC",
    "• Số lượng giao: 2.220 que",
    "• Khấu trừ đổi/bù/trả: −95 que",
    "• Số lượng tính tiền: 2.125 que",
    "",
    "━━━━━━━━━━━━━━",
    "2️⃣ BÁNH MÌ VIETJET",
    "━━━━━━━━━━━━━━",
    "",
    "• Số lượng đặt: 180",
    "• Số lượng NCC giao: 180",
    "• Ghi nhận công nợ: 180",
  ].join("\n"));
});

test("rounds BMQ totals upward to complete 20-stick pate batches", () => {
  const cases = [
    { raw: 230, expected: 240 },
    { raw: 250, expected: 260 },
    { raw: 260, expected: 260 },
  ];

  for (const { raw, expected } of cases) {
    const message = buildDailyBreadOrderMessage({
      orderDate: "2026-08-12",
      dealerOrderedQuantity: raw,
      dealerExchangeQuantity: 0,
      dealerMakeupQuantity: 0,
      vehicleQuantity: 0,
      vietjetQuantity: 0,
    });
    assert.match(message, new RegExp(`• Tổng giao: ${expected} que$`, "m"));
  }
});

test("keeps supplier dealer line exact when there is no internal exchange or makeup", () => {
  const message = buildDailyBreadOrderMessage({
    orderDate: "2026-08-12",
    dealerOrderedQuantity: 100,
    vehicleQuantity: 50,
    vietjetQuantity: 0,
  });
  assert.match(message, /Ngày giao: 12\/08\/2026/);
  assert.match(message, /• Đại lý: 100 que/);
  assert.match(message, /• Điểm bán: 50 que/);
  assert.match(message, /• Tổng khấu trừ: 0 que/);
  assert.match(message, /• Tổng giao: 160 que/);
});

test("formats supplier correction as full replacement with corrected totals", () => {
  const message = buildDailyBreadOrderCorrectionMessage({
    orderDate: "2026-08-20",
    dealerOrderedQuantity: 100,
    dealerExchangeQuantity: 8,
    dealerMakeupQuantity: 12,
    vehicleQuantity: 220,
    vietjetQuantity: 196,
    affectedLocationName: "Bùi Hữu Nghĩa",
    affectedDeltaQuantity: 150,
  });

  assert.match(message, /^ĐIỀU CHỈNH ĐẶT BÁNH - THAY THẾ TOÀN BỘ/m);
  assert.match(message, /Chênh lệch điểm bị sửa \(Bùi Hữu Nghĩa\): 150 que tăng/);
  assert.match(message, /📦 ĐƠN ĐẶT HÀNG BMQ/);
  assert.match(message, /• Đại lý: 100 que/);
  assert.match(message, /• Điểm bán: 220 que/);
  assert.match(message, /• Tổng khấu trừ: 20 que/);
  assert.match(message, /• Số lượng tính tiền: 320 que/);
  assert.match(message, /2️⃣ BÁNH MÌ VIETJET/);
  assert.doesNotMatch(message, /SKU RIÊNG|Hai SKU được đặt hàng|không cộng gộp số lượng/);
});

test("formats warehouse correction as full replacement with affected point adjustment", () => {
  const message = buildWarehouseKioskBreadDispatchCorrectionMessage({
    orderDate: "2026-08-20",
    affectedLocationName: "Bùi Hữu Nghĩa",
    previousAffectedQuantity: 0,
    correctedAffectedQuantity: 220,
    locations: [
      { locationCode: "HCM004-BHN", locationName: "276 Bùi Hữu Nghĩa", orderQuantity: 220, shortageQuantity: 0, returnsQuantity: 0, wasteQuantity: 0 },
    ],
  });

  assert.equal(message, [
    "ĐIỀU CHỈNH GIAO BÁNH KHO - THAY THẾ TOÀN BỘ",
    "Chênh lệch điểm bị sửa (Bùi Hữu Nghĩa): 220 que tăng",
    "Tổng đúng sau chỉnh sửa:",
    "ĐẶT BÁNH 20/8",
    "",
    "Bùi Hữu Nghĩa: đặt 220 que",
    "",
    "Tổng đặt mới: 220 que",
    "Tổng bù: 0 que",
    "Tổng đổi: 0 que",
    "KHO CẦN GIAO: 220 QUE",
  ].join("\n"));
});

test("formats supplier correction decrease as full replacement", () => {
  const message = buildDailyBreadOrderCorrectionMessage({
    orderDate: "2026-08-20",
    dealerOrderedQuantity: 100,
    vehicleQuantity: 60,
    vietjetQuantity: 0,
    affectedLocationName: "Điểm A",
    affectedDeltaQuantity: -40,
  });

  assert.match(message, /40 que giảm/);
  assert.match(message, /• Tổng giao: 160 que/);
});

test("formats warehouse correction decrease as full replacement", () => {
  const message = buildWarehouseKioskBreadDispatchCorrectionMessage({
    orderDate: "2026-08-20",
    affectedLocationName: "Điểm A",
    previousAffectedQuantity: 80,
    correctedAffectedQuantity: 40,
    locations: [
      { locationCode: "HCM-A", locationName: "Điểm A", orderQuantity: 40, shortageQuantity: 0, returnsQuantity: 0, wasteQuantity: 0 },
    ],
  });

  assert.match(message, /40 que giảm/);
  assert.match(message, /KHO CẦN GIAO: 40 QUE/);
});

test("locks at 23:59 Vietnam and targets the next Vietnam calendar day", () => {
  assert.equal(nextVietnamDateKey(new Date("2026-08-10T16:59:00Z")), "2026-08-11");
  assert.equal(nextVietnamDateKey(new Date("2026-12-31T16:59:00Z")), "2027-01-01");
  assert.equal(nextVietnamDateKey(new Date("invalid")), null);
});
