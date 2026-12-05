import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { authenticateRequest } from "./auth.middleware.js";
import { writeAudit } from "../audit/audit.service.js";

const MAX_ACCOUNTS = 3;
const accountSchema = z.object({
  method: z.enum(["VODAFONE_CASH", "INSTAPAY", "BANK"]),
  beneficiaryName: z.string().trim().min(2).max(120),
  accountRef: z.string().trim().min(3).max(120),
  isDefault: z.boolean().optional()
});
const personalSchema = z.object({
  birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  birthPlace: z.string().trim().max(120).nullable().optional()
});
const idParam = z.object({ id: z.string().uuid() });

function ownEmployee(request: { user: { employeeId: string | null } | null }): string {
  const id = request.user?.employeeId;
  if (!id) throw new AppError("EMPLOYEE_LINK_REQUIRED", "حسابك غير مرتبط بملف موظف؛ اطلب من الإدارة ربط الحساب", 403);
  return id;
}

const COLS = "id,method,beneficiary_name AS \"beneficiaryName\",account_ref AS \"accountRef\",is_default AS \"isDefault\",created_at AS \"createdAt\"";

export async function payoutAccountRoutes(app: FastifyInstance) {
  const pre = { preHandler: [authenticateRequest] };

  app.get("/api/account/payout-accounts", pre, async (request) => {
    const emp = ownEmployee(request);
    const r = await pool.query(`SELECT ${COLS} FROM worker_payout_accounts WHERE employee_id=$1 ORDER BY is_default DESC,created_at`, [emp]);
    return { data: r.rows, max: MAX_ACCOUNTS };
  });

  app.post("/api/account/payout-accounts", pre, async (request, reply) => {
    const emp = ownEmployee(request);
    const p = accountSchema.safeParse(request.body);
    if (!p.success) throw new AppError("VALIDATION_ERROR", "بيانات الحساب غير صحيحة: الطريقة واسم المستفيد ورقم الحساب مطلوبين", 422);
    const row = await withTransaction(async client => {
      await client.query("SELECT 1 FROM employees WHERE id=$1 FOR UPDATE", [emp]);
      const n = (await client.query("SELECT count(*)::int n FROM worker_payout_accounts WHERE employee_id=$1", [emp])).rows[0].n;
      if (n >= MAX_ACCOUNTS) throw new AppError("PAYOUT_ACCOUNT_LIMIT", `الحد الأقصى ${MAX_ACCOUNTS} حسابات. احذف حسابًا لإضافة جديد.`, 409);
      const makeDefault = p.data.isDefault === true || n === 0;
      if (makeDefault) await client.query("UPDATE worker_payout_accounts SET is_default=FALSE,updated_at=now() WHERE employee_id=$1 AND is_default", [emp]);
      const ins = await client.query(
        `INSERT INTO worker_payout_accounts(employee_id,method,beneficiary_name,account_ref,is_default) VALUES($1,$2,$3,$4,$5) RETURNING ${COLS}`,
        [emp, p.data.method, p.data.beneficiaryName, p.data.accountRef, makeDefault]);
      await writeAudit(client, { actorUserId: request.user!.userId, actorEmployeeId: emp, action: "payout_account.create", module: "auth", entityType: "worker_payout_account", entityId: ins.rows[0].id, requestId: request.id, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null });
      return ins.rows[0];
    });
    return reply.code(201).send({ data: row });
  });

  app.patch("/api/account/payout-accounts/:id", pre, async (request) => {
    const emp = ownEmployee(request);
    const id = idParam.safeParse(request.params);
    const p = accountSchema.partial().safeParse(request.body);
    if (!id.success || !p.success) throw new AppError("VALIDATION_ERROR", "بيانات الحساب غير صحيحة", 422);
    return withTransaction(async client => {
      const cur = await client.query("SELECT id FROM worker_payout_accounts WHERE id=$1 AND employee_id=$2 FOR UPDATE", [id.data.id, emp]);
      if (!cur.rowCount) throw new AppError("NOT_FOUND", "الحساب غير موجود", 404);
      if (p.data.isDefault) await client.query("UPDATE worker_payout_accounts SET is_default=FALSE,updated_at=now() WHERE employee_id=$1 AND is_default AND id<>$2", [emp, id.data.id]);
      const up = await client.query(
        `UPDATE worker_payout_accounts SET method=COALESCE($3,method),beneficiary_name=COALESCE($4,beneficiary_name),account_ref=COALESCE($5,account_ref),is_default=COALESCE($6,is_default),updated_at=now()
          WHERE id=$1 AND employee_id=$2 RETURNING ${COLS}`,
        [id.data.id, emp, p.data.method ?? null, p.data.beneficiaryName ?? null, p.data.accountRef ?? null, p.data.isDefault ?? null]);
      await writeAudit(client, { actorUserId: request.user!.userId, actorEmployeeId: emp, action: "payout_account.update", module: "auth", entityType: "worker_payout_account", entityId: id.data.id, requestId: request.id, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null });
      return { data: up.rows[0] };
    });
  });

  app.post("/api/account/payout-accounts/:id/default", pre, async (request) => {
    const emp = ownEmployee(request);
    const id = idParam.safeParse(request.params);
    if (!id.success) throw new AppError("VALIDATION_ERROR", "رقم الحساب غير صحيح", 422);
    return withTransaction(async client => {
      const cur = await client.query("SELECT id FROM worker_payout_accounts WHERE id=$1 AND employee_id=$2 FOR UPDATE", [id.data.id, emp]);
      if (!cur.rowCount) throw new AppError("NOT_FOUND", "الحساب غير موجود", 404);
      await client.query("UPDATE worker_payout_accounts SET is_default=FALSE,updated_at=now() WHERE employee_id=$1 AND is_default AND id<>$2", [emp, id.data.id]);
      await client.query("UPDATE worker_payout_accounts SET is_default=TRUE,updated_at=now() WHERE id=$1", [id.data.id]);
      return { data: { success: true } };
    });
  });

  // Deleting an account never touches past payment requests: they keep their own copy of the name and number.
  app.delete("/api/account/payout-accounts/:id", pre, async (request) => {
    const emp = ownEmployee(request);
    const id = idParam.safeParse(request.params);
    if (!id.success) throw new AppError("VALIDATION_ERROR", "رقم الحساب غير صحيح", 422);
    return withTransaction(async client => {
      const del = await client.query("DELETE FROM worker_payout_accounts WHERE id=$1 AND employee_id=$2 RETURNING is_default", [id.data.id, emp]);
      if (!del.rowCount) throw new AppError("NOT_FOUND", "الحساب غير موجود", 404);
      if (del.rows[0].is_default) await client.query("UPDATE worker_payout_accounts SET is_default=TRUE,updated_at=now() WHERE id=(SELECT id FROM worker_payout_accounts WHERE employee_id=$1 ORDER BY created_at LIMIT 1)", [emp]);
      await writeAudit(client, { actorUserId: request.user!.userId, actorEmployeeId: emp, action: "payout_account.delete", module: "auth", entityType: "worker_payout_account", entityId: id.data.id, requestId: request.id, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null });
      return { data: { success: true } };
    });
  });

  app.get("/api/account/personal", pre, async (request) => {
    const emp = ownEmployee(request);
    const r = await pool.query("SELECT to_char(birth_date,'YYYY-MM-DD') AS \"birthDate\",birth_place AS \"birthPlace\" FROM employees WHERE id=$1", [emp]);
    const row = r.rows[0] ?? {};
    return { data: { ...row, incomplete: !row.birthDate || !row.birthPlace } };
  });

  app.patch("/api/account/personal", pre, async (request) => {
    const emp = ownEmployee(request);
    const p = personalSchema.safeParse(request.body);
    if (!p.success || (p.data.birthDate === undefined && p.data.birthPlace === undefined)) throw new AppError("VALIDATION_ERROR", "تاريخ الميلاد أو مكانه غير صحيح", 422);
    if (p.data.birthDate && (new Date(p.data.birthDate) > new Date() || Number.isNaN(Date.parse(p.data.birthDate)))) throw new AppError("VALIDATION_ERROR", "تاريخ الميلاد غير منطقي", 422);
    await withTransaction(async client => {
      await client.query(
        "UPDATE employees SET birth_date=CASE WHEN $2::boolean THEN $3::date ELSE birth_date END,birth_place=CASE WHEN $4::boolean THEN NULLIF($5,'') ELSE birth_place END,updated_at=now() WHERE id=$1",
        [emp, p.data.birthDate !== undefined, p.data.birthDate ?? null, p.data.birthPlace !== undefined, p.data.birthPlace ?? null]);
      await writeAudit(client, { actorUserId: request.user!.userId, actorEmployeeId: emp, action: "update_personal", module: "auth", entityType: "employee", entityId: emp, requestId: request.id, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null });
    });
    return { data: { success: true } };
  });
}
