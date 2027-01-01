import { findAutoBonusRule, previewAutoBonusRule } from "./bonus-rules.routes.js";
import { productionPaidSql, paymentAllocatedSql } from "../payments/settlement-calculation.js";
import type { FastifyInstance } from "fastify";

const differenceAllocatedSql = `COALESCE((SELECT SUM(ev.amount)
  FROM worker_payment_settlement_difference_events ev
  WHERE ev.production_entry_id=p.id AND ev.event_type='ALLOCATED_TO_PRODUCTION'
    AND EXISTS(SELECT 1 FROM employee_earnings_settlements es
      JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
      WHERE es.worker_payment_id=ev.worker_payment_id)
    AND NOT EXISTS(SELECT 1 FROM worker_payment_settlement_difference_events rv
      WHERE rv.reverses_event_id=ev.id AND rv.event_type='REVERSED')),0)`;
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { notifyProductionApproved, notifyProductionRecorded, notifyProductionRejected } from "../notifications/events.service.js";
import { requireAnyPermission, requirePermission } from "../rbac/permission.guard.js";
import { parseBulkMessage } from "./bulk-entry.js";
import { verifyPassword } from "../auth/auth.service.js";
import { hasPermission } from "../rbac/rbac.service.js";
import { createInventoryLot } from "../warehouse/inventory-lots.service.js";
import { assertAccountingPeriodOpen } from "../accounting/period-lock.service.js";
import { allocatePendingWorkerPaymentDifferencesForProduction } from "../payments/worker-payment-differences.service.js";
import { allocateUnallocatedWorkerPaymentsForEmployee } from "../payments/worker-payment-unallocated-allocation.service.js";
import { rebalanceCarriedWorkerPaymentAllocations } from "../payments/worker-payment-allocation-rebalance.service.js";
import { recordProductionScrap } from "./production-scrap.service.js";

const createSchema = z.object({
  employeeId: z.string().uuid().optional(),
  orderStageId: z.string().uuid().nullable().optional(),
  productionTypeId: z.string().uuid().nullable().optional(),
  productId: z.string().uuid().optional(),
  stageId: z.string().uuid(),
  shiftId: z.string().uuid(),
  workDate: z.string().date(),
  quantity: z.number().positive(),
  baseAmount: z.number().nonnegative().nullable().optional(),
  hoursWorked: z.number().positive().nullable().optional(),
  rateOverride: z.number().nonnegative().nullable().optional(),
  warehouseId: z.string().uuid().optional(),
  locationId: z.string().uuid().nullable().optional(),
  bonusAmount: z.number().nonnegative().optional().default(0),
  shiftLeaderEmployeeId: z.string().uuid().nullable().optional(),
  bonusReason: z.string().trim().max(500).nullable().optional(),
  deductionAmount: z.number().nonnegative().optional().default(0),
  deductionReason: z.string().trim().max(500).nullable().optional(),
  // Scrap is sent with the registration itself, not in a follow-up call, so a
  // direct approval can deduct it before the entry is approved.
  scrapQuantity: z.number().nonnegative().max(100000000).optional().default(0),
  scrapType: z.enum(["WORKER_SCRAP", "MANUFACTURING_DEFECT"]).optional(),
  scrapNotes: z.string().trim().max(1000).nullable().optional(),
  allowDuplicate: z.boolean().optional().default(false)
});

const rejectSchema = z.object({
  reason: z.string().trim().min(2).max(500)
});

const adjustmentSchema = z.object({
  employeeId: z.string().uuid(),
  shiftId: z.string().uuid().nullable().optional(),
  productionEntryId: z.string().uuid().nullable().optional(),
  adjustmentType: z.enum(["BONUS","DEDUCTION"]),
  amount: z.number().positive(),
  reason: z.string().trim().min(2).max(500),
  adjustmentDate: z.string().date().optional()
});

async function isWorker(client: import("pg").PoolClient, userId: string) {
  // Self-service worker rules apply to an account whose only role is worker. An
  // account that also holds another role is staff: adding a role must never
  // silently narrow what that account can record for other workers.
  const result = await client.query(
    `SELECT COUNT(*)::int AS role_count,
            COUNT(*) FILTER (WHERE r.code='worker')::int AS worker_roles
       FROM user_roles ur
       JOIN roles r ON r.id=ur.role_id
      WHERE ur.user_id=$1 AND r.is_active=TRUE`,
    [userId]
  );
  const roleCount = Number(result.rows[0]?.role_count ?? 0);
  const workerRoles = Number(result.rows[0]?.worker_roles ?? 0);
  return roleCount > 0 && workerRoles === roleCount;
}

async function getEntry(client: import("pg").PoolClient, id: string, lock = false) {
  const result = await client.query(
    `SELECT p.*,
            e.code AS employee_code, e.full_name AS employee_name,
            sle.full_name AS shift_leader_name,
            pr.code AS product_code, pr.name AS product_name,
            st.code AS stage_code, st.name AS stage_name,
            os.order_id AS order_id,
            sh.code AS shift_code, sh.name AS shift_name,
            u.code AS unit_code, u.name AS unit_name
       FROM production_entries p
       JOIN employees e ON e.id=p.employee_id
       LEFT JOIN employees sle ON sle.id=p.shift_leader_employee_id
       JOIN products pr ON pr.id=p.product_id
       JOIN stages st ON st.id=p.stage_id
       LEFT JOIN order_stages os ON os.id=p.order_stage_id
       JOIN shifts sh ON sh.id=p.shift_id
       JOIN units u ON u.id=p.unit_id
      WHERE p.id=$1${lock ? " FOR UPDATE OF p" : ""}`,
    [id]
  );
  return result.rows[0] ?? null;
}



// Shared approval workflow for a pending production entry.
//
// The approve endpoint and the direct-approval path used when production is
// registered both run this function inside their own transaction, so the two
// paths can never drift: the good quantity (gross minus recorded scrap), the
// recalculated earning, the PRODUCTION_APPROVAL ledger credit, the warehouse
// receipt with its cost lot, the order-stage completed quantity and the audit
// row are written the same way.
//
// allowSelfApproval is only true on the direct-approval path: an account that
// holds production.direct_approve registers production and approves it in one
// step, so the "you cannot approve a record you registered yourself" guard
// would block the very capability that permission grants.
async function approveProductionEntry(client: import("pg").PoolClient, options: {
  entryId: string;
  actorUserId: string;
  actorEmployeeId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  allowSelfApproval?: boolean;
  directApproval?: boolean;
  auditAction?: string;
}) {
  const id = options.entryId;
  let overageWarning: string | null = null;
  const actorUserId = options.actorUserId;
  const actorEmployeeId = options.actorEmployeeId;
  const ipAddress = options.ipAddress;
  const userAgent = options.userAgent;
  // Use the same employee -> production-entry lock order as employee-level
  // production closures. This serializes approval with closure snapshots and
  // prevents an approval started earlier from receiving a pre-closure
  // transaction timestamp while being omitted from the closure snapshot.
  const identity = await client.query(
    "SELECT employee_id FROM production_entries WHERE id=$1",
    [id]
  );
  if (!identity.rowCount) throw new AppError("PRODUCTION_NOT_FOUND", "سجل الإنتاج غير موجود", 404);
  await client.query("SELECT id FROM employees WHERE id=$1 FOR UPDATE", [identity.rows[0].employee_id]);

  const current = await getEntry(client, id, true);
  if (!current) throw new AppError("PRODUCTION_NOT_FOUND", "سجل الإنتاج غير موجود", 404);
  if (current.employee_id !== identity.rows[0].employee_id) {
    throw new AppError("PRODUCTION_EMPLOYEE_CHANGED", "تغير الموظف المرتبط بسجل الإنتاج؛ أعد المحاولة", 409);
  }
  if (current.status !== "PENDING") {
    throw new AppError("INVALID_STATUS", "لا يمكن اعتماد سجل الإنتاج إلا إذا كان في حالة انتظار", 409);
  }
  await assertAccountingPeriodOpen(client, current.work_date instanceof Date ? current.work_date.toISOString().slice(0,10) : String(current.work_date).slice(0,10));
  if (!options.allowSelfApproval && current.submitted_by === actorUserId) {
    throw new AppError("SELF_APPROVAL", "لا يمكنك اعتماد سجل إنتاج قمت بتسجيله بنفسك", 409);
  }

  if (!current.warehouse_id || !current.location_id) {
    throw new AppError("PRODUCTION_DESTINATION_REQUIRED", "الإنتاج القديم لا يحتوي على وجهة مخزنية؛ لا يمكن إدخاله للمخزن قبل تحديد الوجهة", 409);
  }

  const destination = await client.query(
    "SELECT l.id,l.warehouse_id FROM warehouse_locations l JOIN warehouses w ON w.id=l.warehouse_id WHERE l.id=$1 AND l.warehouse_id=$2 AND l.is_active=TRUE AND w.is_active=TRUE",
    [current.location_id, current.warehouse_id]
  );
  if (!destination.rowCount) throw new AppError("DESTINATION_NOT_FOUND", "وجهة الإنتاج غير موجودة أو غير نشطة", 409);

  // Match warehouse movement lock order: serialize all stock mutations by product
  // before locking/inserting a location balance. This also protects the
  // first production receipt when no stock_balances row exists yet.
  const stockProduct = await client.query(
    "SELECT id FROM products WHERE id=$1 AND is_active=TRUE AND track_inventory=TRUE FOR UPDATE",
    [current.product_id]
  );
  if (!stockProduct.rowCount) {
    throw new AppError("PRODUCT_NOT_INVENTORIED", "المنتج غير موجود أو غير متابع مخزنيًا", 409);
  }

  const scrapResult = await client.query(
    "SELECT COALESCE(SUM(quantity),0) AS quantity FROM production_scrap_records WHERE production_entry_id=$1",
    [id]
  );
  const recordedScrapQuantity = Number(scrapResult.rows[0]?.quantity ?? 0);
  if (recordedScrapQuantity > Number(current.quantity) + 1e-9) {
    throw new AppError("SCRAP_EXCEEDS_PRODUCTION", "إجمالي الهالك المسجل يتجاوز كمية الإنتاج", 409);
  }
  // Production quantity is the gross processed amount. Only good units enter
  // the regular warehouse; pre-approval scrap was already received separately.
  const grossQuantity = Number(current.quantity);
  const methodSnapshot = String(current.wage_type_method_snapshot ?? "");
  const goodQuantity = Math.max(0, grossQuantity - recordedScrapQuantity);
  const approvedEarning = methodSnapshot === "PER_PIECE"
    ? goodQuantity * Number(current.rate_snapshot)
    : methodSnapshot === "PER_1000"
      ? goodQuantity / 1000 * Number(current.rate_snapshot)
      : Number(current.earning_amount);
  if (!Number.isFinite(approvedEarning) || approvedEarning < 0) {
    throw new AppError("EARNING_CALCULATION_ERROR", "تعذر حساب مستحق الإنتاج الصالح بعد خصم الهالك", 409);
  }
  await client.query("UPDATE production_entries SET earning_amount=$1, updated_at=now() WHERE id=$2", [approvedEarning, id]);
  const totalLaborCost = approvedEarning + Number(current.bonus_amount ?? 0) - Number(current.deduction_amount ?? 0);
  const productionUnitCost = goodQuantity > 0 ? Math.max(0,totalLaborCost) / goodQuantity : 0;
  const goodInventoryValue = goodQuantity * productionUnitCost;
  const lockedBalance = await client.query(
    "SELECT quantity,inventory_value,avg_unit_cost FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3 FOR UPDATE",
    [current.product_id, current.warehouse_id, current.location_id]
  );
  const currentBalance = Number(lockedBalance.rows[0]?.quantity ?? 0);
  const currentValue = Number(lockedBalance.rows[0]?.inventory_value ?? 0);
  const currentAvg = Number(lockedBalance.rows[0]?.avg_unit_cost ?? 0);
  if (goodQuantity > 0) {
    const nextBalance = currentBalance + goodQuantity;
    const nextValue = currentValue + goodInventoryValue;
    const nextAvg = nextBalance > 0 ? nextValue / nextBalance : currentAvg;
    if (lockedBalance.rowCount) {
      await client.query(
        "UPDATE stock_balances SET quantity=$1,avg_unit_cost=$2,inventory_value=$3,updated_at=now() WHERE product_id=$4 AND warehouse_id=$5 AND location_id=$6",
        [nextBalance,nextAvg,nextValue,current.product_id,current.warehouse_id,current.location_id]
      );
    } else {
      await client.query(
        "INSERT INTO stock_balances(product_id,warehouse_id,location_id,quantity,avg_unit_cost,inventory_value) VALUES($1,$2,$3,$4,$5,$6)",
        [current.product_id,current.warehouse_id,current.location_id,goodQuantity,productionUnitCost,goodInventoryValue]
      );
    }
    await client.query(
      `INSERT INTO stock_movements(
         movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,order_id,order_stage_id,
         notes,created_by,reference_type,reference_id
       )
       VALUES('IN',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PRODUCTION',$12)
       ON CONFLICT DO NOTHING`,
      [
        current.product_id,current.warehouse_id,current.location_id,goodQuantity,current.unit_id,
        productionUnitCost,goodInventoryValue,current.order_id??null,current.order_stage_id??null,
        "إدخال الإنتاج الصالح بعد استبعاد الهالك "+current.code,actorUserId,id
      ]
    );
  }

  const updated = await client.query(
    `UPDATE production_entries
        SET status='APPROVED',approved_by=$1,approved_at=now(),updated_at=now()
      WHERE id=$2
      RETURNING *`,
    [actorUserId, id]
  );

  if (current.order_stage_id) {
    const stageUpdate=await client.query(
      `UPDATE order_stages
          SET completed_quantity=completed_quantity+$1,
              status=CASE
                WHEN planned_quantity IS NOT NULL AND completed_quantity+$1 >= planned_quantity THEN 'COMPLETED'
                WHEN status='PENDING' THEN 'IN_PROGRESS'
                ELSE status
              END,
              completed_at=CASE
                WHEN planned_quantity IS NOT NULL AND completed_quantity+$1 >= planned_quantity THEN COALESCE(completed_at,now())
                ELSE completed_at
              END
        WHERE id=$2
        RETURNING id,order_id,completed_quantity,planned_quantity,status`,
      [goodQuantity,current.order_stage_id]
    );
    if(!stageUpdate.rowCount) throw new AppError("ORDER_STAGE_NOT_FOUND","مرحلة الطلب المرتبطة بالإنتاج غير موجودة",409);
    const orderCompletion=await client.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status='COMPLETED')::int AS completed
         FROM order_stages
        WHERE order_id=$1 AND status<>'CANCELLED'`,
      [stageUpdate.rows[0].order_id]
    );
    if(Number(orderCompletion.rows[0]?.total||0)>0 &&
       Number(orderCompletion.rows[0]?.total||0)===Number(orderCompletion.rows[0]?.completed||0)){
      await client.query(
        "UPDATE production_orders SET status='COMPLETED',updated_at=now() WHERE id=$1 AND status NOT IN ('CANCELLED','COMPLETED')",
        [stageUpdate.rows[0].order_id]
      );
    }
    // Recording more than the stage planned is allowed on purpose: the work is kept, the
    // worker is credited for it, and the stage and its order go back to IN_PROGRESS because
    // there is now more work than the plan covered.
    const plannedQuantity = stageUpdate.rows[0].planned_quantity;
    const completedNow = Number(stageUpdate.rows[0].completed_quantity ?? 0);
    if (plannedQuantity !== null && plannedQuantity !== undefined && completedNow > Number(plannedQuantity) + 1e-9) {
      overageWarning = `تم تسجيل الكمية وزيادة عن المخطط: المخطط ${Number(plannedQuantity).toLocaleString("ar-EG")} والمسجل ${completedNow.toLocaleString("ar-EG")}. المرحلة والطلبية رجعوا «قيد التنفيذ».`;
      await client.query("UPDATE order_stages SET status='IN_PROGRESS',completed_at=NULL WHERE id=$1 AND status='COMPLETED'", [current.order_stage_id]);
      await client.query("UPDATE production_orders SET status='IN_PROGRESS',updated_at=now() WHERE id=$1 AND status='COMPLETED'", [stageUpdate.rows[0].order_id]);
    }
  }

  if (goodQuantity > 0) {
    await createInventoryLot(client,{
      productId:current.product_id,
      warehouseId:current.warehouse_id,
      locationId:current.location_id,
      quantity:goodQuantity,
      unitCost:productionUnitCost,
      batchCode:current.code,
      sourceType:"PRODUCTION",
      sourceId:id
    });
  }

  await client.query(
    `INSERT INTO employee_earnings_ledger(
       employee_id,entry_type,credit_amount,production_entry_id,created_by,notes
     )
     VALUES($1,'PRODUCTION_APPROVAL',$2,$3,$4,'Approved production earning')
     ON CONFLICT DO NOTHING`,
    [current.employee_id, approvedEarning, id, actorUserId]
  );

  // Advance repayment is intentionally not posted when production is approved.
  // It is settled when the employee is actually paid, so production cost remains gross
  // and the cash-custody payout can be split into gross due and advance recovery.
  const adjustments = await client.query(
    `SELECT id,adjustment_type,amount,reason
       FROM employee_earnings_adjustments
      WHERE production_entry_id=$1 AND ledger_id IS NULL
      ORDER BY created_at,id
      FOR UPDATE`,
    [id]
  );
  for (const adjustment of adjustments.rows) {
    const credit = adjustment.adjustment_type === "BONUS" ? Number(adjustment.amount) : 0;
    const debit = adjustment.adjustment_type === "DEDUCTION" ? Number(adjustment.amount) : 0;
    const ledger = await client.query(
      `INSERT INTO employee_earnings_ledger(
         employee_id,entry_type,credit_amount,debit_amount,production_entry_id,created_by,notes
       ) VALUES($1,'ADJUSTMENT',$2,$3,$4,$5,$6)
       RETURNING id`,
      [current.employee_id,credit,debit,null,actorUserId,adjustment.reason]
    );
    await client.query("UPDATE employee_earnings_adjustments SET ledger_id=$1 WHERE id=$2",[ledger.rows[0].id,adjustment.id]);
  }

  const workerSettlementDifferenceAllocations=await allocatePendingWorkerPaymentDifferencesForProduction(
    client,current.employee_id,id,actorUserId
  );

  // New approved production is what an earlier over-available settlement was waiting for:
  // attach that unallocated money to it now, oldest record first, so the record reads as paid
  // instead of unpaid while the worker's balance already excludes the money. This runs on the
  // normal approval path and on the direct-approval path, which share this function.
  // A carried settlement withdraws in approval order, so a record approved later can hold money
  // an older record should have taken. Rebalance the withdrawal onto work_date order first, then
  // allocate whatever is still unallocated. Both steps only move allocation rows.
  const allocationRebalance=await rebalanceCarriedWorkerPaymentAllocations(client,{
    employeeId: current.employee_id,
    actorUserId: actorUserId,
    actorEmployeeId: actorEmployeeId,
    ipAddress: ipAddress,
    userAgent: userAgent,
    trigger: "production_approval",
    productionEntryId: id
  });
  const unallocatedWorkerPaymentAllocations=allocationRebalance;

  await writeAudit(client, {
    actorUserId: actorUserId,
    actorEmployeeId: actorEmployeeId,
    action: options.auditAction ?? "approve",
    module: "production",
    entityType: "production_entry",
    entityId: id,
    beforeData: current,
    afterData: updated.rows[0],
    metadata:{workerSettlementDifferenceAllocations,unallocatedWorkerPaymentAllocations,...(options.directApproval?{directApproval:true}:{})},
    ipAddress: ipAddress,
    userAgent: userAgent
  });

  return overageWarning ? { ...updated.rows[0], overageWarning } : updated.rows[0];
}

export async function productionRoutes(app: FastifyInstance) {
  app.get("/api/production/destinations", {
    preHandler: [authenticateRequest, requirePermission("production.create")]
  }, async () => {
    const result = await pool.query(
      `SELECT l.id,l.code,l.name,l.warehouse_id,w.code AS warehouse_code,w.name AS warehouse_name
         FROM warehouse_locations l
         JOIN warehouses w ON w.id=l.warehouse_id
        WHERE l.is_active=TRUE AND w.is_active=TRUE
        ORDER BY w.name,l.code`
    );
    return { data: result.rows };
  });

  // Minimal lookup bundle for production entry/recording roles that lack the
  // master-data view permissions (orders.view, products.view, shifts.view, employees.lookup).
  // Returns identifiers and display names only — no rates, costs, or financial fields.
  // orderStages mirrors the non-financial /api/order-stages shape: stage_rate and
  // stage_rate_unit_id are never included; stage_rate_method stays because the
  // non-financial order-stages response already exposes it and the production form
  // needs it to resolve the wage calculation method.
  // Bulk entry step 1: turn a pasted message into draft rows. Read-only, writes nothing.
  // Rows are registered afterwards one by one through the normal POST /api/production,
  // so every business rule, period lock and duplicate check still applies per row.
  app.post("/api/production/bulk-parse", {
    preHandler: [authenticateRequest, requirePermission("production.create")]
  }, async (request) => {
    const parsed = z.object({ message: z.string().trim().min(5).max(20000) }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "الصق رسالة الإنتاج", 422);
    const [employees, orders, shifts, shiftLeaders, orderStages] = await Promise.all([
      pool.query("SELECT id,code,full_name FROM employees WHERE is_active=TRUE"),
      pool.query("SELECT id,code,order_name FROM production_orders WHERE status NOT IN ('CANCELLED','COMPLETED') ORDER BY created_at DESC LIMIT 500"),
      pool.query("SELECT id,name FROM shifts WHERE is_active=TRUE"),
      pool.query(`SELECT sl.shift_id,sl.employee_id,e.full_name AS employee_name
        FROM shift_leaders sl JOIN employees e ON e.id=sl.employee_id
        WHERE sl.is_active=TRUE AND e.is_active=TRUE
          AND NOT EXISTS(SELECT 1 FROM users u WHERE u.employee_id=e.id AND u.is_active=FALSE)`),
      pool.query(`SELECT os.id,os.order_id,s.id AS stage_id,s.name AS stage_name,os.output_product_id
        FROM order_stages os JOIN production_orders o ON o.id=os.order_id JOIN stages s ON s.id=os.stage_id
        WHERE os.status <> 'CANCELLED' AND o.status NOT IN ('COMPLETED','CANCELLED')
        ORDER BY o.created_at DESC,os.sequence_no LIMIT 3000`)
    ]);
    return { data: parseBulkMessage(parsed.data.message, {
      employees: employees.rows, orders: orders.rows, shifts: shifts.rows,
      shiftLeaders: shiftLeaders.rows, orderStages: orderStages.rows
    }) };
  });

  app.get("/api/production/lookup-data", {
    preHandler: [authenticateRequest, requireAnyPermission(["production.create","all"],["production.view","all"],["machine_production.create","all"],["machine_production.view","all"])]
  }, async () => {
    const [employees, orders, products, shifts, shiftLeaders, orderStages] = await Promise.all([
      pool.query("SELECT id,code,full_name,is_active FROM employees WHERE is_active=TRUE ORDER BY code"),
      // Only orders still open for production: a completed order must not appear in the picker.
      pool.query("SELECT id,code,order_name,status FROM production_orders WHERE status NOT IN ('CANCELLED','COMPLETED') ORDER BY created_at DESC LIMIT 500"),
      pool.query("SELECT id,code,name FROM products WHERE is_active=TRUE ORDER BY code"),
      pool.query(`SELECT s.id,s.code,s.name,g.name AS rate_group_name
        FROM shifts s LEFT JOIN rate_groups g ON g.id=s.rate_group_id
        WHERE s.is_active=TRUE ORDER BY s.code`),
      pool.query(`SELECT sl.id,sl.shift_id,s.name AS shift_name,sl.employee_id,e.full_name AS employee_name,sl.assignment_type
        FROM shift_leaders sl JOIN shifts s ON s.id=sl.shift_id JOIN employees e ON e.id=sl.employee_id
        WHERE sl.is_active=TRUE AND e.is_active=TRUE
          AND NOT EXISTS(SELECT 1 FROM users u WHERE u.employee_id=e.id AND u.is_active=FALSE)
        ORDER BY s.code,e.code`),
      pool.query(`SELECT os.id,os.order_id,o.code AS order_code,o.order_name,s.id AS stage_id,s.name AS stage_name,p.id AS output_product_id,p.name AS output_product_name,os.sequence_no,os.status,os.planned_quantity,os.completed_quantity,os.stage_rate_method,os.production_type_id,os.is_final_product
        FROM order_stages os JOIN production_orders o ON o.id=os.order_id JOIN stages s ON s.id=os.stage_id LEFT JOIN products p ON p.id=os.output_product_id
        WHERE os.status <> 'CANCELLED' AND o.status NOT IN ('COMPLETED','CANCELLED')
        ORDER BY o.created_at DESC,os.sequence_no LIMIT 2000`)
    ]);
    return { data: {
      employees: employees.rows,
      orders: orders.rows,
      products: products.rows,
      shifts: shifts.rows,
      shiftLeaders: shiftLeaders.rows,
      orderStages: orderStages.rows
    } };
  });

  app.get("/api/production", {
    preHandler: [authenticateRequest, requirePermission("production.view")]
  }, async (request) => {
    const query = z.object({
      status: z.enum(["PENDING","APPROVED","REJECTED","CANCELLED"]).optional(),
      employeeId: z.string().uuid().optional(),
      orderId: z.string().uuid().optional(),
      stageId: z.string().uuid().optional(),
      shiftId: z.string().uuid().optional(),
      productId: z.string().uuid().optional(),
      productionTypeId: z.string().uuid().optional(),
      search: z.string().trim().max(120).optional(),
      paymentStatus: z.enum(["PAID","PARTIAL","UNPAID","UNALLOCATED"]).optional(),
      from: z.string().date().optional(),
      to: z.string().date().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(100),
      page: z.coerce.number().int().min(1).default(1)
    }).safeParse(request.query);

    if (!query.success) throw new AppError("VALIDATION_ERROR", "فلاتر الإنتاج غير صحيحة", 422);

    const params: unknown[] = [];
    const where: string[] = [];

    const client = await pool.connect();
    let workerOnly = false;
    let canViewFinancials = false;
    let canEditAll = false;
    let canEditOwn = false;
    try {
      workerOnly = await isWorker(client, request.user!.userId);
      canViewFinancials = await hasPermission(client, request.user!.userId, "worker_payments.pay", "all");
      canEditAll = await hasPermission(client, request.user!.userId, "production.edit", "all");
      canEditOwn = await hasPermission(client, request.user!.userId, "production.edit_own", "own");
    } finally {
      client.release();
    }

    if (workerOnly) {
      if (!request.user!.employeeId) throw new AppError("EMPLOYEE_LINK_REQUIRED", "حساب العامل غير مرتبط بملف موظف", 403);
      params.push(request.user!.employeeId);
      where.push(`p.employee_id=$${params.length}`);
    }

    if (query.data.status) { params.push(query.data.status); where.push(`p.status=$${params.length}`); }
    else where.push("p.status <> 'CANCELLED'");
    if (query.data.employeeId) { params.push(query.data.employeeId); where.push(`p.employee_id=$${params.length}`); }
    if (query.data.orderId) {
      params.push(query.data.orderId);
      where.push(`EXISTS (SELECT 1 FROM order_stages os_filter WHERE os_filter.id=p.order_stage_id AND os_filter.order_id=$${params.length})`);
    }
    if (query.data.stageId) { params.push(query.data.stageId); where.push(`p.stage_id=$${params.length}`); }
    if (query.data.shiftId) { params.push(query.data.shiftId); where.push(`p.shift_id=$${params.length}`); }
    if (query.data.productId) { params.push(query.data.productId); where.push(`p.product_id=$${params.length}`); }
    if (query.data.productionTypeId) { params.push(query.data.productionTypeId); where.push(`p.production_type_id=$${params.length}`); }
    if (query.data.search) {
      params.push(`%${query.data.search}%`);
      const searchParam = `$${params.length}`;
      where.push(`(p.code ILIKE ${searchParam}
        OR EXISTS (SELECT 1 FROM employees e_search WHERE e_search.id=p.employee_id AND (e_search.full_name ILIKE ${searchParam} OR e_search.code ILIKE ${searchParam}))
        OR EXISTS (SELECT 1 FROM products pr_search WHERE pr_search.id=p.product_id AND (pr_search.name ILIKE ${searchParam} OR pr_search.code ILIKE ${searchParam}))
        OR EXISTS (SELECT 1 FROM stages st_search WHERE st_search.id=p.stage_id AND (st_search.name ILIKE ${searchParam} OR st_search.code ILIKE ${searchParam}))
        OR EXISTS (SELECT 1 FROM order_stages os_search JOIN production_orders o_search ON o_search.id=os_search.order_id WHERE os_search.id=p.order_stage_id AND (o_search.order_name ILIKE ${searchParam} OR o_search.code ILIKE ${searchParam}))
        OR EXISTS (SELECT 1 FROM shifts sh_search WHERE sh_search.id=p.shift_id AND sh_search.name ILIKE ${searchParam}))`);
    }
    if (query.data.from) { params.push(query.data.from); where.push(`p.work_date >= $${params.length}`); }
    if (query.data.to) { params.push(query.data.to); where.push(`p.work_date <= $${params.length}`); }

    const paidSql = `COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a WHERE a.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=a.worker_payment_id)),0)
      + COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=wpa.worker_payment_id) AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wpa.worker_payment_id)),0)
      + COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
        + ${differenceAllocatedSql}`;

    const paymentStatusSql = `CASE
      WHEN EXISTS(SELECT 1 FROM worker_payments wp
        JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
        JOIN order_stages os2 ON os2.id=p.order_stage_id
        WHERE wp.employee_id=p.employee_id AND ae.order_id=os2.order_id AND NOT EXISTS(SELECT 1 FROM financial_reversal_lines fr WHERE fr.source_type='WORKER_PAYMENT' AND fr.source_id=wp.id)
          AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_guard JOIN employee_earnings_settlement_allocations esa_guard ON esa_guard.settlement_id=es_guard.id WHERE es_guard.worker_payment_id=wp.id)
          AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations wpa WHERE wpa.worker_payment_id=wp.id)
                    AND (
                      NOT EXISTS(SELECT 1 FROM worker_payment_allocations legacy_wpa WHERE legacy_wpa.worker_payment_id=wp.id)
                      OR COALESCE((SELECT SUM(legacy_wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=legacy_wpa.id),0)) FROM worker_payment_allocations legacy_wpa WHERE legacy_wpa.worker_payment_id=wp.id),0)<wp.gross_amount-0.009
                      OR EXISTS(SELECT 1 FROM worker_payment_allocations legacy_wpa
                        LEFT JOIN production_entries legacy_p ON legacy_p.id=legacy_wpa.production_entry_id
                        LEFT JOIN order_stages legacy_os ON legacy_os.id=legacy_p.order_stage_id
                        WHERE legacy_wpa.worker_payment_id=wp.id
                          AND (legacy_p.id IS NULL OR legacy_p.employee_id<>wp.employee_id
                            OR legacy_os.order_id IS DISTINCT FROM ae.order_id
                            OR (ae.order_stage_id IS NOT NULL AND legacy_p.order_stage_id IS DISTINCT FROM ae.order_stage_id)))
                    )) THEN 'UNALLOCATED'
      WHEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a WHERE a.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=a.worker_payment_id)),0)
        + COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=wpa.worker_payment_id) AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wpa.worker_payment_id)),0)
        + COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
        + ${differenceAllocatedSql}
        >= COALESCE(p.total_earning_amount,p.earning_amount,0)-0.009 THEN 'PAID'
      WHEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a WHERE a.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=a.worker_payment_id)),0)
        + COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=wpa.worker_payment_id) AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wpa.worker_payment_id)),0)
        + COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
        + ${differenceAllocatedSql}>0.009 THEN 'PARTIAL'
      ELSE 'UNPAID'
    END`;
    if (query.data.paymentStatus) { params.push(query.data.paymentStatus); where.push("(" + paymentStatusSql + ")=$" + params.length); }

    const filterParams = [...params];
    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total FROM production_entries p ${where.length ? "WHERE " + where.join(" AND ") : ""}`,
      filterParams
    );
    const total = Number(countResult.rows[0]?.total ?? 0);

    // Do not execute per-row payment/reversal aggregates for users who cannot see them.
    // The paymentStatus filter remains unchanged and is evaluated only when explicitly requested.
    const remainingDetailSql = canViewFinancials ? `GREATEST(COALESCE(p.total_earning_amount,p.earning_amount,0)
                - COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a WHERE a.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=a.worker_payment_id)),0)
                - COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=wpa.worker_payment_id) AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wpa.worker_payment_id)),0)
                - COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
                - ${differenceAllocatedSql},0)` : "NULL::numeric";
    const paymentStatusDetailSql = canViewFinancials ? `CASE
                WHEN EXISTS(SELECT 1 FROM worker_payments wp
                  JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
                  JOIN order_stages os2 ON os2.id=p.order_stage_id
                  WHERE wp.employee_id=p.employee_id AND ae.order_id=os2.order_id AND NOT EXISTS(SELECT 1 FROM financial_reversal_lines fr WHERE fr.source_type='WORKER_PAYMENT' AND fr.source_id=wp.id)
                    AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_guard JOIN employee_earnings_settlement_allocations esa_guard ON esa_guard.settlement_id=es_guard.id WHERE es_guard.worker_payment_id=wp.id)
          AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations wpa WHERE wpa.worker_payment_id=wp.id)
                    AND (
                      NOT EXISTS(SELECT 1 FROM worker_payment_allocations legacy_wpa WHERE legacy_wpa.worker_payment_id=wp.id)
                      OR COALESCE((SELECT SUM(legacy_wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=legacy_wpa.id),0)) FROM worker_payment_allocations legacy_wpa WHERE legacy_wpa.worker_payment_id=wp.id),0)<wp.gross_amount-0.009
                      OR EXISTS(SELECT 1 FROM worker_payment_allocations legacy_wpa
                        LEFT JOIN production_entries legacy_p ON legacy_p.id=legacy_wpa.production_entry_id
                        LEFT JOIN order_stages legacy_os ON legacy_os.id=legacy_p.order_stage_id
                        WHERE legacy_wpa.worker_payment_id=wp.id
                          AND (legacy_p.id IS NULL OR legacy_p.employee_id<>wp.employee_id
                            OR legacy_os.order_id IS DISTINCT FROM ae.order_id
                            OR (ae.order_stage_id IS NOT NULL AND legacy_p.order_stage_id IS DISTINCT FROM ae.order_stage_id)))
                    )) THEN 'UNALLOCATED'
                WHEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a WHERE a.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=a.worker_payment_id)),0)
                + COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=wpa.worker_payment_id) AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wpa.worker_payment_id)),0)
                   + COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
        + ${differenceAllocatedSql}
                   >= COALESCE(p.total_earning_amount,p.earning_amount,0)-0.009 THEN 'PAID'
                WHEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a WHERE a.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=a.worker_payment_id)),0)
                + COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=wpa.worker_payment_id) AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wpa.worker_payment_id)),0)
                   + COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
        + ${differenceAllocatedSql}>0.009 THEN 'PARTIAL'
                ELSE 'UNPAID'
              END` : "NULL::text";

    const result = await pool.query(
      `WITH page AS (
         SELECT p.id
           FROM production_entries p ${where.length ? "WHERE " + where.join(" AND ") : ""}
          ORDER BY p.work_date DESC,p.created_at DESC,p.id DESC
          LIMIT ${query.data.limit} OFFSET ${(query.data.page - 1) * query.data.limit}
       )
       SELECT p.id,p.code,to_char(p.work_date,'YYYY-MM-DD') AS work_date,p.responsible_name,p.employee_id,p.shift_id,p.shift_leader_employee_id,p.product_id,p.stage_id,p.base_amount,p.hours_worked,p.quantity,p.rate_snapshot,p.wage_type_method_snapshot AS rate_method,p.earning_amount,p.bonus_amount,p.deduction_amount,
              (SELECT a.reason FROM employee_earnings_adjustments a WHERE a.production_entry_id=p.id AND a.adjustment_type='BONUS' ORDER BY a.created_at DESC LIMIT 1) AS bonus_reason,
              (SELECT a.reason FROM employee_earnings_adjustments a WHERE a.production_entry_id=p.id AND a.adjustment_type='DEDUCTION' ORDER BY a.created_at DESC LIMIT 1) AS deduction_reason,
              p.total_earning_amount,p.status,
payment_totals.paid_amount,
              ${remainingDetailSql} AS remaining_amount,
              ${paymentStatusDetailSql} AS payment_status,
              e.code AS employee_code,e.full_name AS employee_name,
              sle.full_name AS shift_leader_name,
              pr.code AS product_code,pr.name AS product_name,
              st.code AS stage_code,st.name AS stage_name,
              pt.name AS production_type_name,
              sh.code AS shift_code,sh.name AS shift_name,
              u.code AS unit_code,u.name AS unit_name,
              p.wage_type_code_snapshot,p.wage_type_method_snapshot,p.order_stage_id,p.production_type_id,p.submitted_by,po_order.order_name AS order_name,po_order.code AS order_code,COALESCE(submitter_employee.full_name,submitter.username) AS submitted_by_name,COALESCE(approver_employee.full_name,approver.username) AS approved_by_name,latest_approval.action AS approval_source
         FROM page page_rows
         JOIN production_entries p ON p.id=page_rows.id
         JOIN employees e ON e.id=p.employee_id
         LEFT JOIN employees sle ON sle.id=p.shift_leader_employee_id
         JOIN products pr ON pr.id=p.product_id
         JOIN stages st ON st.id=p.stage_id
         JOIN shifts sh ON sh.id=p.shift_id
         JOIN units u ON u.id=p.unit_id
         LEFT JOIN production_types pt ON pt.id=p.production_type_id
         LEFT JOIN order_stages os_order ON os_order.id=p.order_stage_id
         LEFT JOIN production_orders po_order ON po_order.id=os_order.order_id
         LEFT JOIN users submitter ON submitter.id=p.submitted_by
         LEFT JOIN employees submitter_employee ON submitter_employee.id=submitter.employee_id
         LEFT JOIN users approver ON approver.id=p.approved_by
         LEFT JOIN employees approver_employee ON approver_employee.id=approver.employee_id
         LEFT JOIN LATERAL (
           SELECT a.action FROM audit_log a
            WHERE a.entity_type='production_entry' AND a.entity_id=p.id AND a.action IN ('approve','approve_direct')
            ORDER BY a.occurred_at DESC LIMIT 1
         ) latest_approval ON TRUE
         CROSS JOIN LATERAL (SELECT ${canViewFinancials ? paidSql : "NULL::numeric"} AS paid_amount) payment_totals
        ORDER BY p.work_date DESC,p.created_at DESC,p.id DESC`,
      params
    );

    const remainingSql = `GREATEST(COALESCE(p.total_earning_amount,p.earning_amount,0)
      - COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a WHERE a.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=a.worker_payment_id)),0)
      - COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=wpa.worker_payment_id) AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wpa.worker_payment_id)),0)
      - COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
      - ${differenceAllocatedSql},0)`;
    // Users without financial permission only need the production quantity summary.
    // Avoid running correlated payment/reversal subqueries across the full filtered dataset.
    const summaryResult=canViewFinancials
      ? await pool.query(
          `SELECT COALESCE(SUM(p.quantity),0)::float8 AS quantity,
                  COALESCE(SUM(COALESCE(p.total_earning_amount,p.earning_amount,0)),0)::float8 AS earned,
                  COALESCE(SUM(${paidSql}),0)::float8 AS paid,
                  COALESCE(SUM(${remainingSql}),0)::float8 AS remaining
             FROM production_entries p ${where.length ? "WHERE " + where.join(" AND ") : ""}`,
          filterParams
        )
      : await pool.query(
          `SELECT COALESCE(SUM(p.quantity),0)::float8 AS quantity
             FROM production_entries p ${where.length ? "WHERE " + where.join(" AND ") : ""}`,
          filterParams
        );
    const rawSummary=summaryResult.rows[0]??{};
    const summary=canViewFinancials
      ? {quantity:Number(rawSummary.quantity??0),earned:Number(rawSummary.earned??0),paid:Number(rawSummary.paid??0),remaining:Number(rawSummary.remaining??0)}
      : {quantity:Number(rawSummary.quantity??0)};
    const withEditScope=(rows:Record<string,unknown>[])=>rows.map(row=>({...row,can_edit:canEditAll||(canEditOwn&&row.submitted_by===request.user!.userId)}));
    if(!canViewFinancials){
      const data=result.rows.map(({base_amount:_baseAmount,rate_snapshot:_rateSnapshot,earning_amount:_earningAmount,bonus_amount:_bonusAmount,deduction_amount:_deductionAmount,bonus_reason:_bonusReason,deduction_reason:_deductionReason,total_earning_amount:_totalEarningAmount,paid_amount:_paidAmount,remaining_amount:_remainingAmount,payment_status:_paymentStatus,...safe}:Record<string,unknown>)=>safe);
      return {data:withEditScope(data), summary, page: query.data.page, limit: query.data.limit, total, totalPages: Math.ceil(total / query.data.limit)};
    }
    return { data: withEditScope(result.rows), summary, page: query.data.page, limit: query.data.limit, total, totalPages: Math.ceil(total / query.data.limit) };
  });

  app.get("/api/production/my", {
    preHandler: [authenticateRequest, requirePermission("production.view_own","own")]
  }, async (request) => {
    if (!request.user?.employeeId) throw new AppError("EMPLOYEE_LINK_REQUIRED","الحساب غير مرتبط بموظف",403);
    const parsed=z.object({from:z.string().date().optional(),to:z.string().date().optional()}).safeParse(request.query);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","تاريخ عرض الإنتاج غير صحيح",422);
    if(parsed.data.from&&parsed.data.to&&parsed.data.from>parsed.data.to)throw new AppError("INVALID_DATE_RANGE","تاريخ البداية لازم يكون قبل تاريخ النهاية",422);
    const values:unknown[]=[request.user.employeeId];
    const where=["p.employee_id=$1","p.status <> 'CANCELLED'"];
    if(parsed.data.from){values.push(parsed.data.from);where.push("p.work_date >= $" + values.length);}
    if(parsed.data.to){values.push(parsed.data.to);where.push("p.work_date <= $" + values.length);}
    const result = await pool.query(
      `SELECT p.id,p.code,to_char(p.work_date,'YYYY-MM-DD') AS work_date,p.stage_id,p.quantity,p.earning_amount,
              COALESCE(p.bonus_amount,0) AS bonus_amount,COALESCE(p.deduction_amount,0) AS deduction_amount,
              COALESCE(p.total_earning_amount,COALESCE(p.earning_amount,0)+COALESCE(p.bonus_amount,0)-COALESCE(p.deduction_amount,0)) AS net_earning,
              p.total_earning_amount,p.status,
              COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
                + COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a WHERE a.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=a.worker_payment_id)),0)
                + COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=wpa.worker_payment_id) AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wpa.worker_payment_id)),0)
                + ${differenceAllocatedSql} AS paid_amount,
              GREATEST(COALESCE(p.total_earning_amount,COALESCE(p.earning_amount,0)+COALESCE(p.bonus_amount,0)-COALESCE(p.deduction_amount,0))
                - COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
                - COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a WHERE a.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=a.worker_payment_id)),0)
                - COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=wpa.worker_payment_id) AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wpa.worker_payment_id)),0)
                - ${differenceAllocatedSql},0) AS remaining_amount,
              pr.name AS product_name,st.name AS stage_name,sh.name AS shift_name,u.name AS unit_name
         FROM production_entries p
         JOIN products pr ON pr.id=p.product_id
         JOIN stages st ON st.id=p.stage_id
         JOIN shifts sh ON sh.id=p.shift_id
         JOIN units u ON u.id=p.unit_id
        WHERE ${where.join(" AND ")}
        ORDER BY p.work_date DESC,p.created_at DESC LIMIT 1000`,
      values
    );
    const adjustmentValues:unknown[]=[request.user.employeeId];
    const adjustmentWhere=["a.employee_id=$1"];
    if(parsed.data.from){adjustmentValues.push(parsed.data.from);adjustmentWhere.push("a.adjustment_date >= $" + adjustmentValues.length);}
    if(parsed.data.to){adjustmentValues.push(parsed.data.to);adjustmentWhere.push("a.adjustment_date <= $" + adjustmentValues.length);}
    const adjustments=await pool.query(
      `SELECT a.id,to_char(a.adjustment_date,'YYYY-MM-DD') AS adjustment_date,a.adjustment_type,a.amount,a.reason,
              p.code AS production_code
         FROM employee_earnings_adjustments a
         LEFT JOIN production_entries p ON p.id=a.production_entry_id
        WHERE ${adjustmentWhere.join(" AND ")}
        ORDER BY a.adjustment_date DESC,a.created_at DESC`,
      adjustmentValues
    );
    const daily=await pool.query(
      `WITH days AS (
         SELECT p.work_date,
                COALESCE(SUM(p.earning_amount) FILTER(WHERE p.status='APPROVED'),0) AS production_earned,
                COALESCE(SUM(p.bonus_amount) FILTER(WHERE p.status='APPROVED'),0) AS production_bonus,
                COALESCE(SUM(p.deduction_amount) FILTER(WHERE p.status='APPROVED'),0) AS production_deductions,
                COUNT(*) FILTER(WHERE p.status='APPROVED')::int AS approved_count,
                COUNT(*) FILTER(WHERE p.status='PENDING')::int AS pending_count
           FROM production_entries p
          WHERE p.employee_id=$1 AND p.status<>'CANCELLED'
            AND ($2::date IS NULL OR p.work_date >= $2)
            AND ($3::date IS NULL OR p.work_date <= $3)
          GROUP BY p.work_date
       ), extras AS (
         SELECT a.adjustment_date AS work_date,
                COALESCE(SUM(a.amount) FILTER(WHERE a.adjustment_type='BONUS'),0) AS extra_bonus,
                COALESCE(SUM(a.amount) FILTER(WHERE a.adjustment_type='DEDUCTION'),0) AS extra_deductions
           FROM employee_earnings_adjustments a
          WHERE a.employee_id=$1 AND a.production_entry_id IS NULL
            AND ($2::date IS NULL OR a.adjustment_date >= $2)
            AND ($3::date IS NULL OR a.adjustment_date <= $3)
          GROUP BY a.adjustment_date
       )
       SELECT to_char(COALESCE(days.work_date,extras.work_date),'YYYY-MM-DD') AS work_date,
              COALESCE(days.production_earned,0)::numeric(14,2) AS production_earned,
              (COALESCE(days.production_bonus,0)+COALESCE(extras.extra_bonus,0))::numeric(14,2) AS bonuses,
              (COALESCE(days.production_deductions,0)+COALESCE(extras.extra_deductions,0))::numeric(14,2) AS deductions,
              (COALESCE(days.production_earned,0)+COALESCE(days.production_bonus,0)-COALESCE(days.production_deductions,0)
                +COALESCE(extras.extra_bonus,0)-COALESCE(extras.extra_deductions,0))::numeric(14,2) AS net_earned,
              COALESCE(days.approved_count,0)::int AS approved_count,COALESCE(days.pending_count,0)::int AS pending_count
         FROM days FULL OUTER JOIN extras ON extras.work_date=days.work_date
        ORDER BY COALESCE(days.work_date,extras.work_date) DESC`,
      [request.user.employeeId,parsed.data.from??null,parsed.data.to??null]
    );
    return {data:result.rows,adjustments:adjustments.rows,daily:daily.rows,filters:parsed.data};
  });

  // Read-only preview. Saving always evaluates the same matcher again inside its transaction.
  app.get("/api/production/auto-bonus-preview", {
    preHandler: [authenticateRequest, requirePermission("production.create"), requireAnyPermission(["production.entry_adjust","all"],["production.adjustments.create","all"])]
  }, async request => {
    const q=z.object({stageId:z.string().uuid(),productId:z.string().uuid(),orderStageId:z.string().uuid().optional(),quantity:z.coerce.number().positive()}).safeParse(request.query);
    if(!q.success)throw new AppError("VALIDATION_ERROR","بيانات معاينة البونص غير صحيحة",422);
    const input=q.data;
    const client=await pool.connect();
    try {
      let stageId=input.stageId,productId=input.productId;
      if(input.orderStageId){
        const os=(await client.query("SELECT stage_id,output_product_id FROM order_stages WHERE id=$1",[input.orderStageId])).rows[0];
        if(!os)throw new AppError("ORDER_STAGE_NOT_FOUND","مرحلة الطلب غير موجودة",422);
        if(os.stage_id!==stageId)throw new AppError("ORDER_STAGE_MISMATCH","المرحلة لا تطابق مرحلة الطلبية",422);
        if(!os.output_product_id)throw new AppError("ORDER_STAGE_PRODUCT_REQUIRED","المرحلة لا تحتوي على منتج ناتج محدد",422);
        stageId=os.stage_id;productId=os.output_product_id;
      }
      const rule=await previewAutoBonusRule(client,{stageId,productId,quantity:input.quantity});
      return {data:rule?{amount:rule.bonus_amount,description:rule.description}:null};
    }finally{client.release();}
  });

  app.post("/api/production", {
    preHandler: [authenticateRequest, requirePermission("production.create")]
  }, async (request, reply) => {
    // Set when the entry is registered on a stage or order that already reached its plan.
    let registrationOverageWarning: string | null = null;
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldLabels: Record<string, string> = {
        employeeId: "الموظف",
        orderStageId: "مرحلة الطلبية",
        productionTypeId: "نوع الإنتاج",
        productId: "المنتج",
        stageId: "المرحلة",
        shiftId: "الوردية",
        warehouseId: "المخزن",
        locationId: "موقع التخزين",
        workDate: "تاريخ الإنتاج",
        quantity: "الكمية",
        rateOverride: "سعر المرحلة"
      };
      const field = String(firstIssue?.path?.[0] ?? "");
      const message = firstIssue?.message === "Invalid UUID" && fieldLabels[field]
        ? `معرّف ${fieldLabels[field]} غير صحيح. حدّث الصفحة وأعد الاختيار.`
        : firstIssue?.message || "بيانات الإنتاج غير صحيحة";
      throw new AppError("VALIDATION_ERROR", message, 422);
    }

    const row = await withTransaction(async (client) => {
      await assertAccountingPeriodOpen(client, parsed.data.workDate);
      const worker = await isWorker(client, request.user!.userId);
      const employeeId = worker
        ? request.user!.employeeId
        : parsed.data.employeeId;

      if (!employeeId) {
        throw new AppError("EMPLOYEE_REQUIRED", "يجب تحديد الموظف الذي تم تسجيل الإنتاج له", 422);
      }

      const employee = await client.query(
        "SELECT id FROM employees WHERE id=$1 AND is_active=TRUE",
        [employeeId]
      );
      if (!employee.rowCount) throw new AppError("EMPLOYEE_NOT_FOUND", "الموظف غير موجود أو غير نشط", 422);
      if(parsed.data.shiftLeaderEmployeeId){
        const leader=await client.query(
          `SELECT 1 FROM shift_leaders sl JOIN employees e ON e.id=sl.employee_id
             WHERE sl.employee_id=$1 AND sl.shift_id=$2 AND sl.is_active=TRUE AND e.is_active=TRUE
               AND NOT EXISTS(SELECT 1 FROM users u WHERE u.employee_id=e.id AND u.is_active=FALSE)
               AND (sl.starts_on IS NULL OR sl.starts_on<=$3::date) AND (sl.ends_on IS NULL OR sl.ends_on>=$3::date)
             LIMIT 1`,
          [parsed.data.shiftLeaderEmployeeId,parsed.data.shiftId,parsed.data.workDate]
        );
        if(!leader.rowCount)throw new AppError("SHIFT_LEADER_NOT_ASSIGNED","مسؤول الوردية المختار غير مكلف بهذه الوردية في تاريخ الإنتاج",422);
      }

      let resolvedWarehouseId = parsed.data.warehouseId;
      if(parsed.data.orderStageId){
        const os0=await client.query("SELECT os.order_id,os.sequence_no,os.is_final_product FROM order_stages os WHERE os.id=$1",[parsed.data.orderStageId]);
        if(!os0.rowCount) throw new AppError("ORDER_STAGE_NOT_FOUND","مرحلة الطلب غير موجودة",422);
        const final0=await client.query("SELECT MAX(sequence_no) AS max_sequence,BOOL_OR(is_final_product) AS has_explicit_final FROM order_stages WHERE order_id=$1 AND status <> 'CANCELLED'",[os0.rows[0].order_id]);
        const type0=os0.rows[0].is_final_product||(!final0.rows[0]?.has_explicit_final&&Number(os0.rows[0].sequence_no)===Number(final0.rows[0]?.max_sequence)) ? "FINISHED_GOODS" : "WIP";
        const wh0=await client.query("SELECT id FROM warehouses WHERE warehouse_type=$1 AND is_active=TRUE ORDER BY created_at,id LIMIT 1",[type0]);
        if(!wh0.rowCount) throw new AppError("VIRTUAL_WAREHOUSE_MISSING","المخزن الافتراضي للإنتاج غير مُجهز",500);
        // The server enforces the stage's virtual warehouse. The client cannot redirect
        // a stage-bound production entry into raw materials or another operational store.
        resolvedWarehouseId=wh0.rows[0].id;
      }

      const destination = parsed.data.locationId
        ? await client.query(
            `SELECT l.id,l.warehouse_id
               FROM warehouse_locations l
               JOIN warehouses w ON w.id=l.warehouse_id
              WHERE l.id=$1 AND l.warehouse_id=$2 AND l.is_active=TRUE AND w.is_active=TRUE`,
            [parsed.data.locationId, resolvedWarehouseId]
          )
        : await client.query(
            `SELECT l.id,l.warehouse_id
               FROM warehouse_locations l
               JOIN warehouses w ON w.id=l.warehouse_id
              WHERE l.warehouse_id=$1 AND l.is_active=TRUE AND w.is_active=TRUE
              ORDER BY l.created_at,l.id LIMIT 1`,
            [resolvedWarehouseId]
          );
      if (!destination.rowCount) {
        throw new AppError("DESTINATION_NOT_FOUND", "المخزن غير موجود أو لا يحتوي على وجهة تخزين داخلية", 422);
      }
      const resolvedLocationId = destination.rows[0].id;

      if (parsed.data.orderStageId) {
        // Always lock the parent order before its stage. Order edits/cancellation
        // use the same lock order, avoiding order↔stage deadlocks under concurrency.
        const stageRef = await client.query(
          "SELECT order_id FROM order_stages WHERE id=$1",
          [parsed.data.orderStageId]
        );
        if (!stageRef.rowCount) throw new AppError("ORDER_STAGE_NOT_FOUND","مرحلة الطلب غير موجودة",422);
        const parentOrder = await client.query(
          "SELECT status FROM production_orders WHERE id=$1 FOR UPDATE",
          [stageRef.rows[0].order_id]
        );
        if (!parentOrder.rowCount) throw new AppError("ORDER_NOT_FOUND","الطلب غير موجود",404);
        const orderStage = await client.query(
          `SELECT os.id,os.order_id,os.output_product_id,os.stage_id,os.sequence_no,os.is_final_product,os.status AS stage_status,po.status AS order_status
             FROM order_stages os
             JOIN production_orders po ON po.id=os.order_id
            WHERE os.id=$1
            FOR UPDATE OF os`,
          [parsed.data.orderStageId]
        );
        if (!orderStage.rowCount) throw new AppError("ORDER_STAGE_NOT_FOUND","مرحلة الطلب غير موجودة",422);
        const os=orderStage.rows[0];
        if (os.order_status === "CANCELLED" || os.stage_status === "CANCELLED") throw new AppError("ORDER_CANCELLED","لا يمكن تسجيل إنتاج لمرحلة طلبية أو مرحلة ملغاة",409);
        if (os.order_status === "DRAFT") throw new AppError("ORDER_NOT_ACTIVE","لا يمكن تسجيل إنتاج لطلبية مسودة؛ فعّل الطلبية أولًا",409);
        // A stage or an order that already reached its plan still accepts the entry: the extra
        // quantity is recorded, the worker is credited for it, and the caller gets a warning.
        if (os.stage_status === "COMPLETED" || os.order_status === "COMPLETED") {
          registrationOverageWarning = os.stage_status === "COMPLETED"
            ? "المرحلة وصلت للكمية المخططة، والكمية دي هتتسجل كزيادة."
            : "الطلبية مكتملة، والكمية دي هتتسجل كزيادة وهترجّع الطلبية «قيد التنفيذ».";
        }
        const finalStage=await client.query("SELECT MAX(sequence_no) AS max_sequence,BOOL_OR(is_final_product) AS has_explicit_final FROM order_stages WHERE order_id=$1 AND status <> 'CANCELLED'",[os.order_id]);
        const warehouseType=os.is_final_product||(!finalStage.rows[0]?.has_explicit_final&&Number(os.sequence_no)===Number(finalStage.rows[0]?.max_sequence)) ? "FINISHED_GOODS" : "WIP";
        const virtualWarehouse=await client.query("SELECT id FROM warehouses WHERE warehouse_type=$1 AND is_active=TRUE ORDER BY created_at,id LIMIT 1",[warehouseType]);
        if(!virtualWarehouse.rowCount) throw new AppError("VIRTUAL_WAREHOUSE_MISSING","المخزن الافتراضي للإنتاج غير مُجهز",500);
        // A production entry tied to an order stage must land in the system warehouse
        // dictated by the workflow (WIP for intermediate stages, finished goods for
        // the final stage). Do not let a client-supplied warehouse bypass that rule.
        resolvedWarehouseId=virtualWarehouse.rows[0].id;
        if (os.stage_id !== parsed.data.stageId) {
          throw new AppError("ORDER_STAGE_STAGE_MISMATCH","مرحلة الإنتاج لا تطابق مرحلة الطلب المرتبطة",409);
        }
        if (!os.output_product_id) throw new AppError("ORDER_STAGE_PRODUCT_REQUIRED","المرحلة لا تحتوي على منتج ناتج محدد",422);
        parsed.data.productId = os.output_product_id;
        parsed.data.stageId = os.stage_id;
      }

      if (!parsed.data.productId) throw new AppError("PRODUCT_REQUIRED", "اختر منتجًا أو اربط المرحلة بمنتج ناتج في بيانات الطلبية", 422);

      const product = await client.query(
        "SELECT id,unit_id FROM products WHERE id=$1 AND is_active=TRUE",
        [parsed.data.productId]
      );
      if (!product.rowCount) throw new AppError("PRODUCT_NOT_FOUND", "المنتج غير موجود أو غير نشط", 422);

      const stage = await client.query(
        "SELECT id FROM stages WHERE id=$1 AND is_active=TRUE",
        [parsed.data.stageId]
      );
      if (!stage.rowCount) throw new AppError("STAGE_NOT_FOUND", "مرحلة الإنتاج غير موجودة أو غير نشطة", 422);

      const shift = await client.query(
        "SELECT id,rate_group_id FROM shifts WHERE id=$1 AND is_active=TRUE",
        [parsed.data.shiftId]
      );
      if (!shift.rowCount) throw new AppError("SHIFT_NOT_FOUND", "الوردية غير موجودة أو غير نشطة", 422);

      const orderStagePricing=parsed.data.orderStageId ? await client.query(`SELECT stage_rate,stage_rate_method,stage_rate_unit_id FROM order_stages WHERE id=$1`,[parsed.data.orderStageId]) : {rowCount:0,rows:[]};
      const stagePrice=orderStagePricing.rowCount && orderStagePricing.rows[0].stage_rate != null ? orderStagePricing.rows[0] : null;
      const rateResult = stagePrice ? await client.query(
        `SELECT NULL::uuid AS id,wt.id AS wage_type_id,$1::numeric AS rate,
                COALESCE($2::uuid,pr.unit_id) AS unit_id,$3::uuid AS production_type_id,
                wt.code AS wage_type_code,wt.name AS wage_type_name,wt.method,wt.percentage_base
           FROM wage_types wt CROSS JOIN products pr
          WHERE pr.id=$4
            AND wt.method=$5
            AND wt.is_active=TRUE
          ORDER BY CASE WHEN wt.percentage_base='ORDER_VALUE' THEN 0 ELSE 1 END,wt.created_at,wt.id
          LIMIT 1`,
        [Number(stagePrice.stage_rate),stagePrice.stage_rate_unit_id ?? null,parsed.data.productionTypeId ?? null,parsed.data.productId,stagePrice.stage_rate_method]
      ) : await client.query(
        `SELECT r.id,r.rate,r.wage_type_id,r.unit_id,r.production_type_id,
                wt.code AS wage_type_code,wt.name AS wage_type_name,
                wt.method,wt.percentage_base
           FROM rates r
           JOIN wage_types wt ON wt.id=r.wage_type_id
          WHERE r.is_active=TRUE
            AND r.stage_id=$2
            AND (r.rate_group_id=$3 OR r.rate_group_id IS NULL)
            AND (r.product_id=$1 OR r.product_id IS NULL)
            AND ($5::uuid IS NULL OR r.production_type_id=$5 OR r.production_type_id IS NULL)
            AND $4::date <@ r.effective_range
          ORDER BY
            CASE
              WHEN $5::uuid IS NOT NULL AND r.production_type_id=$5 THEN 0
              WHEN r.production_type_id IS NULL THEN 1
              ELSE 2
            END,
            CASE
              WHEN r.product_id=$1 AND r.stage_id=$2 AND r.rate_group_id=$3 THEN 1
              WHEN r.product_id IS NULL AND r.stage_id=$2 AND r.rate_group_id=$3 THEN 2
              WHEN r.product_id=$1 AND r.stage_id=$2 THEN 3
              WHEN r.product_id IS NULL AND r.stage_id=$2 THEN 4
              ELSE 99
            END,
            r.created_at DESC
          LIMIT 1`,
        [parsed.data.productId, parsed.data.stageId, shift.rows[0].rate_group_id, parsed.data.workDate, parsed.data.productionTypeId ?? null]
      );

      if (!rateResult.rowCount) {
        throw new AppError("RATE_NOT_FOUND", "لا يوجد سعر إنتاج مطابق للمنتج والمرحلة والوردية في هذا التاريخ", 422);
      }

      const rate = rateResult.rows[0];
      const method = rate.method as string;
      if (!rateResult.rowCount) {
        throw new AppError("WAGE_TYPE_NOT_FOUND", "طريقة أجر المرحلة غير معرفة في بيانات الأجور", 422);
      }
      if (!stagePrice && parsed.data.rateOverride != null && parsed.data.rateOverride !== Number(rate.rate)) {
        const canOverrideRate = await hasPermission(client, request.user!.userId, "production.rate_override");
        if (!canOverrideRate) {
          throw new AppError("FORBIDDEN", "ليس لديك صلاحية تعديل سعر الإنتاج", 403);
        }
      }
      const effectiveRate = stagePrice ? Number(rate.rate) : (parsed.data.rateOverride ?? Number(rate.rate));
      let earning: number;

      if (method === "PER_PIECE") {
        earning = parsed.data.quantity * effectiveRate;
      } else if (method === "PER_1000") {
        earning = (parsed.data.quantity / 1000) * effectiveRate;
      } else if (method === "PER_DAY") {
        earning = effectiveRate;
      } else if (method === "PERCENTAGE") {
        if (parsed.data.baseAmount == null) {
          throw new AppError("BASE_AMOUNT_REQUIRED", "هذا النوع من الأجر يحتاج قيمة أساس للحساب", 422);
        }
        earning = parsed.data.baseAmount * Number(rate.rate) / 100;
      } else if (method === "PER_HOUR") {
        if (parsed.data.hoursWorked == null) {
          throw new AppError("HOURS_WORKED_REQUIRED", "الأجر بالساعة يحتاج عدد الساعات الفعلية", 422);
        }
        earning = parsed.data.hoursWorked * effectiveRate;
      } else {
        throw new AppError("WAGE_METHOD_UNSUPPORTED", "طريقة حساب الأجر غير مدعومة", 422);
      }

      if (!Number.isFinite(earning) || earning < 0) {
        throw new AppError("EARNING_CALCULATION_ERROR", "تعذر حساب مستحق الإنتاج بشكل صحيح", 422);
      }
      // Automatic count-based bonus: only when nobody typed a manual bonus. The result is written into the normal bonus fields,
      // so it is an ordinary editable/deletable adjustment; deleting it later simply leaves the record without a bonus.
      let autoBonusRuleId: string | null = null;
      if (!(Number(parsed.data.bonusAmount ?? 0) > 0) && !parsed.data.bonusReason?.trim()) {
        const rule = await findAutoBonusRule(client, { stageId: parsed.data.stageId, productId: parsed.data.productId, quantity: parsed.data.quantity });
        if (rule) {
          parsed.data.bonusAmount = rule.bonus_amount;
          parsed.data.bonusReason = rule.description;
          autoBonusRuleId = rule.id;
        }
      }
      if (earning + Number(parsed.data.bonusAmount ?? 0) < Number(parsed.data.deductionAmount ?? 0)) {
        throw new AppError("DEDUCTION_EXCEEDS_EARNING", "الخصم لا يمكن أن يجعل إجمالي مستحق الإنتاج بالسالب", 422);
      }

      // Bonus/deduction on registration changes the worker's earnings, so it needs its
      // own permission: production.entry_adjust (granted to shift_leader) or the
      // broader production.adjustments.create. The statement (reason) stays mandatory
      // below for any non-zero amount.
      if (Number(parsed.data.bonusAmount ?? 0) > 0 || Number(parsed.data.deductionAmount ?? 0) > 0) {
        const canEntryAdjust = (await hasPermission(client, request.user!.userId, "production.entry_adjust"))
          || (await hasPermission(client, request.user!.userId, "production.adjustments.create"));
        if (!canEntryAdjust) {
          throw new AppError("PRODUCTION_ENTRY_ADJUST_FORBIDDEN", "إضافة بونص أو خصم مع تسجيل الإنتاج تحتاج صلاحية تعديل مستحق الإنتاج", 403);
        }
      }

      const unitId = rate.unit_id ?? product.rows[0].unit_id;

      // Serialize matching production submissions across accounts so simultaneous
      // requests cannot both pass the duplicate check before either one inserts.
      const duplicateKey = [employeeId, parsed.data.workDate].join(":");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["production-duplicate:" + duplicateKey]);
      if (!parsed.data.allowDuplicate) {
        const possibleDuplicates = await client.query(
          `SELECT p.id,p.code,p.quantity,p.work_date,p.created_at,
                  e.full_name AS employee_name,
                  po.code AS order_code,
                  COALESCE(NULLIF(u.full_name,''),NULLIF(u.username,''),p.submitted_by::text,'حساب غير معروف') AS recorder_name
             FROM production_entries p
             JOIN employees e ON e.id=p.employee_id
             LEFT JOIN users u ON u.id=p.submitted_by
             LEFT JOIN order_stages os ON os.id=p.order_stage_id
             LEFT JOIN production_orders po ON po.id=os.order_id
            WHERE p.employee_id=$1
              AND p.work_date=$2::date
              AND ABS(p.quantity-$3::numeric) <= GREATEST(1::numeric,ABS($3::numeric)*0.02)
              AND p.status <> 'CANCELLED'
            ORDER BY ABS(p.quantity-$3::numeric),p.created_at DESC,p.id
            LIMIT 5`,
          [employeeId, parsed.data.workDate, parsed.data.quantity]
        );
        if (possibleDuplicates.rowCount) {
          const previous = possibleDuplicates.rows.map((entry: {code:string;employee_name:string;recorder_name:string;order_code:string|null;quantity:string|number;work_date:string|Date}) =>
            `سجل ${entry.code} — العامل: ${entry.employee_name} — الكمية: ${entry.quantity} — التاريخ: ${String(entry.work_date).slice(0,10)} — الطلبية: ${entry.order_code ?? "غير مرتبطة"} — سجله الحساب: ${entry.recorder_name}`
          ).join(" | ");
          throw new AppError(
            "POSSIBLE_DUPLICATE_PRODUCTION",
            `POSSIBLE_DUPLICATE_PRODUCTION::يوجد إنتاج مطابق أو شبه مطابق مسجل مسبقًا. ${previous} . لو دي عملية جديدة فعلًا اختار «استمرار»، وإلا اختار «إلغاء».`,
            409
          );
        }
      }

      const inserted = await client.query(
        `INSERT INTO production_entries(
           employee_id,order_stage_id,production_type_id,product_id,stage_id,shift_id,work_date,quantity,unit_id,hours_worked,warehouse_id,location_id,responsible_name,
           rate_id,rate_snapshot,wage_type_id,wage_type_code_snapshot,
           wage_type_method_snapshot,percentage_base_snapshot,base_amount,earning_amount,
           bonus_amount,deduction_amount,submitted_by,shift_leader_employee_id
         )
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
         RETURNING id,code,employee_id,order_stage_id,production_type_id,product_id,stage_id,shift_id,work_date,quantity,
                   unit_id,rate_id,rate_snapshot,wage_type_id,wage_type_code_snapshot,
                   wage_type_method_snapshot,percentage_base_snapshot,base_amount,
                   earning_amount,bonus_amount,deduction_amount,total_earning_amount,status,submitted_by,created_at`,
        [
          employeeId, parsed.data.orderStageId ?? null, parsed.data.productionTypeId ?? rate.production_type_id ?? null, parsed.data.productId, parsed.data.stageId, parsed.data.shiftId,
          parsed.data.workDate, parsed.data.quantity, unitId, parsed.data.hoursWorked ?? null, resolvedWarehouseId, resolvedLocationId, null, rate.id, effectiveRate,
          rate.wage_type_id, rate.wage_type_code, rate.method, rate.percentage_base ?? null,
          parsed.data.baseAmount ?? null, earning, Number(parsed.data.bonusAmount ?? 0),
           Number(parsed.data.deductionAmount ?? 0), request.user!.userId, parsed.data.shiftLeaderEmployeeId ?? null
        ]
      );

      const created = inserted.rows[0];

      const bonusAmount = Number(parsed.data.bonusAmount ?? 0);
      const deductionAmount = Number(parsed.data.deductionAmount ?? 0);
      if (bonusAmount > 0) {
        if (!parsed.data.bonusReason?.trim()) throw new AppError("BONUS_REASON_REQUIRED","بيان البونص مطلوب",422);
        await client.query(
          `INSERT INTO employee_earnings_adjustments(
             employee_id,shift_id,production_entry_id,adjustment_type,amount,reason,adjustment_date,created_by
           ) VALUES($1,$2,$3,'BONUS',$4,$5,$6,$7)`,
          [employeeId,parsed.data.shiftId,created.id,bonusAmount,parsed.data.bonusReason.trim(),parsed.data.workDate,request.user!.userId]
        );
      }
      if (deductionAmount > 0) {
        if (!parsed.data.deductionReason?.trim()) throw new AppError("DEDUCTION_REASON_REQUIRED","بيان الخصم مطلوب",422);
        await client.query(
          `INSERT INTO employee_earnings_adjustments(
             employee_id,shift_id,production_entry_id,adjustment_type,amount,reason,adjustment_date,created_by
           ) VALUES($1,$2,$3,'DEDUCTION',$4,$5,$6,$7)`,
          [employeeId,parsed.data.shiftId,created.id,deductionAmount,parsed.data.deductionReason.trim(),parsed.data.workDate,request.user!.userId]
        );
      }

      if (autoBonusRuleId) {
        await client.query("UPDATE employee_earnings_adjustments SET bonus_rule_id=$1,auto_generated=TRUE WHERE production_entry_id=$2 AND adjustment_type='BONUS' AND ledger_id IS NULL",[autoBonusRuleId,created.id]);
      }
      await writeAudit(client, {
        actorUserId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId,
        action: "create",
        module: "production",
        entityType: "production_entry",
        entityId: created.id,
        afterData: created,
        metadata: autoBonusRuleId ? { autoBonusRuleId, autoBonusAmount: parsed.data.bonusAmount } : {},
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"] ?? null
      });

      // Scrap sent with the registration is recorded inside this same transaction
      // and before any approval: the approval workflow reads the recorded scrap to
      // compute the good quantity, so a direct approval deducts it from the earning
      // and stocks only the good units. A failure here rolls the whole registration
      // back instead of leaving a record whose scrap never landed.
      const scrapQuantity = Number(parsed.data.scrapQuantity ?? 0);
      if (scrapQuantity > 0) {
        if (!parsed.data.scrapType) {
          throw new AppError("SCRAP_TYPE_REQUIRED", "اختر نوع الهالك المسجل مع الإنتاج", 422);
        }
        await recordProductionScrap(client, {
          productionEntryId: created.id,
          scrapType: parsed.data.scrapType,
          quantity: scrapQuantity,
          notes: parsed.data.scrapNotes ?? null,
          actorUserId: request.user!.userId,
          actorEmployeeId: request.user!.employeeId ?? null
        });
      }

      // Direct approval: an account holding production.direct_approve records
      // production and approves it in the same transaction, so the entry never
      // waits in the approval queue. Every other account keeps the normal
      // PENDING flow untouched.
      const directApproval = await hasPermission(client, request.user!.userId, "production.direct_approve");
      if (!directApproval) return created;
      return approveProductionEntry(client, {
        entryId: created.id,
        actorUserId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId ?? null,
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"] ?? null,
        allowSelfApproval: true,
        directApproval: true,
        auditAction: "approve_direct"
      });
    });

    const warning = registrationOverageWarning ?? (row as { overageWarning?: string } | null)?.overageWarning ?? null;
    // A direct approval credits the worker at once, so it is the approval he hears about;
    // every other registration waits in the queue and hears that it was recorded.
    const created = row as { id: string; employee_id: string; quantity: number | string; status?: string };
    if (created?.status === "APPROVED") await notifyProductionApproved(created);
    else await notifyProductionRecorded(created);
    return reply.code(201).send({ data: row, ...(warning ? { warning } : {}) });
  });

  app.delete("/api/production/:id",{preHandler:[authenticateRequest,requireAnyPermission(["production.edit","all"],["production.edit_own","own"])]},async(request)=>{
    const id=(request.params as {id:string}).id;
    const parsed=z.object({password:z.string().min(1).max(200)}).safeParse(request.body);
    if(!parsed.success)throw new AppError("PASSWORD_REQUIRED","أدخل كلمة مرور حسابك لتأكيد حذف سجل الإنتاج",422);
    const row=await withTransaction(async client=>{
      const actor=await client.query("SELECT password_hash FROM users WHERE id=$1 AND is_active=TRUE",[request.user!.userId]);
      if(!actor.rowCount || !verifyPassword(parsed.data.password,actor.rows[0].password_hash))throw new AppError("INVALID_PASSWORD","كلمة المرور غير صحيحة؛ لم يتم حذف سجل الإنتاج",401);
      const current=await getEntry(client,id,true);
      if(!current)throw new AppError("PRODUCTION_NOT_FOUND","سجل الإنتاج غير موجود",404);
      if(!(await hasPermission(client,request.user!.userId,"production.edit"))&&current.submitted_by!==request.user!.userId)throw new AppError("PRODUCTION_EDIT_OWN_ONLY","يمكنك حذف سجلات الإنتاج التي سجّلتها أنت فقط",403);
      await assertAccountingPeriodOpen(client,current.work_date instanceof Date?current.work_date.toISOString().slice(0,10):String(current.work_date).slice(0,10));
      if(current.status!=="PENDING")throw new AppError("PRODUCTION_DELETE_LOCKED","يمكن حذف الإنتاج المعلّق فقط. الإنتاج المعتمد له أثر مخزني ومستحقات، ويحتاج إجراء عكس معتمد حتى لا تتلخبط الأرصدة.",409);
      const updated=await client.query("UPDATE production_entries SET status='CANCELLED',updated_at=now() WHERE id=$1 RETURNING id,code,status,employee_id,order_stage_id,quantity,work_date",[id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"cancel",module:"production",entityType:"production_entry",entityId:id,beforeData:current,afterData:updated.rows[0],metadata:{reason:"password_confirmed_delete"},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return updated.rows[0];
    });
    return {data:row};
  });

  app.patch("/api/production/:id",{preHandler:[authenticateRequest,requireAnyPermission(["production.edit","all"],["production.edit_own","own"])]},async(request)=>{
    const id=(request.params as {id:string}).id;
    const parsed=z.object({
      employeeId:z.string().uuid().optional(),
      orderStageId:z.string().uuid().nullable().optional(),
      productionTypeId:z.string().uuid().nullable().optional(),
      productId:z.string().uuid().optional(),
      stageId:z.string().uuid().optional(),
      shiftId:z.string().uuid().optional(),
      shiftLeaderEmployeeId:z.string().uuid().nullable().optional(),
      workDate:z.string().date().optional(),
      quantity:z.number().positive().optional(),
      baseAmount:z.number().nonnegative().nullable().optional(),
      hoursWorked:z.number().positive().nullable().optional(),
      rateOverride:z.number().nonnegative().nullable().optional(),
      bonusAmount:z.number().nonnegative().optional(),
      bonusReason:z.string().trim().max(500).nullable().optional(),
      deductionAmount:z.number().nonnegative().optional(),
      deductionReason:z.string().trim().max(500).nullable().optional(),
      editReason:z.string().trim().min(2).max(500).optional()
    }).refine(v=>Object.keys(v).length>0).safeParse(request.body);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","بيانات تعديل الإنتاج غير صحيحة",422);
    const row=await withTransaction(async client=>{
      const current=await getEntry(client,id,true);
      if(!current)throw new AppError("PRODUCTION_NOT_FOUND","سجل الإنتاج غير موجود",404);
      if(!(await hasPermission(client,request.user!.userId,"production.edit"))&&current.submitted_by!==request.user!.userId)throw new AppError("PRODUCTION_EDIT_OWN_ONLY","يمكنك تعديل سجلات الإنتاج التي سجّلتها أنت فقط",403);
      const originalWorkDate=current.work_date instanceof Date?current.work_date.toISOString().slice(0,10):String(current.work_date).slice(0,10);
      await assertAccountingPeriodOpen(client,originalWorkDate);
      // APPROVED entries are editable only through the correcting-entry path: a dedicated
      // permission, a mandatory reason, an immutable before/after record, and a ledger
      // adjustment for the net earnings delta.
      const isApprovedCorrection=current.status==="APPROVED";
      if(current.status!=="PENDING"&&!isApprovedCorrection)throw new AppError("PRODUCTION_EDIT_LOCKED","لا يمكن تعديل إنتاج تم اعتماده أو رفضه. استخدم إجراء العكس المعتمد بدل تعديل سجل مرحّل.",409);
      let correctionReason="";
      if(isApprovedCorrection){
        if(!(await hasPermission(client,request.user!.userId,"production.edit_approved")))throw new AppError("PRODUCTION_EDIT_LOCKED","تعديل إنتاج معتمد يحتاج صلاحية خاصة؛ استخدم إجراء العكس المعتمد أو اطلب الصلاحية من الإدارة.",403);
        correctionReason=(parsed.data.editReason??"").trim();
        if(correctionReason.length<2)throw new AppError("CORRECTION_REASON_REQUIRED","اكتب سبب تعديل سجل الإنتاج المعتمد",422);
      }
      const data=parsed.data;
      const employeeId=data.employeeId??current.employee_id;
      const shiftId=data.shiftId??current.shift_id;
      const workDate=data.workDate??originalWorkDate;
      if(workDate!==originalWorkDate)await assertAccountingPeriodOpen(client,workDate);
      const quantity=data.quantity??Number(current.quantity);
      const baseAmount=data.baseAmount===undefined?(current.base_amount==null?null:Number(current.base_amount)):data.baseAmount;
      const hoursWorked=data.hoursWorked===undefined?(current.hours_worked==null?null:Number(current.hours_worked)):data.hoursWorked;
      const bonusAmount=data.bonusAmount??Number(current.bonus_amount??0);
      const deductionAmount=data.deductionAmount??Number(current.deduction_amount??0);
      const orderStageId=data.orderStageId===undefined?current.order_stage_id:data.orderStageId;
      let productId=data.productId??current.product_id;
      let stageId=data.stageId??current.stage_id;
      let productionTypeId=data.productionTypeId===undefined?current.production_type_id:data.productionTypeId;
      const bonusReason=data.bonusReason?.trim()||null;
      const deductionReason=data.deductionReason?.trim()||null;
      const oldAdjustments=await client.query("SELECT adjustment_type,reason FROM employee_earnings_adjustments WHERE production_entry_id=$1 AND ledger_id IS NULL ORDER BY created_at DESC",[id]);
      const oldBonusReason=oldAdjustments.rows.find((a:any)=>a.adjustment_type==="BONUS")?.reason as string|undefined;
      const oldDeductionReason=oldAdjustments.rows.find((a:any)=>a.adjustment_type==="DEDUCTION")?.reason as string|undefined;
      const finalBonusReason=data.bonusReason===undefined?oldBonusReason:bonusReason??undefined;
      const finalDeductionReason=data.deductionReason===undefined?oldDeductionReason:deductionReason??undefined;
      if(bonusAmount>0&&!finalBonusReason)throw new AppError("BONUS_REASON_REQUIRED","بيان البونص مطلوب",422);
      if(deductionAmount>0&&!finalDeductionReason)throw new AppError("DEDUCTION_REASON_REQUIRED","بيان الخصم مطلوب",422);
      const employee=await client.query("SELECT id FROM employees WHERE id=$1 AND is_active=TRUE",[employeeId]);
      if(!employee.rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","الموظف غير موجود أو غير نشط",422);
      const shift=await client.query("SELECT id,rate_group_id FROM shifts WHERE id=$1 AND is_active=TRUE",[shiftId]);
      if(!shift.rowCount)throw new AppError("SHIFT_NOT_FOUND","الوردية غير موجودة أو غير نشطة",422);
      if(data.shiftLeaderEmployeeId){
        const leader=await client.query("SELECT id FROM employees WHERE id=$1 AND is_active=TRUE",[data.shiftLeaderEmployeeId]);
        if(!leader.rowCount)throw new AppError("SHIFT_LEADER_NOT_FOUND","مسؤول الوردية غير موجود أو غير نشط",422);
        const assignment=await client.query("SELECT 1 FROM shift_leaders WHERE employee_id=$1 AND shift_id=$2 AND is_active=TRUE AND (starts_on IS NULL OR starts_on<=$3::date) AND (ends_on IS NULL OR ends_on>=$3::date) LIMIT 1",[data.shiftLeaderEmployeeId,shiftId,workDate]);
        if(!assignment.rowCount)throw new AppError("SHIFT_LEADER_NOT_ASSIGNED","مسؤول الوردية غير مكلف بهذه الوردية في تاريخ الإنتاج",422);
      }
      let warehouseId=current.warehouse_id;
      let locationId=current.location_id;
      let orderStage:any=null;
      if(orderStageId){
        // Keep the same parent-order -> stage lock order used by production creation
        // and order maintenance to avoid lock inversion under concurrent edits.
        const stageRef=await client.query("SELECT order_id FROM order_stages WHERE id=$1",[orderStageId]);
        if(!stageRef.rowCount)throw new AppError("ORDER_STAGE_NOT_FOUND","مرحلة الطلب غير موجودة",422);
        const parentOrder=await client.query("SELECT id FROM production_orders WHERE id=$1 FOR UPDATE",[stageRef.rows[0].order_id]);
        if(!parentOrder.rowCount)throw new AppError("ORDER_NOT_FOUND","الطلب غير موجود",404);
        const os=await client.query(
          `SELECT os.id,os.order_id,os.stage_id,os.output_product_id,os.sequence_no,os.is_final_product,os.status AS stage_status,
                  os.stage_rate,os.stage_rate_method,os.stage_rate_unit_id,os.production_type_id AS stage_production_type_id,
                  po.status AS order_status
             FROM order_stages os JOIN production_orders po ON po.id=os.order_id
            WHERE os.id=$1 FOR UPDATE OF os`,
          [orderStageId]
        );
        if(!os.rowCount)throw new AppError("ORDER_STAGE_NOT_FOUND","مرحلة الطلب غير موجودة",422);
        orderStage=os.rows[0];
        if(["CANCELLED","DRAFT","COMPLETED"].includes(orderStage.order_status)||["CANCELLED","COMPLETED"].includes(orderStage.stage_status))
          throw new AppError("ORDER_STAGE_LOCKED","لا يمكن ربط الإنتاج بطلبية أو مرحلة غير نشطة",409);
        if(!orderStage.output_product_id)throw new AppError("ORDER_STAGE_PRODUCT_REQUIRED","المرحلة لا تحتوي على منتج ناتج محدد",422);
        productId=orderStage.output_product_id;
        stageId=orderStage.stage_id;
        productionTypeId=orderStage.stage_production_type_id??productionTypeId;
        const finalStage=await client.query("SELECT MAX(sequence_no) AS max_sequence,BOOL_OR(is_final_product) AS has_explicit_final FROM order_stages WHERE order_id=$1 AND status<>'CANCELLED'",[orderStage.order_id]);
        const warehouseType=orderStage.is_final_product||(!finalStage.rows[0]?.has_explicit_final&&Number(orderStage.sequence_no)===Number(finalStage.rows[0]?.max_sequence))?"FINISHED_GOODS":"WIP";
        const wh=await client.query("SELECT id FROM warehouses WHERE warehouse_type=$1 AND is_active=TRUE ORDER BY created_at,id LIMIT 1",[warehouseType]);
        if(!wh.rowCount)throw new AppError("VIRTUAL_WAREHOUSE_MISSING","المخزن الافتراضي للإنتاج غير مُجهز",500);
        warehouseId=wh.rows[0].id;
      }
      const product=await client.query("SELECT id,unit_id FROM products WHERE id=$1 AND is_active=TRUE",[productId]);
      if(!product.rowCount)throw new AppError("PRODUCT_NOT_FOUND","المنتج غير موجود أو غير نشط",422);
      const stage=await client.query("SELECT id FROM stages WHERE id=$1 AND is_active=TRUE",[stageId]);
      if(!stage.rowCount)throw new AppError("STAGE_NOT_FOUND","المرحلة غير موجودة أو غير نشطة",422);
      if(warehouseId){
        const loc=await client.query("SELECT id FROM warehouse_locations WHERE id=$1 AND warehouse_id=$2 AND is_active=TRUE",[locationId,warehouseId]);
        if(!loc.rowCount){
          const first=await client.query("SELECT id FROM warehouse_locations WHERE warehouse_id=$1 AND is_active=TRUE ORDER BY created_at,id LIMIT 1",[warehouseId]);
          if(!first.rowCount)throw new AppError("DESTINATION_NOT_FOUND","لا توجد وجهة تخزين نشطة للمخزن المحدد",422);
          locationId=first.rows[0].id;
        }
      }
      const stagePrice=orderStage&&orderStage.stage_rate!=null?orderStage:null;
      const rateResult=stagePrice?await client.query(
        `SELECT NULL::uuid AS id,wt.id AS wage_type_id,$1::numeric AS rate,
                COALESCE($2::uuid,pr.unit_id) AS unit_id,$3::uuid AS production_type_id,
                wt.code AS wage_type_code,wt.method,wt.percentage_base
           FROM wage_types wt CROSS JOIN products pr
          WHERE pr.id=$4 AND wt.method=$5 AND wt.is_active=TRUE
          ORDER BY CASE WHEN wt.percentage_base='ORDER_VALUE' THEN 0 ELSE 1 END,wt.created_at,wt.id LIMIT 1`,
        [Number(stagePrice.stage_rate),stagePrice.stage_rate_unit_id??null,productionTypeId??null,productId,stagePrice.stage_rate_method]
      ):await client.query(
        `SELECT r.id,r.rate,r.wage_type_id,r.unit_id,r.production_type_id,wt.code AS wage_type_code,
                wt.method,wt.percentage_base
           FROM rates r JOIN wage_types wt ON wt.id=r.wage_type_id
          WHERE r.is_active=TRUE AND r.stage_id=$2 AND (r.rate_group_id=$3 OR r.rate_group_id IS NULL)
            AND (r.product_id=$1 OR r.product_id IS NULL)
            AND ($5::uuid IS NULL OR r.production_type_id=$5 OR r.production_type_id IS NULL)
            AND $4::date <@ r.effective_range
          ORDER BY CASE WHEN $5::uuid IS NOT NULL AND r.production_type_id=$5 THEN 0 WHEN r.production_type_id IS NULL THEN 1 ELSE 2 END,
            CASE WHEN r.product_id=$1 AND r.stage_id=$2 AND r.rate_group_id=$3 THEN 1
                 WHEN r.product_id IS NULL AND r.stage_id=$2 AND r.rate_group_id=$3 THEN 2
                 WHEN r.product_id=$1 AND r.stage_id=$2 THEN 3
                 WHEN r.product_id IS NULL AND r.stage_id=$2 THEN 4 ELSE 99 END,
            r.created_at DESC LIMIT 1`,
        [productId,stageId,shift.rows[0].rate_group_id,workDate,productionTypeId??null]
      );
      if(!rateResult.rowCount)throw new AppError("RATE_NOT_FOUND","لا يوجد سعر مطابق للمنتج والمرحلة والوردية والتاريخ",422);
      const rate=rateResult.rows[0];
      const method=String(rate.method);
      const rateContextChanged=productId!==current.product_id||stageId!==current.stage_id||shiftId!==current.shift_id||
        workDate!==originalWorkDate||productionTypeId!==current.production_type_id||orderStageId!==current.order_stage_id;
      const canUseOverride=!stagePrice&&data.rateOverride!=null;
      const submittedRate=Number(data.rateOverride);
      const preservesExistingRate=canUseOverride&&!rateContextChanged&&submittedRate===Number(current.rate_snapshot);
      const hasOverridePermission=await hasPermission(client,request.user!.userId,"production.rate_override");
      if(canUseOverride&&submittedRate!==Number(rate.rate)&&!preservesExistingRate&&!hasOverridePermission)
        throw new AppError("FORBIDDEN","ليس لديك صلاحية تعديل سعر الإنتاج",403);
      const effectiveRate=stagePrice?Number(rate.rate):(canUseOverride&&(hasOverridePermission||preservesExistingRate)?submittedRate:Number(rate.rate));
      let earning=Number(current.earning_amount);
      if(method==="PER_PIECE")earning=quantity*effectiveRate;
      else if(method==="PER_1000")earning=quantity/1000*effectiveRate;
      else if(method==="PER_DAY")earning=effectiveRate;
      else if(method==="PER_HOUR"){
        if(!hoursWorked||hoursWorked<=0)throw new AppError("HOURS_WORKED_REQUIRED","أدخل عدد ساعات صحيحًا لهذا النوع من الأجر",422);
        earning=hoursWorked*effectiveRate;
      }else if(method==="PERCENTAGE"){
        if(baseAmount===null||baseAmount===undefined)throw new AppError("BASE_AMOUNT_REQUIRED","أدخل قيمة الأساس لحساب أجر النسبة",422);
        earning=baseAmount*Number(rate.rate)/100;
      }else throw new AppError("WAGE_METHOD_UNSUPPORTED","طريقة حساب الأجر غير مدعومة",422);
      if(!Number.isFinite(earning)||earning<0)throw new AppError("EARNING_CALCULATION_ERROR","تعذر حساب مستحق الإنتاج بشكل صحيح",422);
      if(earning+bonusAmount<deductionAmount)throw new AppError("DEDUCTION_EXCEEDS_EARNING","الخصم لا يمكن أن يجعل إجمالي مستحق الإنتاج بالسالب",422);
      const unitId=rate.unit_id??product.rows[0].unit_id;
      await client.query(
        `UPDATE production_entries SET employee_id=$1,order_stage_id=$2,production_type_id=$3,product_id=$4,stage_id=$5,shift_id=$6,
          work_date=$7,quantity=$8,unit_id=$9,hours_worked=$10,warehouse_id=$11,location_id=$12,shift_leader_employee_id=$13,
          rate_id=$14,rate_snapshot=$15,wage_type_id=$16,wage_type_code_snapshot=$17,wage_type_method_snapshot=$18,
          percentage_base_snapshot=$19,base_amount=$20,earning_amount=$21,bonus_amount=$22,deduction_amount=$23,updated_at=now()
          WHERE id=$24`,
        [employeeId,orderStageId??null,productionTypeId??null,productId,stageId,shiftId,workDate,quantity,unitId,hoursWorked,warehouseId,locationId,
         data.shiftLeaderEmployeeId===undefined?current.shift_leader_employee_id:data.shiftLeaderEmployeeId,
         rate.id??null,effectiveRate,rate.wage_type_id,rate.wage_type_code,method,rate.percentage_base??null,baseAmount,earning,bonusAmount,deductionAmount,id]
      );
      const keptRuleId=(await client.query("SELECT bonus_rule_id FROM employee_earnings_adjustments WHERE production_entry_id=$1 AND ledger_id IS NULL AND adjustment_type='BONUS' AND bonus_rule_id IS NOT NULL LIMIT 1",[id])).rows[0]?.bonus_rule_id??null;
      // On an approved correction the posted (ledger-linked) adjustment rows stay untouched;
      // the net earnings delta is posted as a single ledger adjustment below instead.
      if(!isApprovedCorrection)await client.query("DELETE FROM employee_earnings_adjustments WHERE production_entry_id=$1 AND ledger_id IS NULL",[id]);
      // An automatic bonus is kept as an ordinary adjustment on edit (not silently recalculated); its rule link is preserved while the bonus is unchanged.
      if(!isApprovedCorrection&&bonusAmount>0)await client.query(
        `INSERT INTO employee_earnings_adjustments(employee_id,shift_id,production_entry_id,adjustment_type,amount,reason,adjustment_date,created_by,bonus_rule_id,auto_generated)
         VALUES($1,$2,$3,'BONUS',$4,$5,$6,$7,$8::uuid,$8::uuid IS NOT NULL)`,
        [employeeId,shiftId,id,bonusAmount,finalBonusReason!,workDate,request.user!.userId,data.bonusAmount===undefined?keptRuleId:null]
      );
      if(!isApprovedCorrection&&deductionAmount>0)await client.query(
        `INSERT INTO employee_earnings_adjustments(employee_id,shift_id,production_entry_id,adjustment_type,amount,reason,adjustment_date,created_by)
         VALUES($1,$2,$3,'DEDUCTION',$4,$5,$6,$7)`,
        [employeeId,shiftId,id,deductionAmount,finalDeductionReason!,workDate,request.user!.userId]
      );
      const updated=await getEntry(client,id);
      if(isApprovedCorrection){
        const oldNet=Number(current.earning_amount??0)+Number(current.bonus_amount??0)-Number(current.deduction_amount??0);
        const newNet=Number(updated.earning_amount??0)+Number(updated.bonus_amount??0)-Number(updated.deduction_amount??0);
        const netDelta=Math.round((newNet-oldNet+Number.EPSILON)*100)/100;
        await client.query(
          "INSERT INTO production_entry_corrections(production_entry_id,before_data,after_data,earning_delta,reason,created_by) VALUES($1,$2::jsonb,$3::jsonb,$4,$5,$6)",
          [id,JSON.stringify(current),JSON.stringify(updated),netDelta,correctionReason,request.user!.userId]
        );
        if(Math.abs(netDelta)>=0.005){
          const credit=netDelta>0?netDelta:0;
          const debit=netDelta<0?Math.abs(netDelta):0;
          await client.query(
            "INSERT INTO employee_earnings_ledger(employee_id,entry_type,credit_amount,debit_amount,created_by,notes) VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)",
            [current.employee_id,credit,debit,request.user!.userId,(netDelta<0?"خصم فرق تعديل إنتاج معتمد ":"تسوية فرق تعديل إنتاج معتمد ")+(current.code??id)+" — "+correctionReason]
          );
        }
      }
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:isApprovedCorrection?"correct_approved_production":"edit",module:"production",entityType:"production_entry",entityId:id,beforeData:current,afterData:updated,metadata:{editedFields:Object.keys(data),...(isApprovedCorrection?{correctionReason}:{})},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return updated;
    });
    return {data:row};
  });

  app.post("/api/production/:id/approve", {
    preHandler: [authenticateRequest, requirePermission("production.approve")]
  }, async (request) => {
    const id = (request.params as { id: string }).id;

    const row = await withTransaction((client) => approveProductionEntry(client, {
      entryId: id,
      actorUserId: request.user!.userId,
      actorEmployeeId: request.user!.employeeId ?? null,
      ipAddress: request.ip,
      userAgent: request.headers["user-agent"] ?? null
    }));

    // The worker hears about the approval that just credited him.
    await notifyProductionApproved(row as { id: string; employee_id: string; quantity: number | string });
    return { data: row };
  });

  app.post("/api/production/:id/reverse",{
    preHandler:[authenticateRequest,requirePermission("production.cancel")]
  },async(request)=>{
    const id=(request.params as {id:string}).id;
    const parsed=z.object({password:z.string().min(1).max(200),reason:z.string().trim().min(3).max(500)}).safeParse(request.body);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","أدخل كلمة المرور وسبب التراجع (٣ أحرف على الأقل)",422);
    const result=await withTransaction(async client=>{
      const actor=await client.query("SELECT password_hash FROM users WHERE id=$1 AND is_active=TRUE",[request.user!.userId]);
      if(!actor.rowCount||!verifyPassword(parsed.data.password,actor.rows[0].password_hash))throw new AppError("INVALID_PASSWORD","كلمة المرور غير صحيحة؛ لم يتم التراجع",401);
      const current=await getEntry(client,id,true);
      if(!current)throw new AppError("PRODUCTION_NOT_FOUND","سجل الإنتاج غير موجود",404);
      if(current.status!=="APPROVED")throw new AppError("REVERSAL_REQUIRES_APPROVED","التراجع العكسي متاح لسجل إنتاج معتمد فقط؛ السجلات المعلقة يمكن إلغاؤها مباشرة",409);
      await assertAccountingPeriodOpen(client,current.work_date instanceof Date?current.work_date.toISOString().slice(0,10):String(current.work_date).slice(0,10));
      // Payment allocations are historical evidence, not a reason to block a controlled
      // reversal. Keep worker payments, settlements and their allocation rows immutable;
      // offset the production earning with a separate ledger entry below.
      const scrapRows=await client.query(
        `SELECT s.id,s.quantity,s.scrap_type,sm.id AS scrap_movement_id,sm.product_id AS scrap_product_id,
                sm.warehouse_id AS scrap_warehouse_id,sm.location_id AS scrap_location_id,
                sm.movement_type AS scrap_movement_type,il.id AS scrap_lot_id,
                il.original_quantity AS scrap_lot_original,il.remaining_quantity AS scrap_lot_remaining,
                src.id AS source_movement_id,src.quantity AS source_movement_quantity,
                src.unit_cost AS source_unit_cost,src.total_cost AS source_total_cost
           FROM production_scrap_records s
           LEFT JOIN stock_movements sm ON sm.reference_type='PRODUCTION_SCRAP' AND sm.reference_id=s.id
           LEFT JOIN inventory_lots il ON il.source_type='PRODUCTION_SCRAP' AND il.source_id=sm.id
           LEFT JOIN stock_movements src ON src.reference_type='TRANSFER' AND src.reference_id=sm.id
          WHERE s.production_entry_id=$1
          ORDER BY s.created_at,s.id
          FOR UPDATE OF s`,
        [id]
      );
      const lot=await client.query("SELECT * FROM inventory_lots WHERE source_type='PRODUCTION' AND source_id=$1 FOR UPDATE",[id]);
      if(!lot.rowCount)throw new AppError("PRODUCTION_LOT_MISSING","تعذر العثور على دفعة المخزون الناتجة عن هذا الإنتاج؛ لم يتم التراجع",409);
      const sourceLot=lot.rows[0];
      const goodQuantity=Number(sourceLot.original_quantity);
      const postApprovalScrapQuantity=scrapRows.rows.filter(row=>row.scrap_movement_type==="TRANSFER_IN").reduce((sum,row)=>sum+Number(row.quantity),0);
      const stageContribution=Math.max(0,goodQuantity-postApprovalScrapQuantity);
      // Reverse every scrap transfer in the same transaction. Scrap stock must still
      // be present; if it was consumed, stop without changing any financial or stock row.
      for(const scrap of scrapRows.rows){
        if(!scrap.scrap_movement_id||!scrap.scrap_lot_id)
          throw new AppError("PRODUCTION_SCRAP_MOVEMENT_MISSING","تعذر العثور على حركة أو دفعة مخزون الهالك؛ لم يتم التراجع",409);
        const lockedScrapLot=await client.query("SELECT original_quantity,remaining_quantity FROM inventory_lots WHERE id=$1 FOR UPDATE",[scrap.scrap_lot_id]);
        if(!lockedScrapLot.rowCount)throw new AppError("PRODUCTION_SCRAP_LOT_MISSING","دفعة مخزون الهالك غير موجودة؛ لم يتم التراجع",409);
        const scrapQty=Number(scrap.quantity);
        if(Math.abs(Number(lockedScrapLot.rows[0].remaining_quantity)-Number(lockedScrapLot.rows[0].original_quantity))>0.0005)
          throw new AppError("PRODUCTION_SCRAP_ALREADY_USED","لا يمكن التراجع لأن كمية من الهالك تم صرفها أو استهلاكها من مخزن الهالك. أعد الكمية أولًا.",409);
        const scrapBalance=await client.query(
          "SELECT quantity,inventory_value FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3 FOR UPDATE",
          [scrap.scrap_product_id,scrap.scrap_warehouse_id,scrap.scrap_location_id]
        );
        if(!scrapBalance.rowCount||Number(scrapBalance.rows[0].quantity)+0.0005<scrapQty)
          throw new AppError("PRODUCTION_SCRAP_BALANCE_CHANGED","رصيد مخزن الهالك لا يسمح بعكس الكمية كاملة",409);

        // For approved production, scrap creation transferred source-product stock
        // into the dedicated scrap product. Restore the exact source lots and value.
        if(scrap.source_movement_id){
          const sourceLots=await client.query(
            "SELECT lot_id,quantity,unit_cost,total_cost FROM stock_movement_lots WHERE movement_id=$1 ORDER BY lot_id FOR UPDATE",
            [scrap.source_movement_id]
          );
          const restoredQty=sourceLots.rows.reduce((sum,row)=>sum+Number(row.quantity),0);
          const restoredValue=sourceLots.rows.reduce((sum,row)=>sum+Number(row.total_cost),0);
          if(Math.abs(restoredQty-scrapQty)>0.0005)
            throw new AppError("PRODUCTION_SCRAP_SOURCE_LOTS_MISSING","دفعات تكلفة مصدر الهالك غير مكتملة؛ لم يتم التراجع",409);
          const sourceBalance=await client.query(
            "SELECT quantity,inventory_value FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3 FOR UPDATE",
            [current.product_id,current.warehouse_id,current.location_id]
          );
          if(!sourceBalance.rowCount)
            throw new AppError("PRODUCTION_SCRAP_SOURCE_BALANCE_MISSING","رصيد مخزن الإنتاج الأصلي غير موجود؛ لم يتم التراجع",409);
          const nextSourceQty=Number(sourceBalance.rows[0].quantity)+restoredQty;
          const nextSourceValue=Number(sourceBalance.rows[0].inventory_value)+restoredValue;
          await client.query(
            "UPDATE stock_balances SET quantity=$1,inventory_value=$2,avg_unit_cost=CASE WHEN $1::numeric>0 THEN $2/$1::numeric ELSE 0 END,updated_at=now() WHERE product_id=$3 AND warehouse_id=$4 AND location_id=$5",
            [nextSourceQty,nextSourceValue,current.product_id,current.warehouse_id,current.location_id]
          );
          for(const source of sourceLots.rows){
            await client.query("UPDATE inventory_lots SET remaining_quantity=remaining_quantity+$1,updated_at=now() WHERE id=$2",[source.quantity,source.lot_id]);
          }
          const sourceReverse=await client.query(
            `INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,order_id,order_stage_id,notes,created_by,reference_type,reference_id)
             VALUES('TRANSFER_IN',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PRODUCTION_SCRAP_SOURCE_REVERSAL',$12) RETURNING id`,
            [current.product_id,current.warehouse_id,current.location_id,restoredQty,current.unit_id,
             restoredQty>0?restoredValue/restoredQty:0,restoredValue,current.order_id??null,current.order_stage_id??null,
             "عكس تحويل الهالك لإنتاج "+current.code+" — "+parsed.data.reason,request.user!.userId,scrap.id]
          );
          for(const source of sourceLots.rows){
            await client.query(
              "INSERT INTO stock_movement_lots(movement_id,lot_id,quantity,unit_cost,total_cost) VALUES($1,$2,$3,$4,$5)",
              [sourceReverse.rows[0].id,source.lot_id,source.quantity,source.unit_cost,source.total_cost]
            );
          }
        }

        const nextScrapQty=Number(scrapBalance.rows[0].quantity)-scrapQty;
        const nextScrapValue=Math.max(0,Number(scrapBalance.rows[0].inventory_value));
        await client.query(
          "UPDATE stock_balances SET quantity=$1,inventory_value=$2,avg_unit_cost=CASE WHEN $1::numeric>0 THEN $2/$1::numeric ELSE 0 END,updated_at=now() WHERE product_id=$3 AND warehouse_id=$4 AND location_id=$5",
          [nextScrapQty,nextScrapValue,scrap.scrap_product_id,scrap.scrap_warehouse_id,scrap.scrap_location_id]
        );
        const scrapReverse=await client.query(
          `INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,order_id,order_stage_id,notes,created_by,reference_type,reference_id)
           VALUES('OUT',$1,$2,$3,$4,$5,0,0,$6,$7,$8,$9,'PRODUCTION_SCRAP_REVERSAL',$10) RETURNING id`,
          [scrap.scrap_product_id,scrap.scrap_warehouse_id,scrap.scrap_location_id,scrapQty,
           (await client.query("SELECT unit_id FROM products WHERE id=$1",[scrap.scrap_product_id])).rows[0]?.unit_id,
           current.order_id??null,current.order_stage_id??null,"عكس هالك إنتاج "+current.code+" — "+parsed.data.reason,
           request.user!.userId,scrap.id]
        );
        await client.query(
          "INSERT INTO stock_movement_lots(movement_id,lot_id,quantity,unit_cost,total_cost) VALUES($1,$2,$3,0,0)",
          [scrapReverse.rows[0].id,scrap.scrap_lot_id,scrapQty]
        );
        await client.query("UPDATE inventory_lots SET remaining_quantity=0,updated_at=now() WHERE id=$1",[scrap.scrap_lot_id]);
      }

      const restoredProductionLot=await client.query("SELECT remaining_quantity FROM inventory_lots WHERE id=$1 FOR UPDATE",[sourceLot.id]);
      if(Math.abs(Number(restoredProductionLot.rows[0]?.remaining_quantity??0)-goodQuantity)>0.0005)
        throw new AppError("PRODUCTION_STOCK_ALREADY_USED","لا يمكن التراجع لأن جزءًا من الإنتاج الصالح تم صرفه أو استهلاكه من المخزن بعد احتساب الهالك. عالج الحركات التابعة أولًا.",409);
      const balance=await client.query("SELECT quantity,inventory_value,avg_unit_cost FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3 FOR UPDATE",[current.product_id,current.warehouse_id,current.location_id]);
      if(!balance.rowCount||Number(balance.rows[0].quantity)+0.0005<goodQuantity)throw new AppError("PRODUCTION_STOCK_BALANCE_CHANGED","رصيد المخزون الحالي لا يسمح بعكس كمية الإنتاج الصالحة كاملة",409);
      const nextQty=Number(balance.rows[0].quantity)-goodQuantity;
      const removedValue=Number(sourceLot.unit_cost)*goodQuantity;
      const nextValue=Math.max(0,Number(balance.rows[0].inventory_value)-removedValue);
      const nextAvg=nextQty>0?nextValue/nextQty:0;
      await client.query("UPDATE stock_balances SET quantity=$1,inventory_value=$2,avg_unit_cost=$3,updated_at=now() WHERE product_id=$4 AND warehouse_id=$5 AND location_id=$6",[nextQty,nextValue,nextAvg,current.product_id,current.warehouse_id,current.location_id]);
      const movement=await client.query(
        `INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,order_id,order_stage_id,notes,created_by,reference_type,reference_id)
         VALUES('OUT',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PRODUCTION_REVERSAL',$12) RETURNING id`,
        [current.product_id,current.warehouse_id,current.location_id,goodQuantity,current.unit_id,sourceLot.unit_cost,removedValue,current.order_id??null,current.order_stage_id??null,"عكس الإنتاج الصالح "+current.code+" — "+parsed.data.reason,request.user!.userId,id]
      );
      await client.query("INSERT INTO stock_movement_lots(movement_id,lot_id,quantity,unit_cost,total_cost) VALUES($1,$2,$3,$4,$5)",[movement.rows[0].id,sourceLot.id,goodQuantity,sourceLot.unit_cost,removedValue]);
      await client.query("UPDATE inventory_lots SET remaining_quantity=0,updated_at=now() WHERE id=$1",[sourceLot.id]);
      const originalEarning=await client.query("SELECT employee_id,credit_amount FROM employee_earnings_ledger WHERE production_entry_id=$1 AND entry_type='PRODUCTION_APPROVAL' FOR UPDATE",[id]);
      if(!originalEarning.rowCount)throw new AppError("PRODUCTION_EARNING_MISSING","لا يوجد قيد مستحقات أصلي يمكن عكسه بأمان",409);
      if(Number(originalEarning.rows[0].credit_amount)>0){
        await client.query(
          "INSERT INTO employee_earnings_ledger(employee_id,entry_type,credit_amount,debit_amount,notes,created_by) VALUES($1,'ADJUSTMENT',0,$2,$3,$4)",
          [current.employee_id,Number(originalEarning.rows[0].credit_amount),"عكس مستحق الإنتاج "+current.code+" — "+parsed.data.reason,request.user!.userId]
        );
      }
      const adjustments=await client.query("SELECT adjustment_type,amount,reason FROM employee_earnings_adjustments WHERE production_entry_id=$1",[id]);
      for(const a of adjustments.rows){
        const amount=Number(a.amount);
        const credit=a.adjustment_type==="DEDUCTION"?amount:0;
        const debit=a.adjustment_type==="BONUS"?amount:0;
        if(amount>0)await client.query(
          "INSERT INTO employee_earnings_ledger(employee_id,entry_type,credit_amount,debit_amount,notes,created_by) VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)",
          [current.employee_id,credit,debit,"عكس "+(a.adjustment_type==="BONUS"?"بونص":"خصم")+" إنتاج "+current.code+" — "+parsed.data.reason,request.user!.userId]
        );
      }
      if(current.order_stage_id){
        await client.query(
          `UPDATE order_stages SET completed_quantity=GREATEST(0,completed_quantity-$1),
             status=CASE
               WHEN planned_quantity IS NOT NULL AND GREATEST(0,completed_quantity-$1)>=planned_quantity THEN 'COMPLETED'
               WHEN GREATEST(0,completed_quantity-$1)=0 THEN 'PENDING'
               ELSE 'IN_PROGRESS'
             END,
             completed_at=CASE
               WHEN planned_quantity IS NOT NULL AND GREATEST(0,completed_quantity-$1)>=planned_quantity THEN completed_at
               WHEN GREATEST(0,completed_quantity-$1)=0 THEN NULL
               ELSE completed_at
             END
           WHERE id=$2`,
          [stageContribution,current.order_stage_id]
        );
        if(current.order_id){
          const stageState=await client.query(
            `SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='COMPLETED')::int AS completed
               FROM order_stages WHERE order_id=$1 AND status<>'CANCELLED'`,
            [current.order_id]
          );
          const nextOrderStatus=Number(stageState.rows[0]?.total||0)>0&&Number(stageState.rows[0]?.total)===Number(stageState.rows[0]?.completed)?"COMPLETED":"IN_PROGRESS";
          await client.query("UPDATE production_orders SET status=$1,updated_at=now() WHERE id=$2 AND status NOT IN ('CANCELLED','DRAFT')",[nextOrderStatus,current.order_id]);
        }
      }
      const updated=await client.query("UPDATE production_entries SET status='CANCELLED',cancelled_by=$1,cancelled_at=now(),updated_at=now() WHERE id=$2 RETURNING id,code,status,employee_id,quantity,work_date",[request.user!.userId,id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"reverse",module:"production",entityType:"production_entry",entityId:id,beforeData:current,afterData:updated.rows[0],metadata:{reason:parsed.data.reason,stockMovementId:movement.rows[0].id,inventoryLotId:sourceLot.id},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return updated.rows[0];
    });
    return {data:result};
  });

  app.post("/api/production/:id/cancel", {
    preHandler: [authenticateRequest, requirePermission("production.cancel")]
  }, async (request) => {
    const id = (request.params as { id: string }).id;

    const row = await withTransaction(async (client) => {
      const current = await getEntry(client, id, true);
      if (!current) throw new AppError("PRODUCTION_NOT_FOUND", "سجل الإنتاج غير موجود", 404);
      if (current.status !== "PENDING") {
        throw new AppError("INVALID_STATUS", "لا يمكن إلغاء الإنتاج بعد المراجعة", 409);
      }

      const updated = await client.query(
        `UPDATE production_entries
            SET status='CANCELLED',cancelled_by=$1,cancelled_at=now(),updated_at=now()
          WHERE id=$2
          RETURNING *`,
        [request.user!.userId, id]
      );

      await writeAudit(client, {
        actorUserId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId,
        action: "cancel",
        module: "production",
        entityType: "production_entry",
        entityId: id,
        beforeData: current,
        afterData: updated.rows[0],
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"] ?? null
      });

      return updated.rows[0];
    });

    return { data: row };
  });

  app.post("/api/production/:id/reject", {
    preHandler: [authenticateRequest, requirePermission("production.reject")]
  }, async (request) => {
    const id = (request.params as { id: string }).id;
    const parsed = rejectSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "سبب الرفض مطلوب", 422);

    const row = await withTransaction(async (client) => {
      const current = await getEntry(client, id, true);
      if (!current) throw new AppError("PRODUCTION_NOT_FOUND", "سجل الإنتاج غير موجود", 404);
      if (current.status !== "PENDING") throw new AppError("INVALID_STATUS", "لا يمكن رفض هذا السجل في حالته الحالية", 409);
      if (current.submitted_by === request.user!.userId) throw new AppError("SELF_REVIEW", "لا يمكنك مراجعة سجل قمت بتسجيله بنفسك", 409);

      const updated = await client.query(
        `UPDATE production_entries
            SET status='REJECTED',rejection_reason=$1,updated_at=now()
          WHERE id=$2
          RETURNING *`,
        [parsed.data.reason, id]
      );

      await writeAudit(client, {
        actorUserId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId,
        action: "reject",
        module: "production",
        entityType: "production_entry",
        entityId: id,
        beforeData: current,
        afterData: updated.rows[0],
        metadata: { reason: parsed.data.reason },
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"] ?? null
      });

      return updated.rows[0];
    });

    await notifyProductionRejected(row as { id: string; employee_id: string; rejection_reason?: string | null });
    return { data: row };
  });  app.get("/api/production/adjustments",{preHandler:[authenticateRequest,requirePermission("production.adjustments.view")]},async(request)=>{
    const q=z.object({employeeId:z.string().uuid().optional(),productionEntryId:z.string().uuid().optional(),from:z.string().date().optional(),to:z.string().date().optional()}).safeParse(request.query);
    if(!q.success)throw new AppError("VALIDATION_ERROR","فلاتر البونص والخصم غير صحيحة",422);
    const params:unknown[]=[];const where:string[]=["(a.production_entry_id IS NULL OR p.status <> 'CANCELLED')"];
    if(q.data.employeeId){params.push(q.data.employeeId);where.push("a.employee_id=$"+params.length);}
    if(q.data.productionEntryId){params.push(q.data.productionEntryId);where.push("a.production_entry_id=$"+params.length);}
    if(q.data.from){params.push(q.data.from);where.push("a.adjustment_date>=$"+params.length);}
    if(q.data.to){params.push(q.data.to);where.push("a.adjustment_date<=$"+params.length);}
    const r=await pool.query(`
      SELECT a.id,a.code,a.adjustment_date,a.adjustment_type,a.amount,a.reason,a.auto_generated,
             e.code AS employee_code,e.full_name AS employee_name,
             s.code AS shift_code,s.name AS shift_name,
             p.code AS production_code
        FROM employee_earnings_adjustments a
        JOIN employees e ON e.id=a.employee_id
        LEFT JOIN shifts s ON s.id=a.shift_id
        LEFT JOIN production_entries p ON p.id=a.production_entry_id
       ${where.length?"WHERE "+where.join(" AND "):""}
       ORDER BY a.adjustment_date DESC,a.created_at DESC LIMIT 300`,params);
    return {data:r.rows};
  });

  app.post("/api/production/adjustments",{preHandler:[authenticateRequest,requirePermission("production.adjustments.create")]},async(request,reply)=>{
    const p=adjustmentSchema.safeParse(request.body);
    if(!p.success)throw new AppError("VALIDATION_ERROR","بيانات البونص أو الخصم غير صحيحة",422);
    const row=await withTransaction(async client=>{
      await assertAccountingPeriodOpen(client,p.data.adjustmentDate??new Date().toISOString().slice(0,10));
      const employee=await client.query("SELECT id FROM employees WHERE id=$1 AND is_active=TRUE",[p.data.employeeId]);
      if(!employee.rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","الموظف غير موجود أو غير نشط",422);
      // A general earnings adjustment may optionally reference a shift without requiring
      // the employee to have an active shift_employees assignment; the shift is descriptive metadata.
      if(p.data.productionEntryId){
        const production=await client.query("SELECT employee_id FROM production_entries WHERE id=$1",[p.data.productionEntryId]);
        if(!production.rowCount)throw new AppError("PRODUCTION_NOT_FOUND","سجل الإنتاج غير موجود",422);
        if(production.rows[0].employee_id!==p.data.employeeId)throw new AppError("EMPLOYEE_PRODUCTION_MISMATCH","الإنتاج لا يخص الموظف المحدد",409);
      }
      const credit=p.data.adjustmentType==="BONUS"?p.data.amount:0;
      const debit=p.data.adjustmentType==="DEDUCTION"?p.data.amount:0;
      const ledger=await client.query(
        "INSERT INTO employee_earnings_ledger(employee_id,entry_type,credit_amount,debit_amount,notes,created_by) VALUES($1,'ADJUSTMENT',$2,$3,$4,$5) RETURNING id",
        [p.data.employeeId,credit,debit,p.data.reason,request.user!.userId]
      );
      const adjustment=await client.query(
        `INSERT INTO employee_earnings_adjustments(
          employee_id,shift_id,production_entry_id,adjustment_type,amount,reason,adjustment_date,ledger_id,created_by
        ) VALUES($1,$2,$3,$4,$5,$6,COALESCE($7,CURRENT_DATE),$8,$9) RETURNING *`,
        [p.data.employeeId,p.data.shiftId??null,p.data.productionEntryId??null,p.data.adjustmentType,p.data.amount,p.data.reason,p.data.adjustmentDate??null,ledger.rows[0].id,request.user!.userId]
      );
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"create",module:"production",entityType:"employee_adjustment",entityId:adjustment.rows[0].id,afterData:adjustment.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return adjustment.rows[0];
    });
    return reply.code(201).send({data:row});
  });


 
  app.get("/api/production/earnings/settlement-eligible", { preHandler: [authenticateRequest, requireAnyPermission(["worker_payments.pay","all"],["finance.profitability.view","all"])] }, async () => {
    const result = await pool.query(`
      SELECT e.id,e.code,e.full_name,
        COALESCE((SELECT SUM(COALESCE(p.total_earning_amount,p.earning_amount)) FROM production_entries p WHERE p.employee_id=e.id AND p.status='APPROVED'),0)
        + COALESCE((SELECT SUM(CASE WHEN a.adjustment_type='BONUS' THEN a.amount ELSE -a.amount END)
                     FROM employee_earnings_adjustments a LEFT JOIN production_entries p ON p.id=a.production_entry_id
                    WHERE a.employee_id=e.id AND (a.production_entry_id IS NULL OR p.status='APPROVED')),0)
        - COALESCE((SELECT SUM(s.gross_amount-CASE WHEN s.worker_payment_id IS NOT NULL THEN COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=s.worker_payment_id),0) ELSE 0 END) FROM employee_earnings_settlements s WHERE s.employee_id=e.id),0)
        - COALESCE((SELECT SUM(wp.gross_amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)) FROM worker_payments wp
                     LEFT JOIN employee_earnings_settlements s ON s.worker_payment_id=wp.id
                    WHERE wp.employee_id=e.id AND s.id IS NULL),0) AS available_earnings,
        COALESCE((SELECT SUM(l.credit_amount-l.debit_amount) FROM employee_earnings_ledger l WHERE l.employee_id=e.id),0) AS account_balance,
        COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(ar.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='ADVANCE_REPAYMENT' AND rl.source_id=ar.id),0)) FROM advance_repayments ar WHERE ar.advance_id=a.id),0))
                    FROM advance_requests a WHERE a.employee_id=e.id AND a.status='PAID' AND a.repayment_status='OPEN'),0) AS outstanding_advances
      FROM employees e WHERE e.is_active=TRUE
      ORDER BY e.full_name
    `);
    return {data:result.rows};
  });

  app.get("/api/production/earnings/order-summary", { preHandler: [authenticateRequest, requireAnyPermission(["worker_payments.pay","all"],["finance.profitability.view","all"])] }, async request => {
    const q=z.object({orderId:z.string().uuid().optional(),employeeId:z.string().uuid().optional()}).safeParse(request.query);
    if(!q.success)throw new AppError("VALIDATION_ERROR","فلاتر حساب الطلبيات غير صحيحة",422);
    const values:unknown[]=[];const filters:string[]=[];
    if(q.data.orderId){values.push(q.data.orderId);filters.push("production_due.order_id=$"+values.length);}
    if(q.data.employeeId){values.push(q.data.employeeId);filters.push("production_due.employee_id=$"+values.length);}
    const result=await pool.query(`
      WITH production_due AS (
        SELECT e.id AS employee_id,e.code AS employee_code,e.full_name AS employee_name,
               o.id AS order_id,o.code AS order_code,o.order_name,
               p.id AS production_entry_id,p.code AS production_code,p.work_date,
               COALESCE(p.total_earning_amount,p.earning_amount,0) AS earned,
               COALESCE(a.paid_amount,0) AS allocated_paid
          FROM production_entries p
          JOIN employees e ON e.id=p.employee_id
          JOIN order_stages os ON os.id=p.order_stage_id
          JOIN production_orders o ON o.id=os.order_id
          LEFT JOIN LATERAL (SELECT ${productionPaidSql("p.id")} AS paid_amount) a ON TRUE
         WHERE p.status='APPROVED'
      ),
      unallocated_order_payments AS (
        SELECT wp.employee_id,ae.order_id,
               SUM(GREATEST(wp.gross_amount
                 -COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)
                 -(${paymentAllocatedSql("wp.id")}),0)) AS amount
          FROM worker_payments wp
          JOIN (SELECT DISTINCT idempotency_key,order_id FROM accounting_expenses
            WHERE source_worker_payment_id IS NULL) ae ON ae.idempotency_key=wp.idempotency_key
         WHERE NOT EXISTS(SELECT 1 FROM worker_payment_settlement_differences d
                           WHERE d.worker_payment_id=wp.id)
         GROUP BY wp.employee_id,ae.order_id
      )
      SELECT production_due.employee_id,employee_code,employee_name,production_due.order_id,
             order_code,order_name,
             COUNT(*)::int AS production_records,
             SUM(earned)::numeric(14,2) AS total_earned,
             (SUM(allocated_paid)+COALESCE(MAX(uop.amount),0))::numeric(14,2) AS paid_amount,
             ROUND(SUM(earned)-SUM(allocated_paid)-COALESCE(MAX(uop.amount),0),2) AS remaining_amount,
             CASE WHEN SUM(earned)-SUM(allocated_paid)-COALESCE(MAX(uop.amount),0)<=0.009 THEN 'PAID'
                  WHEN SUM(allocated_paid)+COALESCE(MAX(uop.amount),0)>0.009 THEN 'PARTIAL'
                  ELSE 'UNPAID' END AS payment_status
        FROM production_due
        LEFT JOIN unallocated_order_payments uop
          ON uop.employee_id=production_due.employee_id AND uop.order_id=production_due.order_id
       ${filters.length ? "WHERE "+filters.join(" AND ") : ""}
       GROUP BY production_due.employee_id,employee_code,employee_name,production_due.order_id,order_code,order_name
       ORDER BY order_name,employee_name
    `,values);
    const unallocated=await pool.query(`
      SELECT e.id AS employee_id,e.full_name AS employee_name,
             COALESCE((SELECT SUM(s.gross_amount-CASE WHEN s.worker_payment_id IS NOT NULL THEN COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=s.worker_payment_id),0) ELSE 0 END) FROM employee_earnings_settlements s
                        WHERE s.employee_id=e.id AND NOT EXISTS(
                          SELECT 1 FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=s.id
                        )),0)
             + COALESCE((SELECT SUM(wp.gross_amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)) FROM worker_payments wp
                          WHERE wp.employee_id=e.id
                            AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements s WHERE s.worker_payment_id=wp.id)
                            AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_guard JOIN employee_earnings_settlement_allocations esa_guard ON esa_guard.settlement_id=es_guard.id WHERE es_guard.worker_payment_id=wp.id)
          AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations wpa WHERE wpa.worker_payment_id=wp.id)
                            AND (
                              NOT EXISTS(SELECT 1 FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id)
                              OR COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id),0)<wp.gross_amount-0.009
                              OR EXISTS(SELECT 1 FROM worker_payment_allocations wpa
                                LEFT JOIN production_entries p ON p.id=wpa.production_entry_id
                                LEFT JOIN order_stages os ON os.id=p.order_stage_id
                                JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
                                WHERE wpa.worker_payment_id=wp.id AND ae.order_id IS NOT NULL
                                  AND (p.id IS NULL OR os.order_id IS DISTINCT FROM ae.order_id
                                    OR (ae.order_stage_id IS NOT NULL AND p.order_stage_id IS DISTINCT FROM ae.order_stage_id)))
                            )
                          ),0) AS unallocated_historical_payments
        FROM employees e
       WHERE e.is_active=TRUE AND ($1::uuid IS NULL OR e.id=$1)
       ORDER BY e.full_name
    `,[q.data.employeeId??null]);
    return {data:result.rows,unallocatedHistoricalPayments:unallocated.rows};
  });

  app.get("/api/production/earnings/settlements", { preHandler: [authenticateRequest, requireAnyPermission(["worker_payments.pay","all"],["finance.profitability.view","all"])] }, async request => {
    const q=z.object({employeeId:z.string().uuid().optional()}).safeParse(request.query);
    if(!q.success)throw new AppError("VALIDATION_ERROR","فلتر الموظف غير صحيح",422);
    const values:unknown[]=[];let where="";
    if(q.data.employeeId){values.push(q.data.employeeId);where="WHERE s.employee_id=$1";}
    const result=await pool.query(`
      SELECT s.*,e.code AS employee_code,e.full_name AS employee_name,u.username AS created_by_username
        FROM employee_earnings_settlements s
        JOIN employees e ON e.id=s.employee_id
        LEFT JOIN users u ON u.id=s.created_by
        ${where}
       ORDER BY s.settlement_date DESC,s.created_at DESC LIMIT 300
    `,values);
    return {data:result.rows};
  });

  app.post("/api/production/earnings/settlements", { preHandler: [authenticateRequest, requirePermission("production.adjustments.create")] }, async (request,reply) => {
    const parsed=z.object({
      employeeId:z.string().uuid(),
      orderId:z.string().uuid().nullable().optional(),
      grossAmount:z.number().positive(),
      settlementDate:z.string().date().optional(),
      notes:z.string().trim().max(500).optional(),
      idempotencyKey:z.string().uuid().optional(),
      repayments:z.array(z.object({advanceId:z.string().uuid(),amount:z.number().positive()})).max(20).optional()
    }).safeParse(request.body);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","بيانات صرف مستحقات العامل غير صحيحة",422);
    if(!request.user!.employeeId)throw new AppError("CUSTODY_EMPLOYEE_REQUIRED","اربط حساب الصارف بملف موظف/عهدة قبل صرف المستحقات",409);
    const result=await withTransaction(async client=>{
      await assertAccountingPeriodOpen(client,parsed.data.settlementDate??new Date().toISOString().slice(0,10));
      const employee=await client.query("SELECT id,full_name FROM employees WHERE id=$1 AND is_active=TRUE FOR UPDATE",[parsed.data.employeeId]);
      if(!employee.rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","العامل غير موجود أو غير نشط",404);
      if(parsed.data.idempotencyKey){
        const prior=await client.query("SELECT * FROM employee_earnings_settlements WHERE idempotency_key=$1 FOR SHARE",[parsed.data.idempotencyKey]);
        if(prior.rowCount) return {settlement:prior.rows[0],employee:employee.rows[0],availableBefore:0,grossAmount:Number(prior.rows[0].gross_amount),cashPaid:Number(prior.rows[0].cash_paid_amount),advanceRepaymentAmount:Number(prior.rows[0].advance_repayment_amount),repayments:[],idempotentReplay:true};
      }
      if(parsed.data.orderId){
        const legacy=await client.query(`
          SELECT COALESCE((SELECT SUM(s.gross_amount-CASE WHEN s.worker_payment_id IS NOT NULL THEN COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=s.worker_payment_id),0) ELSE 0 END) FROM employee_earnings_settlements s
                            WHERE s.employee_id=$1 AND NOT EXISTS(
                              SELECT 1 FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=s.id
                            )),0)
               + COALESCE((SELECT SUM(wp.gross_amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)) FROM worker_payments wp
                            WHERE wp.employee_id=$1
                              AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements s WHERE s.worker_payment_id=wp.id)
                              AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wp.id)
                              AND (
                                NOT EXISTS(SELECT 1 FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id)
                                OR COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id),0)<wp.gross_amount-0.009
                                OR EXISTS(SELECT 1 FROM worker_payment_allocations wpa
                                  LEFT JOIN production_entries p ON p.id=wpa.production_entry_id
                                  LEFT JOIN order_stages os ON os.id=p.order_stage_id
                                  JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
                                  WHERE wpa.worker_payment_id=wp.id
                                    AND ae.order_id IS NOT NULL
                                    AND (p.id IS NULL OR os.order_id IS DISTINCT FROM ae.order_id
                                      OR (ae.order_stage_id IS NOT NULL AND p.order_stage_id IS DISTINCT FROM ae.order_stage_id)))
                              )),0) AS unallocated
        `,[parsed.data.employeeId]);
        if(Number(legacy.rows[0].unallocated)>0.009)throw new AppError("HISTORICAL_PAYMENTS_NEED_ALLOCATION",`يوجد ${Number(legacy.rows[0].unallocated).toFixed(2)} ج.م من دفعات قديمة غير موزعة على طلبيات؛ راجعها قبل تسوية طلبية محددة حتى لا يتكرر الصرف.`,409);
      }
      const earnings=await client.query(`
        SELECT CASE WHEN $2::uuid IS NULL THEN
          COALESCE((SELECT SUM(p.earning_amount) FROM production_entries p WHERE p.employee_id=$1 AND p.status='APPROVED'),0)
          + COALESCE((SELECT SUM(CASE WHEN a.adjustment_type='BONUS' THEN a.amount ELSE -a.amount END)
                       FROM employee_earnings_adjustments a LEFT JOIN production_entries p ON p.id=a.production_entry_id
                      WHERE a.employee_id=$1 AND (a.production_entry_id IS NULL OR p.status='APPROVED')),0)
          - COALESCE((SELECT SUM(s.gross_amount-CASE WHEN s.worker_payment_id IS NOT NULL THEN COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=s.worker_payment_id),0) ELSE 0 END) FROM employee_earnings_settlements s WHERE s.employee_id=$1),0)
          - COALESCE((SELECT SUM(wp.gross_amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)) FROM worker_payments wp
                       LEFT JOIN employee_earnings_settlements s ON s.worker_payment_id=wp.id
                      WHERE wp.employee_id=$1 AND s.id IS NULL),0)
        ELSE
          COALESCE((SELECT SUM(COALESCE(p.total_earning_amount,p.earning_amount)) FROM production_entries p
                     JOIN order_stages os ON os.id=p.order_stage_id
                    WHERE p.employee_id=$1 AND os.order_id=$2 AND p.status='APPROVED'),0)
          - COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a
                       JOIN production_entries p ON p.id=a.production_entry_id
                       JOIN order_stages os ON os.id=p.order_stage_id
                      WHERE p.employee_id=$1 AND os.order_id=$2),0)
          - COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a
                       JOIN production_entries p ON p.id=a.production_entry_id
                       JOIN order_stages os ON os.id=p.order_stage_id
                      WHERE p.employee_id=$1 AND os.order_id=$2
                        AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                          JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                         WHERE es.worker_payment_id=a.worker_payment_id)),0)
          - COALESCE((SELECT SUM(legacy.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=legacy.id),0)) FROM worker_payment_allocations legacy
                       JOIN production_entries p ON p.id=legacy.production_entry_id
                       JOIN order_stages os ON os.id=p.order_stage_id
                      WHERE p.employee_id=$1 AND os.order_id=$2
                        AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                          JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                         WHERE es.worker_payment_id=legacy.worker_payment_id)
                        AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations order_alloc
                         WHERE order_alloc.worker_payment_id=legacy.worker_payment_id)),0)
          - COALESCE((SELECT SUM(wp.gross_amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)) FROM worker_payments wp
                       JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
                      WHERE wp.employee_id=$1 AND ae.order_id=$2
                        AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                          JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                         WHERE es.worker_payment_id=wp.id)
                        AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations wpa WHERE wpa.worker_payment_id=wp.id)
                        AND NOT EXISTS(SELECT 1 FROM worker_payment_allocations legacy WHERE legacy.worker_payment_id=wp.id)),0)
        END AS available
      `,[parsed.data.employeeId,parsed.data.orderId??null]);
      const available=Math.round(Number(earnings.rows[0].available)*100)/100;
      if(parsed.data.grossAmount>available+0.009)throw new AppError("SETTLEMENT_EXCEEDS_EARNINGS",`المستحقات المتاحة للعامل ${available.toFixed(2)} جنيه فقط`,409);
      const date=parsed.data.settlementDate??new Date().toISOString().slice(0,10);
      const advances=await client.query(`
        SELECT a.*,
          GREATEST(a.amount-COALESCE((SELECT SUM(ar.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='ADVANCE_REPAYMENT' AND rl.source_id=ar.id),0)) FROM advance_repayments ar WHERE ar.advance_id=a.id),0),0) AS outstanding,
          (SELECT MAX(ar.payment_date) FROM advance_repayments ar WHERE ar.advance_id=a.id) AS last_repayment_date
        FROM advance_requests a
        WHERE a.employee_id=$1 AND a.status='PAID' AND a.repayment_status='OPEN'
          AND a.repayment_method='PRODUCTION_PERCENTAGE'
        ORDER BY a.paid_at,a.created_at,a.id FOR UPDATE
      `,[parsed.data.employeeId]);
      const repaymentPlan:Array<{advance:any;amount:number;type:string;notes:string}>=[];
      let remaining=parsed.data.grossAmount;
      for(const advance of advances.rows){
        if(remaining<=0)break;
        const startValue=advance.last_repayment_date??advance.paid_at;
        const startDate=startValue instanceof Date?startValue.toISOString().slice(0,10):String(startValue).slice(0,10);
        const elapsed=Math.floor((Date.parse(date+"T00:00:00Z")-Date.parse(startDate+"T00:00:00Z"))/86400000);
        const periodDays=Number(advance.production_period_days??15);
        if(elapsed<periodDays)continue;
        const duePeriods=Math.max(1,Math.floor(elapsed/periodDays));
        const production=await client.query(
          `SELECT GREATEST(0,
             COALESCE(SUM(COALESCE(p.total_earning_amount,p.earning_amount)),0)
             -COALESCE((SELECT SUM(s.gross_amount-CASE WHEN s.worker_payment_id IS NOT NULL THEN COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=s.worker_payment_id),0) ELSE 0 END) FROM employee_earnings_settlements s WHERE s.employee_id=$1 AND s.settlement_date>$2::date AND s.settlement_date<=$3::date),0)
           ) AS amount
             FROM production_entries p
            WHERE p.employee_id=$1 AND p.status='APPROVED' AND p.work_date>$2::date AND p.work_date<=$3::date`,
          [parsed.data.employeeId,startDate,date]
        );
        const legacyPaid=await client.query(
          `SELECT COALESCE(SUM(wp.gross_amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)),0) AS amount FROM worker_payments wp
             LEFT JOIN employee_earnings_settlements s ON s.worker_payment_id=wp.id
            WHERE wp.employee_id=$1 AND s.id IS NULL AND wp.created_at::date>$2::date AND wp.created_at::date<=$3::date`,
          [parsed.data.employeeId,startDate,date]
        );
        const periodEarning=Math.max(0,Number(production.rows[0].amount)-Number(legacyPaid.rows[0].amount));
        if(advance.production_minimum_earning!==null&&advance.production_minimum_earning!==undefined&&periodEarning<Number(advance.production_minimum_earning))continue;
        const scheduled=advance.production_installment_amount!==null
          ? Number(advance.production_installment_amount)*duePeriods
          : periodEarning*Number(advance.production_percentage??0)/100;
        const amount=Math.round(Math.min(Number(advance.outstanding),scheduled,remaining)*100)/100;
        if(amount<=0)continue;
        repaymentPlan.push({advance,amount,type:"PRODUCTION_PERCENTAGE",notes:`استقطاع دوري من مستحقات إنتاج ${employee.rows[0].full_name} لسداد السلفة ${advance.code}`});
        remaining=Math.round((remaining-amount)*100)/100;
      }
      for(const manual of parsed.data.repayments??[]){
        if(remaining<=0)throw new AppError("REPAYMENT_EXCEEDS_SETTLEMENT","مبلغ سداد السلف أكبر من المستحق المتاح",422);
        if(repaymentPlan.some(x=>x.advance.id===manual.advanceId))throw new AppError("DUPLICATE_ADVANCE_REPAYMENT","السلفة محددة أكثر من مرة",422);
        const advance=await client.query("SELECT a.*,GREATEST(a.amount-COALESCE((SELECT SUM(ar.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='ADVANCE_REPAYMENT' AND rl.source_id=ar.id),0)) FROM advance_repayments ar WHERE ar.advance_id=a.id),0),0) AS outstanding FROM advance_requests a WHERE a.id=$1 AND a.employee_id=$2 AND a.status='PAID' AND a.repayment_status='OPEN' FOR UPDATE",[manual.advanceId,parsed.data.employeeId]);
        if(!advance.rowCount)throw new AppError("ADVANCE_NOT_OPEN","السلفة المحددة غير مفتوحة أو لا تخص العامل",409);
        if(manual.amount>Number(advance.rows[0].outstanding)+0.009)throw new AppError("REPAYMENT_EXCEEDS_BALANCE","مبلغ السداد أكبر من باقي السلفة",409);
        if(manual.amount>remaining+0.009)throw new AppError("REPAYMENT_EXCEEDS_SETTLEMENT","مبلغ السداد أكبر من المستحق المتاح",409);
        repaymentPlan.push({advance:advance.rows[0],amount:Math.round(manual.amount*100)/100,type:"CUSTOM",notes:`سداد سلفة ${advance.rows[0].code} من مستحقات العامل`});
        remaining=Math.round((remaining-manual.amount)*100)/100;
      }
      const repaymentTotal=Math.round(repaymentPlan.reduce((sum,x)=>sum+x.amount,0)*100)/100;
      const cashPaid=Math.round((parsed.data.grossAmount-repaymentTotal)*100)/100;
      const settlement=await client.query(
        "INSERT INTO employee_earnings_settlements(employee_id,order_id,gross_amount,cash_paid_amount,advance_repayment_amount,settlement_date,notes,created_by,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",
        [parsed.data.employeeId,parsed.data.orderId??null,parsed.data.grossAmount,cashPaid,repaymentTotal,date,parsed.data.notes??null,request.user!.userId,parsed.data.idempotencyKey??null]
      );
      // Allocate the settlement to the selected order's approved production rows (oldest first).
      // The transaction locks each production row and caps each allocation at its remaining due.
      let allocationRemaining=parsed.data.grossAmount;
      const eligibleEntries=await client.query(`
        SELECT p.id,GREATEST(COALESCE(p.total_earning_amount,p.earning_amount,0)
          -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
          -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a WHERE a.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=a.worker_payment_id)),0)
          -COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.production_entry_id=p.id AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es_dupe JOIN employee_earnings_settlement_allocations esa_dupe ON esa_dupe.settlement_id=es_dupe.id WHERE es_dupe.worker_payment_id=wpa.worker_payment_id) AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wpa.worker_payment_id)),0),0) AS remaining
          FROM production_entries p
          LEFT JOIN order_stages os ON os.id=p.order_stage_id
         WHERE p.employee_id=$1 AND p.status='APPROVED'
           AND ($2::uuid IS NULL OR os.order_id=$2)
         ORDER BY p.work_date,p.created_at,p.id
         FOR UPDATE OF p
      `,[parsed.data.employeeId,parsed.data.orderId??null]);
      for(const entry of eligibleEntries.rows){
        if(allocationRemaining<=0.009)break;
        const amount=Math.round(Math.min(allocationRemaining,Number(entry.remaining))*100)/100;
        if(amount<=0)continue;
        await client.query("INSERT INTO employee_earnings_settlement_allocations(settlement_id,production_entry_id,amount) VALUES($1,$2,$3) ON CONFLICT(settlement_id,production_entry_id) DO NOTHING",[settlement.rows[0].id,entry.id,amount]);
        allocationRemaining=Math.round((allocationRemaining-amount)*100)/100;
      }
      if(parsed.data.orderId && allocationRemaining>0.009){
        throw new AppError("ORDER_SETTLEMENT_ALLOCATION_INCOMPLETE","تعذر توزيع كامل مبلغ التسوية على إنتاج الطلبية؛ راجع المستحقات المرتبطة بالطلبية قبل الاعتماد.",409);
      }
      for(const item of repaymentPlan){
        const repayment=await client.query(
          "INSERT INTO advance_repayments(advance_id,amount,repayment_type,payment_date,notes,created_by,settlement_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id",
          [item.advance.id,item.amount,item.type,date,item.notes,request.user!.userId,settlement.rows[0].id]
        );
        await client.query(
          `INSERT INTO employee_earnings_ledger(employee_id,entry_type,credit_amount,advance_repayment_id,created_by,notes)
           VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)
           ON CONFLICT (advance_repayment_id) WHERE advance_repayment_id IS NOT NULL DO NOTHING`,
          [parsed.data.employeeId,item.amount,repayment.rows[0].id,request.user!.userId,`سداد سلفة ${item.advance.code} من مستحقات الإنتاج`]
        );
        const next=Number(item.advance.outstanding)-item.amount;
        await client.query("UPDATE advance_requests SET repayment_status=$1,updated_at=now() WHERE id=$2",[next<=0.009?"SETTLED":"OPEN",item.advance.id]);
        await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"production_earnings_repayment",module:"advances",entityType:"advance_request",entityId:item.advance.id,metadata:{settlementId:settlement.rows[0].id,repaymentId:repayment.rows[0].id,amount:item.amount,remaining:Math.max(0,next)},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      }
      await client.query(
        `INSERT INTO employee_earnings_ledger(employee_id,entry_type,debit_amount,created_by,notes,settlement_id)
         VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)
         ON CONFLICT (settlement_id) WHERE settlement_id IS NOT NULL DO NOTHING`,
        [parsed.data.employeeId,parsed.data.grossAmount,request.user!.userId,`تسوية إجمالي مستحقات إنتاج ${settlement.rows[0].id}؛ صافي النقد ${cashPaid.toFixed(2)} ج.م؛ خصم السلف ${repaymentTotal.toFixed(2)} ج.م`,settlement.rows[0].id]
      );
      const custodyBalance=await client.query(
        "SELECT COALESCE(SUM(CASE WHEN direction='IN' THEN amount ELSE -amount END),0) AS balance FROM cash_custody_transactions WHERE employee_id=$1 AND transaction_date<=$2::date",
        [request.user!.employeeId,date]
      );
      if(cashPaid>Number(custodyBalance.rows[0]?.balance??0)+0.009)throw new AppError("INSUFFICIENT_CASH_CUSTODY_BALANCE","رصيد العهدة لا يكفي لصافي النقد المطلوب دفعه للعامل؛ لم يتم تسجيل التسوية",409);
      const cashOut=await client.query(
        "INSERT INTO cash_custody_transactions(employee_id,direction,amount,transaction_date,description,notes,source_type,source_id,created_by) VALUES($1,'OUT',$2,$3::date,$4,$5,'PRODUCTION_EARNINGS_SETTLEMENT',$6,$7) RETURNING id",
        [request.user!.employeeId,parsed.data.grossAmount,date,`تسوية إجمالي مستحقات إنتاج ${employee.rows[0].full_name}`,`صافي المدفوع ${cashPaid.toFixed(2)} ج.م؛ مسترد سلف ${repaymentTotal.toFixed(2)} ج.م`,settlement.rows[0].id,request.user!.userId]
      );
      let cashIn=null;
      if(repaymentTotal>0)cashIn=await client.query(
        "INSERT INTO cash_custody_transactions(employee_id,direction,amount,transaction_date,description,notes,source_type,source_id,created_by) VALUES($1,'IN',$2,$3::date,$4,$5,'ADVANCE_REPAYMENT_OFFSET',$6,$7) RETURNING id",
        [request.user!.employeeId,repaymentTotal,date,`استرداد سلفة من مستحقات ${employee.rows[0].full_name}`,repaymentPlan.map(x=>`${x.advance.code}: ${x.amount.toFixed(2)} ج.م`).join("؛ "),settlement.rows[0].id,request.user!.userId]
      );
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"settle_production_earnings",module:"production",entityType:"employee_earnings_settlement",entityId:settlement.rows[0].id,afterData:settlement.rows[0],metadata:{cashPaid,repaymentTotal,repayments:repaymentPlan.map(x=>({advanceId:x.advance.id,amount:x.amount})),cashCustodyOutId:cashOut.rows[0].id,cashCustodyInId:cashIn?.rows[0]?.id??null},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return {settlement:settlement.rows[0],employee:employee.rows[0],availableBefore:available,grossAmount:parsed.data.grossAmount,cashPaid,advanceRepaymentAmount:repaymentTotal,repayments:repaymentPlan.map(x=>({advanceCode:x.advance.code,amount:x.amount,remaining:Math.max(0,Number(x.advance.outstanding)-x.amount)}))};
    });
    return reply.code(201).send({data:result});
  });

}
