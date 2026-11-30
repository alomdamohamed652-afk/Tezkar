import { test } from "node:test";
import assert from "node:assert/strict";
import { csvCell, periodReportToCsv } from "../src/modules/accounting/period-report-csv.js";

test("csv cells: quoting, numbers untouched, formula injection neutralised", () => {
  assert.equal(csvCell(null), "");
  assert.equal(csvCell(-12.5), "-12.5");
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
  assert.equal(csvCell("=HYPERLINK(\"x\")"), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell("-5 جنيه"), "'-5 جنيه");
  assert.equal(csvCell({ a: 1 }), '"{""a"":1}"');
});

test("period report csv: summary, sections, empty sections, negative custody flags", () => {
  const csv = periodReportToCsv({
    period: { name: "فترة 1", start: "2026-08-01", end: "2026-11-29" }, generatedAt: "2026-11-29T10:00:00Z", totals: { revenue: 1000, expenses: 250.5 },
    cashCustody: [{ employee_id: "e1", code: "EMP-1", full_name: "أحمد", balance: -5 }], workerDues: [], advances: [{ code: "ADV-1", remaining: 30 }],
    pending: { open_advances: 2 }, reviewFlags: { negativeCustodyBalances: [{ employeeCode: "EMP-1", balance: -5 }] }
  });
  assert.ok(csv.startsWith("\uFEFFتقرير إقفال فترة"));
  assert.ok(csv.includes("إجمالي الإيرادات,1000") && csv.includes("إجمالي المصروفات,250.5"));
  assert.ok(csv.includes("أرصدة العهدة النقدية\r\nمعرّف الموظف,الكود,الاسم,الرصيد\r\ne1,EMP-1,أحمد,-5"));
  assert.ok(csv.includes("مستحقات العمال\r\nلا توجد بيانات"));
  assert.ok(csv.includes("السلف\r\nالكود,المتبقي\r\nADV-1,30"));
  assert.ok(csv.includes("بنود معلقة") && csv.includes("أرصدة عهدة سالبة تحتاج تفسيرًا"));
});
