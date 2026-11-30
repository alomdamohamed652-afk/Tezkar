import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { PoolClient } from "pg";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requireAnyPermission, requirePermission } from "../rbac/permission.guard.js";
import { assertAccountingPeriodOpen } from "../accounting/period-lock.service.js";
import { allocateSettlementToProduction, getAvailableEarnings } from "../payments/payments.routes.js";

// Worker asks to pay part of an open advance out of unpaid production dues; management approves.
// Approval books a non-cash settlement (cash 0): repayment row + credit/debit ledger pair + oldest-first production allocation.
// No new cost is created: order cost stays the approved production earning. No custody or cash movement.

const OUTSTANDING_SQL = `GREATEST(a.amount-COALESCE((SELECT SUM(ar.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='ADVANCE_REPAYMENT' AND rl.source_id=ar.id),0)) FROM advance_repayments ar WHERE ar.advance_id=a.id),0),0)`;
const requestSchema = z.object({ advanceId: z.string().uuid(), amount: z.number().positive().max(10_000_000) });
const rejectSchema = z.object({ reason: z.string().trim().min(2).max(500) });
const round2 = (n: number) => Math.round(n * 100) / 100;

async function notifyDeciders(client: PoolClient, title: string, message: string, requestId: string) {
  await client.query(
    `INSERT INTO user_notifications(user_id,type,title,message,entity_type,entity_id)
     SELECT DISTINCT u.id,'ADVANCE_DUES_REPAYMENT_REQUEST',$1,$2,'advance_dues_repayment_request',$3::uuid
       FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN role_permissions rp ON rp.role_id=ur.role_id
       JOIN permissions p ON p.id=rp.permission_id AND p.code='advances.dues_repay.decide'
      WHERE u.is_active=TRUE`,
    [title, message, requestId]);
}
async function notifyEmployee(client: PoolClient, employeeId: string, title: string, message: string, requestId: string) {
  await client.query(
    `INSERT INTO user_notifications(user_id,type,title,message,entity_type,entity_id)
     SELECT u.id,'ADVANCE_DUES_REPAYMENT_DECISION',$1,$2,'advance_dues_repayment_request',$3::uuid
       FROM users u WHERE u.employee_id=$4 AND u.is_active=TRUE`,
    [title, message, requestId, employeeId]);
}

async function openAdvance(client: PoolClient, advanceId: string, employeeId: string, lock: boolean) {
  const r = await client.query(
    `SELECT a.id,a.code,a.amount,a.status,a.repayment_status,${OUTSTANDING_SQL} AS outstanding
       FROM advance_requests a WHERE a.id=$1 AND a.employee_id=$2 ${lock ? "FOR UPDATE OF a" : ""}`,
    [advanceId, employeeId]);
  const a = r.rows[0];
  if (!a) throw new AppError("ADVANCE_NOT_FOUND", "السلفة غير موجودة أو لا تخص هذا العامل", 404);
  if (a.status !== "PAID" || a.repayment_status !== "OPEN") throw new AppError("ADVANCE_NOT_OPEN", "السلفة غير مفتوحة للسداد", 409);
  return { id: a.id as string, code: a.code as string, outstanding: Number(a.outstanding) };
}


// Shared by the approval of a worker request and by the direct deduction from the advance details.
// Non-cash: repayment row + credit/debit ledger pair + oldest-first production allocation. No new cost, no custody movement.
async function bookDuesRepayment(client: PoolClient, employeeId: string, advanceId: string, amount: number, userId: string) {
      const today = new Date().toISOString().slice(0, 10);
      await client.query("SELECT id FROM employees WHERE id=$1 AND is_active=TRUE FOR UPDATE", [employeeId]);
      await assertAccountingPeriodOpen(client, today);
      const adv = await openAdvance(client, advanceId, employeeId, true);
      if (amount > adv.outstanding + 0.009) throw new AppError("REPAYMENT_EXCEEDS_BALANCE", `المتبقي من السلفة ${adv.outstanding.toFixed(2)} ج.م فقط`, 409);
      // Same guard as the manual repayment: an installment reserved in an approved payroll cannot be collected twice.
      const reserved = await client.query(
        `SELECT 1 FROM payroll_advance_deductions d JOIN payroll_items i ON i.id=d.payroll_item_id JOIN payroll_periods p ON p.id=i.period_id
          WHERE d.advance_id=$1 AND p.status IN ('APPROVED','CLOSED') AND i.status<>'PAID'
            AND NOT EXISTS(SELECT 1 FROM advance_repayments ar WHERE ar.advance_id=d.advance_id AND ar.source_payroll_item_id=i.id) LIMIT 1`, [adv.id]);
      if (reserved.rowCount) throw new AppError("ADVANCE_INSTALLMENT_RESERVED", "هذا القسط محجوز في مسير راتب معتمد؛ لا يمكن سداده من المستحقات الآن.", 409);
      const available = await getAvailableEarnings(client, employeeId);
      if (amount > available + 0.009) throw new AppError("INSUFFICIENT_BALANCE", `المتاح للتسوية ${Math.max(0, available).toFixed(2)} ج.م فقط`, 409);
      const note = `سداد سلفة ${adv.code} من مستحقات الإنتاج بدون صرف نقدي`;
      const settlement = (await client.query(
        `INSERT INTO employee_earnings_settlements(employee_id,gross_amount,cash_paid_amount,advance_repayment_amount,settlement_date,notes,created_by)
         VALUES($1,$2,0,$2,$3,$4,$5) RETURNING id`, [employeeId, amount, today, note, userId])).rows[0];
      await allocateSettlementToProduction(client, employeeId, settlement.id, amount, null);
      const allocated = Number((await client.query("SELECT COALESCE(SUM(amount),0) AS s FROM employee_earnings_settlement_allocations WHERE settlement_id=$1", [settlement.id])).rows[0].s);
      if (allocated < amount - 0.01) throw new AppError("NOT_ENOUGH_UNPAID_PRODUCTION", "سجلات الإنتاج غير المسددة لا تغطي المبلغ؛ لم يتم السداد", 409);
      const repayment = (await client.query(
        `INSERT INTO advance_repayments(advance_id,amount,repayment_type,payment_date,notes,created_by,settlement_id) VALUES($1,$2,'CUSTOM',$3,$4,$5,$6) RETURNING id`,
        [adv.id, amount, today, note, userId, settlement.id])).rows[0];
      await client.query(
        `INSERT INTO employee_earnings_ledger(employee_id,entry_type,credit_amount,advance_repayment_id,created_by,notes) VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)`,
        [employeeId, amount, repayment.id, userId, note]);
      await client.query(
        `INSERT INTO employee_earnings_ledger(employee_id,entry_type,debit_amount,settlement_id,created_by,notes) VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)`,
        [employeeId, amount, settlement.id, userId, `تسوية مستحقات بقيمة ${amount.toFixed(2)} ج.م مقابل سلفة ${adv.code} دون صرف نقدي`]);
      const next = adv.outstanding - amount;
      await client.query("UPDATE advance_requests SET repayment_status=$1,updated_at=now() WHERE id=$2", [next <= 0.009 ? "SETTLED" : "OPEN", adv.id]);
      return { adv, today, settlement, repayment, next };
}

export async function advanceDuesRepaymentRoutes(app: FastifyInstance) {
  app.get("/api/advances/dues-repayment/my", { preHandler: [authenticateRequest, requireAnyPermission(["advances.dues_repay.request_own","own"])] }, async (request) => {
    const employeeId = request.user!.employeeId;
    if (!employeeId) throw new AppError("EMPLOYEE_LINK_REQUIRED", "حسابك غير مرتبط بملف موظف؛ اطلب من الإدارة ربط الحساب", 403);
    return withTransaction(async client => {
      const available = round2(Math.max(0, await getAvailableEarnings(client, employeeId)));
      const advances = (await client.query(
        `SELECT a.id,a.code,a.amount::text AS amount,${OUTSTANDING_SQL}::text AS outstanding
           FROM advance_requests a WHERE a.employee_id=$1 AND a.status='PAID' AND a.repayment_status='OPEN' ORDER BY a.paid_at,a.created_at`, [employeeId])).rows;
      const requests = (await client.query(
        `SELECT r.id,r.amount::text AS amount,r.status,r.requested_at,r.decided_at,r.decision_note,a.code AS advance_code
           FROM advance_dues_repayment_requests r JOIN advance_requests a ON a.id=r.advance_id
          WHERE r.employee_id=$1 ORDER BY r.requested_at DESC LIMIT 50`, [employeeId])).rows;
      return { data: { availableDues: available, advances, requests } };
    });
  });

  app.post("/api/advances/dues-repayment/requests", { preHandler: [authenticateRequest, requireAnyPermission(["advances.dues_repay.request_own","own"])] }, async (request, reply) => {
    const employeeId = request.user!.employeeId;
    if (!employeeId) throw new AppError("EMPLOYEE_LINK_REQUIRED", "حسابك غير مرتبط بملف موظف؛ اطلب من الإدارة ربط الحساب", 403);
    const p = requestSchema.safeParse(request.body);
    if (!p.success) throw new AppError("VALIDATION_ERROR", "بيانات طلب السداد غير صحيحة", 422);
    const amount = round2(p.data.amount);
    const row = await withTransaction(async client => {
      await client.query("SELECT id FROM employees WHERE id=$1 AND is_active=TRUE FOR UPDATE", [employeeId]);
      const adv = await openAdvance(client, p.data.advanceId, employeeId, true);
      if (amount > adv.outstanding + 0.009) throw new AppError("REPAYMENT_EXCEEDS_BALANCE", `المتبقي من السلفة ${adv.outstanding.toFixed(2)} ج.م فقط`, 409);
      const available = await getAvailableEarnings(client, employeeId);
      if (amount > available + 0.009) throw new AppError("INSUFFICIENT_BALANCE", `مستحقاتك المتاحة ${Math.max(0, available).toFixed(2)} ج.م فقط`, 409);
      const dup = await client.query("SELECT 1 FROM advance_dues_repayment_requests WHERE advance_id=$1 AND status='PENDING'", [adv.id]);
      if (dup.rowCount) throw new AppError("PENDING_REQUEST_EXISTS", "يوجد طلب سداد معلق لهذه السلفة بالفعل", 409);
      const created = (await client.query(
        `INSERT INTO advance_dues_repayment_requests(employee_id,advance_id,amount,requested_by) VALUES($1,$2,$3,$4) RETURNING *`,
        [employeeId, adv.id, amount, request.user!.userId])).rows[0];
      await notifyDeciders(client, "طلب سداد سلفة من المستحقات", `طلب سداد ${amount.toFixed(2)} ج.م من السلفة ${adv.code} من مستحقات الإنتاج`, created.id);
      await writeAudit(client, { actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId, action: "create", module: "advances", entityType: "advance_dues_repayment_request", entityId: created.id, afterData: created, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null });
      return created;
    });
    return reply.code(201).send({ data: row });
  });

  app.post("/api/advances/dues-repayment/requests/:id/cancel", { preHandler: [authenticateRequest, requireAnyPermission(["advances.dues_repay.request_own","own"])] }, async (request) => {
    const id = z.string().uuid().safeParse((request.params as { id: string }).id);
    if (!id.success) throw new AppError("VALIDATION_ERROR", "معرّف غير صحيح", 422);
    return withTransaction(async client => {
      const r = (await client.query("SELECT * FROM advance_dues_repayment_requests WHERE id=$1 FOR UPDATE", [id.data])).rows[0];
      if (!r || r.employee_id !== request.user!.employeeId) throw new AppError("NOT_FOUND", "الطلب غير موجود", 404);
      if (r.status !== "PENDING") throw new AppError("INVALID_STATUS", "لا يمكن إلغاء طلب تم البت فيه", 409);
      const after = (await client.query("UPDATE advance_dues_repayment_requests SET status='CANCELLED',decided_at=now() WHERE id=$1 RETURNING *", [r.id])).rows[0];
      await writeAudit(client, { actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId, action: "cancel", module: "advances", entityType: "advance_dues_repayment_request", entityId: r.id, beforeData: r, afterData: after, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null });
      return { data: after };
    });
  });

  app.get("/api/advances/dues-repayment/requests", { preHandler: [authenticateRequest, requirePermission("advances.dues_repay.decide")] }, async (request) => {
    const status = z.enum(["PENDING", "APPROVED", "REJECTED", "CANCELLED"]).optional().safeParse((request.query as { status?: string }).status);
    const rows = (await pool.query(
      `SELECT r.id,r.status,r.amount::text AS amount,r.requested_at,r.decided_at,r.decision_note,r.employee_id,e.full_name AS employee_name,
              a.code AS advance_code,${OUTSTANDING_SQL}::text AS advance_outstanding
         FROM advance_dues_repayment_requests r JOIN employees e ON e.id=r.employee_id JOIN advance_requests a ON a.id=r.advance_id
        WHERE ($1::text IS NULL OR r.status=$1) ORDER BY (r.status='PENDING') DESC,r.requested_at DESC LIMIT 200`,
      [status.success ? status.data ?? null : null])).rows;
    return { data: rows };
  });

  app.post("/api/advances/dues-repayment/requests/:id/reject", { preHandler: [authenticateRequest, requirePermission("advances.dues_repay.decide")] }, async (request) => {
    const id = z.string().uuid().safeParse((request.params as { id: string }).id);
    const p = rejectSchema.safeParse(request.body);
    if (!id.success || !p.success) throw new AppError("VALIDATION_ERROR", "سبب الرفض مطلوب", 422);
    return withTransaction(async client => {
      const r = (await client.query("SELECT * FROM advance_dues_repayment_requests WHERE id=$1 FOR UPDATE", [id.data])).rows[0];
      if (!r) throw new AppError("NOT_FOUND", "الطلب غير موجود", 404);
      if (r.status !== "PENDING") throw new AppError("INVALID_STATUS", "تم البت في هذا الطلب بالفعل", 409);
      const after = (await client.query("UPDATE advance_dues_repayment_requests SET status='REJECTED',decided_by=$2,decided_at=now(),decision_note=$3 WHERE id=$1 RETURNING *", [r.id, request.user!.userId, p.data.reason])).rows[0];
      await notifyEmployee(client, r.employee_id, "تم رفض طلب سداد السلفة من المستحقات", p.data.reason, r.id);
      await writeAudit(client, { actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId, action: "reject", module: "advances", entityType: "advance_dues_repayment_request", entityId: r.id, beforeData: r, afterData: after, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null });
      return { data: after };
    });
  });

  app.post("/api/advances/dues-repayment/requests/:id/approve", { preHandler: [authenticateRequest, requirePermission("advances.dues_repay.decide")] }, async (request) => {
    const id = z.string().uuid().safeParse((request.params as { id: string }).id);
    if (!id.success) throw new AppError("VALIDATION_ERROR", "معرّف غير صحيح", 422);
    return withTransaction(async client => {
      const r = (await client.query("SELECT * FROM advance_dues_repayment_requests WHERE id=$1 FOR UPDATE", [id.data])).rows[0];
      if (!r) throw new AppError("NOT_FOUND", "الطلب غير موجود", 404);
      if (r.status !== "PENDING") throw new AppError("INVALID_STATUS", "تم البت في هذا الطلب بالفعل", 409);
      const employeeId = r.employee_id as string;
      const amount = round2(Number(r.amount));
      const { adv, settlement, repayment, next } = await bookDuesRepayment(client, employeeId, r.advance_id, amount, request.user!.userId);
      const after = (await client.query(
        "UPDATE advance_dues_repayment_requests SET status='APPROVED',decided_by=$2,decided_at=now(),settlement_id=$3,advance_repayment_id=$4 WHERE id=$1 RETURNING *",
        [r.id, request.user!.userId, settlement.id, repayment.id])).rows[0];
      await notifyEmployee(client, employeeId, "تمت الموافقة على سداد السلفة من مستحقاتك", `تم خصم ${amount.toFixed(2)} ج.م من مستحقاتك وسدادها للسلفة ${adv.code}. المتبقي ${Math.max(0, next).toFixed(2)} ج.م`, r.id);
      await writeAudit(client, { actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId, action: "approve", module: "advances", entityType: "advance_dues_repayment_request", entityId: r.id, beforeData: r, afterData: after, metadata: { settlementId: settlement.id, advanceRepaymentId: repayment.id, amount, remaining: Math.max(0, next), settlementType: "NON_CASH_DUES_TO_ADVANCE" }, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null });
      return { data: after, remaining: Math.max(0, next) };
    });
  });

  // Management deducts part of an open advance from the worker's CURRENT unpaid production dues (from the advance details).
  app.post("/api/advances/:id/repay-from-dues", { preHandler: [authenticateRequest, requirePermission("advances.dues_repay.decide")] }, async (request) => {
    const id = z.string().uuid().safeParse((request.params as { id: string }).id);
    const p = z.object({ amount: z.number().positive().max(10_000_000) }).safeParse(request.body);
    if (!id.success || !p.success) throw new AppError("VALIDATION_ERROR", "المبلغ غير صحيح", 422);
    const amount = round2(p.data.amount);
    return withTransaction(async client => {
      const owner = (await client.query("SELECT employee_id FROM advance_requests WHERE id=$1", [id.data])).rows[0];
      if (!owner) throw new AppError("ADVANCE_NOT_FOUND", "السلفة غير موجودة", 404);
      const { adv, settlement, repayment, next } = await bookDuesRepayment(client, owner.employee_id, id.data, amount, request.user!.userId);
      await writeAudit(client, { actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId, action: "repay_from_dues", module: "advances", entityType: "advance_request", entityId: adv.id, afterData: { amount, settlementId: settlement.id, repaymentId: repayment.id }, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null });
      return { data: { settlementId: settlement.id, repaymentId: repayment.id, remaining: Math.max(0, next) } };
    });
  });

  // Available production dues + open advances of a worker (for the settlement form).
  app.get("/api/advances/dues-info/:employeeId", { preHandler: [authenticateRequest, requirePermission("advances.dues_repay.decide")] }, async (request) => {
    const employeeId = z.string().uuid().safeParse((request.params as { employeeId: string }).employeeId);
    if (!employeeId.success) throw new AppError("VALIDATION_ERROR", "معرّف غير صحيح", 422);
    return withTransaction(async client => {
      const available = round2(Math.max(0, await getAvailableEarnings(client, employeeId.data)));
      const advances = (await client.query(
        `SELECT a.id,a.code,a.amount::text AS amount,${OUTSTANDING_SQL}::text AS outstanding
           FROM advance_requests a WHERE a.employee_id=$1 AND a.status='PAID' AND a.repayment_status='OPEN' ORDER BY a.paid_at,a.created_at`, [employeeId.data])).rows;
      return { data: { availableDues: available, advances } };
    });
  });
}
