import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { writeAudit } from "../audit/audit.service.js";
import { allocateUnallocatedWorkerPaymentsForEmployee } from "./worker-payment-unallocated-allocation.service.js";

/**
 * A carried settlement ("الفرق على حساب العامل") pays the worker more than the approved production
 * covered. Its excess is withdrawn from later production when that production is approved, which
 * means the money attaches in approval order. When a record with an older work date is approved
 * after a newer one, the newer record holds money the older record should have taken.
 *
 * This rebalances the withdrawal so it always follows work_date, then created_at:
 * 1. every existing allocation of that payment is neutralised by a reversal row that points at one
 *    financial reversal document, so the old placement stays visible in the books;
 * 2. the payment's now-unallocated remainder is allocated again by the normal allocator, which
 *    orders the worker's unpaid records by work date.
 *
 * Boundaries (they are the reason this is a separate step and not a rewrite of the settlement):
 * - The settlement row, its amounts, its ledger entry and the payment row are never modified.
 * - Only allocation rows move, and nothing is deleted: reversals carry the audit trail.
 * - Only a payment that still has an unallocated remainder is rebalanced. A payment that is fully
 *   allocated - an ordinary settlement that was closed against the production it paid for - is
 *   never touched, so old settlements that have nothing to do with a carried debt stay as they are.
 * - Only approved production participates, through the allocator's own eligibility rules.
 */
export type AllocationRebalanceSummary = {
  rebalancedPayments: number;
  reversedAllocations: number;
  reversedAmount: number;
};

const UNALLOCATED_REMAINDER_SQL = `ROUND(wp.gross_amount-(
  CASE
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
  END),2)`;

/**
 * Neutralises the current allocations of one payment, then lets the allocator place the remainder
 * again oldest-first. Returns how many allocation rows were reversed and for how much.
 */
async function rebalanceOnePayment(
  client: PoolClient,
  payment: { id: string; employeeId: string; unallocated: number },
  actor: { userId: string | null; employeeId: string | null; ipAddress?: string | null; userAgent?: string | null }
): Promise<{ reversed: number; amount: number }> {
  // worker_payment_allocation_reversals is unique per (allocation_source, source_allocation_id), so a
  // row is reversed at most once and only whole rows are reversed.
  const allocations = await client.query(
    `SELECT 'EMPLOYEE_EARNINGS_SETTLEMENT' AS allocation_source, a.id, a.production_entry_id, a.amount
       FROM employee_earnings_settlements es
       JOIN employee_earnings_settlement_allocations a ON a.settlement_id=es.id
      WHERE es.worker_payment_id=$1
        AND NOT EXISTS(SELECT 1 FROM worker_payment_allocation_reversals r
                        WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id)
     UNION ALL
     SELECT 'WORKER_PAYMENT_ORDER', a.id, a.production_entry_id, a.amount
       FROM worker_payment_order_allocations a WHERE a.worker_payment_id=$1
        AND NOT EXISTS(SELECT 1 FROM worker_payment_allocation_reversals r
                        WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id)
     UNION ALL
     SELECT 'WORKER_PAYMENT_LEGACY', a.id, a.production_entry_id, a.amount
       FROM worker_payment_allocations a WHERE a.worker_payment_id=$1
        AND NOT EXISTS(SELECT 1 FROM worker_payment_allocation_reversals r
                        WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=a.id)`,
    [payment.id]
  );
  if (!allocations.rowCount) return { reversed: 0, amount: 0 };

  // Reverse only the part of each allocation that is still standing.
  const outstanding: Array<{ source: string; id: string; entryId: string; amount: number }> = allocations.rows
    .map(row => ({ source: row.allocation_source as string, id: row.id as string, entryId: row.production_entry_id as string, amount: Math.round(Number(row.amount) * 100) / 100 }))
    .filter(row => row.amount > 0.009);
  if (!outstanding.length) return { reversed: 0, amount: 0 };

  if (!actor.userId) return { reversed: 0, amount: 0 };
  const reversal = await client.query(
    `INSERT INTO financial_reversals(idempotency_key,request_fingerprint,reason,created_by)
     VALUES($1,$2,$3,$4) RETURNING id`,
    [
      randomUUID(),
      "worker-payment-allocation-rebalance:" + payment.id + ":" + randomUUID(),
      "إعادة توزيع دفعة مرحّلة على أقدم إنتاج غير مدفوع",
      actor.userId
    ]
  );
  const reversalId = reversal.rows[0].id as string;

  let amount = 0;
  for (const row of outstanding) {
    await client.query(
      `INSERT INTO worker_payment_allocation_reversals(reversal_id,worker_payment_id,allocation_source,source_allocation_id,production_entry_id,amount,created_by)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [reversalId, payment.id, row.source, row.id, row.entryId, row.amount, actor.userId]
    );
    amount = Math.round((amount + row.amount) * 100) / 100;
  }

  await writeAudit(client, {
    actorUserId: actor.userId,
    actorEmployeeId: actor.employeeId,
    action: "rebalance_worker_payment_allocations",
    module: "payments",
    entityType: "worker_payment",
    entityId: payment.id,
    metadata: { employeeId: payment.employeeId, reversalId, reversedAllocations: outstanding.length, reversedAmount: amount },
    ipAddress: actor.ipAddress ?? null,
    userAgent: actor.userAgent ?? null
  });

  return { reversed: outstanding.length, amount };
}

/**
 * Rebalances every carried payment of one worker that still holds unallocated money, then runs the
 * normal allocator so the freed money covers the oldest unpaid production first.
 */
export async function rebalanceCarriedWorkerPaymentAllocations(
  client: PoolClient,
  input: {
    employeeId: string;
    actorUserId: string | null;
    actorEmployeeId: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    trigger: "production_approval" | "manual_reconcile";
    productionEntryId?: string | null;
  }
): Promise<AllocationRebalanceSummary> {
  const summary: AllocationRebalanceSummary = { rebalancedPayments: 0, reversedAllocations: 0, reversedAmount: 0 };

  const carried = await client.query(
    `SELECT wp.id, wp.employee_id, ${UNALLOCATED_REMAINDER_SQL} AS unallocated
       FROM worker_payments wp
      WHERE wp.employee_id=$1
        AND wp.carried_overpayment_amount > 0
        AND NOT EXISTS(SELECT 1 FROM financial_reversal_lines fr
                        WHERE fr.source_type='WORKER_PAYMENT' AND fr.source_id=wp.id)
        AND ${UNALLOCATED_REMAINDER_SQL} > 0.009
        -- Only a placement that is out of order needs moving: some record holding this payment is
        -- newer than an approved record of the same worker that holds none of it.
        AND EXISTS(
          SELECT 1
            FROM production_entries held
            JOIN order_stages hos ON hos.id=held.order_stage_id
            JOIN (
              SELECT a.production_entry_id, a.amount
                FROM employee_earnings_settlements es
                JOIN employee_earnings_settlement_allocations a ON a.settlement_id=es.id
               WHERE es.worker_payment_id=wp.id
              UNION ALL
              SELECT a.production_entry_id, a.amount FROM worker_payment_order_allocations a WHERE a.worker_payment_id=wp.id
              UNION ALL
              SELECT a.production_entry_id, a.amount FROM worker_payment_allocations a WHERE a.worker_payment_id=wp.id
            ) placed ON placed.production_entry_id=held.id
           WHERE EXISTS(
             SELECT 1 FROM production_entries cand
               JOIN order_stages cos ON cos.id=cand.order_stage_id
              WHERE cand.employee_id=wp.employee_id AND cand.status='APPROVED'
                AND (cand.work_date, cand.created_at) < (held.work_date, held.created_at)
                AND NOT EXISTS(
                  SELECT 1 FROM employee_earnings_settlements es2
                    JOIN employee_earnings_settlement_allocations a2 ON a2.settlement_id=es2.id
                   WHERE es2.worker_payment_id=wp.id AND a2.production_entry_id=cand.id
                  UNION ALL
                  SELECT 1 FROM worker_payment_order_allocations a3
                   WHERE a3.worker_payment_id=wp.id AND a3.production_entry_id=cand.id
                  UNION ALL
                  SELECT 1 FROM worker_payment_allocations a4
                   WHERE a4.worker_payment_id=wp.id AND a4.production_entry_id=cand.id
                )
           )
        )
      ORDER BY wp.created_at, wp.id
      FOR UPDATE OF wp`,
    [input.employeeId]
  );

  for (const row of carried.rows) {
    const result = await rebalanceOnePayment(
      client,
      { id: row.id, employeeId: input.employeeId, unallocated: Number(row.unallocated) },
      { userId: input.actorUserId, employeeId: input.actorEmployeeId, ipAddress: input.ipAddress ?? null, userAgent: input.userAgent ?? null }
    );
    if (result.reversed > 0) {
      summary.rebalancedPayments += 1;
      summary.reversedAllocations += result.reversed;
      summary.reversedAmount = Math.round((summary.reversedAmount + result.amount) * 100) / 100;
    }
  }

  // Place the freed money again, oldest work first, through the normal allocator.
  await allocateUnallocatedWorkerPaymentsForEmployee(client, {
    employeeId: input.employeeId,
    actorUserId: input.actorUserId,
    actorEmployeeId: input.actorEmployeeId,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
    trigger: input.trigger,
    productionEntryId: input.productionEntryId ?? null
  });

  return summary;
}
