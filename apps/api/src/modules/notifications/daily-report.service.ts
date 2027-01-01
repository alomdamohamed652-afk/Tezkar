import { pool } from "../../db/pool.js";
import { notifyType } from "./events.service.js";

// The daily operations summary. It is one notification of type report.daily, sent to the
// audiences the registry names, so a disabled preference silences it for that person only.
// Numbers are read from the same tables the screens use; nothing is estimated.

type Totals = {
  date: string;
  productionQuantity: number;
  productionEntries: number;
  deliveriesReleased: number;
  receipts: number;
  scrapQuantity: number;
  belowMinimum: number;
  pendingApprovals: number;
};

async function totalsFor(fromISO: string, toISO: string, dateLabel: string): Promise<Totals> {
  const production = await pool.query(
    `SELECT COALESCE(SUM(pe.quantity),0)::float8 AS quantity, COUNT(*)::int AS entries
       FROM production_entries pe
      WHERE pe.status='APPROVED' AND pe.work_date BETWEEN $1::date AND $2::date`,
    [fromISO, toISO]
  );
  const deliveries = await pool.query(
    `SELECT COUNT(*)::int AS total FROM delivery_permissions
      WHERE status='RELEASED' AND released_at::date BETWEEN $1::date AND $2::date`,
    [fromISO, toISO]
  );
  const receipts = await pool.query(
    `SELECT COUNT(*)::int AS total FROM stock_movements
      WHERE movement_type='IN' AND created_at::date BETWEEN $1::date AND $2::date`,
    [fromISO, toISO]
  );
  const scrap = await pool.query(
    `SELECT COALESCE(SUM(quantity),0)::float8 AS quantity FROM production_scrap_records
      WHERE created_at::date BETWEEN $1::date AND $2::date`,
    [fromISO, toISO]
  );
  const lowStock = await pool.query(
    `SELECT COUNT(*)::int AS total FROM stock_balances b
       JOIN products p ON p.id=b.product_id
      WHERE b.quantity > 0 AND p.minimum_stock > 0 AND b.quantity < p.minimum_stock`
  );
  const pending = await pool.query(
    `SELECT COUNT(*)::int AS total FROM delivery_permissions WHERE status='READY'`
  );
  return {
    date: dateLabel,
    productionQuantity: Number(production.rows[0]?.quantity ?? 0),
    productionEntries: Number(production.rows[0]?.entries ?? 0),
    deliveriesReleased: Number(deliveries.rows[0]?.total ?? 0),
    receipts: Number(receipts.rows[0]?.total ?? 0),
    scrapQuantity: Number(scrap.rows[0]?.quantity ?? 0),
    belowMinimum: Number(lowStock.rows[0]?.total ?? 0),
    pendingApprovals: Number(pending.rows[0]?.total ?? 0)
  };
}

function summaryLine(totals: Totals) {
  return [
    `إنتاج معتمد: ${totals.productionQuantity.toLocaleString("ar-EG")} (${totals.productionEntries} سجل)`,
    `أذون خرجت: ${totals.deliveriesReleased}`,
    `استلامات: ${totals.receipts}`,
    `هالك: ${totals.scrapQuantity.toLocaleString("ar-EG")}`,
    `أصناف تحت الحد الأدنى: ${totals.belowMinimum}`,
    `أذون جاهزة مستنية قرار: ${totals.pendingApprovals}`
  ].join(" · ");
}

/** Cairo's calendar date, so a 9pm job reports the day the factory just finished. */
export function cairoDate(offsetDays = 0): string {
  const now = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export async function runDailyReport(dateISO = cairoDate(-1)) {
  const totals = await totalsFor(dateISO, dateISO, dateISO);
  return notifyType("report.daily", {
    title: `تقرير ${dateISO}`,
    message: summaryLine(totals),
    link: "/management"
  });
}

export async function runWeeklyReport(todayISO = cairoDate(-1)) {
  const start = new Date(todayISO + "T12:00:00Z");
  start.setUTCDate(start.getUTCDate() - 6);
  const fromISO = start.toISOString().slice(0, 10);
  const totals = await totalsFor(fromISO, todayISO, `${fromISO} ← ${todayISO}`);
  return notifyType("report.daily", {
    title: `ملخص الأسبوع ${fromISO} ← ${todayISO}`,
    message: summaryLine(totals),
    link: "/management"
  });
}
