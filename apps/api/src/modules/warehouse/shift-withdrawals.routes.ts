import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTransaction, pool } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requireAnyPermission, requirePermission } from "../rbac/permission.guard.js";
import { hasPermission } from "../rbac/rbac.service.js";
import { writeAudit } from "../audit/audit.service.js";
import { assertAccountingPeriodOpen } from "../accounting/period-lock.service.js";

// A shift withdrawal takes inputs out of the warehouse and charges them to the order. A finished
// good leaves on delivery and scrap moves to the scrap warehouse, so neither is a withdrawal
// (Mohamed's rule: shift withdrawals are raw materials, recorded manually against the order).
const WITHDRAWAL_PRODUCT_TYPES=["RAW_MATERIAL","COMPONENT","CONSUMABLE"];

const line=z.object({
  productId:z.string().uuid().optional(),
  barcode:z.string().trim().min(1).max(120).optional(),
  warehouseId:z.string().uuid(),
  quantity:z.number().positive(),
  notes:z.string().trim().max(300).nullable().optional()
}).refine(item=>Boolean(item.productId||item.barcode),{message:"كل سطر يحتاج صنفًا أو باركود"});

const schema=z.object({
  shiftId:z.string().uuid().optional(),
  withdrawalDate:z.string().date().optional(),
  employeeId:z.string().uuid().optional(),
  orderId:z.string().uuid().nullable().optional(),
  orderStageId:z.string().uuid().nullable().optional(),
  notes:z.string().trim().max(500).nullable().optional(),
  lines:z.array(line).min(1).max(100)
});

async function consumeWarehouseStock(client: import("pg").PoolClient, input:{
  productId:string; warehouseId:string; quantity:number; withdrawalId:string; orderId:string|null; orderStageId:string|null; createdBy:string;
}) {
  let remaining=input.quantity;
  const lots=await client.query(`
    SELECT id,location_id,remaining_quantity,unit_cost
      FROM inventory_lots
     WHERE product_id=$1 AND warehouse_id=$2 AND remaining_quantity>0 AND cost_confirmed=TRUE
     ORDER BY created_at ASC,id ASC
     FOR UPDATE`,
    [input.productId,input.warehouseId]
  );
  const allocations:{lotId:string;locationId:string;quantity:number;unitCost:number;totalCost:number}[]=[];
  for(const lot of lots.rows){
    if(remaining<=1e-9)break;
    const available=Number(lot.remaining_quantity);
    const take=Math.min(remaining,available);
    const totalCost=take*Number(lot.unit_cost);
    await client.query("UPDATE inventory_lots SET remaining_quantity=remaining_quantity-$1,updated_at=now() WHERE id=$2",[take,lot.id]);
    allocations.push({lotId:lot.id,locationId:lot.location_id,quantity:take,unitCost:Number(lot.unit_cost),totalCost});
    remaining-=take;
  }
  if(remaining>1e-9)throw new AppError("INVENTORY_LOT_INSUFFICIENT","رصيد الصنف في المخزن لا يكفي للمسحوب المطلوب",409);

  const byLocation=new Map<string,{quantity:number;totalCost:number;allocations:typeof allocations}>();
  for(const a of allocations){
    const current=byLocation.get(a.locationId)??{quantity:0,totalCost:0,allocations:[]};
    current.quantity+=a.quantity;current.totalCost+=a.totalCost;current.allocations.push(a);byLocation.set(a.locationId,current);
  }

  for(const [locationId,g] of byLocation){
    const balance=await client.query(
      "SELECT quantity,inventory_value FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3 FOR UPDATE",
      [input.productId,input.warehouseId,locationId]
    );
    const currentQty=Number(balance.rows[0]?.quantity??0);
    const currentValue=Number(balance.rows[0]?.inventory_value??0);
    const nextQty=currentQty-g.quantity;
    const nextValue=Math.max(0,currentValue-g.totalCost);
    if(nextQty<-1e-9)throw new AppError("INSUFFICIENT_STOCK","رصيد المخزن لا يكفي للمسحوب المطلوب",409);
    if(balance.rowCount){
      await client.query(
        "UPDATE stock_balances SET quantity=$1,inventory_value=$2,avg_unit_cost=$3,updated_at=now() WHERE product_id=$4 AND warehouse_id=$5 AND location_id=$6",
        [Math.max(0,nextQty),nextValue,nextQty>0?nextValue/nextQty:0,input.productId,input.warehouseId,locationId]
      );
    }
    const unit=await client.query("SELECT unit_id FROM products WHERE id=$1",[input.productId]);
    const movement=await client.query(`
      INSERT INTO stock_movements(
        movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,
        notes,created_by,reference_type,reference_id,order_id,order_stage_id
      )
      VALUES('OUT',$1,$2,$3,$4,$5,$6,$7,$8,$9,'SHIFT_WITHDRAWAL',$10,$11,$12)
      RETURNING id`,
      [
        input.productId,input.warehouseId,locationId,g.quantity,unit.rows[0].unit_id,
        g.quantity>0?g.totalCost/g.quantity:0,g.totalCost,
        "مسحوب وردية "+input.withdrawalId,input.createdBy,input.withdrawalId,input.orderId,input.orderStageId
      ]
    );
    for(const a of g.allocations){
      await client.query(
        "INSERT INTO stock_movement_lots(movement_id,lot_id,quantity,unit_cost,total_cost) VALUES($1,$2,$3,$4,$5)",
        [movement.rows[0].id,a.lotId,a.quantity,a.unitCost,a.totalCost]
      );
    }
  }
  return {totalCost:allocations.reduce((s,a)=>s+a.totalCost,0),locations:[...byLocation.keys()]};
}


type AssignedShift={id:string;code:string;name:string;start_time:string;end_time:string;crosses_midnight:boolean;in_window:boolean};

// Active shifts the employee is assigned to on the given date; in_window marks the
// shift whose time range contains the current Cairo wall-clock time.
async function assignedShifts(db:{query:(sql:string,params:unknown[])=>Promise<{rows:any[]}>},employeeId:string,date:string|null):Promise<AssignedShift[]>{
  const r=await db.query(`
    WITH now_t AS (SELECT (now() AT TIME ZONE 'Africa/Cairo')::time AS t)
    SELECT s.id,s.code,s.name,s.start_time::text AS start_time,s.end_time::text AS end_time,s.crosses_midnight,
           CASE WHEN s.crosses_midnight THEN (n.t>=s.start_time OR n.t<s.end_time)
                ELSE (n.t>=s.start_time AND n.t<s.end_time) END AS in_window
      FROM shift_employees se
      JOIN shifts s ON s.id=se.shift_id AND s.is_active=TRUE
      CROSS JOIN now_t n
     WHERE se.employee_id=$1 AND se.is_active=TRUE
       AND (se.starts_on IS NULL OR se.starts_on<=COALESCE($2::date,CURRENT_DATE))
       AND (se.ends_on IS NULL OR se.ends_on>=COALESCE($2::date,CURRENT_DATE))
     ORDER BY s.code`,[employeeId,date]);
  return r.rows;
}

function pickCurrentShift(shifts:AssignedShift[]):string|null{
  if(shifts.length===1)return shifts[0]?.id??null;
  const live=shifts.filter(s=>s.in_window);
  return live.length===1?live[0]?.id??null:null;
}

export async function shiftWithdrawalRoutes(app:FastifyInstance){
 // A worker who records withdrawals but cannot view the warehouse sees only their own:
 // the permission decides the scope on the server, not a hidden button on the screen.
 async function canViewAllWithdrawals(userId:string):Promise<boolean>{
  const client=await pool.connect();
  try{return await hasPermission(client,userId,"warehouse.view","all")}finally{client.release()}
 }

 app.get("/api/shift-withdrawals",{preHandler:[authenticateRequest,requireAnyPermission(["warehouse.view","all"],["warehouse.shift_withdrawal.create","all"])]},async(request)=>{
  const parsed=z.object({limit:z.coerce.number().int().min(1).max(300).default(300),offset:z.coerce.number().int().nonnegative().default(0)}).safeParse(request.query);
  if(!parsed.success)throw new AppError("VALIDATION_ERROR","بيانات ترقيم صفحات مسحوبات الورديات غير صحيحة",422);
  const {limit,offset}=parsed.data;
  const viewAll=await canViewAllWithdrawals(request.user!.userId);
  // The list query numbers its own parameters ($1,$2 for paging), so the scope gets $3/$4
  // there and $1/$2 in the count query, which takes the scope alone.
  const scopeSql=viewAll?"":" WHERE (sw.created_by=$3 OR sw.employee_id=$4)";
  const countScopeSql=viewAll?"":" WHERE (sw.created_by=$1 OR sw.employee_id=$2)";
  const scopeParams:unknown[]=viewAll?[]:[request.user!.userId,request.user!.employeeId??"00000000-0000-0000-0000-000000000000"];
  const [r,totalResult]=await Promise.all([
   pool.query(`
    SELECT sw.id,sw.code,sw.withdrawal_date,sw.created_at,sw.notes,
           s.code AS shift_code,s.name AS shift_name,
           e.code AS employee_code,e.full_name AS employee_name,
           o.code AS order_code,o.order_name,
           cu.username AS created_by_username,cu.code AS created_by_code,
           COUNT(l.id)::int AS line_count,
           COALESCE(SUM(l.quantity),0) AS total_quantity,
           COALESCE(string_agg(DISTINCT p.name,' '),'') AS product_names,
           COALESCE(string_agg(DISTINCT NULLIF(l.notes,''),' '),'') AS line_descriptions
      FROM shift_withdrawals sw
      JOIN shifts s ON s.id=sw.shift_id
      LEFT JOIN employees e ON e.id=sw.employee_id
      LEFT JOIN production_orders o ON o.id=sw.order_id
      LEFT JOIN users cu ON cu.id=sw.created_by
      LEFT JOIN shift_withdrawal_lines l ON l.withdrawal_id=sw.id
      LEFT JOIN products p ON p.id=l.product_id
     ${scopeSql} GROUP BY sw.id,s.code,s.name,e.code,e.full_name,o.code,o.order_name,cu.username,cu.code
     ORDER BY sw.withdrawal_date DESC,sw.created_at DESC,sw.id DESC
     LIMIT $1 OFFSET $2`,[limit,offset,...scopeParams]),
   pool.query("SELECT COUNT(*)::int AS total FROM shift_withdrawals sw"+countScopeSql,scopeParams)
  ]);
  const total=Number(totalResult.rows[0]?.total||0);
  return {data:r.rows,pagination:{limit,offset,total,hasMore:offset+r.rows.length<total}};
 });

 app.get("/api/shift-withdrawals/:id",{preHandler:[authenticateRequest,requireAnyPermission(["warehouse.view","all"],["warehouse.shift_withdrawal.create","all"])]},async(request)=>{
  const id=(request.params as {id:string}).id;
  const header=await pool.query(`
    SELECT sw.*,s.code AS shift_code,s.name AS shift_name,e.full_name AS employee_name,
           o.code AS order_code,o.order_name,cu.username AS created_by_username,cu.code AS created_by_code
      FROM shift_withdrawals sw
      JOIN shifts s ON s.id=sw.shift_id
      LEFT JOIN employees e ON e.id=sw.employee_id
      LEFT JOIN production_orders o ON o.id=sw.order_id
      LEFT JOIN users cu ON cu.id=sw.created_by
     WHERE sw.id=$1`,[id]);
  if(!header.rowCount)throw new AppError("WITHDRAWAL_NOT_FOUND","مسحوب الوردية غير موجود",404);
  if(!(await canViewAllWithdrawals(request.user!.userId))&&header.rows[0].created_by!==request.user!.userId&&header.rows[0].employee_id!==(request.user!.employeeId??null))
   throw new AppError("WITHDRAWAL_NOT_FOUND","مسحوب الوردية غير موجود",404);
  const lines=await pool.query(`
    SELECT l.*,p.code AS product_code,p.name AS product_name,w.name AS warehouse_name,
           u.name AS unit_name
      FROM shift_withdrawal_lines l
      JOIN products p ON p.id=l.product_id
      JOIN warehouses w ON w.id=l.warehouse_id
      JOIN units u ON u.id=l.unit_id
     WHERE l.withdrawal_id=$1 ORDER BY l.id`,[id]);
  return {data:{withdrawal:header.rows[0],lines:lines.rows}};
 });


 app.get("/api/shift-withdrawals/context",{preHandler:[authenticateRequest,requireAnyPermission(["warehouse.move","all"],["warehouse.shift_withdrawal.create","all"])]},async(request)=>{
  const employeeId=request.user!.employeeId;
  const client=await pool.connect();
  try{
   const canChoose=await hasPermission(client,request.user!.userId,"shifts.assign_employee","all");
   if(!employeeId)return {data:{employee:null,shifts:[],current_shift_id:null,can_choose_manually:true}};
   const emp=await client.query("SELECT id,code,full_name FROM employees WHERE id=$1 AND is_active=TRUE",[employeeId]);
   const shifts=await assignedShifts(client,employeeId,null);
   return {data:{
    employee:emp.rowCount?{id:emp.rows[0].id,code:emp.rows[0].code,name:emp.rows[0].full_name}:null,
    shifts,current_shift_id:pickCurrentShift(shifts),can_choose_manually:canChoose||!emp.rowCount
   }};
  }finally{client.release()}
 });

 app.post("/api/shift-withdrawals",{preHandler:[authenticateRequest,requireAnyPermission(["warehouse.move","all"],["warehouse.shift_withdrawal.create","all"])]},async(request,reply)=>{
  const p=schema.safeParse(request.body);
  if(!p.success)throw new AppError("VALIDATION_ERROR","بيانات مسحوبات الوردية غير صحيحة",422);
  const result=await withTransaction(async client=>{
   const withdrawalDate=p.data.withdrawalDate??new Date().toISOString().slice(0,10);
   await assertAccountingPeriodOpen(client,withdrawalDate);
   // The responsible employee is the signed-in account's employee. Only users who can
   // assign staff to shifts may record a withdrawal under someone else.
   const ownEmployeeId=request.user!.employeeId;
   const employeeId=p.data.employeeId??ownEmployeeId;
   if(!employeeId)throw new AppError("EMPLOYEE_REQUIRED","الحساب غير مربوط بموظف، اختر الموظف المسؤول",422);
   if(ownEmployeeId&&employeeId!==ownEmployeeId&&!(await hasPermission(client,request.user!.userId,"shifts.assign_employee","all")))
     throw new AppError("EMPLOYEE_MISMATCH","لا يمكن تسجيل مسحوب باسم موظف آخر",403);
   let shiftId=p.data.shiftId;
   if(!shiftId){
     shiftId=pickCurrentShift(await assignedShifts(client,employeeId,p.data.withdrawalDate??null))??undefined;
     if(!shiftId)throw new AppError("SHIFT_REQUIRED","تعذر تحديد الوردية تلقائيًا، اختر الوردية",422);
   }
   // Use the same product-first lock order as warehouse receipts/movements.
   // Lock all products in a deterministic order before locking FIFO lots or balances.
   // A scanned barcode is resolved on the server, so a hand-edited request cannot
   // withdraw one product while the screen shows another.
   const resolvedLines:{productId:string;warehouseId:string;quantity:number;notes?:string|null}[]=[];
   for(const item of p.data.lines){
     let productId=item.productId??null;
     if(item.barcode){
       const byBarcode=await client.query("SELECT id FROM products WHERE barcode=$1 AND is_active=TRUE AND track_inventory=TRUE",[item.barcode]);
       if(!byBarcode.rowCount)throw new AppError("BARCODE_NOT_FOUND","لا يوجد صنف بهذا الباركود",422);
       const scannedId=byBarcode.rows[0].id as string;
       if(productId&&productId!==scannedId)throw new AppError("BARCODE_MISMATCH","الباركود الممسوح لا يطابق الصنف المحدد",409);
       productId=scannedId;
     }
     if(!productId)throw new AppError("PRODUCT_REQUIRED","كل سطر يحتاج صنفًا أو باركود",422);
     resolvedLines.push({productId,warehouseId:item.warehouseId,quantity:item.quantity,notes:item.notes??null});
   }
   const productIds=[...new Set(resolvedLines.map(item=>item.productId))].sort();
   const lockedProducts=await client.query(
     "SELECT id,name,product_type FROM products WHERE id=ANY($1::uuid[]) AND is_active=TRUE AND track_inventory=TRUE ORDER BY id FOR UPDATE",
     [productIds]
   );
   if(lockedProducts.rowCount!==productIds.length)throw new AppError("PRODUCT_NOT_FOUND","يوجد صنف غير موجود أو غير متابع مخزنيًا",422);
   const notWithdrawable=lockedProducts.rows.find(row=>!WITHDRAWAL_PRODUCT_TYPES.includes(String(row.product_type)));
   if(notWithdrawable)
     throw new AppError("WITHDRAWAL_PRODUCT_NOT_ALLOWED",`«${notWithdrawable.name}» مش من مسحوبات المخزن: المسحوبات للخامات والمكونات والمستلزمات بس، والمنتج النهائي بيخرج بتسليم والهالك بيتحول لمخزن الهالك`,422);
   const shift=await client.query("SELECT id FROM shifts WHERE id=$1 AND is_active=TRUE",[shiftId]);
   if(!shift.rowCount)throw new AppError("SHIFT_NOT_FOUND","الوردية غير موجودة أو غير نشطة",422);

   const employee=await client.query(`
     SELECT e.id
       FROM employees e
       JOIN shift_employees se ON se.employee_id=e.id
      WHERE e.id=$1 AND se.shift_id=$2 AND e.is_active=TRUE AND se.is_active=TRUE
        AND (se.starts_on IS NULL OR se.starts_on<=COALESCE($3::date,CURRENT_DATE))
        AND (se.ends_on IS NULL OR se.ends_on>=COALESCE($3::date,CURRENT_DATE))`,
     [employeeId,shiftId,p.data.withdrawalDate??null]
   );
   if(!employee.rowCount)throw new AppError("EMPLOYEE_NOT_ASSIGNED_TO_SHIFT","الموظف غير مربوط بالوردية المحددة",422);

   if(p.data.orderStageId&&!p.data.orderId)throw new AppError("ORDER_REQUIRED_FOR_STAGE","اختيار مرحلة الطلب يحتاج اختيار الطلبية أولًا",422);
   if(p.data.orderId){
     const order=await client.query("SELECT id,status FROM production_orders WHERE id=$1 FOR UPDATE",[p.data.orderId]);
     if(!order.rowCount)throw new AppError("ORDER_NOT_FOUND","الطلبية غير موجودة",422);
     if(order.rows[0].status==="CANCELLED"||order.rows[0].status==="COMPLETED")throw new AppError("ORDER_CLOSED","لا يمكن تسجيل مسحوبات على طلبية مكتملة أو ملغاة",409);
   }
   if(p.data.orderStageId){
     const stage=await client.query(`
       SELECT os.id,os.order_id,os.output_product_id,os.status
         FROM order_stages os WHERE os.id=$1 FOR UPDATE`,[p.data.orderStageId]);
     if(!stage.rowCount)throw new AppError("ORDER_STAGE_NOT_FOUND","مرحلة الطلب غير موجودة",422);
     if(stage.rows[0].order_id!==p.data.orderId)throw new AppError("ORDER_STAGE_ORDER_MISMATCH","مرحلة الطلب لا تنتمي إلى الطلبية المحددة",409);
     if(stage.rows[0].status==="CANCELLED"||stage.rows[0].status==="COMPLETED")throw new AppError("ORDER_STAGE_CLOSED","لا يمكن تسجيل مسحوبات على مرحلة مغلقة",409);
   }

   const h=await client.query(`
     INSERT INTO shift_withdrawals(shift_id,withdrawal_date,employee_id,order_id,order_stage_id,notes,created_by)
     VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
     [shiftId,p.data.withdrawalDate??new Date().toISOString().slice(0,10),employeeId,p.data.orderId??null,p.data.orderStageId??null,p.data.notes??null,request.user!.userId]
   );

   for(const item of resolvedLines){
    const product=await client.query("SELECT id,unit_id FROM products WHERE id=$1 AND is_active=TRUE AND track_inventory=TRUE",[item.productId]);
    if(!product.rowCount)throw new AppError("PRODUCT_NOT_FOUND","الصنف غير موجود أو غير متابع مخزنيًا",422);
    const warehouse=await client.query("SELECT id FROM warehouses WHERE id=$1 AND is_active=TRUE",[item.warehouseId]);
    if(!warehouse.rowCount)throw new AppError("WAREHOUSE_NOT_FOUND","المخزن غير موجود أو غير نشط",422);
    // A stage withdrawal represents consumed inputs, not the stage output. Input
    // products must be allowed to differ from order_stages.output_product_id.
    const available=await client.query(
      "SELECT COALESCE(SUM(remaining_quantity),0) AS quantity FROM inventory_lots WHERE product_id=$1 AND warehouse_id=$2 AND remaining_quantity>0 AND cost_confirmed=TRUE",
      [item.productId,item.warehouseId]
    );
    if(Number(available.rows[0].quantity)<item.quantity)throw new AppError("INSUFFICIENT_STOCK","الكمية المطلوبة أكبر من رصيد الصنف في المخزن",409);

    const consumed=await consumeWarehouseStock(client,{
      productId:item.productId,warehouseId:item.warehouseId,quantity:item.quantity,
      withdrawalId:h.rows[0].id,orderId:p.data.orderId??null,orderStageId:p.data.orderStageId??null,createdBy:request.user!.userId
    });

    const locations=consumed.locations;
    await client.query(`
      INSERT INTO shift_withdrawal_lines(withdrawal_id,product_id,warehouse_id,location_id,quantity,unit_id,notes)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [h.rows[0].id,item.productId,item.warehouseId,locations.length===1?locations[0]:null,item.quantity,product.rows[0].unit_id,item.notes??null]
    );
   }
   await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"create",module:"warehouse",entityType:"shift_withdrawal",entityId:h.rows[0].id,afterData:h.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
   return h.rows[0];
  });
  return reply.code(201).send({data:result});
 });
}
