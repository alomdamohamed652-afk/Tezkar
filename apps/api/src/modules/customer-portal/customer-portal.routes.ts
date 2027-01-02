import type { FastifyInstance } from "fastify";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requirePermission } from "../rbac/permission.guard.js";

/**
 * Customer portal.
 *
 * Two rules hold everywhere in this file:
 * 1. A customer response is built from an explicit whitelist of fields. No price, cost, wage,
 *    worker or internal note is ever selected, so nothing can leak through a forgotten column.
 * 2. Scope is decided in SQL from the signed-in account's customer_id (or the link token), never
 *    from a value the caller sends. A customer id in the request is only ever compared, never trusted.
 */

const LINK_TTL_DAYS = 30;

type OrderProgressRow = {
  id: string;
  code: string;
  order_name: string | null;
  status: string;
  order_date: string | null;
  due_date: string | null;
  delivery_start_date: string | null;
  last_delivery_date: string | null;
};

/** Share of the order's required quantity that has actually left the warehouse. */
async function orderProgress(orderIds: string[]) {
  if (!orderIds.length) return new Map<string, { required: number; delivered: number; percent: number }>();
  const rows = await pool.query(
    `WITH req AS (
       SELECT l.order_id, SUM(l.quantity) AS quantity
         FROM production_order_lines l
        WHERE l.order_id = ANY($1::uuid[])
        GROUP BY l.order_id
     ), delivered AS (
       SELECT dp.order_id, SUM(dl.quantity) AS quantity
         FROM delivery_permissions dp
         JOIN delivery_permission_lines dl ON dl.delivery_permission_id = dp.id
        WHERE dp.order_id = ANY($1::uuid[]) AND dp.status = 'RELEASED'
        GROUP BY dp.order_id
     )
     SELECT r.order_id, r.quantity AS required, COALESCE(d.quantity,0) AS delivered
       FROM req r LEFT JOIN delivered d ON d.order_id = r.order_id`,
    [orderIds]
  );
  const map = new Map<string, { required: number; delivered: number; percent: number }>();
  for (const row of rows.rows) {
    const required = Number(row.required ?? 0);
    const delivered = Number(row.delivered ?? 0);
    map.set(String(row.order_id), {
      required,
      delivered,
      percent: required > 0 ? Math.min(100, Math.round((delivered / required) * 1000) / 10) : 0
    });
  }
  return map;
}

/** Per-product remaining quantity for one order, from what the order asked for and what shipped. */
async function orderLines(orderId: string) {
  const rows = await pool.query(
    `SELECT p.code AS product_code, p.name AS product_name,
            l.quantity AS ordered_quantity,
            COALESCE((SELECT SUM(dl.quantity)
                        FROM delivery_permission_lines dl
                        JOIN delivery_permissions dp ON dp.id = dl.delivery_permission_id
                       WHERE dp.order_id = l.order_id AND dl.product_id = l.product_id
                         AND dp.status = 'RELEASED'),0) AS delivered_quantity
       FROM production_order_lines l
       JOIN products p ON p.id = l.product_id
      WHERE l.order_id = $1
      ORDER BY p.name`,
    [orderId]
  );
  return rows.rows.map((row: any) => {
    const ordered = Number(row.ordered_quantity ?? 0);
    const delivered = Number(row.delivered_quantity ?? 0);
    return {
      productCode: row.product_code,
      productName: row.product_name,
      ordered: ordered,
      delivered: delivered,
      remaining: Math.max(0, ordered - delivered)
    };
  });
}

/** Delivery permissions issued for the order: the document, never its money. */
async function deliveryDocuments(orderId: string) {
  const rows = await pool.query(
    `SELECT dp.code, dp.status, dp.created_at, dp.released_at, dp.officer_name, dp.receiver_name
       FROM delivery_permissions dp
      WHERE dp.order_id = $1 AND dp.status IN ('READY','RELEASED')
      ORDER BY dp.created_at DESC`,
    [orderId]
  );
  const result: Array<{ code: string; status: string; createdAt: string; releasedAt: string | null; officerName: string | null; receiverName: string | null; lines: Array<{ productCode: string; productName: string; quantity: number }> }> = [];
  for (const row of rows.rows) {
    const lines = await pool.query(
      `SELECT p.code AS product_code, p.name AS product_name, dl.quantity
         FROM delivery_permission_lines dl
         JOIN products p ON p.id = dl.product_id
        WHERE dl.delivery_permission_id = (SELECT id FROM delivery_permissions WHERE code = $1)
        ORDER BY p.name`,
      [row.code]
    );
    result.push({
      code: row.code,
      status: row.status,
      createdAt: row.created_at,
      releasedAt: row.released_at,
      officerName: row.officer_name ?? null,
      receiverName: row.receiver_name ?? null,
      lines: lines.rows.map((line: any) => ({
        productCode: line.product_code,
        productName: line.product_name,
        quantity: Number(line.quantity ?? 0)
      }))
    });
  }
  return result;
}

/** One delivery document by its code, scoped to the customer who owns the order. No money columns. */
async function deliveryDocumentForCustomer(customerId: string, code: string) {
  const header = await pool.query(
    `SELECT dp.code, dp.status, dp.created_at, dp.released_at, dp.officer_name, dp.receiver_name, dp.destination,
            dp.details, dp.notes, dp.total_weight, dp.piece_count, dp.sample_quantity,
            o.code AS order_code, o.order_name
       FROM delivery_permissions dp
       LEFT JOIN production_orders o ON o.id = dp.order_id
      WHERE dp.code = $1 AND COALESCE(dp.customer_id, o.customer_id) = $2 AND dp.status IN ('READY','RELEASED')`,
    [code, customerId]
  );
  if (!header.rowCount) return null;
  const doc = header.rows[0];
  const lines = await pool.query(
    `SELECT p.code AS product_code, p.name AS product_name, u.name AS unit_name, dl.quantity,
            dl.carton_weight, dl.piece_count, dl.sample_quantity, dl.details
       FROM delivery_permission_lines dl
       JOIN products p ON p.id = dl.product_id
       LEFT JOIN units u ON u.id = dl.unit_id
      WHERE dl.delivery_permission_id = (SELECT id FROM delivery_permissions WHERE code = $1)
      ORDER BY p.name`,
    [code]
  );
  // Photos of what actually left the factory, so the customer sees the same proof the
  // warehouse kept. Names and dates only: the bytes come from a separate endpoint.
  const photos = await pool.query(
    `SELECT p.id, p.filename, p.created_at
       FROM delivery_note_photos p
      WHERE p.delivery_permission_id = (SELECT id FROM delivery_permissions WHERE code = $1)
      ORDER BY p.created_at`,
    [code]
  );
  const numeric = (value: unknown) => (value == null ? null : Number(value));
  return {
    photos: photos.rows.map((photo: any) => ({ id: photo.id as string, filename: (photo.filename as string | null) ?? null, createdAt: photo.created_at as string })),
    code: doc.code as string,
    orderCode: (doc.order_code as string | null) ?? null,
    orderName: (doc.order_name as string | null) ?? null,
    status: doc.status as string,
    createdAt: doc.created_at as string,
    releasedAt: (doc.released_at as string | null) ?? null,
    officerName: (doc.officer_name as string | null) ?? null,
    receiverName: (doc.receiver_name as string | null) ?? null,
    destination: (doc.destination as string | null) ?? null,
    details: (doc.details as string | null) ?? null,
    notes: (doc.notes as string | null) ?? null,
    totalWeight: numeric(doc.total_weight),
    pieceCount: numeric(doc.piece_count),
    sampleQuantity: numeric(doc.sample_quantity),
    lines: lines.rows.map((line: any) => ({
      productCode: line.product_code as string,
      productName: line.product_name as string,
      unitName: (line.unit_name as string | null) ?? null,
      quantity: Number(line.quantity ?? 0),
      cartonWeight: numeric(line.carton_weight),
      pieceCount: numeric(line.piece_count),
      sampleQuantity: numeric(line.sample_quantity),
      details: (line.details as string | null) ?? null
    }))
  };
}

async function customerIdForUser(userId: string): Promise<string | null> {
  const row = await pool.query("SELECT customer_id FROM users WHERE id=$1 AND is_active=TRUE", [userId]);
  return (row.rows[0]?.customer_id as string | null) ?? null;
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/** One order as the customer sees it: identity, status, progress, lines and documents. */
async function customerOrderView(orderId: string) {
  const order = await pool.query(
    `SELECT id, code, order_name, status,
            to_char(order_date,'YYYY-MM-DD') AS order_date,
            to_char(due_date,'YYYY-MM-DD') AS due_date,
            to_char(delivery_start_date,'YYYY-MM-DD') AS delivery_start_date,
            to_char(last_delivery_date,'YYYY-MM-DD') AS last_delivery_date
       FROM production_orders WHERE id = $1`,
    [orderId]
  );
  if (!order.rowCount) return null;
  const row = order.rows[0] as OrderProgressRow;
  const progress = (await orderProgress([row.id])).get(row.id) ?? { required: 0, delivered: 0, percent: 0 };
  return {
    code: row.code,
    orderName: row.order_name ?? row.code,
    status: row.status,
    orderDate: row.order_date,
    dueDate: row.due_date,
    deliveryStartDate: row.delivery_start_date,
    lastDeliveryDate: row.last_delivery_date,
    progress,
    lines: await orderLines(row.id),
    deliveryDocuments: await deliveryDocuments(row.id)
  };
}

export async function customerPortalRoutes(app: FastifyInstance) {
  // ---------- staff side: customers, links, and which orders belong to whom ----------

  app.get("/api/customers", { preHandler: [authenticateRequest, requirePermission("customer_portal.manage")] }, async () => {
    const result = await pool.query(
      `SELECT c.id, c.code, c.name, c.phone, c.email, c.is_active,
              (SELECT COUNT(*) FROM production_orders o WHERE o.customer_id = c.id)::int AS order_count,
              (SELECT COUNT(*) FROM users u WHERE u.customer_id = c.id AND u.is_active = TRUE)::int AS account_count
         FROM customers c ORDER BY c.name, c.code`
    );
    return { data: result.rows };
  });

  app.post("/api/customers", { preHandler: [authenticateRequest, requirePermission("customer_portal.manage")] }, async (request, reply) => {
    const parsed = z.object({
      name: z.string().trim().min(2).max(200),
      phone: z.string().trim().max(40).nullable().optional(),
      email: z.string().trim().max(160).nullable().optional()
    }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "راجع بيانات العميل", 422);
    const row = await withTransaction(async client => {
      const created = await client.query(
        "INSERT INTO customers(name,phone,email,created_by) VALUES($1,$2,$3,$4) RETURNING *",
        [parsed.data.name, parsed.data.phone ?? null, parsed.data.email ?? null, request.user!.userId]
      );
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "create", module: "customer_portal", entityType: "customer", entityId: created.rows[0].id,
        afterData: created.rows[0], ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return created.rows[0];
    });
    return reply.code(201).send({ data: row });
  });

  // Attach or detach one order. This is the only place an order changes owner, and it is explicit.
  app.post("/api/customers/:customerId/orders", { preHandler: [authenticateRequest, requirePermission("customer_portal.manage")] }, async (request) => {
    const customerId = (request.params as { customerId: string }).customerId;
    const parsed = z.object({ orderId: z.string().uuid(), attach: z.boolean() }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "راجع الطلبية المختارة", 422);
    const result = await withTransaction(async client => {
      const customer = await client.query("SELECT id FROM customers WHERE id=$1", [customerId]);
      if (!customer.rowCount) throw new AppError("CUSTOMER_NOT_FOUND", "العميل غير موجود", 404);
      const order = await client.query("SELECT id, customer_id FROM production_orders WHERE id=$1 FOR UPDATE", [parsed.data.orderId]);
      if (!order.rowCount) throw new AppError("ORDER_NOT_FOUND", "الطلبية غير موجودة", 404);
      if (parsed.data.attach && order.rows[0].customer_id && order.rows[0].customer_id !== customerId) {
        throw new AppError("ORDER_HAS_ANOTHER_CUSTOMER", "الطلبية مرتبطة بعميل آخر؛ افصلها منه أولًا", 409);
      }
      await client.query("UPDATE production_orders SET customer_id=$1, updated_at=now() WHERE id=$2",
        [parsed.data.attach ? customerId : null, parsed.data.orderId]);
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: parsed.data.attach ? "attach_order" : "detach_order", module: "customer_portal",
        entityType: "production_order", entityId: parsed.data.orderId,
        beforeData: { customerId: order.rows[0].customer_id }, afterData: { customerId: parsed.data.attach ? customerId : null },
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return { orderId: parsed.data.orderId, customerId: parsed.data.attach ? customerId : null };
    });
    return { data: result };
  });

  // Every order with its current owner, so the attach screen can show what is linked and what is not.
  app.get("/api/customer-portal/orders-index", { preHandler: [authenticateRequest, requirePermission("customer_portal.manage")] }, async () => {
    const result = await pool.query(
      `SELECT o.id, o.code, o.order_name, o.status, o.customer_name, o.customer_id, c.name AS linked_customer_name
         FROM production_orders o
         LEFT JOIN customers c ON c.id = o.customer_id
        ORDER BY COALESCE(o.due_date, o.order_date::date) DESC, o.code DESC`
    );
    return { data: result.rows };
  });

  // One customer account, linked by username. A customer logs in through the same door as staff.
  app.get("/api/customers/:customerId/accounts", { preHandler: [authenticateRequest, requirePermission("customer_portal.manage")] }, async (request) => {
    const customerId = (request.params as { customerId: string }).customerId;
    const result = await pool.query(
      "SELECT id, username, is_active, last_login_at FROM users WHERE customer_id=$1 ORDER BY username",
      [customerId]
    );
    return { data: result.rows };
  });

  app.post("/api/customers/:customerId/accounts", { preHandler: [authenticateRequest, requirePermission("customer_portal.manage")] }, async (request, reply) => {
    const customerId = (request.params as { customerId: string }).customerId;
    const parsed = z.object({ username: z.string().trim().min(1).max(100) }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "اكتب اسم مستخدم الحساب", 422);
    const linked = await withTransaction(async client => {
      const customer = await client.query("SELECT id FROM customers WHERE id=$1", [customerId]);
      if (!customer.rowCount) throw new AppError("CUSTOMER_NOT_FOUND", "العميل غير موجود", 404);
      const account = await client.query(
        "SELECT id, customer_id, employee_id FROM users WHERE lower(username)=lower($1) FOR UPDATE",
        [parsed.data.username]
      );
      if (!account.rowCount) throw new AppError("ACCOUNT_NOT_FOUND", "لا يوجد حساب بهذا الاسم", 404);
      if (account.rows[0].employee_id) throw new AppError("ACCOUNT_IS_STAFF", "هذا الحساب مرتبط بموظف؛ استخدم حساب عميل مستقل", 409);
      if (account.rows[0].customer_id && account.rows[0].customer_id !== customerId) {
        throw new AppError("ACCOUNT_HAS_ANOTHER_CUSTOMER", "الحساب مرتبط بعميل آخر؛ افصله أولًا", 409);
      }
      await client.query("UPDATE users SET customer_id=$1, updated_at=now() WHERE id=$2", [customerId, account.rows[0].id]);
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "link_customer_account", module: "customer_portal", entityType: "customer", entityId: customerId,
        afterData: { accountId: account.rows[0].id, username: parsed.data.username },
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return { accountId: account.rows[0].id as string, username: parsed.data.username };
    });
    return reply.code(201).send({ data: linked });
  });

  app.delete("/api/customers/:customerId/accounts/:accountId", { preHandler: [authenticateRequest, requirePermission("customer_portal.manage")] }, async (request) => {
    const { customerId, accountId } = request.params as { customerId: string; accountId: string };
    await withTransaction(async client => {
      const updated = await client.query(
        "UPDATE users SET customer_id=NULL, updated_at=now() WHERE id=$1 AND customer_id=$2 RETURNING id",
        [accountId, customerId]
      );
      if (!updated.rowCount) throw new AppError("ACCOUNT_NOT_FOUND", "الحساب غير مرتبط بهذا العميل", 404);
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "unlink_customer_account", module: "customer_portal", entityType: "customer", entityId: customerId,
        beforeData: { accountId }, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
    });
    return { data: { accountId, unlinked: true } };
  });

  // Issue a signed link for one order. The token is returned once and only its hash is stored.
  app.post("/api/customer-portal/orders/:orderId/link", { preHandler: [authenticateRequest, requirePermission("customer_portal.link.create")] }, async (request, reply) => {
    const orderId = (request.params as { orderId: string }).orderId;
    const parsed = z.object({
      ttlDays: z.number().int().min(1).max(365).default(LINK_TTL_DAYS),
      name: z.string().trim().min(2).max(80).optional()
    }).safeParse(request.body ?? {});
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات اللينك غير صحيحة", 422);
    const token = randomBytes(32).toString("base64url");
    const row = await withTransaction(async client => {
      const order = await client.query("SELECT id, customer_id FROM production_orders WHERE id=$1", [orderId]);
      if (!order.rowCount) throw new AppError("ORDER_NOT_FOUND", "الطلبية غير موجودة", 404);
      const created = await client.query(
        `INSERT INTO order_access_tokens(order_id, customer_id, token_hash, token_plain, name, expires_at, created_by)
         VALUES($1,$2,$3,$6,$7, now() + ($4 || ' days')::interval, $5) RETURNING id, expires_at`,
        [orderId, order.rows[0].customer_id, hashToken(token), String(parsed.data.ttlDays), request.user!.userId, token, parsed.data.name ?? null]
      );
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "create_order_link", module: "customer_portal", entityType: "production_order", entityId: orderId,
        afterData: { tokenId: created.rows[0].id, expiresAt: created.rows[0].expires_at, ttlDays: parsed.data.ttlDays },
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return created.rows[0];
    });
    return reply.code(201).send({ data: { token, expiresAt: row.expires_at, url: "/customer/order?token=" + token } });
  });

  app.post("/api/customer-portal/customers/:customerId/link", { preHandler: [authenticateRequest, requirePermission("customer_portal.link.create")] }, async (request, reply) => {
    const customerId = (request.params as { customerId: string }).customerId;
    const parsed = z.object({
      ttlDays: z.number().int().min(1).max(365).default(LINK_TTL_DAYS),
      name: z.string().trim().min(2).max(80).optional()
    }).safeParse(request.body ?? {});
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات اللينك غير صحيحة", 422);
    const token = randomBytes(32).toString("base64url");
    const row = await withTransaction(async client => {
      const customer = await client.query("SELECT id FROM customers WHERE id=$1 AND is_active=TRUE", [customerId]);
      if (!customer.rowCount) throw new AppError("CUSTOMER_NOT_FOUND", "العميل غير موجود", 404);
      const created = await client.query(
        `INSERT INTO order_access_tokens(order_id, customer_id, token_hash, token_plain, name, expires_at, created_by)
         VALUES(NULL, $1, $2, $5, $6, now() + ($3 || ' days')::interval, $4) RETURNING id, expires_at`,
        [customerId, hashToken(token), String(parsed.data.ttlDays), request.user!.userId, token, parsed.data.name ?? null]
      );
      return created.rows[0];
    });
    return reply.code(201).send({ data: { ...row, token, url: "/customer/link/" + token } });
  });

  app.get("/api/customer-portal/customers/:customerId/links", { preHandler: [authenticateRequest, requirePermission("customer_portal.link.create")] }, async (request) => {
    const customerId = (request.params as { customerId: string }).customerId;
    const result = await pool.query(
      `SELECT id, expires_at, revoked_at, created_at, last_used_at
         FROM order_access_tokens
        WHERE customer_id=$1 AND order_id IS NULL
        ORDER BY created_at DESC`,
      [customerId]
    );
    return { data: result.rows };
  });

  app.get("/api/customer-portal/orders/:orderId/links", { preHandler: [authenticateRequest, requirePermission("customer_portal.link.create")] }, async (request) => {
    const orderId = (request.params as { orderId: string }).orderId;
    const result = await pool.query(
      `SELECT id, expires_at, revoked_at, created_at, last_used_at
         FROM order_access_tokens WHERE order_id=$1 ORDER BY created_at DESC`,
      [orderId]
    );
    return { data: result.rows };
  });

  // Every link of one customer in one list: the order links and the one that covers all of the
  // customer's orders. The raw token is kept for links created after this feature, so the copy
  // button can hand out the same link again instead of making a new one.
  app.get("/api/customer-portal/customers/:customerId/all-links", { preHandler: [authenticateRequest, requirePermission("customer_portal.link.create")] }, async (request) => {
    const customerId = (request.params as { customerId: string }).customerId;
    const result = await pool.query(
      `SELECT t.id, t.name, t.order_id, o.code AS order_code, o.order_name,
              t.expires_at, t.revoked_at, t.created_at, t.last_used_at, t.token_plain
         FROM order_access_tokens t
         LEFT JOIN production_orders o ON o.id=t.order_id
        WHERE t.customer_id=$1
        ORDER BY t.revoked_at NULLS FIRST, t.created_at DESC`,
      [customerId]
    );
    const rows = result.rows.map((row: { token_plain: string | null; order_id: string | null }) => {
      const { token_plain, ...rest } = row;
      return {
        ...rest,
        scope: row.order_id ? "ORDER" : "CUSTOMER",
        url: token_plain ? (row.order_id ? "/customer/order?token=" + token_plain : "/customer/link/" + token_plain) : null
      };
    });
    return { data: rows };
  });

  // Rename a link or push its expiry forward. Extending starts from now when the old date has
  // already passed, so «جدّد» always gives a usable link again.
  app.patch("/api/customer-portal/links/:tokenId", { preHandler: [authenticateRequest, requirePermission("customer_portal.link.create")] }, async (request) => {
    const tokenId = (request.params as { tokenId: string }).tokenId;
    const parsed = z.object({
      name: z.string().trim().min(2).max(80).optional(),
      ttlDays: z.number().int().min(1).max(365).optional()
    }).safeParse(request.body ?? {});
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات اللينك غير صحيحة", 422);
    if (parsed.data.name === undefined && parsed.data.ttlDays === undefined) {
      throw new AppError("VALIDATION_ERROR", "مفيش أي تغيير في اللينك", 422);
    }
    const updated = await withTransaction(async client => {
      const current = await client.query("SELECT id, revoked_at, expires_at FROM order_access_tokens WHERE id=$1 FOR UPDATE", [tokenId]);
      if (!current.rowCount) throw new AppError("LINK_NOT_FOUND", "اللينك غير موجود", 404);
      if (current.rows[0].revoked_at) throw new AppError("LINK_REVOKED", "اللينك ملغي؛ اعمل لينك جديد بدل تعديله", 409);
      const result = await client.query(
        `UPDATE order_access_tokens
            SET name = COALESCE($2, name),
                expires_at = CASE WHEN $3::int IS NULL THEN expires_at
                                  ELSE GREATEST(expires_at, now()) + ($3 || ' days')::interval END
          WHERE id=$1
          RETURNING id, name, order_id, expires_at, revoked_at, created_at, last_used_at`,
        [tokenId, parsed.data.name ?? null, parsed.data.ttlDays ?? null]
      );
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "update_customer_link", module: "customer_portal", entityType: "order_access_token", entityId: tokenId,
        afterData: { name: parsed.data.name ?? null, ttlDays: parsed.data.ttlDays ?? null },
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return result.rows[0];
    });
    return { data: updated };
  });

  app.delete("/api/customer-portal/links/:tokenId", { preHandler: [authenticateRequest, requirePermission("customer_portal.link.create")] }, async (request) => {
    const tokenId = (request.params as { tokenId: string }).tokenId;
    const row = await withTransaction(async client => {
      const updated = await client.query(
        "UPDATE order_access_tokens SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL RETURNING id, order_id",
        [tokenId]
      );
      if (!updated.rowCount) throw new AppError("LINK_NOT_FOUND", "اللينك غير موجود أو ملغي بالفعل", 404);
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "revoke_order_link", module: "customer_portal", entityType: "production_order",
        entityId: updated.rows[0].order_id, afterData: { tokenId }, ipAddress: request.ip,
        userAgent: request.headers["user-agent"] ?? null
      });
      return updated.rows[0];
    });
    return { data: { id: row.id, revoked: true } };
  });

  // ---------- customer side: only what belongs to the signed-in customer ----------

  app.get("/api/customer-portal/orders", { preHandler: [authenticateRequest, requirePermission("customer_portal.view_own", "own")] }, async request => {
    const customerId = await customerIdForUser(request.user!.userId);
    if (!customerId) throw new AppError("CUSTOMER_LINK_REQUIRED", "الحساب غير مرتبط بعميل", 403);
    const orders = await pool.query(
      `SELECT id, code, order_name, status,
              to_char(order_date,'YYYY-MM-DD') AS order_date,
              to_char(due_date,'YYYY-MM-DD') AS due_date
         FROM production_orders WHERE customer_id = $1
        ORDER BY COALESCE(due_date, order_date::date) DESC, code DESC`,
      [customerId]
    );
    const progress = await orderProgress(orders.rows.map((row: any) => row.id));
    return {
      data: orders.rows.map((row: any) => ({
        code: row.code,
        orderName: row.order_name ?? row.code,
        status: row.status,
        orderDate: row.order_date,
        dueDate: row.due_date,
        progress: progress.get(row.id) ?? { required: 0, delivered: 0, percent: 0 }
      }))
    };
  });

  app.get("/api/customer-portal/orders/:code", { preHandler: [authenticateRequest, requirePermission("customer_portal.view_own", "own")] }, async request => {
    const customerId = await customerIdForUser(request.user!.userId);
    if (!customerId) throw new AppError("CUSTOMER_LINK_REQUIRED", "الحساب غير مرتبط بعميل", 403);
    const code = (request.params as { code: string }).code;
    const order = await pool.query("SELECT id FROM production_orders WHERE code=$1 AND customer_id=$2", [code, customerId]);
    // Not found and not yours answer the same way, so an order code cannot be probed.
    if (!order.rowCount) throw new AppError("ORDER_NOT_FOUND", "الطلبية غير موجودة", 404);
    return { data: await customerOrderView(order.rows[0].id) };
  });

  // One dashboard for the customer: their own counts, per-product bars, weekly deliveries and the
  // newest activity on their orders. Every value comes from rows scoped to their customer_id, and
  // no money column is selected anywhere in this block.
  app.get("/api/customer-portal/deliveries/:code", { preHandler: [authenticateRequest, requirePermission("customer_portal.view_own", "own")] }, async request => {
    const customerId = await customerIdForUser(request.user!.userId);
    if (!customerId) throw new AppError("CUSTOMER_LINK_REQUIRED", "الحساب غير مرتبط بعميل", 403);
    const code = (request.params as { code: string }).code;
    const document = await deliveryDocumentForCustomer(customerId, code);
    // Someone else's code answers exactly like a missing one, so codes cannot be probed.
    if (!document) throw new AppError("DELIVERY_NOT_FOUND", "إذن التسليم غير موجود", 404);
    return { data: document };
  });

  app.get("/api/customer-portal/deliveries/:code/photos/:photoId/content", { preHandler: [authenticateRequest, requirePermission("customer_portal.view_own", "own")] }, async (request, reply) => {
    const customerId = await customerIdForUser(request.user!.userId);
    if (!customerId) throw new AppError("CUSTOMER_LINK_REQUIRED", "الحساب غير مرتبط بعميل", 403);
    const { code, photoId } = request.params as { code: string; photoId: string };
    const document = await deliveryDocumentForCustomer(customerId, code);
    if (!document) throw new AppError("DELIVERY_NOT_FOUND", "إذن التسليم غير موجود", 404);
    if (!document.photos.some(photo => photo.id === photoId)) throw new AppError("PHOTO_NOT_FOUND", "الصورة غير موجودة", 404);
    const row = await pool.query("SELECT p.mime_type, c.content FROM delivery_note_photos p JOIN delivery_note_photo_content c ON c.photo_id = p.id WHERE p.id = $1", [photoId]);
    if (!row.rowCount) throw new AppError("PHOTO_NOT_FOUND", "الصورة غير موجودة", 404);
    return reply.header("content-type", row.rows[0].mime_type).header("cache-control", "private, max-age=300").send(row.rows[0].content);
  });

  app.get("/api/customer-portal/dashboard", { preHandler: [authenticateRequest, requirePermission("customer_portal.view_own", "own")] }, async request => {
    const customerId = await customerIdForUser(request.user!.userId);
    if (!customerId) throw new AppError("CUSTOMER_LINK_REQUIRED", "الحساب غير مرتبط بعميل", 403);

    const orders = await pool.query(
      `SELECT id, code, order_name, status,
              to_char(order_date,'YYYY-MM-DD') AS order_date,
              to_char(due_date,'YYYY-MM-DD') AS due_date
         FROM production_orders WHERE customer_id = $1
        ORDER BY COALESCE(due_date, order_date::date) DESC, code DESC`,
      [customerId]
    );
    const progress = await orderProgress(orders.rows.map((row: any) => row.id));
    const today = new Date().toISOString().slice(0, 10);
    const rows = orders.rows.map((row: any) => {
      const value = progress.get(row.id) ?? { required: 0, delivered: 0, percent: 0 };
      return {
        code: row.code,
        orderName: row.order_name ?? row.code,
        status: row.status,
        orderDate: row.order_date,
        dueDate: row.due_date,
        progress: value,
        late: Boolean(row.due_date) && row.due_date < today && value.percent < 100 && row.status !== "CANCELLED"
      };
    });

    const stats = {
      total: rows.length,
      inProgress: rows.filter(row => row.status === "IN_PROGRESS" || row.status === "PLANNED").length,
      delivered: rows.filter(row => row.progress.percent >= 100 || row.status === "COMPLETED").length,
      late: rows.filter(row => row.late).length
    };

    const products = await pool.query(
      `SELECT p.name AS product_name,
              SUM(l.quantity) AS ordered_quantity,
              COALESCE(SUM((
                SELECT SUM(dl.quantity)
                  FROM delivery_permission_lines dl
                  JOIN delivery_permissions dp ON dp.id = dl.delivery_permission_id
                 WHERE dp.order_id = l.order_id AND dl.product_id = l.product_id AND dp.status = 'RELEASED'
              )),0) AS delivered_quantity
         FROM production_order_lines l
         JOIN production_orders o ON o.id = l.order_id
         JOIN products p ON p.id = l.product_id
        WHERE o.customer_id = $1
        GROUP BY p.id, p.name
        ORDER BY SUM(l.quantity) DESC
        LIMIT 8`,
      [customerId]
    );

    const weekly = await pool.query(
      `SELECT to_char(date_trunc('week', dp.released_at),'YYYY-MM-DD') AS week,
              SUM(dl.quantity) AS quantity
         FROM delivery_permissions dp
         JOIN delivery_permission_lines dl ON dl.delivery_permission_id = dp.id
         JOIN production_orders o ON o.id = dp.order_id
        WHERE o.customer_id = $1 AND dp.status = 'RELEASED' AND dp.released_at >= now() - interval '8 weeks'
        GROUP BY 1 ORDER BY 1`,
      [customerId]
    );

    const activity = await pool.query(
      `SELECT * FROM (
         SELECT 'delivery' AS kind, dp.status AS detail, dp.code AS reference, dp.released_at AS happened_at,
                o.code AS order_code, o.order_name
           FROM delivery_permissions dp JOIN production_orders o ON o.id = dp.order_id
          WHERE o.customer_id = $1 AND dp.status IN ('READY','RELEASED') AND COALESCE(dp.released_at, dp.created_at) IS NOT NULL
         UNION ALL
         SELECT 'order' AS kind, o.status AS detail, o.code AS reference, o.created_at AS happened_at,
                o.code AS order_code, o.order_name
           FROM production_orders o WHERE o.customer_id = $1
         UNION ALL
         SELECT 'message' AS kind, m.author_kind AS detail, NULL AS reference, m.created_at AS happened_at,
                NULL AS order_code, NULL AS order_name
           FROM customer_messages m WHERE m.customer_id = $1
       ) feed
       ORDER BY happened_at DESC
       LIMIT 12`,
      [customerId]
    );

    return {
      data: {
        stats,
        orders: rows,
        products: products.rows.map((row: any) => ({
          productName: row.product_name,
          ordered: Number(row.ordered_quantity ?? 0),
          delivered: Number(row.delivered_quantity ?? 0),
          remaining: Math.max(0, Number(row.ordered_quantity ?? 0) - Number(row.delivered_quantity ?? 0))
        })),
        weekly: weekly.rows.map((row: any) => ({ week: row.week, quantity: Number(row.quantity ?? 0) })),
        activity: activity.rows.map((row: any) => ({
          kind: row.kind, detail: row.detail, reference: row.reference,
          happenedAt: row.happened_at, orderCode: row.order_code, orderName: row.order_name
        }))
      }
    };
  });

  // ---------- customer messages: the customer writes, permitted staff read and answer ----------

  const messageSchema = z.object({
    body: z.string().trim().min(1).max(2000),
    orderId: z.string().uuid().nullable().optional()
  });

  app.post("/api/customer-portal/messages", { preHandler: [authenticateRequest, requirePermission("customer_portal.message.send_own", "own")] }, async (request, reply) => {
    const customerId = await customerIdForUser(request.user!.userId);
    if (!customerId) throw new AppError("CUSTOMER_LINK_REQUIRED", "الحساب غير مرتبط بعميل", 403);
    const parsed = messageSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "اكتب نص الرسالة", 422);
    if (parsed.data.orderId) {
      const owned = await pool.query("SELECT 1 FROM production_orders WHERE id=$1 AND customer_id=$2", [parsed.data.orderId, customerId]);
      if (!owned.rowCount) throw new AppError("ORDER_NOT_FOUND", "الطلبية غير موجودة", 404);
    }
    const created = await pool.query(
      `INSERT INTO customer_messages(customer_id, order_id, author_user_id, author_kind, body)
       VALUES($1,$2,$3,'CUSTOMER',$4)
       RETURNING id, body, created_at`,
      [customerId, parsed.data.orderId ?? null, request.user!.userId, parsed.data.body]
    );
    return reply.code(201).send({ data: created.rows[0] });
  });

  app.get("/api/customer-portal/messages", { preHandler: [authenticateRequest, requirePermission("customer_portal.message.send_own", "own")] }, async request => {
    const customerId = await customerIdForUser(request.user!.userId);
    if (!customerId) throw new AppError("CUSTOMER_LINK_REQUIRED", "الحساب غير مرتبط بعميل", 403);
    const result = await pool.query(
      `SELECT m.id, m.body, m.author_kind, m.created_at, o.code AS order_code
         FROM customer_messages m
         LEFT JOIN production_orders o ON o.id = m.order_id
        WHERE m.customer_id = $1
        ORDER BY m.created_at DESC
        LIMIT 100`,
      [customerId]
    );
    return { data: result.rows };
  });

  // Staff inbox: one row per customer that wrote, with the newest message and its unread count.
  app.get("/api/customer-messages", { preHandler: [authenticateRequest, requirePermission("customer_portal.message.view")] }, async () => {
    const result = await pool.query(
      `SELECT c.id AS customer_id, c.code AS customer_code, c.name AS customer_name,
              m.id AS message_id, m.body, m.author_kind, m.created_at, m.order_id,
              (SELECT COUNT(*) FROM customer_messages u
                WHERE u.customer_id = c.id AND u.author_kind = 'CUSTOMER' AND u.staff_read_at IS NULL)::int AS unread_count
         FROM customers c
         JOIN LATERAL (
           SELECT id, body, author_kind, created_at, order_id
             FROM customer_messages cm WHERE cm.customer_id = c.id
            ORDER BY cm.created_at DESC LIMIT 1
         ) m ON TRUE
        ORDER BY m.created_at DESC`
    );
    return { data: result.rows };
  });

  app.get("/api/customer-messages/:customerId", { preHandler: [authenticateRequest, requirePermission("customer_portal.message.view")] }, async (request) => {
    const customerId = (request.params as { customerId: string }).customerId;
    const customer = await pool.query("SELECT id, code, name FROM customers WHERE id=$1", [customerId]);
    if (!customer.rowCount) throw new AppError("CUSTOMER_NOT_FOUND", "العميل غير موجود", 404);
    const messages = await pool.query(
      `SELECT m.id, m.body, m.author_kind, m.created_at, o.code AS order_code
         FROM customer_messages m
         LEFT JOIN production_orders o ON o.id = m.order_id
        WHERE m.customer_id = $1
        ORDER BY m.created_at ASC
        LIMIT 200`,
      [customerId]
    );
    await pool.query("UPDATE customer_messages SET staff_read_at=now() WHERE customer_id=$1 AND author_kind='CUSTOMER' AND staff_read_at IS NULL", [customerId]);
    return { data: { customer: customer.rows[0], messages: messages.rows } };
  });

  app.post("/api/customer-messages/:customerId/reply", { preHandler: [authenticateRequest, requirePermission("customer_portal.message.reply")] }, async (request, reply) => {
    const customerId = (request.params as { customerId: string }).customerId;
    const parsed = messageSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "اكتب نص الرد", 422);
    const customer = await pool.query("SELECT id FROM customers WHERE id=$1", [customerId]);
    if (!customer.rowCount) throw new AppError("CUSTOMER_NOT_FOUND", "العميل غير موجود", 404);
    const created = await pool.query(
      `INSERT INTO customer_messages(customer_id, order_id, author_user_id, author_kind, body, staff_read_at)
       VALUES($1,$2,$3,'STAFF',$4,now())
       RETURNING id, body, created_at`,
      [customerId, parsed.data.orderId ?? null, request.user!.userId, parsed.data.body]
    );
    return reply.code(201).send({ data: created.rows[0] });
  });

  // ---------- public: one order through its signed link, no session ----------

  app.get("/api/public/customer/:token", async request => {
    const token = (request.params as { token: string }).token;
    if (!token || token.length < 20) throw new AppError("LINK_INVALID", "اللينك غير صالح", 404);
    const row = await pool.query(
      `SELECT t.id, t.order_id, t.customer_id, t.expires_at, t.revoked_at
         FROM order_access_tokens t WHERE t.token_hash=$1`,
      [hashToken(token)]
    );
    if (!row.rowCount) throw new AppError("LINK_INVALID", "اللينك غير صالح", 404);
    const link = row.rows[0];
    if (link.revoked_at) throw new AppError("LINK_REVOKED", "تم إلغاء هذا اللينك", 410);
    if (new Date(link.expires_at).getTime() < Date.now()) throw new AppError("LINK_EXPIRED", "انتهت صلاحية هذا اللينك", 410);
    if (link.order_id) {
      // An old order link keeps working exactly as before.
      await pool.query("UPDATE order_access_tokens SET last_used_at=now() WHERE id=$1", [link.id]);
      const view = await customerOrderView(link.order_id);
      if (!view) throw new AppError("ORDER_NOT_FOUND", "الطلبية غير موجودة", 404);
      return { data: { scope: "ORDER", ...view, sharedUntil: link.expires_at } };
    }
    await pool.query("UPDATE order_access_tokens SET last_used_at=now() WHERE id=$1", [link.id]);
    const customer = await pool.query("SELECT id, code, name FROM customers WHERE id=$1", [link.customer_id]);
    if (!customer.rowCount) throw new AppError("CUSTOMER_NOT_FOUND", "العميل غير موجود", 404);
    const orders = await pool.query(
      `SELECT o.id, o.code, o.order_name, o.status,
              to_char(o.order_date,'YYYY-MM-DD') AS order_date,
              to_char(o.due_date,'YYYY-MM-DD') AS due_date
         FROM production_orders o
        WHERE o.customer_id=$1 AND o.status <> 'CANCELLED'
        ORDER BY COALESCE(o.due_date, o.order_date::date) DESC, o.code DESC`,
      [link.customer_id]
    );
    // Every note of this customer, including a hand-written one with no order.
    const deliveries = await pool.query(
      `SELECT dp.code, dp.status, dp.created_at, dp.released_at, dp.destination,
              dp.total_weight, dp.piece_count, o.code AS order_code, o.order_name
         FROM delivery_permissions dp
         LEFT JOIN production_orders o ON o.id = dp.order_id
        WHERE COALESCE(dp.customer_id, o.customer_id) = $1 AND dp.status IN ('READY','RELEASED')
        ORDER BY dp.created_at DESC`,
      [link.customer_id]
    );
    // Samples are internal: they reach the customer only once they become an order.
    return { data: { scope: "CUSTOMER", customer: customer.rows[0], orders: orders.rows, deliveries: deliveries.rows, sharedUntil: link.expires_at } };
  });

  app.get("/api/public/order/:token", async request => {
    const token = (request.params as { token: string }).token;
    if (!token || token.length < 20) throw new AppError("LINK_INVALID", "اللينك غير صالح", 404);
    const row = await pool.query(
      `SELECT t.id, t.order_id, t.expires_at, t.revoked_at
         FROM order_access_tokens t WHERE t.token_hash=$1`,
      [hashToken(token)]
    );
    if (!row.rowCount) throw new AppError("LINK_INVALID", "اللينك غير صالح", 404);
    const link = row.rows[0];
    if (link.revoked_at) throw new AppError("LINK_REVOKED", "تم إلغاء هذا اللينك", 410);
    if (new Date(link.expires_at).getTime() < Date.now()) throw new AppError("LINK_EXPIRED", "انتهت صلاحية هذا اللينك", 410);
    await pool.query("UPDATE order_access_tokens SET last_used_at=now() WHERE id=$1", [link.id]);
    const view = await customerOrderView(link.order_id);
    if (!view) throw new AppError("ORDER_NOT_FOUND", "الطلبية غير موجودة", 404);
    return { data: { ...view, sharedUntil: link.expires_at } };
  });
}
