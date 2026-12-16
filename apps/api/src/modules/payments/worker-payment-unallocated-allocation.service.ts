import type { PoolClient } from "pg";
import { writeAudit } from "../audit/audit.service.js";

/**
 * Attaches money a worker was already paid but that has no production behind it yet
 * (the unallocated remainder of an earlier settlement, or a legacy payment imported without
 * production rows) to that worker's genuinely unpaid approved production, oldest record first.
 *
 * Why this exists: an over-available settlement ("الفرق على حساب العامل") pays the worker more than
 * the approved production covers, so its excess is deliberately left unallocated. When new production
 * is approved, that earlier money should be the thing that pays it. Without this, the record stays
 * "غير مدفوع" while the worker's balance already excludes the money, and the settlement screen refuses
 * to settle selected records because it still sees an unallocated payment.
 *
 * Safety rules:
 * - Never touches a record that already carries its full earning from any source.
 * - Never allocates a reversed payment (a reversal paid nothing).
 * - Never moves money across workers or outside the order an expense is booked to.
 * - Idempotent: it only ever allocates the payment's current unallocated remainder, so a second run
 *   for the same state allocates nothing.
 * - Every allocation is written to the audit log with the payment, the amount and the records it paid.
 */
export type UnallocatedAllocationSummary = {
  payments: number;
  records: number;
  amount: number;
  allocations: Array<{ workerPaymentId: string; productionEntryId: string; amount: number }>;
};

/** Remaining unpaid amount of one approved production record, net of allocation reversals. */
const PRODUCTION_REMAINING_SQL = `GREATEST(COALESCE(p.total_earning_amount,p.earning_amount,0)
  -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
  -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a
    JOIN worker_payments awp ON awp.id=a.worker_payment_id
    WHERE a.production_entry_id=p.id
      AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements aes
        JOIN employee_earnings_settlement_allocations aesa ON aesa.settlement_id=aes.id
        WHERE aes.worker_payment_id=awp.id)),0)
  -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=a.id),0)) FROM worker_payment_allocations a
    JOIN worker_payments awp ON awp.id=a.worker_payment_id
    WHERE a.production_entry_id=p.id
      AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements aes
        JOIN employee_earnings_settlement_allocations aesa ON aesa.settlement_id=aes.id
        WHERE aes.worker_payment_id=awp.id)
      AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations aoa WHERE aoa.worker_payment_id=awp.id)),0)
  -COALESCE((SELECT SUM(hm.amount_snapshot) FROM historical_production_settlement_marks hm
    WHERE hm.production_entry_id=p.id AND hm.status='PAID_PREVIOUSLY'),0),0)`;

/**
 * Amount of one worker payment that is already attached to production, following the same
 * source precedence the rest of the payments module uses: the canonical settlement allocation,
 * then order allocations, then legacy allocations.
 */
const PAYMENT_ALLOCATED_SQL = `CASE
  WHEN EXISTS(SELECT 1 FROM employee_earnings_settlements es
               JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
              WHERE es.worker_payment_id=wp.id)
    THEN COALESCE((SELECT SUM(esa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r
            WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=esa.id),0))
          FROM employee_earnings_settlements es
          JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
         WHERE es.worker_payment_id=wp.id),0)
  WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wp.id)
    THEN COALESCE((SELECT SUM(owa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r
            WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=owa.id),0))
          FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wp.id),0)
  ELSE COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r
          WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0))
        FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id),0)
END`;

export async function allocateUnallocatedWorkerPaymentsForEmployee(
  client: PoolClient,
  input: {
    /** One worker, or null to sweep every worker that still has an unallocated remainder. */
    employeeId: string | null;
    actorUserId: string | null;
    actorEmployeeId: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    trigger: "production_approval" | "manual_reconcile";
    productionEntryId?: string | null;
  }
): Promise<UnallocatedAllocationSummary> {
  if (!input.employeeId) {
    const workers = await client.query(
      `SELECT DISTINCT wp.employee_id
         FROM worker_payments wp
        WHERE NOT EXISTS(SELECT 1 FROM financial_reversal_lines fr
                          WHERE fr.source_type='WORKER_PAYMENT' AND fr.source_id=wp.id)
          AND wp.gross_amount-(${PAYMENT_ALLOCATED_SQL}) > 0.009
        ORDER BY wp.employee_id
        LIMIT 200`
    );
    const swept: UnallocatedAllocationSummary = { payments: 0, records: 0, amount: 0, allocations: [] };
    for (const worker of workers.rows) {
      const part = await allocateUnallocatedWorkerPaymentsForEmployee(client, { ...input, employeeId: worker.employee_id });
      swept.payments += part.payments;
      swept.records += part.records;
      swept.amount = Math.round((swept.amount + part.amount) * 100) / 100;
      swept.allocations.push(...part.allocations);
    }
    return swept;
  }

  const candidates = await client.query(
    `SELECT wp.id, wp.gross_amount, wp.created_at, wp.idempotency_key, es.id AS settlement_id,
            ROUND(wp.gross_amount-(${PAYMENT_ALLOCATED_SQL}),2) AS unallocated
       FROM worker_payments wp
       LEFT JOIN employee_earnings_settlements es ON es.worker_payment_id=wp.id
      WHERE wp.employee_id=$1
        AND NOT EXISTS(SELECT 1 FROM financial_reversal_lines fr
                        WHERE fr.source_type='WORKER_PAYMENT' AND fr.source_id=wp.id)
      ORDER BY wp.created_at, wp.id`,
    [input.employeeId]
  );

  const summary: UnallocatedAllocationSummary = { payments: 0, records: 0, amount: 0, allocations: [] };

  for (const candidate of candidates.rows) {
    let unallocated = Math.round(Number(candidate.unallocated ?? 0) * 100) / 100;
    if (unallocated <= 0.009) continue;

    // Lock the payment before writing against it so two concurrent settlements cannot allocate the same money.
    const locked = await client.query(
      "SELECT id, gross_amount, idempotency_key FROM worker_payments WHERE id=$1 FOR UPDATE",
      [candidate.id]
    );
    if (!locked.rowCount) continue;

    // A payment booked to an order may only be paid against that order's production.
    const expense = await client.query(
      `SELECT order_id, order_stage_id FROM accounting_expenses
        WHERE idempotency_key=$1 AND source_worker_payment_id IS NULL`,
      [locked.rows[0].idempotency_key]
    );
    const boundOrderId = expense.rows[0]?.order_id ?? null;
    const boundStageId = expense.rows[0]?.order_stage_id ?? null;

    const eligible = await client.query(
      `SELECT p.id, ${PRODUCTION_REMAINING_SQL} AS remaining
         FROM production_entries p
         JOIN order_stages os ON os.id=p.order_stage_id
        WHERE p.employee_id=$1 AND p.status='APPROVED'
          AND ($2::uuid IS NULL OR os.order_id=$2)
          AND ($3::uuid IS NULL OR p.order_stage_id=$3)
          AND ${PRODUCTION_REMAINING_SQL} > 0.009
          AND NOT EXISTS(SELECT 1 FROM historical_production_settlement_marks hm
                          WHERE hm.production_entry_id=p.id AND hm.status='PAID_PREVIOUSLY')
        ORDER BY p.work_date, p.created_at, p.id
        FOR UPDATE OF p`,
      [input.employeeId, boundOrderId, boundStageId]
    );
    if (!eligible.rowCount) continue;

    const settlementId = candidate.settlement_id as string | null;
    let allocatedNow = 0;
    const records: Array<{ productionEntryId: string; amount: number }> = [];
    for (const row of eligible.rows) {
      if (unallocated <= 0.009) break;
      const take = Math.round(Math.min(unallocated, Number(row.remaining ?? 0)) * 100) / 100;
      if (take <= 0.009) continue;
      // One allocation row per (payment or settlement, record) is enforced by a unique constraint,
      // and a rebalance reverses the old placement instead of deleting it. So: a pair that still
      // stands is left alone; a pair whose rows were fully reversed is topped up by the new amount;
      // a pair with no row gets one.
      if (settlementId) {
        const existing = await client.query(
          `SELECT a.id, a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r
                   WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0) AS standing
             FROM employee_earnings_settlement_allocations a
            WHERE a.settlement_id=$1 AND a.production_entry_id=$2
            ORDER BY a.id LIMIT 1`,
          [settlementId, row.id]
        );
        if (!existing.rowCount) {
          await client.query(
            "INSERT INTO employee_earnings_settlement_allocations(settlement_id,production_entry_id,amount) VALUES($1,$2,$3)",
            [settlementId, row.id, take]
          );
        } else if (Number(existing.rows[0].standing) <= 0.009) {
          await client.query(
            "UPDATE employee_earnings_settlement_allocations SET amount=amount+$2 WHERE id=$1",
            [existing.rows[0].id, take]
          );
        }
        // A pair that already stands is not written again, but the money still counts as placed
        // here, exactly as the previous NOT EXISTS form behaved.
      } else {
        const existing = await client.query(
          `SELECT a.id, a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r
                   WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0) AS standing
             FROM worker_payment_order_allocations a
            WHERE a.worker_payment_id=$1 AND a.production_entry_id=$2
            ORDER BY a.id LIMIT 1`,
          [locked.rows[0].id, row.id]
        );
        if (!existing.rowCount) {
          await client.query(
            "INSERT INTO worker_payment_order_allocations(worker_payment_id,production_entry_id,amount) VALUES($1,$2,$3)",
            [locked.rows[0].id, row.id, take]
          );
        } else if (Number(existing.rows[0].standing) <= 0.009) {
          await client.query(
            "UPDATE worker_payment_order_allocations SET amount=amount+$2 WHERE id=$1",
            [existing.rows[0].id, take]
          );
        }
      }
      allocatedNow = Math.round((allocatedNow + take) * 100) / 100;
      unallocated = Math.round((unallocated - take) * 100) / 100;
      records.push({ productionEntryId: row.id, amount: take });
      summary.allocations.push({ workerPaymentId: locked.rows[0].id, productionEntryId: row.id, amount: take });
    }

    if (allocatedNow <= 0.009) continue;
    summary.payments += 1;
    summary.records += records.length;
    summary.amount = Math.round((summary.amount + allocatedNow) * 100) / 100;

    await writeAudit(client, {
      actorUserId: input.actorUserId,
      actorEmployeeId: input.actorEmployeeId,
      action: "allocate_unallocated_worker_payment",
      module: "payments",
      entityType: "worker_payment",
      entityId: locked.rows[0].id,
      metadata: {
        employeeId: input.employeeId,
        trigger: input.trigger,
        productionEntryId: input.productionEntryId ?? null,
        allocatedAmount: allocatedNow,
        stillUnallocated: unallocated,
        boundOrderId,
        boundOrderStageId: boundStageId,
        allocationSource: settlementId ? "EMPLOYEE_EARNINGS_SETTLEMENT" : "WORKER_PAYMENT_ORDER",
        records
      },
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null
    });
  }

  return summary;
}
