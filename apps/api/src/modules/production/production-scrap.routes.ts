import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requirePermission } from "../rbac/permission.guard.js";
import { recordProductionScrap } from "./production-scrap.service.js";

const createSchema = z.object({
  idempotencyKey: z.string().uuid(),
  productionEntryId: z.string().uuid(),
  scrapType: z.enum(["WORKER_SCRAP", "MANUFACTURING_DEFECT"]),
  quantity: z.number().positive().max(100000000),
  notes: z.string().trim().max(1000).nullable().optional()
});

export async function productionScrapRoutes(app: FastifyInstance) {
  app.get("/api/production/scrap", {
    preHandler: [authenticateRequest, requirePermission("production.view")]
  }, async (request) => {
    const q = z.object({
      from: z.string().date().optional(),
      to: z.string().date().optional(),
      employeeId: z.string().uuid().optional(),
      orderId: z.string().uuid().optional(),
      scrapType: z.enum(["WORKER_SCRAP", "MANUFACTURING_DEFECT"]).optional()
    }).safeParse(request.query);
    if (!q.success) throw new AppError("VALIDATION_ERROR", "فلاتر الهالك غير صحيحة", 422);
    const values: unknown[] = [];
    const where: string[] = [];
    if (q.data.from) { values.push(q.data.from); where.push(`p.work_date >= $${values.length}`); }
    if (q.data.to) { values.push(q.data.to); where.push(`p.work_date <= $${values.length}`); }
    if (q.data.employeeId) { values.push(q.data.employeeId); where.push(`p.employee_id = $${values.length}`); }
    if (q.data.orderId) { values.push(q.data.orderId); where.push(`os.order_id = $${values.length}`); }
    if (q.data.scrapType) { values.push(q.data.scrapType); where.push(`s.scrap_type = $${values.length}`); }
    const result = await pool.query(
      `SELECT s.id, s.production_entry_id, s.scrap_type, s.quantity, s.notes, s.created_at,
              p.code AS production_code, p.work_date, p.quantity AS production_quantity,
              (SELECT COALESCE(SUM(sr.quantity),0) FROM production_scrap_records sr WHERE sr.production_entry_id=s.production_entry_id) AS scrap_total_for_entry, p.status,
              e.id AS employee_id, e.full_name AS employee_name,
              pr.name AS product_name, st.name AS stage_name, sh.name AS shift_name,
              o.code AS order_code, o.order_name
         FROM production_scrap_records s
         JOIN production_entries p ON p.id=s.production_entry_id
         JOIN employees e ON e.id=p.employee_id
         JOIN products pr ON pr.id=p.product_id
         JOIN stages st ON st.id=p.stage_id
         JOIN shifts sh ON sh.id=p.shift_id
         LEFT JOIN order_stages os ON os.id=p.order_stage_id
         LEFT JOIN production_orders o ON o.id=os.order_id
        ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY s.created_at DESC LIMIT 500`,
      values
    );
    const rows = result.rows.map((row) => ({
      ...row,
      scrap_ratio: Number(row.production_quantity) > 0 ? Number(row.scrap_total_for_entry) / Number(row.production_quantity) * 100 : 0
    }));
    return { data: rows };
  });

  app.post("/api/production/scrap", {
    preHandler: [authenticateRequest, requirePermission("production.create")]
  }, async (request, reply) => {
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "راجع بيانات الهالك والكمية", 422);
    const input = parsed.data;
    const created = await withTransaction((client) => recordProductionScrap(client, {
      productionEntryId: input.productionEntryId,
      scrapType: input.scrapType,
      quantity: input.quantity,
      notes: input.notes ?? null,
      idempotencyKey: input.idempotencyKey,
      actorUserId: request.user!.userId,
      actorEmployeeId: request.user!.employeeId ?? null
    }));
    return reply.code(created.idempotentReplay ? 200 : 201).send({ data: created });
  });
}
