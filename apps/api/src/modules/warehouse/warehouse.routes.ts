import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requireAnyPermission, requirePermission } from "../rbac/permission.guard.js";
import { hasPermission } from "../rbac/rbac.service.js";
import { consumeInventoryLots, adjustStockValueAfterLotConsumption, createInventoryLot } from "./inventory-lots.service.js";
import { assertAccountingPeriodOpen } from "../accounting/period-lock.service.js";

const warehouseSchema = z.object({
  name: z.string().trim().min(2).max(120),
  address: z.string().trim().max(300).nullable().optional(),
  warehouseType: z.enum(["GENERAL","RAW_MATERIAL","WIP","FINISHED_GOODS","SCRAP"]).default("GENERAL")
});
const locationSchema = z.object({
  warehouseId: z.string().uuid(), code: z.string().trim().min(1).max(40), name: z.string().trim().min(1).max(120)
});
const movementSchema = z.object({
  movementType: z.enum(["IN","OUT","ADJUSTMENT","RETURN","TRANSFER_OUT"]),
  productId: z.string().uuid(), warehouseId: z.string().uuid(), locationId: z.string().uuid().nullable().optional(),
  quantity: z.number().positive(), cartonCode: z.string().trim().max(100).nullable().optional(),
  batchCode: z.string().trim().max(100).nullable().optional(), weight: z.number().nonnegative().nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(), adjustmentDirection: z.enum(["IN","OUT"]).default("IN"), unitCost: z.number().nonnegative().nullable().optional(), orderId: z.string().uuid().nullable().optional(), orderStageId: z.string().uuid().nullable().optional(), targetWarehouseId: z.string().uuid().optional(),
  targetLocationId: z.string().uuid().optional(), scrapOriginType: z.enum(["ORDER","ADJUSTMENT","STOCKTAKE","TRANSFER","PRODUCTION","OTHER"]).nullable().optional(), scrapOriginReference: z.string().trim().max(160).nullable().optional()
});

const orderIssueSchema = z.object({
  requestKey: z.string().uuid(),
  targetWarehouseId: z.string().uuid().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
  lines: z.array(z.object({
    productId: z.string().uuid(),
    warehouseId: z.string().uuid(),
    locationId: z.string().uuid().nullable().optional(),
    quantity: z.number().positive(),
    notes: z.string().trim().max(300).nullable().optional()
  })).min(1).max(50)
});

export async function canViewWarehouseCosts(userId: string, roleCodes: string[] = []): Promise<boolean> {
  if (roleCodes.some(code => code.toLowerCase() === "shift_leader")) return false;
  const client = await pool.connect();
  try {
    return await hasPermission(client, userId, "warehouse.dashboard");
  } finally {
    client.release();
  }
}

export async function resolveLocation(client: import("pg").PoolClient, warehouseId: string, locationId?: string | null) {
  if(locationId){
    await assertLocation(client,warehouseId,locationId);
    return locationId;
  }
  const result=await client.query(
    "SELECT id FROM warehouse_locations WHERE warehouse_id=$1 AND is_active=TRUE ORDER BY code,id LIMIT 1",
    [warehouseId]
  );
  if(!result.rowCount) throw new AppError("LOCATION_NOT_FOUND","لا يوجد مكان داخلي للمخزن. سيتم إنشاؤه تلقائيًا عند إعداد المخزن.",422);
  return result.rows[0].id as string;
}

async function assertLocation(client: import("pg").PoolClient, warehouseId: string, locationId: string) {
  const result = await client.query("SELECT id FROM warehouse_locations WHERE id=$1 AND warehouse_id=$2 AND is_active=TRUE",[locationId,warehouseId]);
  if (!result.rowCount) throw new AppError("LOCATION_NOT_FOUND","مكان التخزين غير موجود أو غير نشط",422);
}

export async function changeBalance(client: import("pg").PoolClient, productId: string, warehouseId: string, locationId: string, delta: number, movementUnitCost?: number | null) {
  const locked = await client.query("SELECT quantity,avg_unit_cost,inventory_value FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3 FOR UPDATE",[productId,warehouseId,locationId]);
  const current = Number(locked.rows[0]?.quantity ?? 0);
  const currentValue = Number(locked.rows[0]?.inventory_value ?? 0);
  const currentAvg = Number(locked.rows[0]?.avg_unit_cost ?? 0);
  const next = current + delta;
  if (next < -1e-9) throw new AppError("INSUFFICIENT_STOCK","الرصيد المتاح في هذا المكان لا يكفي للصرف",409);
  const cost = movementUnitCost == null ? currentAvg : movementUnitCost;
  let nextValue = currentValue;
  if (delta > 0) nextValue = currentValue + delta * cost;
  // Outbound movements consume FIFO inventory lots below. Keep the current value
  // here and subtract the actual lot cost exactly once after lot consumption.
  // Subtracting average cost here as well would double-decrement inventory value.
  else if (delta < 0) nextValue = currentValue;
  const nextAvg = next > 0 ? (delta < 0 ? currentAvg : nextValue / next) : 0;
  if (locked.rowCount) {
    await client.query("UPDATE stock_balances SET quantity=$1,avg_unit_cost=$2,inventory_value=$3,updated_at=now() WHERE product_id=$4 AND warehouse_id=$5 AND location_id=$6",[Math.max(0,next),nextAvg,nextValue,productId,warehouseId,locationId]);
  } else {
    if (delta < 0) throw new AppError("INSUFFICIENT_STOCK","لا يوجد رصيد متاح في هذا المكان",409);
    await client.query("INSERT INTO stock_balances(product_id,warehouse_id,location_id,quantity,avg_unit_cost,inventory_value) VALUES($1,$2,$3,$4,$5,$6)",[productId,warehouseId,locationId,next,cost,nextValue]);
  }
  return {unitCost: cost,totalCost: Math.abs(delta) * cost};
}

export async function warehouseRoutes(app: FastifyInstance) {
  app.delete("/api/warehouses/:id",{preHandler:[authenticateRequest,requirePermission("warehouses.delete")]},async(req)=>{
    const id=(req.params as {id:string}).id;
    const parsed=z.object({targetWarehouseId:z.string().uuid().nullable().optional(),targetLocationId:z.string().uuid().nullable().optional()}).safeParse(req.body);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","وجهة النقل غير صحيحة",422);
    const result=await withTransaction(async client=>{
      await assertAccountingPeriodOpen(client,new Date().toISOString().slice(0,10));
      const source=await client.query("SELECT * FROM warehouses WHERE id=$1 FOR UPDATE",[id]);
      if(!source.rowCount)throw new AppError("WAREHOUSE_NOT_FOUND","المخزن غير موجود",404);
      if(!source.rows[0].is_active)return source.rows[0];

      const stock=await client.query("SELECT product_id,warehouse_id,location_id,quantity FROM stock_balances WHERE warehouse_id=$1 AND quantity>0 FOR UPDATE",[id]);
      if(stock.rowCount){
        if(!parsed.data.targetWarehouseId||!parsed.data.targetLocationId)
          throw new AppError("WAREHOUSE_HAS_STOCK","المخزن يحتوي على رصيد. اختر مخزنًا ومكانًا بديلًا لنقل الرصيد قبل التعطيل.",409);
        if(parsed.data.targetWarehouseId===id)throw new AppError("INVALID_TRANSFER_TARGET","اختر مخزنًا مختلفًا كوجهة للنقل",422);
        const target=await client.query("SELECT l.id,l.warehouse_id FROM warehouse_locations l JOIN warehouses w ON w.id=l.warehouse_id WHERE l.id=$1 AND l.warehouse_id=$2 AND l.is_active=TRUE AND w.is_active=TRUE",[parsed.data.targetLocationId,parsed.data.targetWarehouseId]);
        if(!target.rowCount)throw new AppError("LOCATION_NOT_FOUND","مكان النقل غير موجود أو غير نشط",422);

        for(const balance of stock.rows){
          const lots=await client.query("SELECT id,remaining_quantity,unit_cost,batch_code,cost_confirmed FROM inventory_lots WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3 AND remaining_quantity>0 ORDER BY created_at,id FOR UPDATE",[balance.product_id,id,balance.location_id]);
          if(lots.rows.some(lot=>!lot.cost_confirmed))throw new AppError("INVENTORY_COST_PENDING","يوجد رصيد بتكلفة معلقة. اعتمد تكلفة الدفعات قبل نقل المخزن أو تعطيله.",409);
          const lotQuantity=lots.rows.reduce((sum,lot)=>sum+Number(lot.remaining_quantity),0);
          if(Math.abs(lotQuantity-Number(balance.quantity))>1e-7) throw new AppError("INVENTORY_INTEGRITY_MISMATCH","رصيد المخزن لا يطابق مجموع دفعات التكلفة؛ تم إيقاف التعطيل لحماية المخزون",409);
          for(const lot of lots.rows){
            const qty=Number(lot.remaining_quantity);
            await changeBalance(client,balance.product_id,id,balance.location_id,-qty,Number(lot.unit_cost));
            const sourceMovement=await client.query("INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,batch_code,notes,created_by,reference_type) SELECT 'TRANSFER_OUT',$1,$2,$3,$4,p.unit_id,$5,$6,$7,'نقل قبل تعطيل المخزن',$8,'WAREHOUSE_DEACTIVATION' FROM products p WHERE p.id=$1 RETURNING id",[balance.product_id,id,balance.location_id,qty,lot.unit_cost,qty*Number(lot.unit_cost),lot.batch_code,req.user!.userId]);
            await client.query("UPDATE inventory_lots SET remaining_quantity=0,updated_at=now() WHERE id=$1",[lot.id]);
            await client.query("INSERT INTO stock_movement_lots(movement_id,lot_id,quantity,unit_cost,total_cost) VALUES($1,$2,$3,$4,$5)",[sourceMovement.rows[0].id,lot.id,qty,lot.unit_cost,qty*Number(lot.unit_cost)]);
            await changeBalance(client,balance.product_id,parsed.data.targetWarehouseId!,parsed.data.targetLocationId!,qty,Number(lot.unit_cost));
            const destinationMovement=await client.query("INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,batch_code,notes,created_by,reference_type,reference_id) SELECT 'TRANSFER_IN',$1,$2,$3,$4,p.unit_id,$5,$6,$7,'نقل قبل تعطيل المخزن',$8,'WAREHOUSE_DEACTIVATION',$9 FROM products p WHERE p.id=$1 RETURNING id",[balance.product_id,parsed.data.targetWarehouseId,parsed.data.targetLocationId,qty,lot.unit_cost,qty*Number(lot.unit_cost),lot.batch_code,req.user!.userId,sourceMovement.rows[0].id]);
            await createInventoryLot(client,{productId:balance.product_id,warehouseId:parsed.data.targetWarehouseId!,locationId:parsed.data.targetLocationId!,quantity:qty,unitCost:Number(lot.unit_cost),batchCode:lot.batch_code,sourceType:"WAREHOUSE_TRANSFER",sourceId:destinationMovement.rows[0].id});
          }
          await client.query("UPDATE stock_balances SET quantity=0,inventory_value=0,avg_unit_cost=0,updated_at=now() WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3",[balance.product_id,id,balance.location_id]);
        }
      }
      const updated=await client.query("UPDATE warehouses SET is_active=FALSE,updated_at=now() WHERE id=$1 RETURNING id,code,name,is_active",[id]);
      await writeAudit(client,{actorUserId:req.user!.userId,actorEmployeeId:req.user!.employeeId,action:"deactivate",module:"warehouse",entityType:"warehouse",entityId:id,beforeData:source.rows[0],afterData:updated.rows[0],metadata:{targetWarehouseId:parsed.data.targetWarehouseId??null,targetLocationId:parsed.data.targetLocationId??null,movedLines:stock.rowCount},ipAddress:req.ip,userAgent:req.headers["user-agent"]??null});
      return updated.rows[0];
    });
    return {data:result};
  });


  app.get("/api/warehouses",{preHandler:[authenticateRequest,requireAnyPermission(["warehouse.view","all"],["warehouse.receipt.view","all"],["warehouse.receipt.create","all"],["deliveries.view","all"],["deliveries.create","all"])]},async()=>{
    const result=await pool.query("SELECT w.id,w.code,w.name,w.address,w.warehouse_type,w.is_active,COUNT(l.id)::int AS location_count FROM warehouses w LEFT JOIN warehouse_locations l ON l.warehouse_id=w.id AND l.is_active=TRUE WHERE w.is_active=TRUE GROUP BY w.id ORDER BY w.name");
    return {data:result.rows};
  });

  app.post("/api/warehouse/locations/:id/deactivate",{preHandler:[authenticateRequest,requirePermission("warehouse.manage")]},async(request)=>{
    const id=(request.params as {id:string}).id;
    const parsed=z.object({targetWarehouseId:z.string().uuid().nullable().optional(),targetLocationId:z.string().uuid().nullable().optional()}).safeParse(request.body);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","وجهة النقل غير صحيحة",422);
    const row=await withTransaction(async client=>{
      await assertAccountingPeriodOpen(client,new Date().toISOString().slice(0,10));
      const location=await client.query("SELECT l.*,w.name AS warehouse_name FROM warehouse_locations l JOIN warehouses w ON w.id=l.warehouse_id WHERE l.id=$1 FOR UPDATE",[id]);
      if(!location.rowCount)throw new AppError("LOCATION_NOT_FOUND","المكان غير موجود",404);
      if(!location.rows[0].is_active)return location.rows[0];
      const stock=await client.query("SELECT product_id,quantity FROM stock_balances WHERE location_id=$1 AND quantity>0 FOR UPDATE",[id]);
      if(stock.rowCount){
        if(!parsed.data.targetWarehouseId||!parsed.data.targetLocationId){
          throw new AppError("LOCATION_HAS_STOCK","المكان يحتوي على رصيد. اختر مخزنًا ومكانًا بديلًا لنقل الرصيد قبل التعطيل.",409);
        }
        if(parsed.data.targetWarehouseId===location.rows[0].warehouse_id&&parsed.data.targetLocationId===id)throw new AppError("INVALID_TRANSFER_TARGET","اختر مكانًا مختلفًا للنقل",422);
        const target=await client.query("SELECT l.id,l.warehouse_id FROM warehouse_locations l JOIN warehouses w ON w.id=l.warehouse_id WHERE l.id=$1 AND l.warehouse_id=$2 AND l.is_active=TRUE AND w.is_active=TRUE",[parsed.data.targetLocationId,parsed.data.targetWarehouseId]);
        if(!target.rowCount)throw new AppError("LOCATION_NOT_FOUND","مكان النقل غير موجود أو غير نشط",422);
        for(const balance of stock.rows){
          const lots=await client.query("SELECT id,remaining_quantity,unit_cost,batch_code,cost_confirmed FROM inventory_lots WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3 AND remaining_quantity>0 ORDER BY created_at,id FOR UPDATE",[balance.product_id,location.rows[0].warehouse_id,id]);
          if(lots.rows.some(lot=>!lot.cost_confirmed))throw new AppError("INVENTORY_COST_PENDING","يوجد رصيد بتكلفة معلقة. اعتمد تكلفة الدفعات قبل نقل المكان أو تعطيله.",409);
          const lotQuantity=lots.rows.reduce((sum,lot)=>sum+Number(lot.remaining_quantity),0);
          if(Math.abs(lotQuantity-Number(balance.quantity))>1e-7) throw new AppError("INVENTORY_INTEGRITY_MISMATCH","رصيد المكان لا يطابق مجموع دفعات التكلفة؛ تم إيقاف النقل لحماية المخزون",409);
          for(const lot of lots.rows){
            const qty=Number(lot.remaining_quantity);
            await changeBalance(client,balance.product_id,location.rows[0].warehouse_id,id,-qty,Number(lot.unit_cost));
            const source=await client.query("INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,batch_code,notes,created_by,reference_type) SELECT 'TRANSFER_OUT',$1,$2,$3,$4,p.unit_id,$5,$6,$7,'نقل قبل تعطيل المكان',$8,'LOCATION_DEACTIVATION' FROM products p WHERE p.id=$1 RETURNING id",[balance.product_id,location.rows[0].warehouse_id,id,qty,lot.unit_cost,qty*Number(lot.unit_cost),lot.batch_code,request.user!.userId]);
            await client.query("UPDATE inventory_lots SET remaining_quantity=0,updated_at=now() WHERE id=$1",[lot.id]);
            await client.query("INSERT INTO stock_movement_lots(movement_id,lot_id,quantity,unit_cost,total_cost) VALUES($1,$2,$3,$4,$5)",[source.rows[0].id,lot.id,qty,lot.unit_cost,qty*Number(lot.unit_cost)]);
            await changeBalance(client,balance.product_id,parsed.data.targetWarehouseId!,parsed.data.targetLocationId!,qty,Number(lot.unit_cost));
            const dest=await client.query("INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,batch_code,notes,created_by,reference_type,reference_id) SELECT 'TRANSFER_IN',$1,$2,$3,$4,p.unit_id,$5,$6,$7,'نقل قبل تعطيل المكان',$8,'LOCATION_DEACTIVATION',$9 FROM products p WHERE p.id=$1 RETURNING id",[balance.product_id,parsed.data.targetWarehouseId,parsed.data.targetLocationId,qty,lot.unit_cost,qty*Number(lot.unit_cost),lot.batch_code,request.user!.userId,source.rows[0].id]);
            await createInventoryLot(client,{productId:balance.product_id,warehouseId:parsed.data.targetWarehouseId!,locationId:parsed.data.targetLocationId!,quantity:qty,unitCost:Number(lot.unit_cost),batchCode:lot.batch_code,sourceType:"LOCATION_TRANSFER",sourceId:dest.rows[0].id});
          }
          const remainingValue=await client.query("SELECT COALESCE(SUM(remaining_quantity*unit_cost),0) AS value,COALESCE(SUM(remaining_quantity),0) AS quantity FROM inventory_lots WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3 AND remaining_quantity>0",[balance.product_id,location.rows[0].warehouse_id,id]);
          await client.query("UPDATE stock_balances SET quantity=$1,inventory_value=$2,avg_unit_cost=CASE WHEN $1>0 THEN $2/$1 ELSE 0 END,updated_at=now() WHERE product_id=$3 AND warehouse_id=$4 AND location_id=$5",[remainingValue.rows[0].quantity,remainingValue.rows[0].value,balance.product_id,location.rows[0].warehouse_id,id]);
        }
      }
      const updated=await client.query("UPDATE warehouse_locations SET is_active=FALSE WHERE id=$1 RETURNING *",[id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"deactivate",module:"warehouse",entityType:"warehouse_location",entityId:id,beforeData:location.rows[0],afterData:updated.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return updated.rows[0];
    });
    return {data:row};
  });

  app.get("/api/warehouse/locations",{preHandler:[authenticateRequest,requireAnyPermission(["warehouse.view","all"],["warehouse.receipt.view","all"],["warehouse.receipt.create","all"],["deliveries.view","all"],["deliveries.create","all"])]},async(request)=>{
    const parsed=z.object({warehouseId:z.string().uuid().optional()}).safeParse(request.query);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","فلتر المخزن غير صحيح",422);
    const params:unknown[]=[]; const where=["l.is_active=TRUE"];
    if(parsed.data.warehouseId){params.push(parsed.data.warehouseId);where.push("l.warehouse_id=$"+params.length);}
    const result=await pool.query("SELECT l.id,l.code,l.name,l.warehouse_id,w.code AS warehouse_code,w.name AS warehouse_name FROM warehouse_locations l JOIN warehouses w ON w.id=l.warehouse_id WHERE "+where.join(" AND ")+" ORDER BY w.name,l.code",params);
    return {data:result.rows};
  });

  app.get("/api/warehouse/stock",{preHandler:[authenticateRequest,requirePermission("warehouse.view")]},async(request)=>{
    const parsed=z.object({warehouseId:z.string().uuid().optional(),productId:z.string().uuid().optional()}).safeParse(request.query);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","فلاتر المخزون غير صحيحة",422);
    const params:unknown[]=[]; const where=["b.quantity > 0"];
    if(parsed.data.warehouseId){params.push(parsed.data.warehouseId);where.push("b.warehouse_id=$"+params.length);}
    if(parsed.data.productId){params.push(parsed.data.productId);where.push("b.product_id=$"+params.length);}
    const result=await pool.query("SELECT b.product_id,b.warehouse_id,b.location_id,b.quantity,b.avg_unit_cost,b.inventory_value,p.code AS product_code,p.name AS product_name,u.name AS unit_name,w.code AS warehouse_code,w.name AS warehouse_name,w.warehouse_type,l.code AS location_code,l.name AS location_name FROM stock_balances b JOIN products p ON p.id=b.product_id JOIN units u ON u.id=p.unit_id JOIN warehouses w ON w.id=b.warehouse_id JOIN warehouse_locations l ON l.id=b.location_id WHERE "+where.join(" AND ")+" ORDER BY p.name,w.name,l.code",params);
    const canViewCosts=await canViewWarehouseCosts(request.user!.userId,request.user!.roleCodes);
    const data=canViewCosts?result.rows:result.rows.map(({avg_unit_cost:_avgUnitCost,inventory_value:_inventoryValue,...row})=>row);
    return {data};
  });

  // One row per tracked product in a warehouse, including products whose balance is zero when includeZero is on, so a
  // printed count sheet matches what is actually on the shelf instead of only what still carries stock.
  app.get("/api/warehouse/stocktake",{preHandler:[authenticateRequest,requirePermission("warehouse.view")]},async(request)=>{
    const parsed=z.object({warehouseId:z.string().uuid(),includeZero:z.enum(["true","false"]).default("true")}).safeParse(request.query);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","فلتر ورقة الجرد غير صحيح",422);
    const warehouse=await pool.query("SELECT id,name FROM warehouses WHERE id=$1",[parsed.data.warehouseId]);
    if(!warehouse.rowCount) throw new AppError("WAREHOUSE_NOT_FOUND","المخزن غير موجود",404);
    const result=await pool.query(
      `SELECT p.id AS product_id,p.code AS product_code,p.name AS product_name,p.barcode,p.product_type,p.minimum_stock,
              u.name AS unit_name,COALESCE(SUM(b.quantity),0)::float8 AS quantity
         FROM products p
         JOIN units u ON u.id=p.unit_id
         LEFT JOIN stock_balances b ON b.product_id=p.id AND b.warehouse_id=$1
        WHERE p.is_active IS NOT FALSE AND p.track_inventory IS NOT FALSE
        GROUP BY p.id,p.code,p.name,p.barcode,p.product_type,p.minimum_stock,u.name
       HAVING $2::boolean OR COALESCE(SUM(b.quantity),0)>0
        ORDER BY p.code`,
      [parsed.data.warehouseId,parsed.data.includeZero==="true"]
    );
    return {data:result.rows,warehouse:{id:warehouse.rows[0].id,name:warehouse.rows[0].name}};
  });

  app.get("/api/warehouse/lots",{preHandler:[authenticateRequest,requirePermission("warehouse.view")]},async(request)=>{
    const parsed=z.object({warehouseId:z.string().uuid().optional(),productId:z.string().uuid().optional()}).safeParse(request.query);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","فلاتر دفعات التكلفة غير صحيحة",422);
    const params:unknown[]=[];const where:string[]=["l.remaining_quantity>0"];
    if(parsed.data.warehouseId){params.push(parsed.data.warehouseId);where.push("l.warehouse_id=$"+params.length)}
    if(parsed.data.productId){params.push(parsed.data.productId);where.push("l.product_id=$"+params.length)}
    const r=await pool.query(`SELECT l.id,l.batch_code,l.unit_cost,l.original_quantity,l.remaining_quantity,l.cost_confirmed,l.source_type,l.created_at,
      p.code AS product_code,p.name AS product_name,w.name AS warehouse_name,loc.code AS location_code,loc.name AS location_name,u.name AS unit_name
      FROM inventory_lots l JOIN products p ON p.id=l.product_id JOIN warehouses w ON w.id=l.warehouse_id
      JOIN warehouse_locations loc ON loc.id=l.location_id JOIN units u ON u.id=p.unit_id
      WHERE ${where.join(" AND ")} ORDER BY p.name,l.created_at,l.id`,params);
    const canViewCosts=await canViewWarehouseCosts(request.user!.userId,request.user!.roleCodes);
    const data=canViewCosts?r.rows:r.rows.map(({unit_cost:_unitCost,...row})=>row);
    return {data};
  });

  app.get("/api/warehouse/movements",{preHandler:[authenticateRequest,requirePermission("warehouse.view")]},async(request)=>{
    const parsed=z.object({warehouseId:z.string().uuid().optional(),productId:z.string().uuid().optional(),warehouseType:z.enum(["GENERAL","RAW_MATERIAL","WIP","FINISHED_GOODS","SCRAP"]).optional(),limit:z.coerce.number().int().min(1).max(300).default(100),offset:z.coerce.number().int().min(0).max(10000000).default(0)}).safeParse(request.query);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","فلاتر الحركات غير صحيحة",422);
    const params:unknown[]=[]; const where:string[]=[];
    if(parsed.data.warehouseId){params.push(parsed.data.warehouseId);where.push("m.warehouse_id=$"+params.length);}
    if(parsed.data.productId){params.push(parsed.data.productId);where.push("m.product_id=$"+params.length);}
    if(parsed.data.warehouseType){params.push(parsed.data.warehouseType);where.push("w.warehouse_type=$"+params.length);}
    params.push(parsed.data.limit+1);
    const limitParam=params.length;
    params.push(parsed.data.offset);
    const result=await pool.query("SELECT m.id,m.code,m.movement_type,m.quantity,m.unit_cost,m.total_cost,m.carton_code,m.batch_code,m.weight,m.notes,m.created_at,m.reference_type,m.reference_id,m.scrap_origin_type,m.scrap_origin_reference,COALESCE(il.cost_confirmed,TRUE) AS cost_confirmed,m.order_id,m.order_stage_id,po.code AS order_code,po.order_name AS order_name,st.name AS stage_name,source_warehouse.name AS transfer_from_warehouse,cu.username AS created_by_username,cu.code AS created_by_code,p.code AS product_code,p.name AS product_name,w.name AS warehouse_name,w.warehouse_type,l.name AS location_name,u.name AS unit_name FROM stock_movements m JOIN products p ON p.id=m.product_id JOIN warehouses w ON w.id=m.warehouse_id JOIN warehouse_locations l ON l.id=m.location_id JOIN units u ON u.id=m.unit_id LEFT JOIN order_stages os ON os.id=m.order_stage_id LEFT JOIN production_orders po ON po.id=COALESCE(os.order_id,m.order_id) LEFT JOIN stages st ON st.id=os.stage_id LEFT JOIN stock_movements source_movement ON source_movement.id=m.reference_id AND m.reference_type='TRANSFER' LEFT JOIN inventory_lots il ON il.stock_movement_id=m.id LEFT JOIN warehouses source_warehouse ON source_warehouse.id=source_movement.warehouse_id LEFT JOIN users cu ON cu.id=m.created_by "+(where.length?"WHERE "+where.join(" AND "):"")+" ORDER BY m.created_at DESC,m.id DESC LIMIT $"+limitParam+" OFFSET $"+(limitParam+1),params);
    const hasMore=result.rows.length>parsed.data.limit;
    const rows=hasMore?result.rows.slice(0,parsed.data.limit):result.rows;
    const canViewCosts=await canViewWarehouseCosts(request.user!.userId,request.user!.roleCodes);
    const data=canViewCosts?rows:rows.map(({unit_cost:_unitCost,total_cost:_totalCost,order_id:_orderId,order_stage_id:_orderStageId,order_code:_orderCode,order_name:_orderName,stage_name:_stageName,scrap_origin_reference,...row})=>({
      ...row,
      ...(row.scrap_origin_type==="ORDER"?{scrap_origin_reference:undefined}:{scrap_origin_reference})
    }));
    return {data,pagination:{limit:parsed.data.limit,offset:parsed.data.offset,hasMore}};
  });

  app.get("/api/warehouse/final-product-audit",{preHandler:[authenticateRequest,requirePermission("warehouse.view")]},async()=>{
    // Read-only audit: show production receipts that came from stages not marked as final.
    // Never mutate balances automatically; existing stock must be reconciled from its source.
    const result=await pool.query(`
      SELECT p.id AS product_id,p.code AS product_code,p.name AS product_name,
             w.id AS warehouse_id,w.name AS warehouse_name,w.warehouse_type,
             l.id AS location_id,l.name AS location_name,u.name AS unit_name,
             os.id AS order_stage_id,st.name AS stage_name,os.is_final_product,
             po.code AS order_code,po.order_name,
             SUM(CASE WHEN m.movement_type IN ('IN','RETURN') THEN m.quantity
                      WHEN m.movement_type IN ('OUT','TRANSFER_OUT') THEN -m.quantity
                      ELSE 0 END) AS net_production_receipts,
             COALESCE(sb.quantity,0) AS current_balance,
             MAX(m.created_at) AS last_receipt_at
        FROM stock_movements m
        JOIN products p ON p.id=m.product_id
        JOIN warehouses w ON w.id=m.warehouse_id
        JOIN warehouse_locations l ON l.id=m.location_id
        JOIN units u ON u.id=m.unit_id
        LEFT JOIN order_stages os ON os.id=m.order_stage_id
        LEFT JOIN stages st ON st.id=os.stage_id
        LEFT JOIN production_orders po ON po.id=COALESCE(os.order_id,m.order_id)
        LEFT JOIN stock_balances sb ON sb.product_id=m.product_id AND sb.warehouse_id=m.warehouse_id AND sb.location_id=m.location_id
       WHERE m.reference_type='PRODUCTION'
         AND (os.id IS NULL OR os.is_final_product IS DISTINCT FROM TRUE)
       GROUP BY p.id,p.code,p.name,w.id,w.name,w.warehouse_type,l.id,l.name,u.name,
                os.id,st.name,os.is_final_product,po.code,po.order_name,sb.quantity
      HAVING SUM(CASE WHEN m.movement_type IN ('IN','RETURN') THEN m.quantity
                      WHEN m.movement_type IN ('OUT','TRANSFER_OUT') THEN -m.quantity
                      ELSE 0 END) > 0
       ORDER BY MAX(m.created_at) DESC
       LIMIT 500
    `);
    return {data:result.rows};
  });

  app.get("/api/warehouse/dashboard",{preHandler:[authenticateRequest,requirePermission("warehouse.dashboard")]},async(request)=>{
    if(request.user!.roleCodes.some(code=>code.toLowerCase()==="shift_leader"))throw new AppError("FORBIDDEN","عرض القيم المالية للمخزون غير متاح لرئيس الوردية",403);
    const q=z.object({from:z.string().date().optional(),to:z.string().date().optional(),warehouseId:z.string().uuid().optional()}).safeParse(request.query);
    if(!q.success) throw new AppError("VALIDATION_ERROR","فلاتر تكلفة المخزن غير صحيحة",422);
    const params:unknown[]=[]; const where:string[]=["1=1"];
    if(q.data.from){params.push(q.data.from);where.push("created_at::date >= $"+params.length);}
    if(q.data.to){params.push(q.data.to);where.push("created_at::date <= $"+params.length);}
    if(q.data.warehouseId){params.push(q.data.warehouseId);where.push("warehouse_id=$"+params.length);}
    const r=await pool.query("SELECT COALESCE(SUM(CASE WHEN movement_type IN ('IN','RETURN','TRANSFER_IN') OR (movement_type='ADJUSTMENT' AND reference_type IS DISTINCT FROM 'ADJUSTMENT_OUT') THEN total_cost ELSE 0 END),0) AS total_in,COALESCE(SUM(CASE WHEN movement_type IN ('OUT','TRANSFER_OUT') OR (movement_type='ADJUSTMENT' AND reference_type='ADJUSTMENT_OUT') THEN total_cost ELSE 0 END),0) AS total_out,COALESCE(SUM(CASE WHEN movement_type IN ('IN','RETURN','TRANSFER_IN') OR (movement_type='ADJUSTMENT' AND reference_type IS DISTINCT FROM 'ADJUSTMENT_OUT') THEN total_cost ELSE -total_cost END),0) AS net FROM stock_movements WHERE "+where.join(" AND "),params);
    const current=await pool.query("SELECT COALESCE(SUM(inventory_value),0) AS current_value,COUNT(*)::int AS lines FROM stock_balances WHERE quantity>0"+(q.data.warehouseId?" AND warehouse_id=$1":"") ,q.data.warehouseId?[q.data.warehouseId]:[]);
    return {data:{...r.rows[0],current_value:current.rows[0].current_value,stock_lines:current.rows[0].lines}};
  });

  app.post("/api/warehouses",{preHandler:[authenticateRequest,requirePermission("warehouse.manage")]},async(request,reply)=>{
    const parsed=warehouseSchema.safeParse(request.body);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","بيانات المخزن غير صحيحة",422);
    const result=await pool.query("INSERT INTO warehouses(name,address,warehouse_type) VALUES($1,$2,$3) RETURNING *",[parsed.data.name,parsed.data.address??null,parsed.data.warehouseType]);
    return reply.code(201).send({data:result.rows[0]});
  });

  app.post("/api/warehouse/locations",{preHandler:[authenticateRequest,requirePermission("warehouse.manage")]},async(request,reply)=>{
    const parsed=locationSchema.safeParse(request.body);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","بيانات مكان التخزين غير صحيحة",422);
    const warehouse=await pool.query("SELECT id FROM warehouses WHERE id=$1 AND is_active=TRUE",[parsed.data.warehouseId]);
    if(!warehouse.rowCount) throw new AppError("WAREHOUSE_NOT_FOUND","المخزن غير موجود أو غير نشط",422);
    const result=await pool.query("INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES($1,$2,$3) RETURNING *",[parsed.data.warehouseId,parsed.data.code,parsed.data.name]);
    return reply.code(201).send({data:result.rows[0]});
  });

  app.post("/api/warehouse/movements",{preHandler:[authenticateRequest,requirePermission("warehouse.move")]},async(request,reply)=>{
    const parsed=movementSchema.safeParse(request.body);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","بيانات حركة المخزن غير صحيحة",422);
    const canViewCosts=await canViewWarehouseCosts(request.user!.userId,request.user!.roleCodes);
    if(!canViewCosts&&parsed.data.unitCost!==undefined&&parsed.data.unitCost!==null)
      throw new AppError("WAREHOUSE_COST_PERMISSION_REQUIRED","تسجيل تكلفة حركة المخزن متاح للمخولين ماليًا فقط",403);
    const row=await withTransaction(async(client)=>{
      await assertAccountingPeriodOpen(client,new Date().toISOString().slice(0,10));
      // Serialize stock mutations for the same product. This prevents concurrent first-time balance inserts and opposing transfers from locking balance rows in opposite orders.
      const product=await client.query("SELECT id,unit_id FROM products WHERE id=$1 AND is_active=TRUE AND track_inventory=TRUE FOR UPDATE",[parsed.data.productId]);
      if(!product.rowCount) throw new AppError("PRODUCT_NOT_FOUND","المنتج غير موجود أو غير متابع مخزنيًا",422);
      const sourceLocationId=await resolveLocation(client,parsed.data.warehouseId,parsed.data.locationId);
      let destinationLocationId:string|undefined;
      if(parsed.data.movementType==="TRANSFER_OUT"){
        if(!parsed.data.targetWarehouseId) throw new AppError("TRANSFER_TARGET_REQUIRED","التحويل يحتاج مخزن وصول",422);
        destinationLocationId=await resolveLocation(client,parsed.data.targetWarehouseId,parsed.data.targetLocationId);
      }
      if(parsed.data.orderStageId){
        const stage=await client.query(`SELECT os.id,os.order_id,os.output_product_id,po.status
          FROM order_stages os JOIN production_orders po ON po.id=os.order_id
          WHERE os.id=$1 FOR UPDATE`,[parsed.data.orderStageId]);
        if(!stage.rowCount) throw new AppError("ORDER_STAGE_NOT_FOUND","مرحلة الطلب غير موجودة",422);
        if(parsed.data.orderId && stage.rows[0].order_id!==parsed.data.orderId) throw new AppError("ORDER_STAGE_ORDER_MISMATCH","مرحلة الطلب لا تنتمي إلى الطلبية المحددة",409);
        if(stage.rows[0].status==="CANCELLED") throw new AppError("ORDER_CANCELLED","لا يمكن ربط حركة مخزن بمرحلة طلبية ملغاة",409);
        // Only stock entering production as the stage's produced output must match
        // output_product_id. OUT/TRANSFER_OUT can legitimately consume other inputs.
        if(parsed.data.movementType==="IN" && stage.rows[0].output_product_id && stage.rows[0].output_product_id!==parsed.data.productId) {
          throw new AppError("ORDER_STAGE_PRODUCT_MISMATCH","المنتج لا يطابق منتج مرحلة الطلب",409);
        }
      } else if(parsed.data.orderId){
        const order=await client.query("SELECT id,status FROM production_orders WHERE id=$1 FOR UPDATE",[parsed.data.orderId]);
        if(!order.rowCount) throw new AppError("ORDER_NOT_FOUND","الطلبية غير موجودة",422);
        if(order.rows[0].status==="CANCELLED") throw new AppError("ORDER_CANCELLED","لا يمكن ربط حركة مخزن بطلبية ملغاة",409);
      }
      const delta=(parsed.data.movementType==="OUT"||parsed.data.movementType==="TRANSFER_OUT"||(parsed.data.movementType==="ADJUSTMENT"&&parsed.data.adjustmentDirection==="OUT"))?-parsed.data.quantity:parsed.data.quantity;
      const effectiveUnitCost=(delta<0 || parsed.data.movementType==="RETURN")?null:parsed.data.unitCost;
      const sourceCost=await changeBalance(client,parsed.data.productId,parsed.data.warehouseId,sourceLocationId,delta,effectiveUnitCost);
      if(delta>0&&effectiveUnitCost==null&&sourceCost.unitCost<=0)
        throw new AppError("WAREHOUSE_COST_REQUIRED","لا يمكن إدخال مخزون بتكلفة مجهولة أو صفرية تلقائيًا. أدخل التكلفة الفعلية أو سجّل استلامًا بتكلفة معلقة ليعتمدها مدير المخزن.",409);
      const adjustmentReferenceType=parsed.data.movementType==="ADJUSTMENT"?"ADJUSTMENT_"+parsed.data.adjustmentDirection:null;
      const source=await client.query("INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,carton_code,batch_code,weight,notes,created_by,order_id,order_stage_id,reference_type,scrap_origin_type,scrap_origin_reference) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *",[parsed.data.movementType,parsed.data.productId,parsed.data.warehouseId,sourceLocationId,parsed.data.quantity,product.rows[0].unit_id,sourceCost.unitCost,sourceCost.totalCost,parsed.data.cartonCode??null,parsed.data.batchCode??null,parsed.data.weight??null,parsed.data.notes??null,request.user!.userId,parsed.data.orderId??null,parsed.data.orderStageId??null,adjustmentReferenceType,parsed.data.scrapOriginType??null,parsed.data.scrapOriginReference??null]);
      let finalSourceCost=sourceCost;
      if(delta<0){
        const consumed=await consumeInventoryLots(client,{movementId:source.rows[0].id,productId:parsed.data.productId,warehouseId:parsed.data.warehouseId,locationId:sourceLocationId,quantity:parsed.data.quantity});
        finalSourceCost={unitCost:consumed.unitCost,totalCost:consumed.totalCost};
        await client.query("UPDATE stock_movements SET unit_cost=$1,total_cost=$2 WHERE id=$3",[finalSourceCost.unitCost,finalSourceCost.totalCost,source.rows[0].id]);
        await adjustStockValueAfterLotConsumption(client,parsed.data.productId,parsed.data.warehouseId,sourceLocationId,finalSourceCost.totalCost);
      } else {
        await createInventoryLot(client,{productId:parsed.data.productId,warehouseId:parsed.data.warehouseId,locationId:sourceLocationId,quantity:parsed.data.quantity,unitCost:sourceCost.unitCost,batchCode:parsed.data.batchCode??null,sourceType:parsed.data.movementType,sourceId:source.rows[0].id,costConfirmed:true,stockMovementId:source.rows[0].id});
      }
      let destination=null;
      if(parsed.data.movementType==="TRANSFER_OUT"){
        await changeBalance(client,parsed.data.productId,parsed.data.targetWarehouseId!,destinationLocationId!,parsed.data.quantity,finalSourceCost.unitCost);
        const d=await client.query("INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,carton_code,batch_code,weight,notes,created_by,reference_type,reference_id,order_id,order_stage_id) VALUES('TRANSFER_IN',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'TRANSFER',$13,$14,$15) RETURNING *",[parsed.data.productId,parsed.data.targetWarehouseId,destinationLocationId,parsed.data.quantity,product.rows[0].unit_id,finalSourceCost.unitCost,finalSourceCost.totalCost,parsed.data.cartonCode??null,parsed.data.batchCode??null,parsed.data.weight??null,parsed.data.notes??null,request.user!.userId,source.rows[0].id,parsed.data.orderId??null,parsed.data.orderStageId??null]);
        await createInventoryLot(client,{productId:parsed.data.productId,warehouseId:parsed.data.targetWarehouseId!,locationId:destinationLocationId!,quantity:parsed.data.quantity,unitCost:finalSourceCost.unitCost,batchCode:parsed.data.batchCode??null,sourceType:"TRANSFER_IN",sourceId:d.rows[0].id});
        destination=d.rows[0];
        await client.query("UPDATE stock_movements SET reference_type='TRANSFER',reference_id=$1 WHERE id=$2",[destination.id,source.rows[0].id]);
      }
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"create",module:"warehouse",entityType:"stock_movement",entityId:source.rows[0].id,afterData:{source:source.rows[0],destination},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return {source:source.rows[0],destination};
    });
    return reply.code(201).send({data:row});
  });

  // One-step stock -> order issue: the material leaves its warehouse and enters the
  // order's production warehouse in a single transaction, so nobody has to record an OUT
  // and then an IN. Both movements carry the order, the cost taken from FIFO lots and the
  // same reference id, which is the caller's request key: replaying the same key returns
  // the movements already recorded instead of issuing the stock twice.
  app.post("/api/warehouse/orders/:orderId/issue",{preHandler:[authenticateRequest,requirePermission("warehouse.move")]},async(request,reply)=>{
    const orderId=(request.params as {orderId:string}).orderId;
    const parsed=orderIssueSchema.safeParse(request.body);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","بيانات صرف المخزون للطلبية غير صحيحة",422);
    const result=await withTransaction(async(client)=>{
      await assertAccountingPeriodOpen(client,new Date().toISOString().slice(0,10));
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["order-issue:"+parsed.data.requestKey]);
      const replay=await client.query("SELECT id,code,movement_type,product_id,quantity,order_id FROM stock_movements WHERE reference_type='ORDER_ISSUE' AND reference_id=$1 ORDER BY created_at,id",[parsed.data.requestKey]);
      if(replay.rowCount){
        if(replay.rows.some(row=>row.order_id!==orderId))
          throw new AppError("IDEMPOTENCY_KEY_REUSED","رقم العملية مستخدم لطلبية أخرى",409);
        return {replay:true,movements:replay.rows};
      }
      const order=await client.query("SELECT id,code,order_name,status FROM production_orders WHERE id=$1 FOR UPDATE",[orderId]);
      if(!order.rowCount) throw new AppError("ORDER_NOT_FOUND","الطلبية غير موجودة",422);
      if(order.rows[0].status==="CANCELLED") throw new AppError("ORDER_CANCELLED","لا يمكن صرف مخزون لطلبية ملغاة",409);
      if(order.rows[0].status==="COMPLETED") throw new AppError("ORDER_COMPLETED","لا يمكن صرف مخزون لطلبية مكتملة",409);
      const targetId=parsed.data.targetWarehouseId??(await client.query("SELECT id FROM warehouses WHERE warehouse_type='WIP' AND is_active=TRUE ORDER BY created_at,id LIMIT 1")).rows[0]?.id;
      if(!targetId) throw new AppError("VIRTUAL_WAREHOUSE_MISSING","مخزن تحت التشغيل غير مُجهز",500);
      const target=await client.query("SELECT id,name,is_active FROM warehouses WHERE id=$1",[targetId]);
      if(!target.rowCount||target.rows[0].is_active!==true) throw new AppError("WAREHOUSE_NOT_FOUND","مخزن الاستلام غير موجود أو غير نشط",422);
      const targetLocationId=await resolveLocation(client,targetId);
      const productIds=[...new Set(parsed.data.lines.map(line=>line.productId))].sort();
      const lockedProducts=await client.query("SELECT id,unit_id FROM products WHERE id=ANY($1::uuid[]) AND is_active=TRUE AND track_inventory=TRUE ORDER BY id FOR UPDATE",[productIds]);
      if(lockedProducts.rowCount!==productIds.length) throw new AppError("PRODUCT_NOT_FOUND","يوجد صنف غير موجود أو غير متابع مخزنيًا",422);
      const unitOf=new Map(lockedProducts.rows.map(row=>[row.id as string,row.unit_id as string]));
      const movements:{id:string;code:string;movementType:string;productId:string;quantity:number;unitCost:number;totalCost:number}[]=[];
      for(const line of parsed.data.lines){
        if(line.warehouseId===targetId) throw new AppError("SAME_WAREHOUSE_TRANSFER","مخزن المصدر هو نفسه مخزن الاستلام",409);
        const source=await client.query("SELECT id FROM warehouses WHERE id=$1 AND is_active=TRUE",[line.warehouseId]);
        if(!source.rowCount) throw new AppError("WAREHOUSE_NOT_FOUND","مخزن المصدر غير موجود أو غير نشط",422);
        const sourceLocationId=await resolveLocation(client,line.warehouseId,line.locationId);
        await changeBalance(client,line.productId,line.warehouseId,sourceLocationId,-line.quantity,null);
        const out=await client.query("INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,notes,created_by,order_id,reference_type,reference_id) VALUES('OUT',$1,$2,$3,$4,$5,$6,$7,$8,'ORDER_ISSUE',$9) RETURNING id,code",[line.productId,line.warehouseId,sourceLocationId,line.quantity,unitOf.get(line.productId),line.notes??parsed.data.notes??null,request.user!.userId,orderId,parsed.data.requestKey]);
        const consumed=await consumeInventoryLots(client,{movementId:out.rows[0].id,productId:line.productId,warehouseId:line.warehouseId,locationId:sourceLocationId,quantity:line.quantity});
        await client.query("UPDATE stock_movements SET unit_cost=$1,total_cost=$2 WHERE id=$3",[consumed.unitCost,consumed.totalCost,out.rows[0].id]);
        await adjustStockValueAfterLotConsumption(client,line.productId,line.warehouseId,sourceLocationId,consumed.totalCost);
        await changeBalance(client,line.productId,targetId,targetLocationId,line.quantity,consumed.unitCost);
        const into=await client.query("INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,notes,created_by,order_id,reference_type,reference_id) VALUES('TRANSFER_IN',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ORDER_ISSUE',$11) RETURNING id,code",[line.productId,targetId,targetLocationId,line.quantity,unitOf.get(line.productId),consumed.unitCost,consumed.totalCost,line.notes??parsed.data.notes??null,request.user!.userId,orderId,parsed.data.requestKey]);
        await createInventoryLot(client,{productId:line.productId,warehouseId:targetId,locationId:targetLocationId,quantity:line.quantity,unitCost:consumed.unitCost,sourceType:"ORDER_ISSUE",sourceId:into.rows[0].id,stockMovementId:into.rows[0].id});
        movements.push({id:out.rows[0].id,code:out.rows[0].code,movementType:"OUT",productId:line.productId,quantity:line.quantity,unitCost:consumed.unitCost,totalCost:consumed.totalCost});
        movements.push({id:into.rows[0].id,code:into.rows[0].code,movementType:"TRANSFER_IN",productId:line.productId,quantity:line.quantity,unitCost:consumed.unitCost,totalCost:consumed.totalCost});
      }
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"order_issue",module:"warehouse",entityType:"stock_movement",entityId:movements[0]?.id??null,afterData:{orderId,requestKey:parsed.data.requestKey,targetWarehouseId:targetId,movements},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return {replay:false,order:{id:order.rows[0].id,code:order.rows[0].code,name:order.rows[0].order_name},targetWarehouse:{id:targetId,name:target.rows[0].name},movements};
    });
    return reply.code(result.replay?200:201).send({data:result});
  });

  app.patch("/api/warehouse/stock/cost",{preHandler:[authenticateRequest,requirePermission("warehouse.dashboard")]},async(request)=>{
    if(request.user!.roleCodes.some(code=>code.toLowerCase()==="shift_leader"))throw new AppError("FORBIDDEN","تعديل التكلفة غير متاح لرئيس الوردية",403);
    const parsed=z.object({productId:z.string().uuid(),warehouseId:z.string().uuid(),locationId:z.string().uuid(),averageUnitCost:z.number().finite().nonnegative(),notes:z.string().trim().max(500).optional()}).safeParse(request.body);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","بيانات تعديل التكلفة غير صحيحة",422);
    return withTransaction(async client=>{
      await assertAccountingPeriodOpen(client,new Date().toISOString().slice(0,10));
      const product=await client.query("SELECT id,name,unit_id FROM products WHERE id=$1 AND track_inventory=TRUE FOR UPDATE",[parsed.data.productId]);
      if(!product.rowCount)throw new AppError("PRODUCT_NOT_FOUND","الصنف غير موجود أو غير متابع مخزنيًا",404);
      const balance=await client.query("SELECT b.*,w.name AS warehouse_name,l.name AS location_name FROM stock_balances b JOIN warehouses w ON w.id=b.warehouse_id JOIN warehouse_locations l ON l.id=b.location_id WHERE b.product_id=$1 AND b.warehouse_id=$2 AND b.location_id=$3 FOR UPDATE OF b",[parsed.data.productId,parsed.data.warehouseId,parsed.data.locationId]);
      if(!balance.rowCount)throw new AppError("STOCK_BALANCE_NOT_FOUND","رصيد الصنف في هذا المكان غير موجود",404);
      const before=balance.rows[0];
      const quantity=Number(before.quantity);
      if(quantity<=0)throw new AppError("EMPTY_STOCK","لا يمكن تعديل تكلفة رصيد كميته صفر",409);
      const lots=await client.query("SELECT id,remaining_quantity,unit_cost,cost_confirmed FROM inventory_lots WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3 AND remaining_quantity>0 ORDER BY created_at,id FOR UPDATE",[parsed.data.productId,parsed.data.warehouseId,parsed.data.locationId]);
      if(lots.rows.some(lot=>!lot.cost_confirmed))throw new AppError("INVENTORY_COST_PENDING","اعتمد تكلفة كل دفعة معلقة بشكل منفصل قبل إعادة تقييم متوسط تكلفة المخزون.",409);
      const lotsQuantity=lots.rows.reduce((sum,lot)=>sum+Number(lot.remaining_quantity),0);
      if(Math.abs(lotsQuantity-quantity)>1e-7)throw new AppError("INVENTORY_INTEGRITY_MISMATCH","مجموع دفعات التكلفة لا يطابق رصيد المخزن؛ تم إيقاف التعديل لحماية التكلفة",409);
      const nextValue=quantity*parsed.data.averageUnitCost;
      await client.query("UPDATE inventory_lots SET unit_cost=$1,updated_at=now() WHERE product_id=$2 AND warehouse_id=$3 AND location_id=$4 AND remaining_quantity>0",[parsed.data.averageUnitCost,parsed.data.productId,parsed.data.warehouseId,parsed.data.locationId]);
      const updated=await client.query("UPDATE stock_balances SET avg_unit_cost=$1,inventory_value=$2,updated_at=now() WHERE product_id=$3 AND warehouse_id=$4 AND location_id=$5 RETURNING *",[parsed.data.averageUnitCost,nextValue,parsed.data.productId,parsed.data.warehouseId,parsed.data.locationId]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"revalue",module:"warehouse",entityType:"stock_balance",entityId:before.id,beforeData:{productId:parsed.data.productId,warehouseId:parsed.data.warehouseId,locationId:parsed.data.locationId,quantity,avg_unit_cost:Number(before.avg_unit_cost),inventory_value:Number(before.inventory_value)},afterData:{productId:parsed.data.productId,warehouseId:parsed.data.warehouseId,locationId:parsed.data.locationId,quantity,avg_unit_cost:parsed.data.averageUnitCost,inventory_value:nextValue},metadata:{notes:parsed.data.notes??null,unitCostChanged:true},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return {data:updated.rows[0]};
    });
  });

  // Zero a WIP / finished-goods warehouse: one ADJUSTMENT_OUT per stocked line, no order link (no order cost / profit impact).
  const ZEROABLE=["WIP","FINISHED_GOODS"];
  async function zeroLines(db:{query:(q:string,p?:unknown[])=>Promise<{rows:any[];rowCount:number|null}>},warehouseId:string,lock:boolean){
    const wh=await db.query("SELECT id,name,warehouse_type,is_active FROM warehouses WHERE id=$1",[warehouseId]);
    if(!wh.rowCount)throw new AppError("WAREHOUSE_NOT_FOUND","المخزن غير موجود",404);
    if(!ZEROABLE.includes(wh.rows[0].warehouse_type))throw new AppError("WAREHOUSE_TYPE_NOT_ALLOWED","تصفير المخزن متاح لمخازن التشغيل تحت التصنيع والمنتج التام فقط، ومخزن الخامات ممنوع.",409);
    const lines=await db.query("SELECT b.product_id,b.location_id,b.quantity,b.inventory_value,p.name AS product_name,l.name AS location_name FROM stock_balances b JOIN products p ON p.id=b.product_id JOIN warehouse_locations l ON l.id=b.location_id WHERE b.warehouse_id=$1 AND b.quantity>0 ORDER BY b.product_id,b.location_id"+(lock?" FOR UPDATE OF b":""),[warehouseId]);
    return {warehouse:wh.rows[0],lines:lines.rows};
  }
  app.get("/api/warehouses/:id/zero-preview",{preHandler:[authenticateRequest,requirePermission("warehouse.move")]},async(request)=>{
    const id=z.string().uuid().safeParse((request.params as {id:string}).id);
    if(!id.success)throw new AppError("VALIDATION_ERROR","معرف المخزن غير صحيح",422);
    const r=await zeroLines(pool,id.data,false);
    return {data:{warehouse:{id:r.warehouse.id,name:r.warehouse.name,type:r.warehouse.warehouse_type},lineCount:r.lines.length,
      lines:r.lines.map(l=>({productId:l.product_id,productName:l.product_name,locationId:l.location_id,locationName:l.location_name,quantity:Number(l.quantity)})),
      warning:"بعد التصفير يصبح رصيد التسليم من هذا المخزن صفرًا. الحركات لا تُربط بأي طلبية ولا تؤثر على الربحية."}};
  });
  app.post("/api/warehouses/:id/zero",{preHandler:[authenticateRequest,requirePermission("warehouse.move")]},async(request,reply)=>{
    const id=z.string().uuid().safeParse((request.params as {id:string}).id);
    const body=z.object({confirmName:z.string().trim().min(1),notes:z.string().trim().max(300).optional()}).safeParse(request.body);
    if(!id.success||!body.success)throw new AppError("VALIDATION_ERROR","بيانات التصفير غير صحيحة",422);
    const result=await withTransaction(async client=>{
      await assertAccountingPeriodOpen(client,new Date().toISOString().slice(0,10));
      const pre=await zeroLines(client,id.data,false);
      if(body.data.confirmName!==pre.warehouse.name)throw new AppError("CONFIRMATION_MISMATCH","اكتب اسم المخزن بالضبط للتأكيد",422);
      const ids=[...new Set(pre.lines.map(l=>l.product_id as string))].sort();
      if(ids.length)await client.query("SELECT id FROM products WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",[ids]);
      const {lines}=await zeroLines(client,id.data,true);
      const moved:{movementId:string;productId:string;quantity:number}[]=[];
      for(const l of lines){
        const qty=Number(l.quantity);
        const unit=await client.query("SELECT unit_id FROM products WHERE id=$1",[l.product_id]);
        const bal=await changeBalance(client,l.product_id,id.data,l.location_id,-qty,null);
        const mv=await client.query("INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,notes,created_by,reference_type) VALUES('ADJUSTMENT',$1,$2,$3,$4,$5,$6,$7,$8,$9,'ADJUSTMENT_OUT') RETURNING id",[l.product_id,id.data,l.location_id,qty,unit.rows[0].unit_id,bal.unitCost,bal.totalCost,body.data.notes??"تصفير المخزن",request.user!.userId]);
        const consumed=await consumeInventoryLots(client,{movementId:mv.rows[0].id,productId:l.product_id,warehouseId:id.data,locationId:l.location_id,quantity:qty});
        await client.query("UPDATE stock_movements SET unit_cost=$1,total_cost=$2 WHERE id=$3",[consumed.unitCost,consumed.totalCost,mv.rows[0].id]);
        await adjustStockValueAfterLotConsumption(client,l.product_id,id.data,l.location_id,consumed.totalCost);
        await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"zero_warehouse",module:"warehouse",entityType:"stock_movement",entityId:mv.rows[0].id,afterData:{warehouseId:id.data,warehouseName:pre.warehouse.name,productId:l.product_id,quantity:qty},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
        moved.push({movementId:mv.rows[0].id,productId:l.product_id,quantity:qty});
      }
      return {warehouseId:id.data,warehouseName:pre.warehouse.name,movements:moved.length,items:moved};
    });
    return reply.code(200).send({data:result});
  });
}
