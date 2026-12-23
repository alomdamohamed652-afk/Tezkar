import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requireAnyPermission } from "../rbac/permission.guard.js";
import { hasPermission } from "../rbac/rbac.service.js";
import { changeBalance, resolveLocation } from "./warehouse.routes.js";
import { adjustStockValueAfterLotConsumption, consumeInventoryLots, createInventoryLot } from "./inventory-lots.service.js";

/**
 * Returns against a delivery note or a receipt note.
 *
 * A return is quantity only. It never carries a price, never posts money, and never edits the note it
 * belongs to. Raising one moves nothing; approving it moves the stock in a single transaction, so a
 * return can never be half applied:
 *
 *   RESTOCK  (delivery only)  the goods come back into the note's warehouse
 *   SUPPLIER (receipt only)   the goods leave stock, back to the supplier
 *   SCRAP                     the goods leave the source warehouse and enter the scrap warehouse
 *   exchange                  the replacement enters stock in the same approval
 *
 * A return cannot exceed what the note delivered or received minus what was already returned
 * (pending and approved both count, so two people cannot return the same carton twice), and it is
 * refused on a cancelled note.
 */

const lineInput = z.object({
  productId: z.string().uuid(),
  quantity: z.number().positive(),
  disposition: z.enum(["RESTOCK", "SUPPLIER", "SCRAP"]),
  scrapWarehouseId: z.string().uuid().nullable().optional(),
  scrapLocationId: z.string().uuid().nullable().optional(),
  replacementProductId: z.string().uuid().nullable().optional(),
  replacementQuantity: z.number().positive().nullable().optional(),
  replacementWarehouseId: z.string().uuid().nullable().optional(),
  replacementLocationId: z.string().uuid().nullable().optional()
});

const raiseSchema = z.object({
  noteType: z.enum(["DELIVERY", "RECEIPT"]),
  noteId: z.string().uuid(),
  reasonCode: z.enum(["WRONG_CUSTOMER", "QUALITY", "DAMAGED", "WRONG_ITEM", "WRONG_SUPPLIER"]),
  reasonNote: z.string().trim().max(1000).nullable().optional(),
  destinationCustomerId: z.string().uuid().nullable().optional(),
  destinationOrderId: z.string().uuid().nullable().optional(),
  lines: z.array(lineInput).min(1).max(100)
});

const reportQuery = z.object({
  noteType: z.enum(["DELIVERY", "RECEIPT"]).optional(),
  status: z.enum(["PENDING", "APPROVED", "REJECTED", "CANCELLED"]).optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  search: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(300).optional()
});

const returnSelect = `
  SELECT r.id,r.code,r.note_type,r.status,r.reason_code,r.reason_note,r.created_at,
         r.delivery_permission_id,r.warehouse_receipt_id,r.order_id,r.customer_id,
         r.destination_customer_id,r.destination_order_id,
         r.decided_by,r.decided_at,r.decision_note,
         COALESCE(dp.code,wr.code) AS note_code,
         COALESCE(c.name,dc.name) AS customer_name,
         dcu.username AS decided_by_username,
         cu.username AS created_by_username,
         ce.full_name AS created_by_name,ce.code AS created_by_code,
         de.full_name AS decided_by_name,de.code AS decided_by_code,
         (SELECT COUNT(*)::int FROM stock_return_lines l WHERE l.return_id=r.id) AS line_count,
         (SELECT COALESCE(SUM(l.quantity),0) FROM stock_return_lines l WHERE l.return_id=r.id) AS total_quantity
    FROM stock_returns r
    LEFT JOIN delivery_permissions dp ON dp.id=r.delivery_permission_id
    LEFT JOIN warehouse_receipts wr ON wr.id=r.warehouse_receipt_id
    LEFT JOIN customers c ON c.id=r.customer_id
    LEFT JOIN customers dc ON dc.id=r.destination_customer_id
    LEFT JOIN users cu ON cu.id=r.created_by
    LEFT JOIN users dcu ON dcu.id=r.decided_by
    LEFT JOIN employees ce ON ce.id=cu.employee_id
    LEFT JOIN employees de ON de.id=dcu.employee_id`;

async function assertScrapTarget(client: import("pg").PoolClient, warehouseId: string, locationId: string) {
  const target = await client.query(
    "SELECT id FROM warehouse_locations WHERE id=$1 AND warehouse_id=$2 AND is_active=TRUE",
    [locationId, warehouseId]
  );
  if (!target.rowCount) throw new AppError("SCRAP_LOCATION_INVALID", "مكان مخزن الهالك غير صحيح", 422);
}

/** Unit cost of the stock that left with this delivery note, from the lots the release consumed. */
async function deliveryUnitCost(client: import("pg").PoolClient, noteId: string, productId: string) {
  const result = await client.query(
    `SELECT COALESCE(SUM(sml.total_cost) / NULLIF(SUM(sml.quantity),0), 0) AS unit_cost
       FROM stock_movement_lots sml
       JOIN stock_movements sm ON sm.id = sml.movement_id
      WHERE sm.reference_type='DELIVERY' AND sm.reference_id=$1
        AND sm.product_id=$2 AND sm.movement_type='OUT'`,
    [noteId, productId]
  );
  const fromLots = Number(result.rows[0]?.unit_cost ?? 0);
  if (fromLots > 0) return fromLots;
  const movement = await client.query(
    `SELECT unit_cost FROM stock_movements
      WHERE reference_type='DELIVERY' AND reference_id=$1 AND product_id=$2 AND movement_type='OUT'
      ORDER BY created_at DESC LIMIT 1`,
    [noteId, productId]
  );
  return Number(movement.rows[0]?.unit_cost ?? 0);
}

export async function stockReturnRoutes(app: FastifyInstance) {
  const canView = {
    preHandler: [authenticateRequest, requireAnyPermission(
      ["deliveries.view", "all"], ["warehouse.receipt.view", "all"], ["warehouse.view", "all"]
    )]
  };

  // ---- the report: one list covering both note types ----
  app.get("/api/stock-returns", canView, async request => {
    const parsed = reportQuery.safeParse(request.query);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات البحث غير صحيحة", 422);
    const params: unknown[] = [];
    const where: string[] = [];
    if (parsed.data.noteType) { params.push(parsed.data.noteType); where.push(`r.note_type=$${params.length}`); }
    if (parsed.data.status) { params.push(parsed.data.status); where.push(`r.status=$${params.length}`); }
    if (parsed.data.from) { params.push(parsed.data.from); where.push(`r.created_at >= $${params.length}::date`); }
    if (parsed.data.to) { params.push(parsed.data.to); where.push(`r.created_at < ($${params.length}::date + 1)`); }
    if (parsed.data.search) {
      params.push("%" + parsed.data.search.trim() + "%");
      where.push(`(r.code ILIKE $${params.length} OR COALESCE(dp.code,'') ILIKE $${params.length} OR COALESCE(wr.code,'') ILIKE $${params.length} OR COALESCE(c.name,'') ILIKE $${params.length})`);
    }
    const limit = parsed.data.limit ?? 200;
    const rows = await pool.query(
      `${returnSelect} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY r.created_at DESC LIMIT ${limit}`,
      params
    );
    return { data: rows.rows };
  });

  // ---- choosing a note in the return form, and what is still returnable on it ----
  app.get("/api/stock-returns/notes", canView, async request => {
    const parsed = z.object({
      noteType: z.enum(["DELIVERY", "RECEIPT"]),
      search: z.string().trim().max(120).optional(),
      limit: z.coerce.number().int().min(1).max(50).optional()
    }).safeParse(request.query);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات البحث غير صحيحة", 422);
    const limit = parsed.data.limit ?? 20;
    const like = "%" + (parsed.data.search ?? "").trim() + "%";
    if (parsed.data.noteType === "DELIVERY") {
      const rows = await pool.query(
        `SELECT dp.id,dp.code,dp.destination AS label,c.name AS customer_name,dp.created_at
           FROM delivery_permissions dp
           LEFT JOIN production_orders o ON o.id=dp.order_id
           LEFT JOIN customers c ON c.id=o.customer_id
          WHERE dp.status='RELEASED'
            AND (dp.code ILIKE $1 OR COALESCE(dp.destination,'') ILIKE $1 OR COALESCE(c.name,'') ILIKE $1)
          ORDER BY dp.created_at DESC LIMIT ${limit}`,
        [like]
      );
      return { data: rows.rows };
    }
    const rows = await pool.query(
      `SELECT wr.id,wr.code,wr.source AS label,wr.receipt_date,wr.created_at
         FROM warehouse_receipts wr
        WHERE wr.status='POSTED'
          AND (wr.code ILIKE $1 OR wr.source ILIKE $1)
        ORDER BY wr.created_at DESC LIMIT ${limit}`,
      [like]
    );
    return { data: rows.rows };
  });

  app.get("/api/stock-returns/note-lines/:noteType/:noteId", canView, async request => {
    const { noteType, noteId } = request.params as { noteType: string; noteId: string };
    if (!["DELIVERY", "RECEIPT"].includes(noteType)) throw new AppError("VALIDATION_ERROR", "نوع الإذن غير معروف", 422);
    const source = noteType === "DELIVERY"
      ? `SELECT l.product_id,l.warehouse_id,l.location_id,l.unit_id,SUM(l.quantity) AS quantity
           FROM delivery_permission_lines l WHERE l.delivery_permission_id=$1
          GROUP BY l.product_id,l.warehouse_id,l.location_id,l.unit_id`
      : `SELECT l.product_id,l.warehouse_id,l.location_id,l.unit_id,SUM(l.quantity) AS quantity
           FROM warehouse_receipt_lines l WHERE l.receipt_id=$1
          GROUP BY l.product_id,l.warehouse_id,l.location_id,l.unit_id`;
    const noteColumn = noteType === "DELIVERY" ? "delivery_permission_id" : "warehouse_receipt_id";
    const rows = await pool.query(
      `WITH source AS (${source})
       SELECT s.product_id,p.name AS product_name,s.warehouse_id,w.name AS warehouse_name,
              s.location_id,loc.name AS location_name,s.unit_id,u.name AS unit_name,
              s.quantity::numeric AS note_quantity,
              COALESCE((SELECT SUM(rl.quantity) FROM stock_return_lines rl
                          JOIN stock_returns r ON r.id=rl.return_id
                         WHERE r.${noteColumn}=$1 AND r.status IN ('PENDING','APPROVED')
                           AND rl.product_id=s.product_id),0)::numeric AS returned_quantity,
              (s.quantity - COALESCE((SELECT SUM(rl.quantity) FROM stock_return_lines rl
                          JOIN stock_returns r ON r.id=rl.return_id
                         WHERE r.${noteColumn}=$1 AND r.status IN ('PENDING','APPROVED')
                           AND rl.product_id=s.product_id),0))::numeric AS remaining_quantity
         FROM source s
         JOIN products p ON p.id=s.product_id
         JOIN warehouses w ON w.id=s.warehouse_id
         JOIN warehouse_locations loc ON loc.id=s.location_id
         JOIN units u ON u.id=s.unit_id
        ORDER BY p.name`,
      [noteId]
    );
    return { data: rows.rows.map(row => ({ ...row, note_quantity: Number(row.note_quantity), returned_quantity: Number(row.returned_quantity), remaining_quantity: Number(row.remaining_quantity) })) };
  });

  // ---- the block on the note screen ----
  app.get("/api/stock-returns/note/:noteType/:noteId", canView, async request => {
    const { noteType, noteId } = request.params as { noteType: string; noteId: string };
    if (!["DELIVERY", "RECEIPT"].includes(noteType)) throw new AppError("VALIDATION_ERROR", "نوع الإذن غير معروف", 422);
    const column = noteType === "DELIVERY" ? "r.delivery_permission_id" : "r.warehouse_receipt_id";
    const rows = await pool.query(`${returnSelect} WHERE ${column}=$1 ORDER BY r.created_at DESC`, [noteId]);
    return { data: rows.rows };
  });

  app.get("/api/stock-returns/:id", canView, async request => {
    const id = (request.params as { id: string }).id;
    const head = await pool.query(`${returnSelect} WHERE r.id=$1`, [id]);
    if (!head.rowCount) throw new AppError("RETURN_NOT_FOUND", "المرتجع غير موجود", 404);
    const lines = await pool.query(
      `SELECT l.id,l.product_id,p.name AS product_name,l.warehouse_id,w.name AS warehouse_name,
              l.location_id,loc.name AS location_name,l.quantity,l.unit_id,u.name AS unit_name,
              l.disposition,l.scrap_warehouse_id,sw.name AS scrap_warehouse_name,
              l.scrap_location_id,sl.name AS scrap_location_name,
              l.replacement_product_id,rp.name AS replacement_product_name,
              l.replacement_quantity,l.replacement_warehouse_id,rw.name AS replacement_warehouse_name,
              l.replacement_location_id,rl.name AS replacement_location_name
         FROM stock_return_lines l
         JOIN products p ON p.id=l.product_id
         JOIN warehouses w ON w.id=l.warehouse_id
         JOIN warehouse_locations loc ON loc.id=l.location_id
         JOIN units u ON u.id=l.unit_id
         LEFT JOIN warehouses sw ON sw.id=l.scrap_warehouse_id
         LEFT JOIN warehouse_locations sl ON sl.id=l.scrap_location_id
         LEFT JOIN products rp ON rp.id=l.replacement_product_id
         LEFT JOIN warehouses rw ON rw.id=l.replacement_warehouse_id
         LEFT JOIN warehouse_locations rl ON rl.id=l.replacement_location_id
        WHERE l.return_id=$1 ORDER BY l.created_at`,
      [id]
    );
    return { data: { ...head.rows[0], lines: lines.rows } };
  });

  // ---- raising a return ----
  app.post("/api/stock-returns", { preHandler: [authenticateRequest] }, async (request, reply) => {
    const parsed = raiseSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات المرتجع غير صحيحة", 422);
    const data = parsed.data;

    const created = await withTransaction(async client => {
      const permission = data.noteType === "DELIVERY" ? "deliveries.return.create" : "warehouse.receipt.return.create";
      if (!(await hasPermission(client, request.user!.userId, permission, "all"))) {
        throw new AppError("FORBIDDEN", "ليس لديك صلاحية إنشاء مرتجع على هذا النوع من الأذونات", 403);
      }

      let orderId: string | null = null;
      let customerId: string | null = null;
      const noteLines = new Map<string, { quantity: number; warehouseId: string; locationId: string; unitId: string }>();

      if (data.noteType === "DELIVERY") {
        const note = await client.query(
          "SELECT id,code,status,order_id FROM delivery_permissions WHERE id=$1 FOR UPDATE",
          [data.noteId]
        );
        if (!note.rowCount) throw new AppError("NOTE_NOT_FOUND", "إذن التسليم غير موجود", 404);
        if (note.rows[0].status === "CANCELLED") throw new AppError("NOTE_CANCELLED", "لا يمكن تسجيل مرتجع على إذن تسليم ملغى", 409);
        if (note.rows[0].status !== "RELEASED") throw new AppError("NOTE_NOT_RELEASED", "لا يمكن تسجيل مرتجع قبل صرف إذن التسليم", 409);
        orderId = note.rows[0].order_id ?? null;
        if (orderId) {
          const order = await client.query("SELECT customer_id FROM production_orders WHERE id=$1", [orderId]);
          customerId = order.rows[0]?.customer_id ?? null;
        }
        const lines = await client.query(
          `SELECT product_id,warehouse_id,location_id,unit_id,SUM(quantity) AS quantity
             FROM delivery_permission_lines WHERE delivery_permission_id=$1
            GROUP BY product_id,warehouse_id,location_id,unit_id`,
          [data.noteId]
        );
        for (const line of lines.rows) {
          noteLines.set(line.product_id, {
            quantity: Number(line.quantity),
            warehouseId: line.warehouse_id,
            locationId: line.location_id,
            unitId: line.unit_id
          });
        }
      } else {
        const note = await client.query(
          "SELECT id,code,status FROM warehouse_receipts WHERE id=$1 FOR UPDATE",
          [data.noteId]
        );
        if (!note.rowCount) throw new AppError("NOTE_NOT_FOUND", "إذن الاستلام غير موجود", 404);
        if (note.rows[0].status === "CANCELLED") throw new AppError("NOTE_CANCELLED", "لا يمكن تسجيل مرتجع على إذن استلام ملغى", 409);
        const lines = await client.query(
          `SELECT product_id,warehouse_id,location_id,unit_id,SUM(quantity) AS quantity
             FROM warehouse_receipt_lines WHERE receipt_id=$1
            GROUP BY product_id,warehouse_id,location_id,unit_id`,
          [data.noteId]
        );
        for (const line of lines.rows) {
          noteLines.set(line.product_id, {
            quantity: Number(line.quantity),
            warehouseId: line.warehouse_id,
            locationId: line.location_id,
            unitId: line.unit_id
          });
        }
      }

      // Already returned against this note, pending or approved: two people cannot return the same
      // carton twice.
      const noteColumn = data.noteType === "DELIVERY" ? "delivery_permission_id" : "warehouse_receipt_id";
      const already = await client.query(
        `SELECT l.product_id, COALESCE(SUM(l.quantity),0) AS quantity
           FROM stock_return_lines l
           JOIN stock_returns r ON r.id=l.return_id
          WHERE r.${noteColumn}=$1 AND r.status IN ('PENDING','APPROVED')
          GROUP BY l.product_id`,
        [data.noteId]
      );
      const returned = new Map<string, number>(already.rows.map(row => [row.product_id as string, Number(row.quantity)]));

      if (data.destinationCustomerId) {
        const customer = await client.query("SELECT 1 FROM customers WHERE id=$1", [data.destinationCustomerId]);
        if (!customer.rowCount) throw new AppError("CUSTOMER_NOT_FOUND", "العميل المقصود غير موجود", 422);
      }
      if (data.destinationOrderId) {
        const order = await client.query("SELECT 1 FROM production_orders WHERE id=$1", [data.destinationOrderId]);
        if (!order.rowCount) throw new AppError("ORDER_NOT_FOUND", "الطلبية المقصودة غير موجودة", 422);
      }

      const prepared: Array<{ line: z.infer<typeof lineInput>; warehouseId: string; locationId: string; unitId: string }> = [];
      for (const line of data.lines) {
        const noteLine = noteLines.get(line.productId);
        if (!noteLine) throw new AppError("PRODUCT_NOT_IN_NOTE", "الصنف ليس ضمن هذا الإذن", 422);
        const allowed = noteLine.quantity - (returned.get(line.productId) ?? 0);
        if (line.quantity > allowed + 1e-9) {
          throw new AppError("RETURN_EXCEEDS_NOTE", "الكمية المرتجعة أكبر من المتبقي في الإذن بعد المرتجعات السابقة", 409);
        }
        if (data.noteType === "DELIVERY" && line.disposition === "SUPPLIER") {
          throw new AppError("DISPOSITION_NOT_ALLOWED", "المرتجع إلى المورد يخص أذونات الاستلام فقط", 422);
        }
        if (data.noteType === "RECEIPT" && line.disposition === "RESTOCK") {
          throw new AppError("DISPOSITION_NOT_ALLOWED", "إعادة الصنف للمخزن تخص أذونات التسليم فقط", 422);
        }
        if (line.disposition === "SCRAP") {
          if (!line.scrapWarehouseId || !line.scrapLocationId) throw new AppError("SCRAP_TARGET_REQUIRED", "حدد مخزن ومكان الهالك", 422);
          await assertScrapTarget(client, line.scrapWarehouseId, line.scrapLocationId);
        }
        if (line.replacementProductId) {
          if (!line.replacementQuantity || !line.replacementWarehouseId || !line.replacementLocationId) {
            throw new AppError("REPLACEMENT_INCOMPLETE", "البديل يحتاج صنفًا وكمية ومخزنًا ومكانًا", 422);
          }
          const replacement = await client.query("SELECT 1 FROM products WHERE id=$1 AND is_active=TRUE AND track_inventory=TRUE", [line.replacementProductId]);
          if (!replacement.rowCount) throw new AppError("PRODUCT_NOT_FOUND", "الصنف البديل غير موجود أو غير متابع مخزنيًا", 422);
          await assertScrapTarget(client, line.replacementWarehouseId, line.replacementLocationId);
        }
        prepared.push({ line, warehouseId: noteLine.warehouseId, locationId: noteLine.locationId, unitId: noteLine.unitId });
      }

      const inserted = await client.query(
        `INSERT INTO stock_returns(note_type,delivery_permission_id,warehouse_receipt_id,order_id,customer_id,
                                   destination_customer_id,destination_order_id,reason_code,reason_note,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [
          data.noteType,
          data.noteType === "DELIVERY" ? data.noteId : null,
          data.noteType === "RECEIPT" ? data.noteId : null,
          orderId, customerId,
          data.destinationCustomerId ?? null, data.destinationOrderId ?? null,
          data.reasonCode, data.reasonNote ?? null, request.user!.userId
        ]
      );
      const row = inserted.rows[0];
      for (const item of prepared) {
        await client.query(
          `INSERT INTO stock_return_lines(return_id,product_id,warehouse_id,location_id,quantity,unit_id,disposition,
                                          scrap_warehouse_id,scrap_location_id,replacement_product_id,replacement_quantity,
                                          replacement_warehouse_id,replacement_location_id)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            row.id, item.line.productId, item.warehouseId, item.locationId, item.line.quantity, item.unitId,
            item.line.disposition, item.line.scrapWarehouseId ?? null, item.line.scrapLocationId ?? null,
            item.line.replacementProductId ?? null, item.line.replacementQuantity ?? null,
            item.line.replacementWarehouseId ?? null, item.line.replacementLocationId ?? null
          ]
        );
      }
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "raise_return", module: "warehouse", entityType: "stock_return", entityId: row.id,
        afterData: { note_type: data.noteType, note_id: data.noteId, reason: data.reasonCode, lines: prepared.map(item => ({ product_id: item.line.productId, quantity: item.line.quantity, disposition: item.line.disposition })) },
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return row;
    });
    return reply.code(201).send({ data: created });
  });

  // ---- approving a return: this is the step that moves stock ----
  app.post("/api/stock-returns/:id/approve", { preHandler: [authenticateRequest] }, async request => {
    const id = (request.params as { id: string }).id;
    const note = z.object({ note: z.string().trim().max(1000).nullable().optional() }).safeParse(request.body ?? {});
    if (!note.success) throw new AppError("VALIDATION_ERROR", "بيانات غير صحيحة", 422);

    return withTransaction(async client => {
      const found = await client.query("SELECT * FROM stock_returns WHERE id=$1 FOR UPDATE", [id]);
      if (!found.rowCount) throw new AppError("RETURN_NOT_FOUND", "المرتجع غير موجود", 404);
      const head = found.rows[0];
      const permission = head.note_type === "DELIVERY" ? "deliveries.return.approve" : "warehouse.receipt.return.approve";
      if (!(await hasPermission(client, request.user!.userId, permission, "all"))) {
        throw new AppError("FORBIDDEN", "ليس لديك صلاحية اعتماد هذا النوع من المرتجعات", 403);
      }
      if (head.status !== "PENDING") throw new AppError("RETURN_NOT_PENDING", "لا يمكن اعتماد مرتجع ليس في انتظار الاعتماد", 409);
      if (head.created_by === request.user!.userId) {
        throw new AppError("RETURN_SELF_APPROVAL", "لا يمكن اعتماد مرتجع أنشأته أنت؛ يعتمده شخص آخر", 403);
      }

      const lines = await client.query("SELECT * FROM stock_return_lines WHERE return_id=$1 ORDER BY created_at", [id]);
      for (const line of lines.rows) {
        const quantity = Number(line.quantity);
        const unitCost = head.note_type === "DELIVERY"
          ? await deliveryUnitCost(client, head.delivery_permission_id, line.product_id)
          : null;

        if (line.disposition === "RESTOCK") {
          const cost = unitCost ?? 0;
          await changeBalance(client, line.product_id, line.warehouse_id, line.location_id, quantity, cost);
          const movement = await client.query(
            `INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,order_id,reference_type,reference_id,notes,created_by)
             VALUES('RETURN',$1,$2,$3,$4,$5,$6,$7,$8,'STOCK_RETURN',$9,$10,$11) RETURNING id`,
            [line.product_id, line.warehouse_id, line.location_id, quantity, line.unit_id, cost, cost * quantity,
              head.order_id, id, "مرتجع إذن تسليم " + String(head.code), request.user!.userId]
          );
          await createInventoryLot(client, {
            productId: line.product_id, warehouseId: line.warehouse_id, locationId: line.location_id,
            quantity, unitCost: cost, sourceType: "RETURN", sourceId: id, costConfirmed: true,
            stockMovementId: movement.rows[0].id
          });
        } else {
          // SUPPLIER and SCRAP both leave the source warehouse through the costed lots.
          await changeBalance(client, line.product_id, line.warehouse_id, line.location_id, -quantity);
          const out = await client.query(
            `INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,order_id,reference_type,reference_id,scrap_origin_type,scrap_origin_reference,notes,created_by)
             VALUES('RETURN',$1,$2,$3,$4,$5,0,0,$6,'STOCK_RETURN',$7,$8,$9,$10,$11) RETURNING id`,
            [line.product_id, line.warehouse_id, line.location_id, quantity, line.unit_id, head.order_id, id,
              line.disposition === "SCRAP" ? "OTHER" : null,
              line.disposition === "SCRAP" ? "مرتجع تالف " + String(head.code) : null,
              line.disposition === "SCRAP" ? "مرتجع تالف من إذن " + String(head.code) : "مرتجع إلى المورد من إذن " + String(head.code),
              request.user!.userId]
          );
          const consumed = await consumeInventoryLots(client, {
            movementId: out.rows[0].id, productId: line.product_id, warehouseId: line.warehouse_id,
            locationId: line.location_id, quantity
          });
          await adjustStockValueAfterLotConsumption(client, line.product_id, line.warehouse_id, line.location_id, consumed.totalCost);
          await client.query("UPDATE stock_movements SET unit_cost=$1,total_cost=$2 WHERE id=$3", [consumed.unitCost, consumed.totalCost, out.rows[0].id]);

          if (line.disposition === "SCRAP") {
            const scrapCost = consumed.unitCost;
            await changeBalance(client, line.product_id, line.scrap_warehouse_id, line.scrap_location_id, quantity, scrapCost);
            const into = await client.query(
              `INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,order_id,reference_type,reference_id,scrap_origin_type,scrap_origin_reference,notes,created_by)
               VALUES('TRANSFER_IN',$1,$2,$3,$4,$5,$6,$7,$8,'STOCK_RETURN',$9,'OTHER',$10,$11,$12) RETURNING id`,
              [line.product_id, line.scrap_warehouse_id, line.scrap_location_id, quantity, line.unit_id, scrapCost, scrapCost * quantity,
                head.order_id, id, "مرتجع تالف " + String(head.code), "استلام الهالك من المرتجع " + String(head.code), request.user!.userId]
            );
            await createInventoryLot(client, {
              productId: line.product_id, warehouseId: line.scrap_warehouse_id, locationId: line.scrap_location_id,
              quantity, unitCost: scrapCost, sourceType: "RETURN", sourceId: id, costConfirmed: true,
              stockMovementId: into.rows[0].id
            });
          }
        }

        if (line.replacement_product_id) {
          const replacementQuantity = Number(line.replacement_quantity);
          const cost = unitCost ?? 0;
          await changeBalance(client, line.replacement_product_id, line.replacement_warehouse_id, line.replacement_location_id, replacementQuantity, cost);
          const movement = await client.query(
            `INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,order_id,reference_type,reference_id,notes,created_by)
             VALUES('RETURN',$1,$2,$3,$4,$5,$6,$7,$8,'STOCK_RETURN',$9,$10,$11) RETURNING id`,
            [line.replacement_product_id, line.replacement_warehouse_id, line.replacement_location_id, replacementQuantity,
              line.unit_id, cost, cost * replacementQuantity, head.order_id, id,
              "بديل ضمن المرتجع " + String(head.code), request.user!.userId]
          );
          await createInventoryLot(client, {
            productId: line.replacement_product_id, warehouseId: line.replacement_warehouse_id,
            locationId: line.replacement_location_id, quantity: replacementQuantity, unitCost: cost,
            sourceType: "RETURN", sourceId: id, costConfirmed: true, stockMovementId: movement.rows[0].id
          });
        }
      }

      const updated = await client.query(
        "UPDATE stock_returns SET status='APPROVED',decided_by=$1,decided_at=now(),decision_note=$2 WHERE id=$3 RETURNING *",
        [request.user!.userId, note.data?.note ?? null, id]
      );
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "approve_return", module: "warehouse", entityType: "stock_return", entityId: id,
        beforeData: { status: head.status }, afterData: updated.rows[0],
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return { data: updated.rows[0] };
    });
  });

  app.post("/api/stock-returns/:id/reject", { preHandler: [authenticateRequest] }, async request => {
    const id = (request.params as { id: string }).id;
    const parsed = z.object({ note: z.string().trim().min(2).max(1000) }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "اكتب سبب الرفض", 422);
    return withTransaction(async client => {
      const found = await client.query("SELECT * FROM stock_returns WHERE id=$1 FOR UPDATE", [id]);
      if (!found.rowCount) throw new AppError("RETURN_NOT_FOUND", "المرتجع غير موجود", 404);
      const head = found.rows[0];
      const permission = head.note_type === "DELIVERY" ? "deliveries.return.approve" : "warehouse.receipt.return.approve";
      if (!(await hasPermission(client, request.user!.userId, permission, "all"))) {
        throw new AppError("FORBIDDEN", "ليس لديك صلاحية مراجعة هذا النوع من المرتجعات", 403);
      }
      if (head.status !== "PENDING") throw new AppError("RETURN_NOT_PENDING", "المرتجع ليس في انتظار المراجعة", 409);
      const updated = await client.query(
        "UPDATE stock_returns SET status='REJECTED',decided_by=$1,decided_at=now(),decision_note=$2 WHERE id=$3 RETURNING *",
        [request.user!.userId, parsed.data.note, id]
      );
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "reject_return", module: "warehouse", entityType: "stock_return", entityId: id,
        beforeData: { status: head.status }, afterData: updated.rows[0],
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return { data: updated.rows[0] };
    });
  });

  // Withdrawing your own return before anyone decided it.
  app.post("/api/stock-returns/:id/cancel", { preHandler: [authenticateRequest] }, async request => {
    const id = (request.params as { id: string }).id;
    return withTransaction(async client => {
      const found = await client.query("SELECT * FROM stock_returns WHERE id=$1 FOR UPDATE", [id]);
      if (!found.rowCount) throw new AppError("RETURN_NOT_FOUND", "المرتجع غير موجود", 404);
      const head = found.rows[0];
      if (head.status !== "PENDING") throw new AppError("RETURN_NOT_PENDING", "لا يمكن إلغاء مرتجع تمت مراجعته", 409);
      const isOwner = head.created_by === request.user!.userId;
      const permission = head.note_type === "DELIVERY" ? "deliveries.return.approve" : "warehouse.receipt.return.approve";
      if (!isOwner && !(await hasPermission(client, request.user!.userId, permission, "all"))) {
        throw new AppError("FORBIDDEN", "يمكنك إلغاء مرتجعاتك فقط", 403);
      }
      const updated = await client.query(
        "UPDATE stock_returns SET status='CANCELLED',decided_by=$1,decided_at=now() WHERE id=$2 RETURNING *",
        [request.user!.userId, id]
      );
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "cancel_return", module: "warehouse", entityType: "stock_return", entityId: id,
        beforeData: { status: head.status }, afterData: updated.rows[0],
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return { data: updated.rows[0] };
    });
  });

  // ---- cancelling a receipt note: the stock it brought in leaves again ----
  app.post("/api/warehouse/receipts/:id/cancel", { preHandler: [authenticateRequest] }, async request => {
    const id = (request.params as { id: string }).id;
    const parsed = z.object({ reason: z.string().trim().min(2).max(1000) }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "سبب الإلغاء مطلوب", 422);
    return withTransaction(async client => {
      if (!(await hasPermission(client, request.user!.userId, "warehouse.receipt.cancel", "all"))) {
        throw new AppError("FORBIDDEN", "ليس لديك صلاحية إلغاء أذون الاستلام", 403);
      }
      const found = await client.query("SELECT * FROM warehouse_receipts WHERE id=$1 FOR UPDATE", [id]);
      if (!found.rowCount) throw new AppError("RECEIPT_NOT_FOUND", "إذن الاستلام غير موجود", 404);
      if (found.rows[0].status === "CANCELLED") throw new AppError("RECEIPT_ALREADY_CANCELLED", "إذن الاستلام ملغى بالفعل", 409);
      const pendingReturns = await client.query(
        "SELECT 1 FROM stock_returns WHERE warehouse_receipt_id=$1 AND status='PENDING' LIMIT 1",
        [id]
      );
      if (pendingReturns.rowCount) throw new AppError("RECEIPT_HAS_PENDING_RETURN", "يوجد مرتجع في انتظار الاعتماد على هذا الإذن", 409);

      const lines = await client.query("SELECT * FROM warehouse_receipt_lines WHERE receipt_id=$1 ORDER BY id", [id]);
      for (const line of lines.rows) {
        const quantity = Number(line.quantity);
        await changeBalance(client, line.product_id, line.warehouse_id, line.location_id, -quantity);
        const out = await client.query(
          `INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,reference_type,reference_id,notes,created_by)
           VALUES('OUT',$1,$2,$3,$4,$5,0,0,'RECEIPT_CANCEL',$6,$7,$8) RETURNING id`,
          [line.product_id, line.warehouse_id, line.location_id, quantity, line.unit_id, id,
            "إلغاء إذن استلام " + String(found.rows[0].code), request.user!.userId]
        );
        const consumed = await consumeInventoryLots(client, {
          movementId: out.rows[0].id, productId: line.product_id, warehouseId: line.warehouse_id,
          locationId: line.location_id, quantity
        });
        await adjustStockValueAfterLotConsumption(client, line.product_id, line.warehouse_id, line.location_id, consumed.totalCost);
        await client.query("UPDATE stock_movements SET unit_cost=$1,total_cost=$2 WHERE id=$3", [consumed.unitCost, consumed.totalCost, out.rows[0].id]);
      }
      const updated = await client.query(
        "UPDATE warehouse_receipts SET status='CANCELLED',cancelled_at=now(),cancelled_by=$1,cancel_reason=$2 WHERE id=$3 RETURNING *",
        [request.user!.userId, parsed.data.reason, id]
      );
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "cancel", module: "warehouse", entityType: "warehouse_receipt", entityId: id,
        beforeData: { status: found.rows[0].status }, afterData: updated.rows[0], metadata: { reason: parsed.data.reason },
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return { data: updated.rows[0] };
    });
  });
}
