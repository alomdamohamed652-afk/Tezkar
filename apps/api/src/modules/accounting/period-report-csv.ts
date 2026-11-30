// Flat CSV of a saved period-close report. The report JSON is the immutable snapshot; this only formats it.
// UTF-8 with BOM so Excel opens Arabic correctly. String cells that start with = + - @ are prefixed with ' (spreadsheet formula injection).

const KEY_LABELS: Record<string, string> = {
  id: "المعرّف", code: "الكود", employee_id: "معرّف الموظف", employee_code: "كود الموظف", full_name: "الاسم", employee_name: "الاسم",
  amount: "المبلغ", balance: "الرصيد", credit: "دائن", debit: "مدين", total: "الإجمالي", status: "الحالة", reason: "السبب", notes: "ملاحظات",
  description: "البيان", direction: "الاتجاه", transaction_date: "التاريخ", settlement_date: "تاريخ التسوية", payment_date: "تاريخ الدفع",
  created_at: "تاريخ الإنشاء", gross_amount: "إجمالي المستحق", cash_paid_amount: "المدفوع نقدًا", advance_repayment_amount: "سداد سلف",
  remaining: "المتبقي", repaid: "المسدد", product_id: "معرّف المنتج", warehouse_id: "معرّف المخزن", location_id: "معرّف الموقع",
  quantity: "الكمية", adjustment_type: "نوع التسوية", adjustment_date: "تاريخ التسوية", entry_type: "نوع القيد", credit_amount: "دائن", debit_amount: "مدين"
};
const SECTIONS: { key: string; title: string }[] = [
  { key: "cashCustody", title: "أرصدة العهدة النقدية" }, { key: "custodyMovements", title: "حركات العهدة" },
  { key: "workerDues", title: "مستحقات العمال" }, { key: "earningsAdjustments", title: "تسويات المستحقات" },
  { key: "workerSettlements", title: "تسويات العمال" }, { key: "payrollPayments", title: "مدفوعات الرواتب" },
  { key: "advances", title: "السلف" }, { key: "inventory", title: "المخزون" }
];

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s: string;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "object") s = JSON.stringify(value); else s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
const line = (cells: unknown[]) => cells.map(csvCell).join(",");

export function periodReportToCsv(report: any): string {
  const out: string[] = [];
  out.push(line(["تقرير إقفال فترة"]));
  out.push(line(["اسم الفترة", report?.period?.name ?? ""]));
  out.push(line(["من", report?.period?.start ?? "", "إلى", report?.period?.end ?? ""]));
  out.push(line(["تاريخ إنشاء التقرير", report?.generatedAt ?? ""]));
  out.push(line(["إجمالي الإيرادات", report?.totals?.revenue ?? 0]));
  out.push(line(["إجمالي المصروفات", report?.totals?.expenses ?? 0]));
  const sections: { title: string; rows: any[] }[] = SECTIONS.map(s => ({ title: s.title, rows: Array.isArray(report?.[s.key]) ? report[s.key] : [] }));
  if (report?.pending && typeof report.pending === "object") sections.push({ title: "بنود معلقة", rows: [report.pending] });
  const flags = report?.reviewFlags?.negativeCustodyBalances;
  if (Array.isArray(flags) && flags.length) sections.push({ title: "أرصدة عهدة سالبة تحتاج تفسيرًا", rows: flags });
  for (const sec of sections) {
    out.push("");
    out.push(line([sec.title]));
    if (!sec.rows.length) { out.push(line(["لا توجد بيانات"])); continue; }
    const keys: string[] = [];
    for (const r of sec.rows) for (const k of Object.keys(r ?? {})) if (!keys.includes(k)) keys.push(k);
    out.push(line(keys.map(k => KEY_LABELS[k] ?? k)));
    for (const r of sec.rows) out.push(line(keys.map(k => (r ?? {})[k])));
  }
  return "\uFEFF" + out.join("\r\n") + "\r\n";
}
