import type { FastifyInstance } from "fastify";
import { pool } from "../../db/pool.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requirePermission } from "../rbac/permission.guard.js";
import { hasPermission } from "../rbac/rbac.service.js";

export async function dashboardRoutes(app:FastifyInstance){
 // Filter option lists for the dashboard product-analytics section (read-only).
 app.get("/api/dashboard/filter-options",{preHandler:[authenticateRequest,requirePermission("dashboard.view")]},async()=>{
   // Final products that have production, all of them and with no cap: a product counts as
   // final when it is an order line item or the final output of an order stage (explicitly
   // flagged, or the last stage when no stage carries the flag), or when it is registered as
   // a finished good. Registered finished goods that are only ever recorded as an
   // intermediate stage output stay out, so semi-finished boxes do not creep back in.
   // Products with no production at all are left out of the pickers.
   const finalStageOutput=`(
                 os.is_final_product=TRUE
                 OR (
                   NOT EXISTS (SELECT 1 FROM order_stages f WHERE f.order_id=os.order_id AND f.is_final_product=TRUE AND f.status <> 'CANCELLED')
                   AND os.sequence_no=(SELECT MAX(os2.sequence_no) FROM order_stages os2 WHERE os2.order_id=os.order_id AND os2.status <> 'CANCELLED')
                 )
               )`;
  const [products,orders,employees,stages]=await Promise.all([
   pool.query(
    `SELECT p.id,p.name
       FROM products p
      WHERE p.is_active=TRUE
        AND EXISTS (SELECT 1 FROM production_entries pe WHERE pe.product_id=p.id)
        AND (
          EXISTS (SELECT 1 FROM production_order_lines pol WHERE pol.product_id=p.id)
          OR EXISTS (
            SELECT 1 FROM order_stages os
             WHERE os.output_product_id=p.id AND os.status <> 'CANCELLED' AND ${finalStageOutput}
          )
          OR (
            p.product_type='FINISHED_GOOD'
            AND NOT EXISTS (
              SELECT 1 FROM order_stages os
               WHERE os.output_product_id=p.id AND os.status <> 'CANCELLED' AND NOT ${finalStageOutput}
            )
          )
        )
      ORDER BY p.name
      LIMIT 200`
   ),
   pool.query("SELECT id,code,order_name FROM production_orders WHERE status NOT IN ('CANCELLED') ORDER BY id DESC LIMIT 200"),
   pool.query("SELECT id,full_name FROM employees WHERE is_active=TRUE ORDER BY full_name LIMIT 200"),
   pool.query("SELECT id,name FROM stages WHERE is_active=TRUE ORDER BY name LIMIT 200")
  ]);
  return {data:{products:products.rows,orders:orders.rows,employees:employees.rows,stages:stages.rows}};
 });

 // Per-product production trends + multi-product comparison (read-only).
 // Grouped by day (default last 7d), week (last 8w) or month (last 12m);
 // optional from/to and employee/order/stage filters. Labels are ISO dates.
 const TREND_ID_RE=/^[0-9a-fA-F-]{36}$/;
 app.get("/api/dashboard/product-trends",{preHandler:[authenticateRequest,requirePermission("dashboard.view")]},async(req)=>{
  const q=(req.query||{}) as Record<string,unknown>;
  const str=(k:string)=>typeof q[k]==="string"?(q[k] as string).trim():"";
  const dateRe=/^\d{4}-\d{2}-\d{2}$/;
  const fromRaw=str("from"),toRaw=str("to");
  const from=dateRe.test(fromRaw)?fromRaw:"",to=dateRe.test(toRaw)?toRaw:"";
  const employeeId=TREND_ID_RE.test(str("employee_id"))?str("employee_id"):"";
  const stageId=TREND_ID_RE.test(str("stage_id"))?str("stage_id"):"";
  const orderId=TREND_ID_RE.test(str("order_id"))?str("order_id"):"";
  const groupRaw=str("group");
  const group=(["day","week","month"] as const).includes(groupRaw as "day"|"week"|"month")?groupRaw as "day"|"week"|"month":"day";
  const ids=(str("product_ids")?str("product_ids").split(","):[]).map(x=>x.trim()).filter(x=>TREND_ID_RE.test(x)).slice(0,5);
  if(!ids.length)return {data:{group,labels:[],series:[]}};

  const trunc=group==="day"?"day":group==="week"?"week":"month";
  const step=group==="day"?"1 day":group==="week"?"1 week":"1 month";
  const back=group==="day"?"6 days":group==="week"?"7 weeks":"11 months";

  const params:unknown[]=[];
  params.push(...ids);
  const idList="("+ids.map((_,i)=>"$"+(i+1)).join(",")+")";
  let rangeSql:string;
  if(from||to){
   const lo=from||to;const hi=to||from;
   params.push(lo,hi);
   rangeSql="SELECT generate_series(date_trunc('"+trunc+"',$"+(params.length-1)+"::date)::date,date_trunc('"+trunc+"',$"+params.length+"::date)::date,INTERVAL '"+step+"')::date AS bucket";
  }else{
   rangeSql="SELECT generate_series(date_trunc('"+trunc+"',CURRENT_DATE-INTERVAL '"+back+"')::date,date_trunc('"+trunc+"',CURRENT_DATE)::date,INTERVAL '"+step+"')::date AS bucket";
  }
  const w=["pe.status='APPROVED'","pe.product_id IN "+idList];
  if(employeeId){params.push(employeeId);w.push("pe.employee_id=$"+params.length)}
  if(stageId){params.push(stageId);w.push("pe.stage_id=$"+params.length)}
  if(orderId){params.push(orderId);w.push("pe.order_stage_id IN (SELECT id FROM order_stages WHERE order_id=$"+params.length+")")}
  const sql="WITH buckets AS ("+rangeSql+"), x AS (SELECT pe.product_id,date_trunc('"+trunc+"',pe.work_date)::date AS bucket,COALESCE(SUM(pe.quantity),0) AS quantity FROM production_entries pe WHERE "+w.join(" AND ")+" GROUP BY pe.product_id,bucket) SELECT to_char(b.bucket,'YYYY-MM-DD') AS bucket,p.id AS product_id,p.name AS product_name,COALESCE(x.quantity,0) AS quantity FROM buckets b CROSS JOIN products p LEFT JOIN x ON x.bucket=b.bucket AND x.product_id=p.id WHERE p.id IN "+idList+" ORDER BY b.bucket,p.name";
  const r=await pool.query(sql,params);
  const labels:string[]=[];const byProduct=new Map<string,{name:string;values:number[]}>();
  for(const row of r.rows){
   const b=String(row.bucket);
   if(!labels.includes(b))labels.push(b);
   if(!byProduct.has(row.product_id))byProduct.set(row.product_id,{name:row.product_name,values:[]});
   byProduct.get(row.product_id)!.values.push(Number(row.quantity));
  }
  return {data:{group,labels,series:[...byProduct.entries()].map(([id,v])=>({product_id:id,name:v.name,values:v.values}))}};
 });

 app.get("/api/dashboard/summary",{preHandler:[authenticateRequest,requirePermission("dashboard.view")]},async(request)=>{
  // Money figures only for roles with a financial permission; shift supervisors and
  // other operational roles get the operational numbers without any prices.
  const permClient=await pool.connect();
  let canViewMoney=false;
  try{
   canViewMoney=(await hasPermission(permClient,request.user!.userId,"finance.revenues.view","all"))
    ||(await hasPermission(permClient,request.user!.userId,"finance.profitability.view","all"))
    ||(await hasPermission(permClient,request.user!.userId,"worker_payments.pay","all"));
  }finally{permClient.release()}
  const [production,earnings,stock,payments,advances,revenue,expenses,receiptsToday,deliveriesToday,pendingProduction,orders,productionTrend,financeTrend,orderStatus,topProducts]=await Promise.all([
   pool.query("SELECT COALESCE(SUM(quantity),0) AS quantity,COUNT(*)::int AS entries FROM production_entries WHERE work_date=CURRENT_DATE AND status='APPROVED'"),
   pool.query("SELECT COALESCE(SUM(credit_amount-debit_amount),0) AS balance,COALESCE(SUM(credit_amount),0) AS earned,COALESCE(SUM(debit_amount),0) AS paid FROM employee_earnings_ledger"),
   pool.query("SELECT COUNT(*)::int AS lines,COALESCE(SUM(quantity),0) AS quantity,COALESCE(SUM(inventory_value),0) AS value FROM stock_balances WHERE quantity>0"),
   pool.query("SELECT COUNT(*)::int AS count FROM payment_requests WHERE status='PENDING'"),
   pool.query("SELECT COUNT(*)::int AS count FROM advance_requests WHERE status='PENDING'"),
   pool.query("SELECT COALESCE(SUM(amount),0) AS value FROM order_revenues"),
   pool.query("SELECT COALESCE(SUM(e.amount-COALESCE((SELECT SUM(er.amount) FROM accounting_expense_reversals er WHERE er.expense_id=e.id),0)),0) AS value FROM accounting_expenses e"),
   pool.query("SELECT COALESCE(SUM(quantity),0) AS quantity FROM warehouse_receipt_lines wrl JOIN warehouse_receipts wr ON wr.id=wrl.receipt_id WHERE wr.receipt_date=CURRENT_DATE"),
   pool.query("SELECT COALESCE(SUM(quantity),0) AS quantity FROM stock_movements WHERE movement_type='OUT' AND reference_type='DELIVERY' AND created_at::date=CURRENT_DATE"),
   pool.query("SELECT COUNT(*)::int AS count FROM production_entries WHERE status='PENDING'"),
   pool.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE status IN ('PLANNED','IN_PROGRESS'))::int AS active,COUNT(*) FILTER (WHERE status='COMPLETED')::int AS completed FROM production_orders"),
   pool.query(`WITH days AS (SELECT generate_series(CURRENT_DATE-INTERVAL '6 days',CURRENT_DATE,INTERVAL '1 day')::date AS day), x AS (SELECT work_date AS day,COALESCE(SUM(quantity),0) AS quantity,COUNT(*)::int AS entries FROM production_entries WHERE work_date>=CURRENT_DATE-6 AND status='APPROVED' GROUP BY work_date) SELECT d.day,COALESCE(x.quantity,0) AS quantity,COALESCE(x.entries,0) AS entries FROM days d LEFT JOIN x USING(day) ORDER BY d.day`),
   pool.query(`WITH days AS (SELECT generate_series(CURRENT_DATE-INTERVAL '6 days',CURRENT_DATE,INTERVAL '1 day')::date AS day), r AS (SELECT created_at::date AS day,COALESCE(SUM(amount),0) AS value FROM order_revenues WHERE created_at>=CURRENT_DATE-6 GROUP BY 1), e AS (SELECT expense_date AS day,COALESCE(SUM(ae.amount-COALESCE((SELECT SUM(er.amount) FROM accounting_expense_reversals er WHERE er.expense_id=ae.id),0)),0) AS value FROM accounting_expenses ae WHERE expense_date>=CURRENT_DATE-6 GROUP BY 1) SELECT d.day,COALESCE(r.value,0) AS revenue,COALESCE(e.value,0) AS expenses FROM days d LEFT JOIN r USING(day) LEFT JOIN e USING(day) ORDER BY d.day`),
   pool.query("SELECT status,COUNT(*)::int AS count FROM production_orders GROUP BY status ORDER BY status"),
   pool.query("SELECT p.name AS product_name,COALESCE(SUM(pe.quantity),0) AS quantity FROM production_entries pe JOIN products p ON p.id=pe.product_id WHERE pe.work_date>=CURRENT_DATE-6 AND pe.status='APPROVED' GROUP BY p.id,p.name ORDER BY quantity DESC LIMIT 5")
  ]);
  const revenueValue=Number(revenue.rows[0].value||0),expenseValue=Number(expenses.rows[0].value||0);
  const earningsRow=earnings.rows[0],stockRow=stock.rows[0];
  return {data:{
    canViewMoney,
    production:production.rows[0],
    earnings:canViewMoney?earningsRow:{balance:"0",earned:"0",paid:"0"},
    stock:canViewMoney?stockRow:{lines:stockRow.lines,quantity:stockRow.quantity,value:"0"},
    finance:canViewMoney?{revenue:revenueValue,expenses:expenseValue,net:revenueValue-expenseValue}:{revenue:0,expenses:0,net:0},
    warehouse:{receiptsToday:receiptsToday.rows[0].quantity,deliveriesToday:deliveriesToday.rows[0].quantity},
    pendingProduction:pendingProduction.rows[0].count,pendingPayments:payments.rows[0].count,pendingAdvances:advances.rows[0].count,
    orders:orders.rows[0],productionTrend:productionTrend.rows,financeTrend:canViewMoney?financeTrend.rows:[],orderStatus:orderStatus.rows,topProducts:topProducts.rows
  }};
 });
}