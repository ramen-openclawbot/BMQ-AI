// Suggest the next free attendance code for a new employee. Drivers use
// GH01, GH02…; everyone else uses five-digit numbers (00001…). Every code ever
// seen (this period, the previous period, login contacts) counts as taken so a
// retired code is never handed out again.

import type { PayrollGroup } from "./types.ts";

export function nextEmployeeCode(group: PayrollGroup, usedCodes: Iterable<string>): string {
  const used = new Set([...usedCodes].map((code) => code.trim().toUpperCase()));
  if (group === "Giao hàng") {
    let max = 0;
    for (const code of used) {
      const match = /^GH(\d+)$/.exec(code);
      if (match) max = Math.max(max, Number(match[1]));
    }
    let next = max + 1;
    while (used.has(`GH${String(next).padStart(2, "0")}`)) next += 1;
    return `GH${String(next).padStart(2, "0")}`;
  }
  let max = 0;
  for (const code of used) {
    if (/^\d+$/.test(code)) max = Math.max(max, Number(code));
  }
  let next = max + 1;
  while (used.has(String(next).padStart(5, "0"))) next += 1;
  return String(next).padStart(5, "0");
}
