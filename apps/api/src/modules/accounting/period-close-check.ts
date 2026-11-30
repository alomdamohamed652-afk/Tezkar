// Pre-close checklist for an accounting period. Read-only: it never writes.
// "Primary warehouse" (المخزن الأساسي) = the RAW_MATERIAL-type warehouse (all raw materials live there).
// If none exists it falls back to the largest stock value; the closer can pick another explicitly.
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

export type CloseCheck = { key: string; label: string; ok: boolean; blocking: boolean; detail: string };
export type CloseCheckResult = { primaryWarehouse: { id: string; name: string } | null; checks: CloseCheck[]; blocked: boolean };

const SMALL_DUE = 10;

export async function runCloseChecks(db: Q, period: { id: string; period_start: string; period_end: string }, primaryWarehouseId?: string | null): Promise<CloseCheckResult> {
  const checks: CloseCheck[] = [];
  const wh = await db.query(
    `SELECT w.id,w.name,w.warehouse_type,COALESCE(SUM(sb.inventory_value),0) AS value,COALESCE(SUM(sb.quantity),0) AS qty
       FROM warehouses w LEFT JOIN stock_balances sb ON sb.warehouse_id=w.id
      WHERE w.is_active=TRUE GROUP BY w.id,w.name,w.warehouse_type ORDER BY value DESC,w.name`);
  const withStock = wh.rows.filter(r => Number(r.qty) > 0);
  const chosen = (primaryWarehouseId ? wh.rows.find(r => r.id === primaryWarehouseId) : null) ?? wh.rows.find(r => r.warehouse_type === "RAW_MATERIAL") ?? withStock[0] ?? wh.rows[0] ?? null;
  const primary = chosen ? { id: String(chosen.id), name: String(chosen.name) } : null;

  const counts = await db.query(
    `SELECT warehouse_id,COUNT(*)::int AS n FROM stock_counts WHERE count_date BETWEEN $1::date AND $2::date GROUP BY warehouse_id`,
    [period.period_start, period.period_end]);
  const countedBy = new Map(counts.rows.map(r => [String(r.warehouse_id), Number(r.n)]));
  const primaryHasStock = !!chosen && Number(chosen.qty) > 0;
  const primaryCounted = !!primary && (countedBy.get(primary.id) ?? 0) > 0;
  checks.push({
    key: "stock_count", label: "جرد المخزن الأساسي داخل الفترة",
    ok: !primaryHasStock || primaryCounted, blocking: true,
    detail: !primary ? "لا يوجد مخزن" : !primaryHasStock ? "لا يوجد رصيد في المخزن الأساسي فلا جرد مطلوب"
      : primaryCounted ? "تم جرد «" + primary.name + "» داخل الفترة" : "لا يوجد جرد مكتمل لـ«" + primary.name + "» داخل الفترة"
  });
  const unCounted = withStock.filter(r => primary && r.id !== primary.id && !countedBy.get(String(r.id)));
  checks.push({
    key: "other_warehouses", label: "مخازن أخرى فيها رصيد ولم تُجرد", ok: unCounted.length === 0, blocking: false,
    detail: unCounted.length ? unCounted.map(r => String(r.name)).join("، ") : "لا يوجد"
  });

  const unalloc = await db.query(
    `SELECT COUNT(*)::int AS n FROM (
       SELECT e.id FROM accounting_expenses e
         LEFT JOIN accounting_expense_allocations a ON a.expense_id=e.id AND a.period_id=$3
        WHERE e.expense_type='ADMINISTRATIVE' AND e.expense_date BETWEEN $1 AND $2
        GROUP BY e.id,e.amount HAVING ROUND(e.amount*100)<>ROUND(COALESCE(SUM(a.amount),0)*100)) x`,
    [period.period_start, period.period_end, period.id]);
  checks.push({
    key: "admin_allocated", label: "توزيع المصروفات الإدارية على الطلبيات", ok: Number(unalloc.rows[0]?.n ?? 0) === 0, blocking: true,
    detail: Number(unalloc.rows[0]?.n ?? 0) ? Number(unalloc.rows[0]?.n ?? 0) + " مصروف إداري غير موزع بالكامل" : "كل المصروفات موزعة"
  });

  // Dues on orders that are still running (DRAFT/PLANNED/IN_PROGRESS) carry over to the next period and never block.
  // Attribution is an approximation: payments are assumed to settle finished-order earnings first, so
  // carried = min(balance, approved earnings on running orders) and the rest must be settled.
  const dues = await db.query(
    `WITH bal AS (
       SELECT e.id,e.code,e.full_name,SUM(l.credit_amount-l.debit_amount) AS balance
         FROM employees e JOIN employee_earnings_ledger l ON l.employee_id=e.id AND l.created_at::date<=$1::date
        GROUP BY e.id,e.code,e.full_name HAVING SUM(l.credit_amount-l.debit_amount)>0),
     run AS (
       SELECT l.employee_id,SUM(l.credit_amount) AS running
         FROM employee_earnings_ledger l
         JOIN production_entries pe ON pe.id=l.production_entry_id
         JOIN order_stages os ON os.id=pe.order_stage_id
         JOIN production_orders po ON po.id=os.order_id
        WHERE l.entry_type='PRODUCTION_APPROVAL' AND l.created_at::date<=$1::date AND po.status IN ('DRAFT','PLANNED','IN_PROGRESS')
        GROUP BY l.employee_id)
     SELECT b.code,b.full_name,b.balance,LEAST(b.balance,COALESCE(r.running,0)) AS carried,
            b.balance-LEAST(b.balance,COALESCE(r.running,0)) AS to_settle
       FROM bal b LEFT JOIN run r ON r.employee_id=b.id ORDER BY b.balance DESC`, [period.period_end]);
  const big = dues.rows.filter(r => Number(r.to_settle) >= SMALL_DUE);
  const small = dues.rows.filter(r => Number(r.to_settle) > 0 && Number(r.to_settle) < SMALL_DUE);
  const carried = dues.rows.filter(r => Number(r.carried) > 0);
  checks.push({
    key: "dues_settled", label: "مستحقات العمال على طلبيات منتهية (10 جنيه فأكثر لازم تتسوّى)", ok: big.length === 0, blocking: false,
    detail: big.length ? big.length + " عامل عليهم مستحقات 10 جنيه فأكثر: " + big.slice(0, 5).map(r => r.full_name + " " + Number(r.to_settle).toFixed(2)).join("، ") : "لا يوجد"
  });
  checks.push({
    key: "dues_small", label: "باقي مستحقات أقل من 10 جنيه (تتسجل مصروف)", ok: small.length === 0, blocking: false,
    detail: small.length ? small.length + " عامل، إجمالي " + small.reduce((s, r) => s + Number(r.to_settle), 0).toFixed(2) : "لا يوجد"
  });
  checks.push({
    key: "dues_carried", label: "مستحقات على طلبيات شغالة (تنتقل للفترة الجديدة ولا تمنع الإقفال)", ok: true, blocking: false,
    detail: carried.length ? carried.length + " عامل، إجمالي المنقول " + carried.reduce((s, r) => s + Number(r.carried), 0).toFixed(2) : "لا يوجد"
  });

  const cust = await db.query(
    `SELECT e.full_name,SUM(CASE WHEN c.direction='IN' THEN c.amount ELSE -c.amount END) AS balance
       FROM employees e JOIN cash_custody_transactions c ON c.employee_id=e.id AND c.transaction_date<=$1::date
      GROUP BY e.id,e.full_name HAVING ABS(SUM(CASE WHEN c.direction='IN' THEN c.amount ELSE -c.amount END))>0.004`, [period.period_end]);
  checks.push({
    key: "custody", label: "العهد النقدية (تُسوّى يدويًا)", ok: cust.rows.length === 0, blocking: false,
    detail: cust.rows.length ? cust.rows.length + " عهدة رصيدها غير صفر: " + cust.rows.slice(0, 5).map(r => r.full_name + " " + Number(r.balance).toFixed(2)).join("، ") : "كلها صفر"
  });

  return { primaryWarehouse: primary, checks, blocked: checks.some(c => c.blocking && !c.ok) };
}
