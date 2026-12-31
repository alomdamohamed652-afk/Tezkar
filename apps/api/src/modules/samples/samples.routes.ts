import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requirePermission } from "../rbac/permission.guard.js";
import { compressImage } from "../media/image-compress.service.js";
import { notifySampleCreated, notifySampleCredited } from "../notifications/events.service.js";

const UPLOAD_BODY_LIMIT = 12 * 1024 * 1024;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;

const listQuery = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.enum(["PENDING_APPROVAL", "IN_PROGRESS", "DELIVERED", "CANCELLED"]).optional(),
  customerId: z.string().uuid().optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100)
});

const createSchema = z.object({
  customerId: z.string().uuid().optional(),
  customer: z.object({ name: z.string().trim().min(2).max(160), phone: z.string().trim().max(40).optional() }).optional(),
  productId: z.string().uuid().optional(),
  itemName: z.string().trim().min(1).max(200).optional(),
  unitId: z.string().uuid().optional(),
  quantity: z.number().positive(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional()
});

const updateSchema = z.object({
  producedQuantity: z.number().nonnegative().optional(),
  readyQuantity: z.number().nonnegative().optional(),
  status: z.enum(["PENDING_APPROVAL", "IN_PROGRESS", "DELIVERED", "CANCELLED"]).optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional()
});

const photoSchema = z.object({
  photos: z.array(z.object({
    dataBase64: z.string().min(16),
    mimeType: z.string().trim().max(80),
    filename: z.string().trim().max(200).optional()
  })).min(1).max(6)
});

const lineSchema = z.object({
  employeeId: z.string().uuid().optional(),
  machineId: z.string().uuid().optional(),
  stageId: z.string().uuid(),
  quantity: z.number().positive(),
  unitPrice: z.number().nonnegative(),
  workDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  notes: z.string().trim().max(500).nullable().optional()
});

const convertSchema = z.object({
  mode: z.enum(["NEW", "EXISTING"]),
  orderId: z.string().uuid().optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional()
});

async function loadSample(client: { query: typeof pool.query }, id: string) {
  const row = await client.query("SELECT * FROM samples WHERE id=$1", [id]);
  if (!row.rowCount) throw new AppError("SAMPLE_NOT_FOUND", "العينة غير موجودة", 404);
  return row.rows[0];
}

export async function sampleRoutes(app: FastifyInstance) {
  app.get("/api/samples", { preHandler: [authenticateRequest, requirePermission("samples.view")] }, async request => {
    const parsed = listQuery.safeParse(request.query);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات البحث غير صحيحة", 422);
    const f = parsed.data;
    const params: unknown[] = [];
    const where: string[] = [];
    if (f.status) { params.push(f.status); where.push(`s.status = $${params.length}`); }
    if (f.customerId) { params.push(f.customerId); where.push(`s.customer_id = $${params.length}`); }
    if (f.from) { params.push(f.from); where.push(`s.requested_at >= $${params.length}::date`); }
    if (f.to) { params.push(f.to); where.push(`s.requested_at <= $${params.length}::date`); }
    if (f.q) {
      params.push(`%${f.q}%`);
      where.push(`(s.code ILIKE $${params.length} OR s.item_name ILIKE $${params.length} OR c.name ILIKE $${params.length} OR p.name ILIKE $${params.length})`);
    }
    params.push(f.limit);
    const result = await pool.query(
      `SELECT s.id, s.code, s.status, s.quantity, s.produced_quantity, s.ready_quantity,
              s.requested_at, s.due_date, s.delivered_at, s.notes, s.item_name,
              s.customer_id, c.name AS customer_name, c.phone AS customer_phone,
              s.product_id, p.name AS product_name, u.name AS unit_name,
              s.converted_order_id, o.code AS order_code,
              (SELECT count(*) FROM sample_attachments a WHERE a.sample_id = s.id) AS photo_count
         FROM samples s
         JOIN customers c ON c.id = s.customer_id
         LEFT JOIN products p ON p.id = s.product_id
         LEFT JOIN units u ON u.id = s.unit_id
         LEFT JOIN production_orders o ON o.id = s.converted_order_id
        ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY s.requested_at DESC, s.code DESC
        LIMIT $${params.length}`,
      params
    );
    return { data: result.rows };
  });

  app.post("/api/samples", { preHandler: [authenticateRequest, requirePermission("samples.create")] }, async (request, reply) => {
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات العينة غير صحيحة", 422);
    const input = parsed.data;
    if (!input.customerId && !input.customer) throw new AppError("CUSTOMER_REQUIRED", "حدد العميل أو أضف عميلًا جديدًا", 422);
    if (!input.productId && !input.itemName) throw new AppError("ITEM_REQUIRED", "حدد صنفًا من النظام أو اكتب اسم الصنف", 422);
    const created = await withTransaction(async client => {
      let customerId = input.customerId ?? null;
      if (!customerId && input.customer) {
        const exists = await client.query("SELECT id FROM customers WHERE name=$1 AND COALESCE(phone,'')=COALESCE($2,'')", [input.customer.name, input.customer.phone ?? null]);
        if (exists.rowCount) customerId = exists.rows[0].id;
        else {
          const inserted = await client.query(
            "INSERT INTO customers(name, phone, created_by) VALUES($1,$2,$3) RETURNING id",
            [input.customer.name, input.customer.phone ?? null, request.user!.userId]
          );
          customerId = inserted.rows[0].id;
        }
      }
      let unitId = input.unitId ?? null;
      if (!unitId && input.productId) {
        const product = await client.query("SELECT unit_id FROM products WHERE id=$1 AND is_active=TRUE", [input.productId]);
        if (!product.rowCount) throw new AppError("PRODUCT_NOT_FOUND", "الصنف غير موجود", 422);
        unitId = product.rows[0].unit_id;
      }
      const row = await client.query(
        `INSERT INTO samples(customer_id, product_id, item_name, unit_id, quantity, due_date, notes, created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [customerId, input.productId ?? null, input.itemName ?? null, unitId, input.quantity, input.dueDate ?? null, input.notes ?? null, request.user!.userId]
      );
      return row.rows[0];
    });
    // Whoever follows samples hears about it; the customer never sees a sample.
    const customer = await pool.query("SELECT name FROM customers WHERE id=$1", [created.customer_id]);
    await notifySampleCreated({ id: created.id, code: created.code, customer_name: customer.rows[0]?.name ?? null, quantity: created.quantity });
    return reply.code(201).send({ data: created });
  });

  app.patch("/api/samples/:id", { preHandler: [authenticateRequest, requirePermission("samples.manage")] }, async request => {
    const id = (request.params as { id: string }).id;
    const parsed = updateSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات العينة غير صحيحة", 422);
    const input = parsed.data;
    const row = await withTransaction(async client => {
      const sample = await loadSample(client, id);
      const produced = input.producedQuantity ?? Number(sample.produced_quantity);
      const ready = input.readyQuantity ?? Number(sample.ready_quantity);
      if (ready > produced) throw new AppError("READY_EXCEEDS_PRODUCED", "الجاهز لا يزيد عن المنجز", 422);
      const updated = await client.query(
        `UPDATE samples SET produced_quantity=$1, ready_quantity=$2, status=COALESCE($3,status),
                due_date=COALESCE($4,due_date), notes=COALESCE($5,notes), updated_at=now()
          WHERE id=$6 RETURNING *`,
        [produced, ready, input.status ?? null, input.dueDate ?? null, input.notes ?? null, id]
      );
      return updated.rows[0];
    });
    return { data: row };
  });

  app.post("/api/samples/:id/photos", { preHandler: [authenticateRequest, requirePermission("samples.manage")], bodyLimit: UPLOAD_BODY_LIMIT }, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const parsed = photoSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات الصور غير صحيحة", 422);
    const saved = await withTransaction(async client => {
      await loadSample(client, id);
      const rows = [];
      for (const photo of parsed.data.photos) {
        const mime = (photo.mimeType.split(";")[0] ?? "").trim().toLowerCase();
        if (!(PHOTO_TYPES as readonly string[]).includes(mime)) throw new AppError("PHOTO_TYPE_NOT_ALLOWED", "نوع الصورة غير مدعوم؛ استخدم JPG أو PNG أو WebP", 415);
        const content = Buffer.from(photo.dataBase64, "base64");
        if (!content.length) throw new AppError("PHOTO_INVALID", "الصورة فاضية", 422);
        if (content.length > MAX_PHOTO_BYTES) throw new AppError("PHOTO_TOO_LARGE", "حجم الصورة أكبر من 5 ميجابايت", 413);
        const stored = await compressImage({ content, mimeType: mime });
        const attachment = await client.query(
          "INSERT INTO sample_attachments(sample_id, filename, mime_type, byte_size, uploaded_by) VALUES($1,$2,$3,$4,$5) RETURNING *",
          [id, photo.filename ?? null, stored.mimeType, stored.content.length, request.user!.userId]
        );
        await client.query("INSERT INTO sample_attachment_content(attachment_id, content) VALUES($1,$2)", [attachment.rows[0].id, stored.content]);
        rows.push(attachment.rows[0]);
      }
      return rows;
    });
    return reply.code(201).send({ data: saved });
  });

  app.get("/api/samples/:id/photos", { preHandler: [authenticateRequest, requirePermission("samples.view")] }, async request => {
    const id = (request.params as { id: string }).id;
    const result = await pool.query(
      "SELECT id, filename, mime_type, byte_size, created_at FROM sample_attachments WHERE sample_id=$1 ORDER BY created_at",
      [id]
    );
    return { data: result.rows };
  });

  app.get("/api/samples/photos/:photoId/content", { preHandler: [authenticateRequest, requirePermission("samples.view")] }, async (request, reply) => {
    const photoId = (request.params as { photoId: string }).photoId;
    const result = await pool.query(
      `SELECT a.mime_type, c.content FROM sample_attachments a
         JOIN sample_attachment_content c ON c.attachment_id = a.id WHERE a.id=$1`,
      [photoId]
    );
    if (!result.rowCount) throw new AppError("PHOTO_NOT_FOUND", "الصورة غير موجودة", 404);
    return reply.header("Content-Type", result.rows[0].mime_type).header("Cache-Control", "private, max-age=3600").send(result.rows[0].content);
  });

  app.post("/api/samples/:id/lines", { preHandler: [authenticateRequest, requirePermission("samples.manage")] }, async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const parsed = lineSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات سطر الإنتاج غير صحيحة", 422);
    const input = parsed.data;
    if (!input.employeeId && !input.machineId) throw new AppError("PRODUCER_REQUIRED", "حدد العامل أو الماكينة", 422);
    const row = await withTransaction(async client => {
      await loadSample(client, id);
      const created = await client.query(
        `INSERT INTO sample_production_lines(sample_id, employee_id, machine_id, stage_id, quantity, unit_price, work_date, notes, created_by)
         VALUES($1,$2,$3,$4,$5,$6,COALESCE($7::date, CURRENT_DATE),$8,$9) RETURNING *`,
        [id, input.employeeId ?? null, input.machineId ?? null, input.stageId, input.quantity, input.unitPrice, input.workDate ?? null, input.notes ?? null, request.user!.userId]
      );
      return created.rows[0];
    });
    return reply.code(201).send({ data: row });
  });

  app.get("/api/samples/:id/lines", { preHandler: [authenticateRequest, requirePermission("samples.view")] }, async request => {
    const id = (request.params as { id: string }).id;
    const result = await pool.query(
      `SELECT l.*, s.name AS stage_name,
              COALESCE((SELECT em.full_name FROM employees em WHERE em.id = l.employee_id), m.name) AS producer_name
         FROM sample_production_lines l
         JOIN stages s ON s.id = l.stage_id
         LEFT JOIN machines m ON m.id = l.machine_id
        WHERE l.sample_id=$1 ORDER BY l.created_at`,
      [id]
    );
    return { data: result.rows };
  });

  // Approving a sample line credits the worker with the price the manager typed for it,
  // through the same ledger that pays approved production.
  app.post("/api/samples/lines/:lineId/approve", { preHandler: [authenticateRequest, requirePermission("samples.approve")] }, async request => {
    const lineId = (request.params as { lineId: string }).lineId;
    const row = await withTransaction(async client => {
      const line = await client.query("SELECT * FROM sample_production_lines WHERE id=$1 FOR UPDATE", [lineId]);
      if (!line.rowCount) throw new AppError("SAMPLE_LINE_NOT_FOUND", "سطر العينة غير موجود", 404);
      const l = line.rows[0];
      if (l.status === "APPROVED") throw new AppError("SAMPLE_LINE_APPROVED", "سطر العينة معتمد بالفعل", 409);
      if (!l.employee_id) {
        await client.query("UPDATE sample_production_lines SET status='APPROVED', approved_by=$1, approved_at=now() WHERE id=$2", [request.user!.userId, lineId]);
        return { line_id: lineId, credited: 0, worker_credit: false };
      }
      const amount = Number(l.quantity) * Number(l.unit_price);
      if (amount > 0) {
        await client.query(
          `INSERT INTO employee_earnings_ledger(employee_id, entry_type, credit_amount, created_by, sample_production_line_id, notes)
           VALUES($1,'SAMPLE_PRODUCTION',$2,$3,$4,$5)`,
          [l.employee_id, amount, request.user!.userId, lineId, "Sample " + lineId]
        );
      }
      await client.query("UPDATE sample_production_lines SET status='APPROVED', approved_by=$1, approved_at=now() WHERE id=$2", [request.user!.userId, lineId]);
      await notifySampleCredited({ sample_id: l.sample_id, employee_id: l.employee_id, amount });
      return { line_id: lineId, credited: amount, worker_credit: amount > 0 };
    });
    return { data: row };
  });

  app.post("/api/samples/:id/convert", { preHandler: [authenticateRequest, requirePermission("samples.manage")] }, async request => {
    const id = (request.params as { id: string }).id;
    const parsed = convertSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات التحويل غير صحيحة", 422);
    const input = parsed.data;
    const row = await withTransaction(async client => {
      const sample = await loadSample(client, id);
      if (sample.converted_order_id) throw new AppError("SAMPLE_ALREADY_CONVERTED", "العينة اتحولت لطلبية بالفعل", 409);
      if (input.mode === "EXISTING") {
        if (!input.orderId) throw new AppError("ORDER_REQUIRED", "حدد الطلبية", 422);
        const order = await client.query("SELECT id, customer_id FROM production_orders WHERE id=$1", [input.orderId]);
        if (!order.rowCount) throw new AppError("ORDER_NOT_FOUND", "الطلبية غير موجودة", 404);
        if (order.rows[0].customer_id && order.rows[0].customer_id !== sample.customer_id) {
          throw new AppError("ORDER_CUSTOMER_MISMATCH", "الطلبية لا تتبع عميل العينة", 409);
        }
        await client.query("UPDATE samples SET converted_order_id=$1, converted_at=now(), status='DELIVERED', updated_at=now() WHERE id=$2", [input.orderId, id]);
        return { order_id: input.orderId, mode: "EXISTING" };
      }
      if (!sample.product_id) throw new AppError("SAMPLE_ITEM_NOT_IN_SYSTEM", "العينة المكتوبة بالإيد مش مرتبطة بصنف؛ حوّلها لطلبية موجودة", 422);
      const customer = await client.query("SELECT name FROM customers WHERE id=$1", [sample.customer_id]);
      const order = await client.query(
        `INSERT INTO production_orders(order_name, customer_name, customer_id, status, due_date, delivery_start_date, created_by)
         VALUES($1,$2,$3,'PLANNED',$4,CURRENT_DATE,$5) RETURNING id, code`,
        [customer.rows[0]?.name ?? "عينة", customer.rows[0]?.name ?? null, sample.customer_id, input.dueDate ?? sample.due_date ?? null, request.user!.userId]
      );
      const unitId = sample.unit_id ?? (await client.query("SELECT unit_id FROM products WHERE id=$1", [sample.product_id])).rows[0]?.unit_id;
      await client.query(
        "INSERT INTO production_order_lines(order_id, product_id, quantity, unit_id) VALUES($1,$2,$3,$4)",
        [order.rows[0].id, sample.product_id, sample.quantity, unitId]
      );
      await client.query("UPDATE samples SET converted_order_id=$1, converted_at=now(), status='DELIVERED', updated_at=now() WHERE id=$2", [order.rows[0].id, id]);
      return { order_id: order.rows[0].id, order_code: order.rows[0].code, mode: "NEW" };
    });
    return { data: row };
  });
}
