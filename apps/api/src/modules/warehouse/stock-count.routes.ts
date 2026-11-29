import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requirePermission } from "../rbac/permission.guard.js";
import { assertAccountingPeriodOpen } from "../accounting/period-lock.service.js";
import { adjustStockValueAfterLotConsumption, consumeInventoryLots, createInventoryLot } from "./inventory-lots.service.js";
import { canViewWarehouseCosts, changeBalance, resolveLocation } from "./warehouse.routes.js";

type Queryable = Pick<PoolClient, "query">;

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const r4 = (n: number) => Math.round(n * 1e4) / 1e4;

const allocationSchema = z.object({
  orderId: z.string().uuid(),
  quantity: z.number().positive(),
  unitPrice: z.number().nonnegative().nullable().optional()
});
const lineSchema = z.object({
  productId: z.string().uuid(),
  locationId: z.string().uuid().nullable().optional(),
  systemQty: z.number().nonnegative().nullable().optional(),
  countedQty: z.number().nonnegative(),
  allocations: z.array(allocationSchema).max(100).default([])
});
const countSchema = z.object({
  warehouseId: z.string().uuid(),
  notes: z.string().trim().max(500).nullable().optional(),
  lines: z.array(lineSchema).min(1).max(500)
});

type PlanAllocation = {
  orderId: string; orderCode: string; quantity: number; unitPrice: number;
  originalPrice: number | null; reversibleQty: number | null;
  lotCost: number; priceDifference: number;
};
type PlanLine = {
  productId: string; productName: string; locationId: string; locationCode: string;
  systemQty: number; countedQty: number; diffQty: number; kind: "SHORTAGE" | "SURPLUS" | "NONE";
  stockAvgCost: number; allocations: PlanAllocation[]; allocatedQty: number; problems: string[];
};

async function orderWithdrawalRows(db: Queryable, productId: string, includeAll = false) {
  const r = await db.query(
    `SELECT o.id AS order_id,o.code AS order_code,o.order_name,o.status,
            COALESCE(w.qty,0) AS withdrawn_qty,COALESCE(w.cost,0) AS withdrawn_cost,
            COALESCE(rv.qty,0) AS reversed_qty
       FROM production_orders o
       LEFT JOIN (SELECT order_id,SUM(quantity) AS qty,SUM(total_cost) AS cost FROM stock_movements
                   WHERE product_id=$1 AND movement_type='OUT' AND reference_type IS DISTINCT FROM 'DELIVERY' AND order_id IS NOT NULL
                   GROUP BY order_id) w ON w.order_id=o.id
       LEFT JOIN (SELECT a.order_id,SUM(a.quantity) AS qty FROM stock_count_allocations a
                    JOIN stock_count_lines l ON l.id=a.line_id
                   WHERE l.product_id=$1 AND a.kind='SURPLUS_REVERSAL' GROUP BY a.order_id) rv ON rv.order_id=o.id
      WHERE ${includeAll ? "o.status<>'CANCELLED'" : "COALESCE(w.qty,0)>0"}
      ORDER BY o.code DESC LIMIT 300`,
    [productId]
  );
  return r.rows.map(x => {
    const withdrawn = Number(x.withdrawn_qty), cost = Number(x.withdrawn_cost), reversed = Number(x.reversed_qty);
    return {
      order_id: x.order_id as string, order_code: x.order_code as string, order_name: x.order_name as string | null, status: x.status as string,
      withdrawn_qty: r6(withdrawn), reversed_qty: r6(reversed), reversible_qty: r6(Math.max(0, withdrawn - reversed)),
      original_price: withdrawn > 0 ? r4(cost / withdrawn) : 0
    };
  });
}

async function buildPlan(db: Queryable, input: z.infer<typeof countSchema>, lockBalances: boolean) {
  const wh = await db.query("SELECT id,name FROM warehouses WHERE id=$1", [input.warehouseId]);
  if (!wh.rowCount) throw new AppError("WAREHOUSE_NOT_FOUND", "المخزن غير موجود", 422);
  const seen = new Set<string>();
  const lines: PlanLine[] = [];
  for (const line of input.lines) {
    const product = await db.query(
      "SELECT id,name,unit_id FROM products WHERE id=$1 AND is_active=TRUE AND track_inventory=TRUE", [line.productId]);
    if (!product.rowCount) throw new AppError("PRODUCT_NOT_FOUND", "المنتج غير موجود أو غير متابع مخزنيًا", 422);
    const locationId = await resolveLocation(db as PoolClient, input.warehouseId, line.locationId ?? null);
    const key = line.productId + ":" + locationId;
    if (seen.has(key)) throw new AppError("DUPLICATE_COUNT_LINE", "نفس المنتج والمكان مكرر في الجرد", 422);
    seen.add(key);
    const loc = await db.query("SELECT code FROM warehouse_locations WHERE id=$1", [locationId]);
    const bal = await db.query(
      `SELECT quantity,avg_unit_cost FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3${lockBalances ? " FOR UPDATE" : ""}`,
      [line.productId, input.warehouseId, locationId]);
    const systemQty = r6(Number(bal.rows[0]?.quantity ?? 0));
    const stockAvgCost = Number(bal.rows[0]?.avg_unit_cost ?? 0);
    const countedQty = r6(line.countedQty);
    const diffQty = r6(countedQty - systemQty);
    const problems: string[] = [];
    if (line.systemQty != null && Math.abs(line.systemQty - systemQty) > 1e-6) {
      problems.push("STALE_SYSTEM_QTY:رصيد النظام اتغير من بعد ما فتحت الجرد (كان " + line.systemQty + " وبقى " + systemQty + "). حدّث الصفحة.");
    }
    const kind: PlanLine["kind"] = diffQty < 0 ? "SHORTAGE" : diffQty > 0 ? "SURPLUS" : "NONE";
    const allocations: PlanAllocation[] = [];
    let allocatedQty = 0;
    if (kind === "NONE") {
      if (line.allocations.length) problems.push("NO_DIFF:لا يوجد فرق في هذا المنتج فلا تحدد طلبيات له");
    } else {
      const withdrawals = new Map((await orderWithdrawalRows(db, line.productId)).map(x => [x.order_id, x]));
      // FIFO simulation for shortage cost (read-only estimate; the real posting consumes the same lots).
      let fifo: { remaining: number; unit_cost: number }[] = [];
      if (kind === "SHORTAGE") {
        const lots = await db.query(
          `SELECT remaining_quantity,unit_cost FROM inventory_lots WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3 AND remaining_quantity>0 AND cost_confirmed=TRUE ORDER BY created_at ASC,id ASC`,
          [line.productId, input.warehouseId, locationId]);
        fifo = lots.rows.map(x => ({ remaining: Number(x.remaining_quantity), unit_cost: Number(x.unit_cost) }));
      }
      const usedByOrder = new Map<string, number>();
      for (const a of line.allocations) {
        const qty = r6(a.quantity);
        const order = await db.query("SELECT id,code,status FROM production_orders WHERE id=$1", [a.orderId]);
        if (!order.rowCount) { problems.push("ORDER_NOT_FOUND:الطلبية غير موجودة"); continue; }
        if (order.rows[0].status === "CANCELLED") { problems.push("ORDER_CANCELLED:الطلبية " + order.rows[0].code + " ملغاة"); continue; }
        const w = withdrawals.get(a.orderId);
        allocatedQty = r6(allocatedQty + qty);
        if (kind === "SHORTAGE") {
          const cap = w ? w.withdrawn_qty : 0;
          const used = r6((usedByOrder.get(a.orderId) ?? 0) + qty);
          usedByOrder.set(a.orderId, used);
          if (used > cap + 1e-9) problems.push("OVER_WITHDRAWN:الطلبية " + order.rows[0].code + " سحبت " + cap + " فقط من هذا الصنف، لا يمكن تحميل نقص أكبر منها");
          let need = qty, cost = 0;
          for (const lot of fifo) {
            if (need <= 1e-9) break;
            const take = Math.min(need, lot.remaining);
            lot.remaining -= take; cost += take * lot.unit_cost; need -= take;
          }
          if (need > 1e-9) problems.push("LOTS_INSUFFICIENT:رصيد دفعات التكلفة لا يكفي لخصم النقص في " + productNameSafe(product.rows[0].name));
          allocations.push({ orderId: a.orderId, orderCode: order.rows[0].code, quantity: qty, unitPrice: qty > 0 ? r4(cost / qty) : 0,
            originalPrice: w ? w.original_price : null, reversibleQty: null, lotCost: r4(cost), priceDifference: 0 });
        } else {
          const original = w ? w.original_price : null;
          const price = a.unitPrice != null ? a.unitPrice : original;
          if (price == null) { problems.push("PRICE_REQUIRED:الطلبية " + order.rows[0].code + " لم تسحب هذا المنتج، حدد سعر العكس يدويًا"); continue; }
          if (price <= 0) { problems.push("PRICE_REQUIRED:سعر العكس لازم يكون أكبر من صفر"); continue; }
          const used = (usedByOrder.get(a.orderId) ?? 0) + qty;
          usedByOrder.set(a.orderId, used);
          const reversible = w ? w.reversible_qty : 0;
          if (used - reversible > 1e-9) {
            problems.push("REVERSAL_EXCEEDS_WITHDRAWN:الطلبية " + order.rows[0].code + " سحبت (صافي) " + reversible + " فقط، لا يمكن عكس " + used);
          }
          allocations.push({ orderId: a.orderId, orderCode: order.rows[0].code, quantity: qty, unitPrice: r4(price),
            originalPrice: original, reversibleQty: reversible, lotCost: r4(qty * price),
            priceDifference: original == null ? 0 : r4((price - original) * qty) });
        }
      }
      if (Math.abs(allocatedQty - Math.abs(diffQty)) > 1e-6) {
        problems.push("ALLOCATION_MISMATCH:مجموع الكميات الموزعة على الطلبيات (" + allocatedQty + ") لازم يساوي الفرق (" + Math.abs(diffQty) + ")");
      }
    }
    lines.push({ productId: line.productId, productName: product.rows[0].name, locationId, locationCode: loc.rows[0]?.code ?? "",
      systemQty, countedQty, diffQty, kind, stockAvgCost: r4(stockAvgCost), allocations, allocatedQty, problems });
  }
  return { warehouse: wh.rows[0] as { id: string; name: string }, lines };
}

function productNameSafe(name: string) { return String(name).slice(0, 80); }

function summarize(lines: PlanLine[]) {
  let shortageCost = 0, reversalValue = 0, priceDifference = 0, problems = 0;
  for (const l of lines) {
    problems += l.problems.length;
    for (const a of l.allocations) {
      if (l.kind === "SHORTAGE") shortageCost += a.lotCost;
      else { reversalValue += a.lotCost; priceDifference += a.priceDifference; }
    }
  }
  return { shortageCost: r4(shortageCost), reversalValue: r4(reversalValue), priceDifference: r4(priceDifference), problems };
}

async function requireCostAccess(userId: string, roleCodes: string[]) {
  if (!(await canViewWarehouseCosts(userId, roleCodes)))
    throw new AppError("WAREHOUSE_COST_PERMISSION_REQUIRED", "الجرد بيعرض الأسعار فهو متاح للمخولين ماليًا فقط", 403);
}

export async function stockCountRoutes(app: FastifyInstance) {
  const guard = [authenticateRequest, requirePermission("warehouse.move")];

  app.get("/api/warehouse/stock-counts/sheet", { preHandler: guard }, async (request) => {
    await requireCostAccess(request.user!.userId, request.user!.roleCodes);
    const q = z.object({ warehouseId: z.string().uuid(), search: z.string().trim().max(80).optional() }).safeParse(request.query);
    if (!q.success) throw new AppError("VALIDATION_ERROR", "المخزن مطلوب", 422);
    const search = q.data.search ? "%" + q.data.search.replace(/[%_]/g, "") + "%" : null;
    const r = await pool.query(
      `SELECT p.id AS product_id,p.code AS product_code,p.name AS product_name,u.name AS unit_name,
              sb.location_id,wl.code AS location_code,COALESCE(sb.quantity,0) AS system_qty,COALESCE(sb.avg_unit_cost,0) AS avg_unit_cost
         FROM products p JOIN units u ON u.id=p.unit_id
         LEFT JOIN stock_balances sb ON sb.product_id=p.id AND sb.warehouse_id=$1
         LEFT JOIN warehouse_locations wl ON wl.id=sb.location_id
        WHERE p.is_active=TRUE AND p.track_inventory=TRUE AND ($2::text IS NULL OR p.name ILIKE $2 OR p.code ILIKE $2)
          AND (sb.product_id IS NOT NULL OR $2::text IS NOT NULL)
        ORDER BY p.name,wl.code LIMIT 500`, [q.data.warehouseId, search]);
    return { data: r.rows.map(x => ({ ...x, system_qty: Number(x.system_qty), avg_unit_cost: Number(x.avg_unit_cost) })) };
  });

  app.get("/api/warehouse/stock-counts/order-withdrawals", { preHandler: guard }, async (request) => {
    await requireCostAccess(request.user!.userId, request.user!.roleCodes);
    const q = z.object({ productId: z.string().uuid(), includeAll: z.string().optional() }).safeParse(request.query);
    if (!q.success) throw new AppError("VALIDATION_ERROR", "المنتج مطلوب", 422);
    return { data: await orderWithdrawalRows(pool, q.data.productId, q.data.includeAll === "1") };
  });

  app.post("/api/warehouse/stock-counts/preview", { preHandler: guard }, async (request) => {
    await requireCostAccess(request.user!.userId, request.user!.roleCodes);
    const p = countSchema.safeParse(request.body);
    if (!p.success) throw new AppError("VALIDATION_ERROR", "بيانات الجرد غير صحيحة", 422);
    const plan = await buildPlan(pool, p.data, false);
    return { data: { warehouse: plan.warehouse, lines: plan.lines, summary: summarize(plan.lines) } };
  });

  app.post("/api/warehouse/stock-counts", { preHandler: guard }, async (request, reply) => {
    await requireCostAccess(request.user!.userId, request.user!.roleCodes);
    const p = countSchema.safeParse(request.body);
    if (!p.success) throw new AppError("VALIDATION_ERROR", "بيانات الجرد غير صحيحة", 422);
    const result = await withTransaction(async client => {
      await assertAccountingPeriodOpen(client, new Date().toISOString().slice(0, 10));
      // Same lock order as stock movements: products first (sorted), then balance rows.
      const ids = [...new Set(p.data.lines.map(l => l.productId))].sort();
      await client.query("SELECT id FROM products WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [ids]);
      const orderIds = [...new Set(p.data.lines.flatMap(l => l.allocations.map(a => a.orderId)))].sort();
      if (orderIds.length) await client.query("SELECT id FROM production_orders WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [orderIds]);
      const plan = await buildPlan(client, p.data, true);
      const bad = plan.lines.flatMap(l => l.problems.map(m => l.productName + ": " + m.split(":").slice(1).join(":")));
      if (bad.length) throw new AppError("STOCK_COUNT_INVALID", bad.slice(0, 5).join(" | "), 409);
      const count = await client.query(
        "INSERT INTO stock_counts(warehouse_id,notes,created_by) VALUES($1,$2,$3) RETURNING id,code,count_date,created_at",
        [p.data.warehouseId, p.data.notes ?? null, request.user!.userId]);
      const countId = count.rows[0].id as string;
      const movementIds: string[] = [];
      for (const l of plan.lines) {
        const unit = await client.query("SELECT unit_id FROM products WHERE id=$1", [l.productId]);
        const lineRow = await client.query(
          "INSERT INTO stock_count_lines(count_id,product_id,location_id,system_qty,counted_qty,diff_qty) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
          [countId, l.productId, l.locationId, l.systemQty, l.countedQty, l.diffQty]);
        const lineId = lineRow.rows[0].id as string;
        for (const a of l.allocations) {
          if (l.kind === "SHORTAGE") {
            await changeBalance(client, l.productId, p.data.warehouseId, l.locationId, -a.quantity, null);
            const mv = await client.query(
              `INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,notes,created_by,order_id,reference_type,reference_id)
               VALUES('OUT',$1,$2,$3,$4,$5,0,0,$6,$7,$8,'STOCK_COUNT',$9) RETURNING id`,
              [l.productId, p.data.warehouseId, l.locationId, a.quantity, unit.rows[0].unit_id, "نقص جرد " + count.rows[0].code, request.user!.userId, a.orderId, countId]);
            const consumed = await consumeInventoryLots(client, { movementId: mv.rows[0].id, productId: l.productId, warehouseId: p.data.warehouseId, locationId: l.locationId, quantity: a.quantity });
            await client.query("UPDATE stock_movements SET unit_cost=$1,total_cost=$2 WHERE id=$3", [consumed.unitCost, consumed.totalCost, mv.rows[0].id]);
            await adjustStockValueAfterLotConsumption(client, l.productId, p.data.warehouseId, l.locationId, consumed.totalCost);
            await client.query(
              "INSERT INTO stock_count_allocations(count_id,line_id,order_id,kind,quantity,unit_price,lot_cost,stock_movement_id) VALUES($1,$2,$3,'SHORTAGE',$4,$5,$6,$7)",
              [countId, lineId, a.orderId, a.quantity, consumed.unitCost, consumed.totalCost, mv.rows[0].id]);
            movementIds.push(mv.rows[0].id);
          } else {
            await changeBalance(client, l.productId, p.data.warehouseId, l.locationId, a.quantity, a.unitPrice);
            const mv = await client.query(
              `INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,notes,created_by,reference_type,reference_id)
               VALUES('ADJUSTMENT',$1,$2,$3,$4,$5,$6,$7,$8,$9,'ADJUSTMENT_IN',$10) RETURNING id`,
              [l.productId, p.data.warehouseId, l.locationId, a.quantity, unit.rows[0].unit_id, a.unitPrice, a.quantity * a.unitPrice, "زيادة جرد " + count.rows[0].code + " عُكست على الطلبية " + a.orderCode, request.user!.userId, countId]);
            await createInventoryLot(client, { productId: l.productId, warehouseId: p.data.warehouseId, locationId: l.locationId, quantity: a.quantity, unitCost: a.unitPrice, sourceType: "ADJUSTMENT", sourceId: mv.rows[0].id, costConfirmed: true, stockMovementId: mv.rows[0].id });
            await client.query(
              "INSERT INTO stock_count_allocations(count_id,line_id,order_id,kind,quantity,unit_price,lot_cost,stock_movement_id) VALUES($1,$2,$3,'SURPLUS_REVERSAL',$4,$5,$6,$7)",
              [countId, lineId, a.orderId, a.quantity, a.unitPrice, a.quantity * a.unitPrice, mv.rows[0].id]);
            movementIds.push(mv.rows[0].id);
          }
        }
      }
      const summary = summarize(plan.lines);
      await writeAudit(client, { actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId, action: "create", module: "warehouse",
        entityType: "stock_count", entityId: countId, afterData: { count: count.rows[0], summary, movementIds }, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null });
      return { count: count.rows[0], warehouse: plan.warehouse, lines: plan.lines, summary };
    });
    return reply.code(201).send({ data: result });
  });

  app.get("/api/warehouse/stock-counts", { preHandler: guard }, async (request) => {
    await requireCostAccess(request.user!.userId, request.user!.roleCodes);
    const r = await pool.query(
      `SELECT c.id,c.code,c.count_date,c.created_at,c.notes,w.name AS warehouse_name,
              (SELECT COUNT(*) FROM stock_count_lines l WHERE l.count_id=c.id) AS line_count
         FROM stock_counts c JOIN warehouses w ON w.id=c.warehouse_id ORDER BY c.created_at DESC LIMIT 100`);
    return { data: r.rows };
  });

  app.get("/api/warehouse/stock-counts/:id", { preHandler: guard }, async (request) => {
    await requireCostAccess(request.user!.userId, request.user!.roleCodes);
    const id = (request.params as { id: string }).id;
    if (!z.string().uuid().safeParse(id).success) throw new AppError("VALIDATION_ERROR", "رقم الجرد غير صحيح", 422);
    const head = await pool.query("SELECT c.*,w.name AS warehouse_name FROM stock_counts c JOIN warehouses w ON w.id=c.warehouse_id WHERE c.id=$1", [id]);
    if (!head.rowCount) throw new AppError("STOCK_COUNT_NOT_FOUND", "الجرد غير موجود", 404);
    const lines = await pool.query(
      `SELECT l.id,l.product_id,p.name AS product_name,l.system_qty,l.counted_qty,l.diff_qty,
              COALESCE(json_agg(json_build_object('order_id',a.order_id,'order_code',o.code,'kind',a.kind,'quantity',a.quantity,'unit_price',a.unit_price,'lot_cost',a.lot_cost) ORDER BY o.code) FILTER (WHERE a.id IS NOT NULL),'[]') AS allocations
         FROM stock_count_lines l JOIN products p ON p.id=l.product_id
         LEFT JOIN stock_count_allocations a ON a.line_id=l.id LEFT JOIN production_orders o ON o.id=a.order_id
        WHERE l.count_id=$1 GROUP BY l.id,p.name ORDER BY p.name`, [id]);
    return { data: { count: head.rows[0], lines: lines.rows } };
  });
}
