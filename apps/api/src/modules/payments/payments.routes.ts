import { amountUnits, roundedAmount } from "./settlement-money.js";
import type { FastifyInstance } from "fastify";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requireAnyPermission, requirePermission } from "../rbac/permission.guard.js";
import { assertAccountingPeriodOpen } from "../accounting/period-lock.service.js";
import { hasPermission } from "../rbac/rbac.service.js";

import { orderAccountSql, projectionAdjustmentBridgeSql, getSettlementReconciliation } from "./settlement-calculation.js";
import { distributeProportionally } from "./overpayment-distribution.js";
import { allocateUnallocatedWorkerPaymentsForEmployee } from "./worker-payment-unallocated-allocation.service.js";

const requestSchema = z.object({
  amount: z.number().positive(),
  method: z.string().trim().min(1).max(50),
  transferReference: z.string().trim().min(3).max(120).nullable().optional(),
  beneficiaryName: z.string().trim().min(2, "اسم المستفيد مطلوب").max(120)
}).superRefine((value, ctx) => {
  if (["VODAFONE_CASH", "INSTAPAY", "BANK"].includes(value.method) && !value.transferReference?.trim()) {
    ctx.addIssue({ code: "custom", path: ["transferReference"], message: "رقم التحويل أو الحساب مطلوب لطريقة القبض المختارة" });
  }
});
const paymentMethodSchema = z.object({
  code: z.string().trim().regex(/^[A-Z0-9_]{2,50}$/),
  name: z.string().trim().min(2).max(100),
  sortOrder: z.number().int().min(0).max(9999).default(0)
});

const rejectSchema = z.object({ reason: z.string().trim().min(2).max(500) });

function isUniqueViolation(error: unknown): boolean {
  const code=typeof error==="object"&&error!==null&&"code" in error?(error as {code?:unknown}).code:null;
  return code==="23505";
}

// Own-scope access follows the account's employee link, never a role code:
// any role granted an own-scoped payment permission sees only its own rows.
async function ownEmployeeId(userId:string) {
  const r=await pool.query("SELECT employee_id FROM users WHERE id=$1",[userId]);
  return (r.rows[0]?.employee_id as string|null|undefined) ?? null;
}

// COMPAT (rolling deploy before migration 2026112501 runs in production):
// the legacy worker role still holds the broad payment_requests.view grant.
// Until the migration swaps it to view_own, keep its historical own-only
// filtering so pre-migration production never widens to all requests.
// After the migration this check is inert (worker no longer holds view)
// and can be removed in a later cleanup.
async function hasLegacyWorkerRole(userId:string) {
  const r=await pool.query(
    `SELECT EXISTS(
       SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id
       WHERE ur.user_id=$1 AND r.code='worker' AND r.is_active=TRUE
     ) AS legacy`,[userId]);
  return Boolean(r.rows[0]?.legacy);
}

async function lockEmployee(client: import("pg").PoolClient, employeeId:string) {
  const r=await client.query(
    "SELECT id FROM employees WHERE id=$1 AND is_active=TRUE FOR UPDATE",
    [employeeId]
  );
  if (!r.rowCount) throw new AppError("EMPLOYEE_NOT_FOUND", "الموظف غير موجود أو غير نشط", 409);
}

async function getBalance(client: import("pg").PoolClient, employeeId:string) {
  const r=await client.query(
    `SELECT COALESCE(SUM(credit_amount - debit_amount),0) AS balance
       FROM employee_earnings_ledger
      WHERE employee_id=$1
        AND payroll_item_id IS NULL
        AND payroll_adjustment_line_id IS NULL
        AND payroll_payment_id IS NULL`,
    [employeeId]
  );
  return Number(r.rows[0]?.balance ?? 0);
}

function activeDifferencePaymentProductionAllocationSql(paymentIdExpr:string,settlementIdExpr:string|null,approvedAtCondition="") {
  const eligible = `p.status='APPROVED' ${approvedAtCondition}`;
  const net = (alias:string,source:string) =>
    `GREATEST(${alias}.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r
      WHERE r.allocation_source='${source}' AND r.source_allocation_id=${alias}.id),0),0)`;
  const canonical = settlementIdExpr ? `
    WHEN EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations x WHERE x.settlement_id=${settlementIdExpr})
      THEN COALESCE((SELECT SUM(${net("a","EMPLOYEE_EARNINGS_SETTLEMENT")})
        FROM employee_earnings_settlement_allocations a
        JOIN production_entries p ON p.id=a.production_entry_id
        WHERE a.settlement_id=${settlementIdExpr} AND ${eligible}),0)
        +COALESCE((SELECT SUM(ev.amount)
          FROM worker_payment_settlement_difference_events ev
          JOIN production_entries p ON p.id=ev.production_entry_id
          WHERE ev.worker_payment_id=${paymentIdExpr}
            AND ev.event_type='ALLOCATED_TO_PRODUCTION'
            AND ${eligible}
            AND NOT EXISTS(SELECT 1 FROM worker_payment_settlement_difference_events rv
              WHERE rv.reverses_event_id=ev.id AND rv.event_type='REVERSED')),0)` : "";
  return `CASE
    ${canonical}
    WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations x WHERE x.worker_payment_id=${paymentIdExpr})
      THEN COALESCE((SELECT SUM(${net("a","WORKER_PAYMENT_ORDER")})
        FROM worker_payment_order_allocations a
        JOIN production_entries p ON p.id=a.production_entry_id
        WHERE a.worker_payment_id=${paymentIdExpr} AND ${eligible}),0)
    ELSE COALESCE((SELECT SUM(${net("a","WORKER_PAYMENT_LEGACY")})
      FROM worker_payment_allocations a
      JOIN production_entries p ON p.id=a.production_entry_id
      WHERE a.worker_payment_id=${paymentIdExpr} AND ${eligible}),0)
  END`;
}

export async function getAvailableEarnings(client:import("pg").PoolClient,employeeId:string) {
  // An explicit employee closure freezes only production approved at closure time.
  // Earnings approved afterwards remain payable and are calculated independently.
  const closure=await client.query(
    "SELECT closed_at FROM employee_production_closures WHERE employee_id=$1 AND status='ACTIVE' ORDER BY closed_at DESC LIMIT 1",
    [employeeId]
  );
  if(closure.rowCount){
    const cutoff=closure.rows[0].closed_at;
    const future=await client.query(`
      SELECT
        COALESCE(SUM(COALESCE(pe.total_earning_amount,pe.earning_amount)),0) AS earned,
        COALESCE((SELECT SUM(CASE
          WHEN s.worker_payment_id IS NOT NULL AND EXISTS(SELECT 1 FROM worker_payment_settlement_differences d WHERE d.worker_payment_id=s.worker_payment_id)
            THEN ${activeDifferencePaymentProductionAllocationSql("s.worker_payment_id","s.id","AND p.approved_at>$2")}
          ELSE s.gross_amount-CASE WHEN s.worker_payment_id IS NOT NULL THEN COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=s.worker_payment_id),0) ELSE 0 END
        END) FROM employee_earnings_settlements s
          WHERE s.employee_id=$1 AND s.created_at>$2),0) AS settled,
        COALESCE((SELECT SUM(CASE
          WHEN EXISTS(SELECT 1 FROM worker_payment_settlement_differences d WHERE d.worker_payment_id=wp.id)
            THEN ${activeDifferencePaymentProductionAllocationSql("wp.id",null,"AND p.approved_at>$2")}
          ELSE wp.gross_amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)
        END) FROM worker_payments wp
          LEFT JOIN employee_earnings_settlements s ON s.worker_payment_id=wp.id
          WHERE wp.employee_id=$1 AND s.id IS NULL AND wp.created_at>$2),0) AS legacy_paid,
        COALESCE((SELECT SUM(m.amount_snapshot)
          FROM historical_production_settlement_marks m
          JOIN production_entries marked ON marked.id=m.production_entry_id
          WHERE m.employee_id=$1 AND m.status='PAID_PREVIOUSLY'
            AND marked.status='APPROVED' AND marked.approved_at>$2),0) AS historical_paid,
        COALESCE((SELECT SUM(CASE WHEN a.adjustment_type='BONUS' THEN a.amount ELSE -a.amount END)
          FROM employee_earnings_adjustments a
          WHERE a.employee_id=$1 AND a.production_entry_id IS NULL AND a.created_at>$2),0)
        + COALESCE((SELECT SUM(l.credit_amount-l.debit_amount)
          FROM employee_earnings_ledger l
          WHERE l.employee_id=$1 AND l.entry_type='ADJUSTMENT' AND l.production_entry_id IS NULL
            AND l.advance_repayment_id IS NULL AND l.created_at>$2
            AND l.payroll_item_id IS NULL
            AND l.payroll_adjustment_line_id IS NULL
            AND l.payroll_payment_id IS NULL
            AND l.settlement_id IS NULL AND l.financial_reversal_id IS NULL
            AND NOT EXISTS(SELECT 1 FROM employee_earnings_adjustments a WHERE a.ledger_id=l.id)),0) + ${projectionAdjustmentBridgeSql("$1","$2")} AS adjustments
      FROM production_entries pe
      WHERE pe.employee_id=$1 AND pe.status='APPROVED' AND pe.approved_at>$2
    `,[employeeId,cutoff]);
    return roundedAmount(amountUnits(future.rows[0].earned)+amountUnits(future.rows[0].adjustments)
      -amountUnits(future.rows[0].settled)-amountUnits(future.rows[0].legacy_paid)
      -amountUnits(future.rows[0].historical_paid));
  }
  // Gross approved earnings less unified settlements and legacy payments that predate settlement links.
  const totals=await client.query(`
    SELECT COUNT(*) FILTER(WHERE pe.status='APPROVED')::int AS approved_count,
      COALESCE(SUM(COALESCE(pe.total_earning_amount,pe.earning_amount)) FILTER(WHERE pe.status='APPROVED'),0) AS production_earned,
      COALESCE((SELECT SUM(CASE WHEN a.adjustment_type='BONUS' THEN a.amount ELSE -a.amount END)
        FROM employee_earnings_adjustments a
        WHERE a.employee_id=$1 AND a.production_entry_id IS NULL),0)
      + COALESCE((SELECT SUM(l.credit_amount-l.debit_amount)
        FROM employee_earnings_ledger l
        WHERE l.employee_id=$1 AND l.entry_type='ADJUSTMENT' AND l.production_entry_id IS NULL
          AND l.advance_repayment_id IS NULL
          AND l.payroll_item_id IS NULL
          AND l.payroll_adjustment_line_id IS NULL
          AND l.payroll_payment_id IS NULL
          AND l.settlement_id IS NULL AND l.financial_reversal_id IS NULL
          AND NOT EXISTS(SELECT 1 FROM employee_earnings_adjustments a WHERE a.ledger_id=l.id)),0) + ${projectionAdjustmentBridgeSql("$1")} AS adjustments,
      COALESCE((SELECT SUM(CASE
        WHEN s.worker_payment_id IS NOT NULL AND EXISTS(SELECT 1 FROM worker_payment_settlement_differences d WHERE d.worker_payment_id=s.worker_payment_id)
          THEN ${activeDifferencePaymentProductionAllocationSql("s.worker_payment_id","s.id")}
        ELSE s.gross_amount-CASE WHEN s.worker_payment_id IS NOT NULL THEN COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=s.worker_payment_id),0) ELSE 0 END
      END) FROM employee_earnings_settlements s WHERE s.employee_id=$1),0) AS settled,
      COALESCE((SELECT SUM(CASE
        WHEN EXISTS(SELECT 1 FROM worker_payment_settlement_differences d WHERE d.worker_payment_id=wp.id)
          THEN ${activeDifferencePaymentProductionAllocationSql("wp.id",null)}
        ELSE wp.gross_amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)
      END) FROM worker_payments wp
        LEFT JOIN employee_earnings_settlements s ON s.worker_payment_id=wp.id
        WHERE wp.employee_id=$1 AND s.id IS NULL),0) AS legacy_paid,
      COALESCE((SELECT SUM(m.amount_snapshot) FROM historical_production_settlement_marks m
        JOIN production_entries hp ON hp.id=m.production_entry_id
        WHERE m.employee_id=$1 AND m.status='PAID_PREVIOUSLY' AND hp.status='APPROVED'),0) AS historical_paid
    FROM production_entries pe WHERE pe.employee_id=$1
  `,[employeeId]);
  if(Number(totals.rows[0]?.approved_count??0)>0) {
    return roundedAmount(amountUnits(totals.rows[0].production_earned)+amountUnits(totals.rows[0].adjustments)
      -amountUnits(totals.rows[0].settled)-amountUnits(totals.rows[0].legacy_paid)-amountUnits(totals.rows[0].historical_paid));
  }
  // Imported ledger-only balances remain supported where no approved production rows exist.
  const balance=await getBalance(client,employeeId);
  const outstanding=await getOutstandingAdvanceAmount(client,employeeId);
  return Math.round((balance+outstanding)*100)/100;
}
async function getOutstandingAdvanceAmount(client:import("pg").PoolClient,employeeId:string) {
  const r=await client.query(`
    SELECT COALESCE(SUM(GREATEST(a.amount-COALESCE((SELECT SUM(ar.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='ADVANCE_REPAYMENT' AND rl.source_id=ar.id),0)) FROM advance_repayments ar WHERE ar.advance_id=a.id),0),0)),0) AS outstanding
      FROM advance_requests a WHERE a.employee_id=$1 AND a.status='PAID' AND a.repayment_status='OPEN'
  `,[employeeId]);
  return Number(r.rows[0]?.outstanding??0);
}

type PlannedAdvanceRepayment={advance:any;amount:number;repaymentType:"CUSTOM"|"PRODUCTION_PERCENTAGE"};

async function planAdvanceRepayments(client:import("pg").PoolClient,employeeId:string,grossAmount:number,manualAmount:number,paymentDate:string) {
  const advances=await client.query(`
    SELECT a.*,
      GREATEST(a.amount-COALESCE((SELECT SUM(ar.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='ADVANCE_REPAYMENT' AND rl.source_id=ar.id),0)) FROM advance_repayments ar WHERE ar.advance_id=a.id),0),0) AS outstanding,
      (SELECT MAX(ar.payment_date) FROM advance_repayments ar WHERE ar.advance_id=a.id) AS last_repayment_date
    FROM advance_requests a
    WHERE a.employee_id=$1 AND a.status='PAID' AND a.repayment_status='OPEN'
    ORDER BY a.paid_at,a.created_at,a.id FOR UPDATE
  `,[employeeId]);
  const plan:PlannedAdvanceRepayment[]=[];
  let remainingGross=Math.max(0,Math.round(grossAmount*100)/100);
  const scheduledDue=await getDueProductionAdvanceRepayment(client,employeeId,paymentDate);
  const dueByAdvance=new Map(scheduledDue.items.map(item=>[item.advanceId,item.amount]));
  for(const advance of advances.rows){
    if(remainingGross<=0.01)break;
    if(advance.repayment_method!=="PRODUCTION_PERCENTAGE")continue;
    const dueAmount=dueByAdvance.get(advance.id)??0;
    const amount=Math.round(Math.min(Number(advance.outstanding),dueAmount,Math.max(0,remainingGross-0.01))*100)/100;
    if(amount<=0)continue;
    plan.push({advance,amount,repaymentType:"PRODUCTION_PERCENTAGE"});
    remainingGross=Math.round((remainingGross-amount)*100)/100;
  }
  if(manualAmount>remainingGross+0.009)throw new AppError("REPAYMENT_EXCEEDS_GROSS","مبلغ الخصم اليدوي أكبر من صافي المستحق بعد الاستقطاع الدوري",422);
  let manualRemaining=Math.round(manualAmount*100)/100;
  for(const advance of advances.rows){
    if(manualRemaining<=0)break;
    const planned=plan.find(x=>x.advance.id===advance.id);
    const availableForAdvance=Math.max(0,Number(advance.outstanding)-(planned?.amount??0));
    if(availableForAdvance<=0)continue;
    const amount=Math.round(Math.min(availableForAdvance,manualRemaining,Math.max(0,remainingGross-0.01))*100)/100;
    if(amount<=0)continue;
    if(planned){planned.amount=Math.round((planned.amount+amount)*100)/100;planned.repaymentType="CUSTOM";}
    else plan.push({advance,amount,repaymentType:"CUSTOM"});
    manualRemaining=Math.round((manualRemaining-amount)*100)/100;
    remainingGross=Math.round((remainingGross-amount)*100)/100;
  }
  if(manualRemaining>0.009)throw new AppError("REPAYMENT_EXCEEDS_ADVANCES","مبلغ الخصم اليدوي أكبر من إجمالي السلف المفتوحة",422);
  const total=Math.round(plan.reduce((sum,x)=>sum+x.amount,0)*100)/100;
  if(total>=grossAmount)throw new AppError("NO_NET_PAYOUT","الخصم سيستهلك كامل المستحق؛ سجّل سداد السلفة منفصلًا بدل سند قبض بصافي صفر",422);
  return {plan,total,cashPaid:Math.round((grossAmount-total)*100)/100};
}

async function getDueProductionAdvanceRepayment(client:import("pg").PoolClient,employeeId:string,paymentDate:string){
  const advances=await client.query(`
    SELECT a.*,
      GREATEST(a.amount-COALESCE((SELECT SUM(ar.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='ADVANCE_REPAYMENT' AND rl.source_id=ar.id),0)) FROM advance_repayments ar WHERE ar.advance_id=a.id),0),0) AS outstanding,
      (SELECT MAX(ar.payment_date) FROM advance_repayments ar WHERE ar.advance_id=a.id) AS last_repayment_date
    FROM advance_requests a
    WHERE a.employee_id=$1 AND a.status='PAID' AND a.repayment_status='OPEN'
      AND a.repayment_method='PRODUCTION_PERCENTAGE'
    ORDER BY a.paid_at,a.created_at,a.id
  `,[employeeId]);
  const items:Array<{advanceId:string;advanceCode:string;amount:number;periodDays:number;duePeriods:number}>=[];
  for(const advance of advances.rows){
    const startValue=advance.last_repayment_date??advance.paid_at;
    const startDate=startValue instanceof Date?startValue.toISOString().slice(0,10):String(startValue).slice(0,10);
    const elapsed=Math.floor((Date.parse(paymentDate+"T00:00:00Z")-Date.parse(startDate+"T00:00:00Z"))/86400000);
    const periodDays=Number(advance.production_period_days??15);
    if(elapsed<periodDays)continue;
    const duePeriods=Math.max(1,Math.floor(elapsed/periodDays));
    const production=await client.query(
      `SELECT GREATEST(0,
          COALESCE(SUM(COALESCE(pe.total_earning_amount,pe.earning_amount)),0)
          -COALESCE((SELECT SUM(
              CASE
                WHEN EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa WHERE sa.settlement_id=s.id)
                  THEN COALESCE((SELECT SUM(sa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=sa.id),0)) FROM employee_earnings_settlement_allocations sa
                    JOIN production_entries allocated ON allocated.id=sa.production_entry_id
                    WHERE sa.settlement_id=s.id AND allocated.work_date>$2::date AND allocated.work_date<=$3::date),0)
                WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations oa WHERE oa.worker_payment_id=s.worker_payment_id)
                  THEN COALESCE((SELECT SUM(oa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=oa.id),0)) FROM worker_payment_order_allocations oa
                    JOIN production_entries allocated ON allocated.id=oa.production_entry_id
                    WHERE oa.worker_payment_id=s.worker_payment_id AND allocated.work_date>$2::date AND allocated.work_date<=$3::date),0)
                WHEN EXISTS(SELECT 1 FROM worker_payment_allocations wa WHERE wa.worker_payment_id=s.worker_payment_id)
                  THEN COALESCE((SELECT SUM(wa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wa.id),0)) FROM worker_payment_allocations wa
                    JOIN production_entries allocated ON allocated.id=wa.production_entry_id
                    WHERE wa.worker_payment_id=s.worker_payment_id AND allocated.work_date>$2::date AND allocated.work_date<=$3::date),0)
                ELSE s.gross_amount
              END)
            FROM employee_earnings_settlements s
            WHERE s.employee_id=$1 AND s.settlement_date>$2::date AND s.settlement_date<=$3::date),0)
          -COALESCE((SELECT SUM(
              CASE
                WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations oa WHERE oa.worker_payment_id=wp.id)
                  THEN COALESCE((SELECT SUM(oa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=oa.id),0)) FROM worker_payment_order_allocations oa
                    JOIN production_entries allocated ON allocated.id=oa.production_entry_id
                    WHERE oa.worker_payment_id=wp.id AND allocated.work_date>$2::date AND allocated.work_date<=$3::date),0)
                WHEN EXISTS(SELECT 1 FROM worker_payment_allocations wa WHERE wa.worker_payment_id=wp.id)
                  THEN COALESCE((SELECT SUM(wa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wa.id),0)) FROM worker_payment_allocations wa
                    JOIN production_entries allocated ON allocated.id=wa.production_entry_id
                    WHERE wa.worker_payment_id=wp.id AND allocated.work_date>$2::date AND allocated.work_date<=$3::date),0)
                ELSE wp.gross_amount
              END)
            FROM worker_payments wp
            LEFT JOIN employee_earnings_settlements s ON s.worker_payment_id=wp.id
            WHERE wp.employee_id=$1 AND s.id IS NULL AND wp.created_at::date>$2::date AND wp.created_at::date<=$3::date),0)
          -COALESCE((SELECT SUM(hm.amount_snapshot)
            FROM historical_production_settlement_marks hm
            JOIN production_entries marked ON marked.id=hm.production_entry_id
            WHERE hm.employee_id=$1 AND hm.status='PAID_PREVIOUSLY'
              AND marked.status='APPROVED' AND marked.work_date>$2::date AND marked.work_date<=$3::date),0)
        ) AS amount
         FROM production_entries pe WHERE pe.employee_id=$1 AND pe.status='APPROVED' AND pe.work_date>$2::date AND pe.work_date<=$3::date`,
      [employeeId,startDate,paymentDate]
    );
    const periodEarning=Number(production.rows[0].amount);
    if(advance.production_minimum_earning!==null&&advance.production_minimum_earning!==undefined&&periodEarning<Number(advance.production_minimum_earning))continue;
    const scheduled=advance.production_installment_amount!==null
      ?Number(advance.production_installment_amount)*duePeriods
      :periodEarning*Number(advance.production_percentage??0)/100;
    const amount=Math.round(Math.min(Number(advance.outstanding),scheduled)*100)/100;
    if(amount>0)items.push({advanceId:advance.id,advanceCode:advance.code,amount,periodDays,duePeriods});
  }
  return {total:Math.round(items.reduce((sum,x)=>sum+x.amount,0)*100)/100,items};
}

async function recordCashCustodyOut(client:import("pg").PoolClient,userId:string,custodyEmployeeId:string,netAmount:number,requestCode:string,paymentId:string,grossAmount=netAmount,repaymentAmount=0){
  const canAll=await hasPermission(client,userId,"cash_custody.worker_payment_out","all");
  const canOwn=await hasPermission(client,userId,"cash_custody.worker_payment_out_own","own");
  if(!canAll&&!canOwn)throw new AppError("CASH_CUSTODY_PERMISSION_REQUIRED","يلزم منح صلاحية مستقلة لخصم صرف العامل من العهدة النقدية",403);
  if(!canAll){
    const owner=await client.query("SELECT employee_id FROM users WHERE id=$1",[userId]);
    if(!canOwn||owner.rows[0]?.employee_id!==custodyEmployeeId)throw new AppError("CASH_CUSTODY_SCOPE_DENIED","يمكنك الخصم من عهدتك النقدية فقط",403);
  }
  await lockEmployee(client,custodyEmployeeId);
  const existing=await client.query("SELECT id FROM cash_custody_transactions WHERE source_type='WORKER_PAYMENT' AND source_id=$1 LIMIT 1",[paymentId]);
  if(existing.rowCount)return existing.rows[0];
  const balance=await client.query("SELECT COALESCE(SUM(CASE WHEN direction='IN' THEN amount ELSE -amount END),0) AS balance FROM cash_custody_transactions WHERE employee_id=$1 AND transaction_date<=CURRENT_DATE",[custodyEmployeeId]);
  if(netAmount>Number(balance.rows[0]?.balance??0)+1e-9)throw new AppError("INSUFFICIENT_CASH_CUSTODY_BALANCE","رصيد العهدة النقدية لا يكفي لصافي المبلغ المدفوع للعامل. تم إيقاف العملية دون ترحيل أي جزء منها.",409);
  // Custody movements must reflect physical cash only: the custodian pays the net amount.
  // Advance repayment is an internal payroll offset, not cash received back into the custody.
  const row=await client.query(
    "INSERT INTO cash_custody_transactions(employee_id,direction,amount,transaction_date,description,notes,source_type,source_id,created_by) VALUES($1,'OUT',$2,CURRENT_DATE,$3,$4,'WORKER_PAYMENT',$5,$6) RETURNING *",
    [custodyEmployeeId,netAmount,"صرف مستحقات العامل "+requestCode,repaymentAmount>0?`إجمالي المستحق ${grossAmount.toFixed(2)} ج.م؛ صافي النقد المصروف ${netAmount.toFixed(2)} ج.م؛ تسوية سلف ${repaymentAmount.toFixed(2)} ج.م`:"صرف مستحقات العامل بالقيمة كاملة. رقم السند: "+paymentId,paymentId,userId]
  );
  return row.rows[0];
}

export async function allocateSettlementToProduction(client:import("pg").PoolClient,employeeId:string,settlementId:string,grossAmount:number,selectedIds:string[]|null){

    let allocationRemaining=grossAmount;
    const productions=await client.query(
      `SELECT pe.id,
        GREATEST(0,COALESCE(pe.total_earning_amount,pe.earning_amount,0)
          -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=pe.id),0)
          -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a
            JOIN worker_payments awp ON awp.id=a.worker_payment_id
            WHERE a.production_entry_id=pe.id
              AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements aes
                JOIN employee_earnings_settlement_allocations aesa ON aesa.settlement_id=aes.id
                WHERE aes.worker_payment_id=awp.id)),0)
          -COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa
            JOIN worker_payments wp ON wp.id=wpa.worker_payment_id
            WHERE wpa.production_entry_id=pe.id
              AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                WHERE es.worker_payment_id=wp.id)
              AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations woa WHERE woa.worker_payment_id=wp.id)),0)
          -COALESCE((SELECT SUM(hm.amount_snapshot) FROM historical_production_settlement_marks hm
            WHERE hm.production_entry_id=pe.id AND hm.status='PAID_PREVIOUSLY'),0)
        ) AS remaining
        FROM production_entries pe
       WHERE pe.employee_id=$1 AND pe.status='APPROVED'
         AND ($2::uuid[] IS NULL OR pe.id=ANY($2::uuid[]))
       ORDER BY pe.work_date ASC,pe.created_at ASC,pe.id ASC
       FOR UPDATE`,
      [employeeId,selectedIds]);
    if(selectedIds && productions.rowCount!==new Set(selectedIds).size){
      throw new AppError("PRODUCTION_SELECTION_INVALID","بعض سجلات الإنتاج المختارة لا تخص العامل أو لم تعد معتمدة",409);
    }
    for(const production of productions.rows){
      if(allocationRemaining<=0.009)break;
      const take=Math.round(Math.min(allocationRemaining,Number(production.remaining))*100)/100;
      if(take<=0.009)continue;
      await client.query(
        "INSERT INTO employee_earnings_settlement_allocations(settlement_id,production_entry_id,amount) VALUES($1,$2,$3)",
        [settlementId,production.id,take]);
      allocationRemaining=Math.round((allocationRemaining-take)*100)/100;
    }
  }

async function executeWorkerPayment(
  client:import("pg").PoolClient,
  input:{userId:string;actorEmployeeId:string|null;ipAddress:string|null;userAgent:string|null;custodyEmployeeId:string;employeeId:string;requestId:string|null;requestCode:string;grossAmount:number;method:string;transferReference:string|null;manualRepaymentAmount:number;settlementSource?:"CURRENT_CUSTODY"|"PREVIOUS_CUSTODY";idempotencyKey?:string|null;idempotencyFingerprint?:string|null;skipCashCustodyOut?:boolean;allowOverpayment?:boolean;carryForwardOverpayment?:boolean;skipProductionAllocations?:boolean;productionEntryIds?:string[]|null;availableBalanceOverride?:number|null}
){
  const available=input.availableBalanceOverride??await getAvailableEarnings(client,input.employeeId);
  if(!input.allowOverpayment&&input.grossAmount>available+0.009)throw new AppError("INSUFFICIENT_BALANCE",`المتاح للتسوية ${available.toFixed(2)} ج.م فقط`,409);
  const carryForwardAmount=input.carryForwardOverpayment
    ? Math.max(0,Math.round((input.grossAmount-available)*100)/100)
    : 0;
  const paymentDate=new Date().toISOString().slice(0,10);
  const planned=await planAdvanceRepayments(client,input.employeeId,input.grossAmount,input.manualRepaymentAmount,paymentDate);
  const payment=await client.query(
    `INSERT INTO worker_payments(employee_id,amount,gross_amount,advance_repayment_amount,method,payment_request_id,paid_by,notes,transfer_reference,idempotency_key,idempotency_fingerprint,settlement_source,carried_overpayment_amount)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [input.employeeId,planned.cashPaid,input.grossAmount,planned.total,input.method,input.requestId,input.userId,
      [planned.total>0?`إجمالي المستحق ${input.grossAmount.toFixed(2)} ج.م؛ استرداد سلف ${planned.total.toFixed(2)} ج.م؛ صافي المدفوع ${planned.cashPaid.toFixed(2)} ج.م`:null,
       carryForwardAmount>0?`زيادة تسوية مرحّلة على حساب العامل: ${carryForwardAmount.toFixed(2)} ج.م`:null].filter(Boolean).join("؛ ")||null,
      input.transferReference,input.idempotencyKey??null,input.idempotencyFingerprint??null,input.settlementSource??"CURRENT_CUSTODY",carryForwardAmount]);
  const settlement=await client.query(
    `INSERT INTO employee_earnings_settlements(employee_id,gross_amount,cash_paid_amount,advance_repayment_amount,settlement_date,notes,created_by,worker_payment_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [input.employeeId,input.grossAmount,planned.cashPaid,planned.total,paymentDate,
      carryForwardAmount>0?`تسوية طلب قبض ${input.requestCode}؛ زيادة مرحّلة ${carryForwardAmount.toFixed(2)} ج.م`:`تسوية طلب قبض ${input.requestCode}`,input.userId,payment.rows[0].id]);
  for(const item of planned.plan){
    const repayment=await client.query(
      `INSERT INTO advance_repayments(advance_id,amount,repayment_type,payment_date,notes,created_by,source_worker_payment_id,settlement_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [item.advance.id,item.amount,item.repaymentType,paymentDate,
       `سداد سلفة ${item.advance.code} من طلب قبض ${input.requestCode}`,input.userId,payment.rows[0].id,settlement.rows[0].id]);
    await client.query(
      `INSERT INTO employee_earnings_ledger(employee_id,entry_type,credit_amount,advance_repayment_id,created_by,notes)
       VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)
       ON CONFLICT (advance_repayment_id) WHERE advance_repayment_id IS NOT NULL DO NOTHING`,
      [input.employeeId,item.amount,repayment.rows[0].id,input.userId,`سداد سلفة ${item.advance.code} من مستحقات طلب قبض ${input.requestCode}`]);
    const next=Number(item.advance.outstanding)-item.amount;
    await client.query("UPDATE advance_requests SET repayment_status=$1,updated_at=now() WHERE id=$2",[next<=0.009?"SETTLED":"OPEN",item.advance.id]);
    await writeAudit(client,{actorUserId:input.userId,actorEmployeeId:input.actorEmployeeId,action:"worker_payment_advance_repayment",module:"advances",entityType:"advance_request",entityId:item.advance.id,metadata:{workerPaymentId:payment.rows[0].id,requestId:input.requestId,amount:item.amount,remaining:Math.max(0,next)},ipAddress:input.ipAddress,userAgent:input.userAgent});
  }
  await client.query(
    `INSERT INTO employee_earnings_ledger(employee_id,entry_type,debit_amount,worker_payment_id,settlement_id,created_by,notes)
     VALUES($1,'WORKER_PAYMENT',$2,$3,$4,$5,$6)
     ON CONFLICT (worker_payment_id) WHERE worker_payment_id IS NOT NULL DO NOTHING`,
    [input.employeeId,input.grossAmount,payment.rows[0].id,settlement.rows[0].id,input.userId,
      [planned.total>0?`تسوية إجمالي مستحقات طلب قبض ${input.requestCode}؛ سداد سلف ${planned.total.toFixed(2)} ج.م؛ صافي نقد مدفوع ${planned.cashPaid.toFixed(2)} ج.م`:`تسوية إجمالي مستحقات طلب قبض ${input.requestCode}`,
       carryForwardAmount>0?`زيادة مرحّلة ${carryForwardAmount.toFixed(2)} ج.م`:null].filter(Boolean).join("؛ ")]);
  if(!input.skipCashCustodyOut) await recordCashCustodyOut(client,input.userId,input.custodyEmployeeId,planned.cashPaid,input.requestCode,payment.rows[0].id,input.grossAmount,planned.total);

  if(!input.skipProductionAllocations)await allocateSettlementToProduction(client,input.employeeId,settlement.rows[0].id,input.grossAmount,input.productionEntryIds??null);

  return {payment:payment.rows[0],grossAmount:input.grossAmount,advanceRepaymentAmount:planned.total,cashPaid:planned.cashPaid,carryForwardAmount,repayments:planned.plan.map(x=>({advanceCode:x.advance.code,amount:x.amount,remaining:Math.max(0,Number(x.advance.outstanding)-x.amount)}))};
}

// In-memory limiter for the public receipt route (no new dependency). Keyed by the proxy-appended client IP, plus a global ceiling.
const publicReceiptHits = new Map<string, number[]>();
const PUBLIC_RECEIPT_WINDOW_MS = 60_000;
const PUBLIC_RECEIPT_PER_IP = 20;
const PUBLIC_RECEIPT_GLOBAL = 600;
function publicReceiptRateLimit(request: { ip: string; headers: Record<string, unknown> }) {
  const now = Date.now();
  const forwarded = String(request.headers["x-forwarded-for"] ?? "").split(",").map(x => x.trim()).filter(Boolean);
  const key = forwarded[forwarded.length - 1] ?? request.ip;
  const recent = (publicReceiptHits.get(key) ?? []).filter(t => now - t < PUBLIC_RECEIPT_WINDOW_MS);
  const globalRecent = (publicReceiptHits.get("*") ?? []).filter(t => now - t < PUBLIC_RECEIPT_WINDOW_MS);
  if (recent.length >= PUBLIC_RECEIPT_PER_IP || globalRecent.length >= PUBLIC_RECEIPT_GLOBAL) throw new AppError("RATE_LIMITED", "محاولات كثيرة، حاول بعد دقيقة", 429);
  recent.push(now); globalRecent.push(now);
  publicReceiptHits.set(key, recent); publicReceiptHits.set("*", globalRecent);
  if (publicReceiptHits.size > 5000) for (const [k, v] of publicReceiptHits) if (k !== "*" && v.every(t => now - t >= PUBLIC_RECEIPT_WINDOW_MS)) publicReceiptHits.delete(k);
}
const RECEIPT_LINK_TTL_MS = 14 * 24 * 60 * 60 * 1000;
// Fail closed: without a real signing secret no link may be signed or accepted (no empty-key fallback).
function receiptSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) throw new AppError("RECEIPT_SIGNING_UNAVAILABLE", "تعذر إنشاء رابط الفاتورة: مفتاح التوقيع غير مهيأ على الخادم", 503);
  return secret;
}
function receiptSignature(body: Buffer): Buffer {
  return createHmac("sha256", receiptSecret()).update("settlement-receipt:").update(body).digest().subarray(0, 16);
}
// Compact token (uuid 16 bytes + expiry seconds 4 bytes + 16-byte signature, ~54 chars) so it fits the router's default 100-char param limit.
function signReceiptToken(paymentId: string, expiresAt: number): string {
  const body = Buffer.concat([Buffer.from(paymentId.replace(/-/g, ""), "hex"), Buffer.alloc(4)]);
  body.writeUInt32BE(Math.floor(expiresAt / 1000), 16);
  return Buffer.concat([body, receiptSignature(body)]).toString("base64url");
}
function verifyReceiptToken(token: string): string | null {
  let raw: Buffer;
  try { raw = Buffer.from(token, "base64url"); } catch { return null; }
  if (raw.length !== 36) return null;
  receiptSecret();
  const body = raw.subarray(0, 20);
  const supplied = raw.subarray(20);
  const expected = receiptSignature(body);
  if (!timingSafeEqual(supplied, expected)) return null;
  if (body.readUInt32BE(16) * 1000 < Date.now()) return null;
  const h = body.subarray(0, 16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function buildSettlementReceipt(paymentId: string) {
    const payment = await pool.query(
      `SELECT wp.id,wp.code,wp.employee_id,wp.amount::float8 AS amount,wp.gross_amount::float8 AS gross_amount,wp.advance_repayment_amount::float8 AS advance_amount,wp.method,wp.paid_at,wp.notes,
              e.full_name AS employee_name,e.code AS employee_code,e.phone AS employee_phone
         FROM worker_payments wp JOIN employees e ON e.id=wp.employee_id WHERE wp.id=$1`,
      [paymentId]
    );
    if (!payment.rowCount) throw new AppError("PAYMENT_NOT_FOUND", "الدفعة غير موجودة", 404);
    const detail = (allocationFrom: string, allocationWhere: string) => `
      SELECT a.amount::float8 AS amount,p.id AS production_id,p.code AS production_code,
             to_char(p.work_date,'YYYY-MM-DD') AS work_date,p.quantity::float8 AS quantity,
             o.id AS order_id,o.code AS order_code,o.order_name,os.id AS order_stage_id,os.sequence_no,s.name AS stage_name
        FROM ${allocationFrom}
        JOIN production_entries p ON p.id=a.production_entry_id
        LEFT JOIN order_stages os ON os.id=p.order_stage_id
        LEFT JOIN production_orders o ON o.id=os.order_id
        LEFT JOIN stages s ON s.id=os.stage_id
       WHERE ${allocationWhere}
       ORDER BY p.work_date,p.created_at,p.id`;
    // Same source precedence used elsewhere: settlement allocations, then order allocations, then legacy ones.
    const sources = [
      detail("employee_earnings_settlement_allocations a JOIN employee_earnings_settlements es ON es.id=a.settlement_id", "es.worker_payment_id=$1"),
      detail("worker_payment_order_allocations a", "a.worker_payment_id=$1"),
      detail("worker_payment_allocations a", "a.worker_payment_id=$1")
    ];
    let rows: Array<Record<string, unknown>> = [];
    for (const sql of sources) {
      const found = await pool.query(sql, [paymentId]);
      if (found.rowCount) { rows = found.rows; break; }
    }
    const round = (n: number) => Math.round(n * 100) / 100;
    const orders = new Map<string, { orderId: string | null; orderCode: string | null; orderName: string | null; total: number; borneAmount: number; lines: Array<Record<string, unknown>> }>();
    for (const r of rows) {
      const key = String(r.order_id ?? "none");
      let group = orders.get(key);
      if (!group) {
        group = { orderId: (r.order_id as string | null) ?? null, orderCode: (r.order_code as string | null) ?? null, orderName: (r.order_name as string | null) ?? null, total: 0, borneAmount: 0, lines: [] };
        orders.set(key, group);
      }
      const amount = Number(r.amount);
      group.total = round(group.total + amount);
      group.lines.push({
        productionId: r.production_id, productionCode: r.production_code, workDate: r.work_date, quantity: r.quantity,
        orderStageId: r.order_stage_id ?? null, stageSequence: r.sequence_no ?? null, stageName: r.stage_name ?? null, amount: round(amount), borneAmount: 0
      });
    }
    const allocated = round([...orders.values()].reduce((sum, g) => sum + g.total, 0));
    // The excess an order-borne settlement charged to its orders is written into accounting_expenses rows for this
    // payment, so the receipt reads the ledger instead of guessing: each order's share is its expense minus what the
    // settlement allocated to its production, and that share is spread over the stages the worker actually worked in
    // (in proportion to what each stage earned here), which is exactly how the expense rows were written.
    const borneRows = await pool.query(
      `SELECT order_id, order_stage_id, COALESCE(SUM(amount),0)::float8 AS amount
         FROM accounting_expenses
        WHERE source_worker_payment_id=$1 AND order_id IS NOT NULL
        GROUP BY order_id, order_stage_id`,
      [paymentId]
    );
    const generalRow = await pool.query(
      `SELECT COALESCE(SUM(amount),0)::float8 AS amount
         FROM accounting_expenses
        WHERE source_worker_payment_id=$1 AND order_id IS NULL`,
      [paymentId]
    );
    // Per order stage the ledger booked an expense and the settlement allocated production money to it. Whatever the
    // expense holds above the allocation is the order-borne excess that stage carried; reading it this way keeps the
    // receipt identical to accounting_expenses for both new settlements (share spread over stages) and older ones
    // (share parked on one stage).
    const expenseByStage = new Map<string, number>();
    for (const row of borneRows.rows) {
      expenseByStage.set(`${String(row.order_id)}|${String(row.order_stage_id ?? "none")}`, round(Number(row.amount)));
    }
    let orderBorneTotal = 0;
    for (const group of orders.values()) {
      if (!group.orderId) continue;
      const stages = new Map<string, { allocated: number; expense: number; indexes: number[] }>();
      group.lines.forEach((line, index) => {
        const key = `${group.orderId}|${String(line.orderStageId ?? "none")}`;
        const stage = stages.get(key) ?? { allocated: 0, expense: expenseByStage.get(key) ?? 0, indexes: [] };
        stage.allocated = round(stage.allocated + Number(line.amount));
        stage.indexes.push(index);
        stages.set(key, stage);
      });
      let groupBorne = 0;
      for (const stage of stages.values()) {
        const borne = round(Math.max(0, stage.expense - stage.allocated));
        if (borne <= 0.009) continue;
        groupBorne = round(groupBorne + borne);
        const shares = distributeProportionally(borne, stage.indexes.map(index => ({ key: String(index), value: Number(group.lines[index]!.amount) })));
        for (const share of shares) group.lines[Number(share.key)]!.borneAmount = share.amount;
        const covered = round(shares.reduce((sum, share) => sum + share.amount, 0));
        const firstIndex = stage.indexes[0]!;
        if (covered < borne - 0.009) group.lines[firstIndex]!.borneAmount = round(Number(group.lines[firstIndex]!.borneAmount ?? 0) + (borne - covered));
      }
      group.borneAmount = groupBorne;
      orderBorneTotal = round(orderBorneTotal + groupBorne);
    }
    const pay = payment.rows[0];
    const gross = round(Number(pay.gross_amount) || Number(pay.amount));
    const generalAmount = round(Math.max(0, Number(generalRow.rows[0]?.amount ?? 0)));
    return { data: {
      payment: { id: pay.id, code: pay.code, method: pay.method, paidAt: pay.paid_at, notes: pay.notes, amount: round(Number(pay.amount)), grossAmount: gross, advanceAmount: round(Number(pay.advance_amount) || 0) },
      employee: { id: pay.employee_id, code: pay.employee_code, name: pay.employee_name, phone: pay.employee_phone ?? null },
      orders: [...orders.values()],
      allocatedTotal: allocated,
      orderBorneTotal,
      generalAmount,
      unallocatedAmount: round(Math.max(0, gross - allocated - orderBorneTotal))
    }};
}

export async function paymentsRoutes(app:FastifyInstance){
  app.get("/api/payment-methods",{
    preHandler:[authenticateRequest,requirePermission("payment_requests.view")]
  },async()=>{
    const r=await pool.query("SELECT code,name,is_active,sort_order FROM payment_methods WHERE is_active=TRUE ORDER BY sort_order,name");
    return {data:r.rows};
  });

  app.post("/api/payment-methods",{
    preHandler:[authenticateRequest,requirePermission("payment_methods.manage")]
  },async(request,reply)=>{
    const parsed=paymentMethodSchema.safeParse(request.body);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","بيانات طريقة القبض غير صحيحة",422);
    const r=await pool.query("INSERT INTO payment_methods(code,name,sort_order) VALUES($1,$2,$3) RETURNING *",[parsed.data.code,parsed.data.name,parsed.data.sortOrder]);
    return reply.code(201).send({data:r.rows[0]});
  });
  app.get("/api/payment-requests/pending-count", {
    preHandler:[authenticateRequest,requireAnyPermission(["payment_requests.view","all"],["payment_requests.view_own","own"])]
  }, async request => {
    // Worker accounts must always receive their own count, matching the
    // employee scoping applied by GET /api/payment-requests.
    const countClient=await pool.connect();
    let canViewAllCount=false;
    try{canViewAllCount=await hasPermission(countClient,request.user!.userId,"payment_requests.view","all")&&!(await hasLegacyWorkerRole(request.user!.userId));}finally{countClient.release();}
    const params:unknown[]=[];
    let scope="";
    if(!canViewAllCount){
      const employeeId=await ownEmployeeId(request.user!.userId);
      if(!employeeId)throw new AppError("EMPLOYEE_LINK_REQUIRED","الحساب غير مرتبط بموظف",403);
      params.push(employeeId);
      scope=" AND employee_id=$1";
    }
    const result=await pool.query(
      `SELECT COUNT(*)::int AS count FROM payment_requests
       WHERE status IN ('PENDING','APPROVED')${scope}`,
      params
    );
    return {data:{count:Number(result.rows[0]?.count??0)}};
  });

  app.get("/api/payment-requests",{
    preHandler:[authenticateRequest,requireAnyPermission(["payment_requests.view","all"],["payment_requests.view_own","own"])]
  },async(request)=>{
    const q=z.object({status:z.enum(["PENDING","APPROVED","REJECTED","CANCELLED","PAID"]).optional()}).safeParse(request.query);
    if(!q.success) throw new AppError("VALIDATION_ERROR","الفلاتر غير صحيحة",422);
    const listClient=await pool.connect();
    let canViewAllList=false;
    try{canViewAllList=await hasPermission(listClient,request.user!.userId,"payment_requests.view","all")&&!(await hasLegacyWorkerRole(request.user!.userId));}finally{listClient.release();}
    const params:unknown[]=[]; const where:string[]=[];
    if(!canViewAllList){
      const employeeId=await ownEmployeeId(request.user!.userId);
      if(!employeeId) throw new AppError("EMPLOYEE_LINK_REQUIRED","الحساب غير مرتبط بموظف",403);
      params.push(employeeId); where.push(`pr.employee_id=$${params.length}`);
    }
    if(q.data.status){params.push(q.data.status);where.push(`pr.status=$${params.length}`);}
    const r=await pool.query(
      `SELECT pr.*,e.code employee_code,e.full_name employee_name,
         COALESCE((SELECT SUM(GREATEST(a.amount-COALESCE((SELECT SUM(ar.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='ADVANCE_REPAYMENT' AND rl.source_id=ar.id),0)) FROM advance_repayments ar WHERE ar.advance_id=a.id),0),0))
           FROM advance_requests a WHERE a.employee_id=pr.employee_id AND a.status='PAID' AND a.repayment_status='OPEN'),0) AS outstanding_advance_amount,
         wp.amount AS net_paid_amount,wp.gross_amount AS gross_paid_amount,wp.advance_repayment_amount
       FROM payment_requests pr JOIN employees e ON e.id=pr.employee_id
       LEFT JOIN worker_payments wp ON wp.id=pr.paid_payment_id
       ${where.length?"WHERE "+where.join(" AND "):""}
       ORDER BY pr.requested_at DESC LIMIT 200`,params);
    const paymentDate=new Date().toISOString().slice(0,10);
    const dueByEmployee=new Map<string,number>();
    const client=await pool.connect();
    try{
      for(const row of r.rows){
        if(row.status!=="PENDING"&&row.status!=="APPROVED")continue;
        if(dueByEmployee.has(row.employee_id))continue;
        const due=await getDueProductionAdvanceRepayment(client,row.employee_id,paymentDate);
        dueByEmployee.set(row.employee_id,due.total);
      }
    }finally{client.release();}
    return {data:r.rows.map(row=>({...row,due_advance_repayment_amount:dueByEmployee.get(row.employee_id)??0}))};
  });

  app.get("/api/payments/my-balance",{
    preHandler:[authenticateRequest,requireAnyPermission(["payment_requests.view","all"],["payment_requests.view_own","own"])]
  },async(request)=>{
    const balanceEmployeeId=await ownEmployeeId(request.user!.userId);
    if(!balanceEmployeeId) throw new AppError("EMPLOYEE_LINK_REQUIRED","الحساب غير مرتبط بموظف",403);
    const client=await pool.connect();
    try{
      const due=await getDueProductionAdvanceRepayment(client,balanceEmployeeId,new Date().toISOString().slice(0,10));
      return {data:{
        balance:await getBalance(client,balanceEmployeeId),
        availableEarnings:await getAvailableEarnings(client,balanceEmployeeId),
        outstandingAdvanceAmount:await getOutstandingAdvanceAmount(client,balanceEmployeeId),
        dueAdvanceRepaymentAmount:due.total,
        dueAdvanceRepayments:due.items
      }};
    }finally{client.release();}
  });

  app.post("/api/payment-requests",{
    preHandler:[authenticateRequest,requirePermission("payment_requests.create", "own")]
  },async(request,reply)=>{
    const parsed=requestSchema.safeParse(request.body);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","بيانات طلب القبض غير صحيحة",422);
    const method=await pool.query("SELECT code FROM payment_methods WHERE code=$1 AND is_active=TRUE",[parsed.data.method]);
    if(!method.rowCount) throw new AppError("PAYMENT_METHOD_NOT_FOUND","طريقة القبض غير متاحة",422);

    const requesterEmployeeId=await ownEmployeeId(request.user!.userId);
    if(!requesterEmployeeId) throw new AppError("EMPLOYEE_LINK_REQUIRED","الحساب غير مرتبط بموظف؛ اطلب من الإدارة ربط الحساب بملف موظف",403);

    let row;
    try {
      row=await withTransaction(async(client)=>{
      await lockEmployee(client,requesterEmployeeId);
      const available=await getAvailableEarnings(client,requesterEmployeeId);
      if(parsed.data.amount>available+0.009) throw new AppError("INSUFFICIENT_BALANCE",`المبلغ المطلوب أكبر من مستحقات الإنتاج غير المصروفة (${available.toFixed(2)} ج.م)`,409);
      const open=await client.query(
        "SELECT id FROM payment_requests WHERE employee_id=$1 AND status IN ('PENDING','APPROVED') LIMIT 1 FOR UPDATE",
        [requesterEmployeeId]);
      if(open.rowCount) throw new AppError("OPEN_REQUEST_EXISTS","يوجد طلب قبض مفتوح بالفعل",409);

      const inserted=await client.query(
        `INSERT INTO payment_requests(employee_id,amount,method,transfer_reference,beneficiary_name,requested_by)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
        [requesterEmployeeId,parsed.data.amount,parsed.data.method,parsed.data.transferReference?.trim() || null,parsed.data.beneficiaryName,request.user!.userId]);
      await client.query(
        `INSERT INTO user_notifications(user_id,type,title,message,entity_type,entity_id)
         SELECT DISTINCT u.id,'PAYMENT_REQUEST_CREATED','طلب قبض جديد للمراجعة',
           'تم تقديم طلب قبض جديد بقيمة ' || $2::text || ' ج.م. راجع الطلب لاتخاذ الإجراء المناسب.',
           'payment_request',$1::uuid
         FROM users u
         JOIN user_roles ur ON ur.user_id=u.id
         JOIN role_permissions rp ON rp.role_id=ur.role_id
         JOIN permissions p ON p.id=rp.permission_id AND p.code='payment_requests.approve'
         JOIN roles r ON r.id=ur.role_id AND r.is_active=TRUE
         WHERE u.is_active=TRUE AND u.id<>$3`,
        [inserted.rows[0].id, inserted.rows[0].amount, request.user!.userId]
      );
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:requesterEmployeeId,action:"create",module:"payments",entityType:"payment_request",entityId:inserted.rows[0].id,afterData:inserted.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return inserted.rows[0];
      });
    } catch(error) {
      if(isUniqueViolation(error)) throw new AppError("OPEN_REQUEST_EXISTS","يوجد طلب قبض مفتوح بالفعل",409);
      throw error;
    }
    return reply.code(201).send({data:row});
  });

  app.post("/api/payment-requests/:id/approve",{
    preHandler:[authenticateRequest,requirePermission("payment_requests.approve")]
  },async(request)=>{
    const id=(request.params as {id:string}).id;
    const actionBody=z.object({cashCustodyEmployeeId:z.string().uuid().nullable().optional(),advanceRepaymentAmount:z.number().nonnegative().default(0)}).safeParse(request.body??{});
    if(!actionBody.success)throw new AppError("VALIDATION_ERROR","اختيار العهدة النقدية غير صحيح",422);
    const row=await withTransaction(async(client)=>{
      await assertAccountingPeriodOpen(client);
      const owner=await client.query("SELECT employee_id FROM payment_requests WHERE id=$1",[id]);
      if(!owner.rowCount) throw new AppError("NOT_FOUND","طلب القبض غير موجود",404);
      await lockEmployee(client,owner.rows[0].employee_id);
      const current=await client.query("SELECT * FROM payment_requests WHERE id=$1 FOR UPDATE",[id]);
      if(!current.rowCount) throw new AppError("NOT_FOUND","طلب القبض غير موجود",404);
      if(current.rows[0].status!=="PENDING") throw new AppError("INVALID_STATUS","حالة الطلب لا تسمح بالاعتماد",409);
      if(current.rows[0].requested_by===request.user!.userId) throw new AppError("SELF_APPROVAL","لا يمكنك اعتماد طلب قبض أنشأته بنفسك",409);
      const available=await getAvailableEarnings(client,current.rows[0].employee_id);
      if(Number(current.rows[0].amount)>available+0.009) throw new AppError("INSUFFICIENT_BALANCE","مستحقات الإنتاج المتاحة لم تعد تكفي لهذا الطلب",409);

      const custodyEmployeeId=actionBody.data.cashCustodyEmployeeId??request.user!.employeeId;
      if(!custodyEmployeeId)throw new AppError("CASH_CUSTODY_EMPLOYEE_REQUIRED","اختار الموظف صاحب العهدة التي سيُخصم منها المبلغ",422);
      const settlement=await executeWorkerPayment(client,{
        userId:request.user!.userId,actorEmployeeId:request.user!.employeeId,ipAddress:request.ip,userAgent:request.headers["user-agent"]??null,
        custodyEmployeeId,employeeId:current.rows[0].employee_id,requestId:id,requestCode:String(current.rows[0].code),
        grossAmount:Number(current.rows[0].amount),method:String(current.rows[0].method),transferReference:current.rows[0].transfer_reference??null,
        manualRepaymentAmount:actionBody.data.advanceRepaymentAmount
      });
      const custodyMovement=settlement.cashPaid>0.009
        ? await client.query(
            "SELECT id FROM cash_custody_transactions WHERE source_type='WORKER_PAYMENT' AND source_id=$1 AND direction='OUT'",
            [settlement.payment.id]
          )
        : {rows:[] as Array<{id:string}>};
      if(settlement.cashPaid>0.009 && custodyMovement.rows.length!==1){
        throw new AppError("WORKER_PAYMENT_CUSTODY_LINK_MISSING","تعذر ربط حركة العهدة بالمصروف؛ تم إلغاء التسوية بالكامل.",409);
      }
      await client.query(
        `INSERT INTO accounting_expenses(
           category,description,amount,expense_date,payment_method,created_by,
           expense_type,paid_from_employee_id,cash_custody_transaction_id,allocation_type,
           source_worker_payment_id
         )
         VALUES('WORKER_PAYMENT',$1,$2,CURRENT_DATE,$3,$4,'DIRECT',$5,$6,'GENERAL',$7)`,
        [
          `تسوية مستحقات العامل ${String(settlement.payment.code)} — طلب قبض ${String(current.rows[0].code)}`,
          settlement.grossAmount,
          String(current.rows[0].method),
          request.user!.userId,
          settlement.cashPaid>0.009?custodyEmployeeId:null,
          custodyMovement.rows[0]?.id??null,
          settlement.payment.id
        ]
      );
      const updated=await client.query(
        `UPDATE payment_requests SET status='PAID',reviewed_by=$1,reviewed_at=now(),paid_payment_id=$2,updated_at=now()
          WHERE id=$3 RETURNING *`,
        [request.user!.userId,settlement.payment.id,id]);
      await client.query(
        `INSERT INTO user_notifications(user_id,type,title,message,entity_type,entity_id)
         VALUES($1,'PAYMENT_REQUEST_PAID','تم صرف طلب القبض','تم صرف طلب القبض الخاص بك.','payment_request',$2)`,
        [current.rows[0].requested_by,id]
      );
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"approve_and_pay",module:"payments",entityType:"payment_request",entityId:id,beforeData:current.rows[0],afterData:updated.rows[0],metadata:{worker_payment_id:settlement.payment.id,gross_amount:settlement.grossAmount,net_amount:settlement.cashPaid,advance_repayment_amount:settlement.advanceRepaymentAmount,repayments:settlement.repayments},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return {request:updated.rows[0],...settlement};
    });
    return {data:row};
  });

  app.post("/api/payment-requests/:id/reject",{
    preHandler:[authenticateRequest,requirePermission("payment_requests.reject")]
  },async(request)=>{
    const id=(request.params as {id:string}).id; const parsed=rejectSchema.safeParse(request.body);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","سبب الرفض مطلوب",422);
    const row=await withTransaction(async(client)=>{
      const current=await client.query("SELECT * FROM payment_requests WHERE id=$1 FOR UPDATE",[id]);
      if(!current.rowCount) throw new AppError("NOT_FOUND","طلب القبض غير موجود",404);
      if(current.rows[0].status!=="PENDING") throw new AppError("INVALID_STATUS","حالة الطلب لا تسمح بالرفض",409);
      if(current.rows[0].requested_by===request.user!.userId) throw new AppError("SELF_REVIEW","لا يمكنك مراجعة طلب أنشأته بنفسك",409);
      const updated=await client.query(
        `UPDATE payment_requests SET status='REJECTED',rejection_reason=$1,reviewed_by=$2,reviewed_at=now(),updated_at=now() WHERE id=$3 RETURNING *`,
        [parsed.data.reason,request.user!.userId,id]);
      await client.query(
        `INSERT INTO user_notifications(user_id,type,title,message,entity_type,entity_id)
         VALUES($1,'PAYMENT_REQUEST_REJECTED','تم رفض طلب القبض','سبب الرفض: ' || $2,'payment_request',$3)`,
        [current.rows[0].requested_by, parsed.data.reason, id]
      );
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"reject",module:"payments",entityType:"payment_request",entityId:id,beforeData:current.rows[0],afterData:updated.rows[0],metadata:{reason:parsed.data.reason},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return updated.rows[0];
    });
    return {data:row};
  });

  app.post("/api/payment-requests/:id/pay",{
    preHandler:[authenticateRequest,requirePermission("worker_payments.pay")]
  },async(request)=>{
    const id=(request.params as {id:string}).id;
    const actionBody=z.object({cashCustodyEmployeeId:z.string().uuid().nullable().optional(),advanceRepaymentAmount:z.number().nonnegative().default(0)}).safeParse(request.body??{});
    if(!actionBody.success)throw new AppError("VALIDATION_ERROR","اختيار العهدة النقدية غير صحيح",422);
    const row=await withTransaction(async(client)=>{
      await assertAccountingPeriodOpen(client);
      const owner=await client.query("SELECT employee_id FROM payment_requests WHERE id=$1",[id]);
      if(!owner.rowCount) throw new AppError("NOT_FOUND","طلب القبض غير موجود",404);
      // Keep the same employee -> request lock order used by request creation and approval.
      await lockEmployee(client,owner.rows[0].employee_id);
      const current=await client.query("SELECT * FROM payment_requests WHERE id=$1 FOR UPDATE",[id]);
      if(!current.rowCount) throw new AppError("NOT_FOUND","طلب القبض غير موجود",404);
      if(current.rows[0].status!=="APPROVED") throw new AppError("INVALID_STATUS","يجب اعتماد الطلب قبل الدفع",409);
      const available=await getAvailableEarnings(client,current.rows[0].employee_id);
      if(Number(current.rows[0].amount)>available+0.009) throw new AppError("INSUFFICIENT_BALANCE","مستحقات الإنتاج المتاحة لم تعد تكفي لهذا الطلب",409);
      const custodyEmployeeId=actionBody.data.cashCustodyEmployeeId??request.user!.employeeId;
      if(!custodyEmployeeId)throw new AppError("CASH_CUSTODY_EMPLOYEE_REQUIRED","اختار الموظف صاحب العهدة التي سيُخصم منها المبلغ",422);
      const settlement=await executeWorkerPayment(client,{
        userId:request.user!.userId,actorEmployeeId:request.user!.employeeId,ipAddress:request.ip,userAgent:request.headers["user-agent"]??null,
        custodyEmployeeId,employeeId:current.rows[0].employee_id,requestId:id,requestCode:String(current.rows[0].code),
        grossAmount:Number(current.rows[0].amount),method:String(current.rows[0].method),transferReference:current.rows[0].transfer_reference??null,
        manualRepaymentAmount:actionBody.data.advanceRepaymentAmount
      });
      const custodyMovement=settlement.cashPaid>0.009
        ? await client.query(
            "SELECT id FROM cash_custody_transactions WHERE source_type='WORKER_PAYMENT' AND source_id=$1 AND direction='OUT'",
            [settlement.payment.id]
          )
        : {rows:[] as Array<{id:string}>};
      if(settlement.cashPaid>0.009 && custodyMovement.rows.length!==1){
        throw new AppError("WORKER_PAYMENT_CUSTODY_LINK_MISSING","تعذر ربط حركة العهدة بالمصروف؛ تم إلغاء التسوية بالكامل.",409);
      }
      await client.query(
        `INSERT INTO accounting_expenses(
           category,description,amount,expense_date,payment_method,created_by,
           expense_type,paid_from_employee_id,cash_custody_transaction_id,allocation_type,
           source_worker_payment_id
         )
         VALUES('WORKER_PAYMENT',$1,$2,CURRENT_DATE,$3,$4,'DIRECT',$5,$6,'GENERAL',$7)`,
        [
          `تسوية مستحقات العامل ${String(settlement.payment.code)} — طلب قبض ${String(current.rows[0].code)}`,
          settlement.grossAmount,
          String(current.rows[0].method),
          request.user!.userId,
          settlement.cashPaid>0.009?custodyEmployeeId:null,
          custodyMovement.rows[0]?.id??null,
          settlement.payment.id
        ]
      );
      const updated=await client.query(
        `UPDATE payment_requests SET status='PAID',paid_payment_id=$1,updated_at=now() WHERE id=$2 RETURNING *`,
        [settlement.payment.id,id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"pay",module:"payments",entityType:"worker_payment",entityId:settlement.payment.id,afterData:settlement.payment,metadata:{payment_request_id:id,gross_amount:settlement.grossAmount,net_amount:settlement.cashPaid,advance_repayment_amount:settlement.advanceRepaymentAmount,repayments:settlement.repayments},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return {request:updated.rows[0],...settlement};
    });
    return {data:row};
  });
  // Reconcile only historical payments whose accounting order link is reliable.
  // Existing settlement rows are included, but a settlement without allocation is auto-linked
  // only when its amount exactly matches the remaining approved production balance for that order/stage.
  // Ambiguous/partial cases remain in the manual review queue; this never creates a payment or cash movement.
  app.post("/api/worker-payments/reconcile-historical-allocations", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async (request) => {
    const result = await withTransaction(async client => {
      const candidates = await client.query(`
        SELECT wp.id
          FROM worker_payments wp
          LEFT JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
          LEFT JOIN employee_earnings_settlements es ON es.worker_payment_id=wp.id
         WHERE NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wp.id)
           AND NOT EXISTS(SELECT 1 FROM financial_reversal_lines fr WHERE fr.source_type='WORKER_PAYMENT' AND fr.source_id=wp.id)
           AND (
             (ae.order_id IS NOT NULL AND (
               es.id IS NULL
               OR NOT EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations esa WHERE esa.settlement_id=es.id)
             ))
             OR (
               EXISTS(SELECT 1 FROM worker_payment_allocations legacy WHERE legacy.worker_payment_id=wp.id)
               AND (es.id IS NULL
                 OR NOT EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations esa WHERE esa.settlement_id=es.id))
             )
           )
         ORDER BY wp.created_at,wp.id
         LIMIT 500
         FOR UPDATE OF wp SKIP LOCKED
      `);
      let reconciledCount = 0;
      const skipped: Array<{paymentId:string;employeeName:string;amount:number;reason:string}> = [];
      for (const candidate of candidates.rows) {
        const paymentResult = await client.query(`
          SELECT wp.id,wp.employee_id,wp.gross_amount,wp.created_at::date AS payment_date,e.full_name AS employee_name,
                 ae.order_id,ae.order_stage_id,es.id AS settlement_id
            FROM worker_payments wp
            LEFT JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
            JOIN employees e ON e.id=wp.employee_id
            LEFT JOIN employee_earnings_settlements es ON es.worker_payment_id=wp.id
           WHERE wp.id=$1
             AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wp.id)
           FOR UPDATE OF wp
        `, [candidate.id]);
        if (!paymentResult.rowCount) continue;
        const payment = paymentResult.rows[0];
        const grossAmount = Math.round(Number(payment.gross_amount) * 100) / 100;
        const settlementId = payment.settlement_id as string | null;

        const existingLegacy = await client.query(`
          SELECT COALESCE(SUM(wpa.amount),0)::numeric(14,2) AS allocated,
                 COUNT(wpa.production_entry_id)::int AS allocation_count,
                 COUNT(*) FILTER(WHERE wpa.production_entry_id IS NOT NULL AND
                   (p.id IS NULL OR p.employee_id<>$2 OR p.status<>'APPROVED' OR
                    ($3::uuid IS NOT NULL AND os.order_id IS DISTINCT FROM $3::uuid) OR
                    ($4::uuid IS NOT NULL AND p.order_stage_id IS DISTINCT FROM $4::uuid)))::int AS mismatches,
                 COUNT(*) FILTER(WHERE EXISTS(
                   SELECT 1 FROM historical_production_settlement_marks hm
                    WHERE hm.production_entry_id=wpa.production_entry_id
                      AND hm.status='PAID_PREVIOUSLY'
                 ))::int AS historically_paid_conflicts
            FROM worker_payment_allocations wpa
            LEFT JOIN production_entries p ON p.id=wpa.production_entry_id
            LEFT JOIN order_stages os ON os.id=p.order_stage_id
           WHERE wpa.worker_payment_id=$1
        `, [payment.id,payment.employee_id,payment.order_id,payment.order_stage_id]);
        const legacyCount = Number(existingLegacy.rows[0]?.allocation_count ?? 0);
        const legacyAmount = Math.round(Number(existingLegacy.rows[0]?.allocated ?? 0) * 100) / 100;
        const legacyMismatches = Number(existingLegacy.rows[0]?.mismatches ?? 0);
        const historicallyPaidConflicts = Number(existingLegacy.rows[0]?.historically_paid_conflicts ?? 0);

        if (settlementId) {
          const existingSettlementAllocations = await client.query(
            "SELECT COUNT(*)::int AS count FROM employee_earnings_settlement_allocations WHERE settlement_id=$1",
            [settlementId]
          );
          if (Number(existingSettlementAllocations.rows[0]?.count ?? 0) > 0) continue;
        }
        if (legacyCount > 0) {
          if (legacyMismatches > 0 || historicallyPaidConflicts > 0 || Math.abs(legacyAmount-grossAmount) > 0.009) {
            skipped.push({paymentId:payment.id,employeeName:payment.employee_name,amount:grossAmount,
              reason:historicallyPaidConflicts>0
                ? "التوزيع القديم يتضمن إنتاجًا مسجلًا كمدفوع تاريخيًا؛ يلزم حل التعارض يدويًا قبل المصالحة."
                : legacyMismatches>0
                ? "التوزيع القديم يشمل إنتاجًا غير معتمد أو عاملًا/طلبية/مرحلة مختلفة عن ربط الدفعة."
                : `إجمالي توزيع الإنتاج القديم (${legacyAmount.toFixed(2)} ج.م) لا يساوي إجمالي الدفعة (${grossAmount.toFixed(2)} ج.م)؛ يلزم مراجعة يدوية.`});
            continue;
          }
          if (settlementId) {
            await client.query(`
              INSERT INTO employee_earnings_settlement_allocations(settlement_id,production_entry_id,amount)
              SELECT $1,wpa.production_entry_id,wpa.amount
                FROM worker_payment_allocations wpa
               WHERE wpa.worker_payment_id=$2
              ON CONFLICT DO NOTHING
            `, [settlementId,payment.id]);
          } else {
            await client.query(`
              INSERT INTO worker_payment_order_allocations(worker_payment_id,production_entry_id,amount)
              SELECT wpa.worker_payment_id,wpa.production_entry_id,wpa.amount
                FROM worker_payment_allocations wpa
               WHERE wpa.worker_payment_id=$1
                 AND NOT EXISTS(
                   SELECT 1 FROM worker_payment_order_allocations existing
                    WHERE existing.worker_payment_id=wpa.worker_payment_id
                      AND existing.production_entry_id=wpa.production_entry_id
                 )
            `, [payment.id]);
          }
          await writeAudit(client,{
            actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,
            action:"reconcile_historical_worker_payment",module:"payments",entityType:"worker_payment",entityId:payment.id,
            afterData:{orderId:payment.order_id,orderStageId:payment.order_stage_id,grossAmount,
              existingProductionAllocation:legacyAmount,
              allocationMode:settlementId?"MIRRORED_LEGACY_TO_SETTLEMENT":"MIRRORED_EXISTING_ALLOCATION"},
            ipAddress:request.ip,userAgent:request.headers["user-agent"]??null
          });
          reconciledCount++;
          continue;
        }

        const eligible = await client.query(`
          SELECT p.id,GREATEST(COALESCE(p.total_earning_amount,p.earning_amount,0)
            -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
            -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a
              JOIN worker_payments old_wp ON old_wp.id=a.worker_payment_id
              WHERE a.production_entry_id=p.id
                AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements old_es
                  JOIN employee_earnings_settlement_allocations old_esa ON old_esa.settlement_id=old_es.id
                  WHERE old_es.worker_payment_id=old_wp.id)),0)
            -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=a.id),0)) FROM worker_payment_allocations a
              JOIN worker_payments old_wp ON old_wp.id=a.worker_payment_id
              WHERE a.production_entry_id=p.id
                AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements old_es
                  JOIN employee_earnings_settlement_allocations old_esa ON old_esa.settlement_id=old_es.id
                  WHERE old_es.worker_payment_id=old_wp.id)
                AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations old_owa WHERE old_owa.worker_payment_id=old_wp.id)),0),0) AS remaining
            FROM production_entries p
            JOIN order_stages os ON os.id=p.order_stage_id
           WHERE p.employee_id=$1 AND p.status='APPROVED' AND os.order_id=$2
             AND ($3::uuid IS NULL OR p.order_stage_id=$3)
             AND p.work_date <= $4::date
             AND NOT EXISTS(
               SELECT 1 FROM historical_production_settlement_marks hm
                WHERE hm.production_entry_id=p.id AND hm.status='PAID_PREVIOUSLY'
             )
           ORDER BY p.work_date,p.created_at,p.id
           FOR UPDATE OF p
        `, [payment.employee_id,payment.order_id,payment.order_stage_id,payment.payment_date]);
        const available = Math.round(eligible.rows.reduce((sum,row)=>sum+Number(row.remaining??0),0)*100)/100;
        if (settlementId && Math.abs(available-grossAmount) > 0.009) {
          skipped.push({paymentId:payment.id,employeeName:payment.employee_name,amount:grossAmount,
            reason:`مبلغ التسوية القديمة لا يطابق المتبقي من مستحقات الإنتاج المرتبطة (${available.toFixed(2)} ج.م)؛ يلزم مراجعة يدوية لتجنب احتساب بونص/تسوية أخرى كإنتاج.`});
          continue;
        }
        if (available + 0.009 < grossAmount) {
          skipped.push({paymentId:payment.id,employeeName:payment.employee_name,amount:grossAmount,
            reason:`المستحق المتاح في الطلبية المرتبطة أقل من مبلغ الدفعة (${available.toFixed(2)} ج.م).`});
          continue;
        }
        let remaining = grossAmount;
        for (const row of eligible.rows) {
          if (remaining <= 0.009) break;
          const take = Math.round(Math.min(remaining,Number(row.remaining??0))*100)/100;
          if (take <= 0.009) continue;
          if (settlementId) {
            await client.query(
              "INSERT INTO employee_earnings_settlement_allocations(settlement_id,production_entry_id,amount) VALUES($1,$2,$3)",
              [settlementId,row.id,take]
            );
          } else {
            await client.query(
              `INSERT INTO worker_payment_order_allocations(worker_payment_id,production_entry_id,amount)
               SELECT $1,$2,$3
                WHERE NOT EXISTS(
                  SELECT 1 FROM worker_payment_order_allocations
                   WHERE worker_payment_id=$1 AND production_entry_id=$2
                )`,
              [payment.id,row.id,take]
            );
          }
          remaining = Math.round((remaining-take)*100)/100;
        }
        if (remaining > 0.009) throw new AppError("HISTORICAL_ALLOCATION_INCOMPLETE","تعذر توزيع كامل الدفعة القديمة؛ تم إلغاء العملية لحماية الحسابات.",409);
        await writeAudit(client,{
          actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,
          action:"reconcile_historical_worker_payment",module:"payments",entityType:"worker_payment",entityId:payment.id,
          afterData:{orderId:payment.order_id,orderStageId:payment.order_stage_id,grossAmount,
            allocationMode:settlementId?"ALLOCATED_TO_EXISTING_SETTLEMENT":"ALLOCATED_TO_LINKED_ORDER"},
          ipAddress:request.ip,userAgent:request.headers["user-agent"]??null
        });
        reconciledCount++;
      }
      // Money already paid with no production behind it now has production to land on: attach it
      // oldest record first before reporting what is still unresolved.
      const autoAllocation = await allocateUnallocatedWorkerPaymentsForEmployee(client, {
        employeeId: null,
        actorUserId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId,
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"] ?? null,
        trigger: "manual_reconcile"
      });
      const unresolved = await client.query(`
        SELECT COUNT(*)::int AS count,COALESCE(SUM(wp.gross_amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)),0)::numeric(14,2) AS amount
          FROM worker_payments wp
          LEFT JOIN employee_earnings_settlements es ON es.worker_payment_id=wp.id
          LEFT JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
         WHERE NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wp.id)
           AND NOT EXISTS(SELECT 1 FROM financial_reversal_lines fr WHERE fr.source_type='WORKER_PAYMENT' AND fr.source_id=wp.id)
           AND (
             (es.id IS NULL AND (
               NOT EXISTS(SELECT 1 FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id)
               OR ABS(COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id),0)-wp.gross_amount)>0.009
               OR EXISTS(SELECT 1 FROM worker_payment_allocations wpa
                 LEFT JOIN production_entries p ON p.id=wpa.production_entry_id
                 LEFT JOIN order_stages os ON os.id=p.order_stage_id
                 WHERE wpa.worker_payment_id=wp.id AND (p.id IS NULL OR p.employee_id<>wp.employee_id OR p.status<>'APPROVED'
                   OR (ae.order_id IS NOT NULL AND os.order_id IS DISTINCT FROM ae.order_id)
                   OR (ae.order_stage_id IS NOT NULL AND p.order_stage_id IS DISTINCT FROM ae.order_stage_id)))
             ))
             OR (es.id IS NOT NULL AND (
               NOT EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations esa WHERE esa.settlement_id=es.id)
               OR ABS(COALESCE((SELECT SUM(esa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=esa.id),0)) FROM employee_earnings_settlement_allocations esa WHERE esa.settlement_id=es.id),0)-wp.gross_amount)>0.009
               OR EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations esa
                 LEFT JOIN production_entries p ON p.id=esa.production_entry_id
                 LEFT JOIN order_stages os ON os.id=p.order_stage_id
                 WHERE esa.settlement_id=es.id AND (p.id IS NULL OR p.employee_id<>wp.employee_id OR p.status<>'APPROVED'
                   OR (ae.order_id IS NOT NULL AND os.order_id IS DISTINCT FROM ae.order_id)
                   OR (ae.order_stage_id IS NOT NULL AND p.order_stage_id IS DISTINCT FROM ae.order_stage_id)))
             ))
           )
      `);
      return {reconciledCount,skippedCount:skipped.length,skipped:skipped.slice(0,50),
        autoAllocatedPaymentCount:autoAllocation.payments,autoAllocatedRecordCount:autoAllocation.records,autoAllocatedAmount:autoAllocation.amount,
        unresolvedCount:Number(unresolved.rows[0]?.count??0),unresolvedAmount:Number(unresolved.rows[0]?.amount??0)};
    });
    return {data:result};
  });

  // Return each approved production record's genuinely unpaid balance for explicit settlement selection.
  app.get("/api/worker-payments/eligible-employees", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async () => {
    const result = await pool.query("SELECT id,code,full_name,is_active FROM employees WHERE is_active=TRUE ORDER BY full_name,code");
    return {data:result.rows};
  });

  // Custody sources for paying workers: only active employees who hold a positive cash-custody balance.
  // Access follows the custody payout permissions that recordCashCustodyOut enforces. Users with the all-scope payout permission see every holder; own-scope users see only their own custody.
  app.get("/api/worker-payments/custody-sources", {
    preHandler: [authenticateRequest]
  }, async (request) => {
    const client = await pool.connect();
    try {
      const userId = request.user!.userId;
      const canAll = await hasPermission(client, userId, "cash_custody.worker_payment_out", "all");
      const canOwn = await hasPermission(client, userId, "cash_custody.worker_payment_out_own", "own");
      if (!canAll && !canOwn) return { data: [] };
      const result = await client.query(
        `SELECT e.id,e.code,e.full_name,
                ROUND(SUM(CASE WHEN c.direction='IN' THEN c.amount ELSE -c.amount END),2)::float8 AS balance
           FROM employees e
           JOIN cash_custody_transactions c ON c.employee_id=e.id AND c.transaction_date<=CURRENT_DATE
          WHERE e.is_active=TRUE
            AND ($1::boolean OR e.id=(SELECT employee_id FROM users WHERE id=$2))
          GROUP BY e.id,e.code,e.full_name
         HAVING SUM(CASE WHEN c.direction='IN' THEN c.amount ELSE -c.amount END)>0.009
          ORDER BY e.full_name,e.code`,
        [canAll, userId]
      );
      return { data: result.rows };
    } finally {
      client.release();
    }
  });

  // Invoice-style receipt of one settlement: every production record and stage that received money in it,
  // grouped per order with each order's total. Orders that received nothing are not listed.
  app.get("/api/worker-payments/:paymentId/settlement-receipt", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async (request) => {
    const parsed = z.object({ paymentId: z.string().uuid() }).safeParse(request.params);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "رقم الدفعة غير صحيح", 422);
    return buildSettlementReceipt(parsed.data.paymentId);
  });

  // Creates a signed, expiring view link for one settlement receipt (the worker opens it without logging in).
  app.post("/api/worker-payments/:paymentId/settlement-receipt/share", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async (request) => {
    const parsed = z.object({ paymentId: z.string().uuid() }).safeParse(request.params);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "رقم الدفعة غير صحيح", 422);
    const exists = await pool.query("SELECT 1 FROM worker_payments WHERE id=$1", [parsed.data.paymentId]);
    if (!exists.rowCount) throw new AppError("PAYMENT_NOT_FOUND", "الدفعة غير موجودة", 404);
    const expiresAt = Date.now() + RECEIPT_LINK_TTL_MS;
    const auditClient = await pool.connect();
    try {
      await writeAudit(auditClient, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId, action: "share_settlement_receipt", module: "payments",
        entityType: "worker_payment", entityId: parsed.data.paymentId, metadata: { expiresAt }, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
    } finally { auditClient.release(); }
    return { data: { token: signReceiptToken(parsed.data.paymentId, expiresAt), expiresAt: new Date(expiresAt).toISOString() } };
  });

  // Public (no login) read of a shared receipt. Only the signed token grants access; it exposes no phone number or notes.
  app.get("/api/public/settlement-receipts/:token", async (request, reply) => {
    publicReceiptRateLimit(request as never);
    reply.header("Cache-Control", "no-store, private").header("Pragma", "no-cache").header("Referrer-Policy", "no-referrer").header("X-Robots-Tag", "noindex, nofollow");
    const parsed = z.object({ token: z.string().min(20).max(300) }).safeParse(request.params);
    const paymentId = parsed.success ? verifyReceiptToken(parsed.data.token) : null;
    if (!paymentId) throw new AppError("RECEIPT_LINK_INVALID", "رابط الفاتورة غير صالح أو منتهي", 404);
    const receipt = await buildSettlementReceipt(paymentId);
    const employee = { id: receipt.data.employee.id, code: receipt.data.employee.code, name: receipt.data.employee.name };
    return { data: { ...receipt.data, employee, payment: { ...receipt.data.payment, notes: null } } };
  });

  // Return every approved production record with its reconciled paid amount and derived payment status.
  // Selection is restricted in the UI to records with a positive remaining balance.
  app.get("/api/worker-payments/unpaid-production", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async (request) => {
    const parsed=z.object({employeeId:z.string().uuid()}).safeParse(request.query);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","اختيار العامل غير صحيح",422);
    const result=await pool.query(`
      WITH source_conflicts AS (
        SELECT wp.id
          FROM worker_payments wp
         WHERE
           (EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa
                    JOIN employee_earnings_settlements es ON es.id=sa.settlement_id
                   WHERE es.worker_payment_id=wp.id)
            AND EXISTS(SELECT 1 FROM worker_payment_order_allocations oa WHERE oa.worker_payment_id=wp.id)
            AND (
              EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa
                      JOIN employee_earnings_settlements es ON es.id=sa.settlement_id
                     WHERE es.worker_payment_id=wp.id AND NOT EXISTS(
                       SELECT 1 FROM worker_payment_order_allocations oa
                        WHERE oa.worker_payment_id=wp.id AND oa.production_entry_id=sa.production_entry_id
                          AND oa.amount IS NOT DISTINCT FROM sa.amount))
              OR EXISTS(SELECT 1 FROM worker_payment_order_allocations oa
                         WHERE oa.worker_payment_id=wp.id AND NOT EXISTS(
                           SELECT 1 FROM employee_earnings_settlement_allocations sa
                            JOIN employee_earnings_settlements es ON es.id=sa.settlement_id
                           WHERE es.worker_payment_id=wp.id AND sa.production_entry_id=oa.production_entry_id
                             AND sa.amount IS NOT DISTINCT FROM oa.amount))
            ))
           OR (EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa
                       JOIN employee_earnings_settlements es ON es.id=sa.settlement_id
                      WHERE es.worker_payment_id=wp.id)
               AND EXISTS(SELECT 1 FROM worker_payment_allocations la WHERE la.worker_payment_id=wp.id)
               AND (
                 EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa
                         JOIN employee_earnings_settlements es ON es.id=sa.settlement_id
                        WHERE es.worker_payment_id=wp.id AND NOT EXISTS(
                          SELECT 1 FROM worker_payment_allocations la
                           WHERE la.worker_payment_id=wp.id AND la.production_entry_id=sa.production_entry_id
                             AND la.amount IS NOT DISTINCT FROM sa.amount))
                 OR EXISTS(SELECT 1 FROM worker_payment_allocations la
                            WHERE la.worker_payment_id=wp.id AND NOT EXISTS(
                              SELECT 1 FROM employee_earnings_settlement_allocations sa
                               JOIN employee_earnings_settlements es ON es.id=sa.settlement_id
                              WHERE es.worker_payment_id=wp.id AND sa.production_entry_id=la.production_entry_id
                                AND sa.amount IS NOT DISTINCT FROM la.amount))
               ))
           OR (EXISTS(SELECT 1 FROM worker_payment_order_allocations oa WHERE oa.worker_payment_id=wp.id)
               AND EXISTS(SELECT 1 FROM worker_payment_allocations la WHERE la.worker_payment_id=wp.id)
               AND (
                 EXISTS(SELECT 1 FROM worker_payment_order_allocations oa
                         WHERE oa.worker_payment_id=wp.id AND NOT EXISTS(
                           SELECT 1 FROM worker_payment_allocations la
                            WHERE la.worker_payment_id=wp.id AND la.production_entry_id=oa.production_entry_id
                              AND la.amount IS NOT DISTINCT FROM oa.amount))
                 OR EXISTS(SELECT 1 FROM worker_payment_allocations la
                            WHERE la.worker_payment_id=wp.id AND NOT EXISTS(
                              SELECT 1 FROM worker_payment_order_allocations oa
                               WHERE oa.worker_payment_id=wp.id AND oa.production_entry_id=la.production_entry_id
                                 AND oa.amount IS NOT DISTINCT FROM la.amount))
               ))
      ),
      unlinked_allocation_conflicts AS (
        SELECT DISTINCT es.employee_id,sa.production_entry_id
          FROM employee_earnings_settlements es
          JOIN employee_earnings_settlement_allocations sa ON sa.settlement_id=es.id
          JOIN production_entries p ON p.id=sa.production_entry_id AND p.employee_id=es.employee_id
         WHERE es.worker_payment_id IS NULL
           AND (
             EXISTS(SELECT 1 FROM worker_payment_order_allocations oa
               JOIN worker_payments wp ON wp.id=oa.worker_payment_id
               WHERE wp.employee_id=es.employee_id AND oa.production_entry_id=sa.production_entry_id
                 AND ABS(oa.amount-sa.amount)<=0.009)
             OR EXISTS(SELECT 1 FROM worker_payment_allocations la
               JOIN worker_payments wp ON wp.id=la.worker_payment_id
               WHERE wp.employee_id=es.employee_id AND la.production_entry_id=sa.production_entry_id
                 AND ABS(la.amount-sa.amount)<=0.009)
           )
      ),
      production_payment AS (
        SELECT p.id,p.code,to_char(p.work_date,'YYYY-MM-DD') AS work_date,p.quantity,
          COALESCE(p.total_earning_amount,p.earning_amount,0) AS total_earned,
          o.id AS order_id,o.code AS order_code,o.order_name,os.id AS order_stage_id,
          s.name AS stage_name,
          COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a
            JOIN employee_earnings_settlements es ON es.id=a.settlement_id
            WHERE a.production_entry_id=p.id AND es.employee_id=p.employee_id
              AND NOT EXISTS(SELECT 1 FROM unlinked_allocation_conflicts uac
                WHERE uac.employee_id=p.employee_id AND uac.production_entry_id=p.id)),0)
          + COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a
            JOIN worker_payments awp ON awp.id=a.worker_payment_id
            WHERE a.production_entry_id=p.id AND awp.employee_id=p.employee_id
              AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements aes
                JOIN employee_earnings_settlement_allocations aesa ON aesa.settlement_id=aes.id
                WHERE aes.worker_payment_id=awp.id)),0)
          + COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa
            JOIN worker_payments wp ON wp.id=wpa.worker_payment_id
            WHERE wpa.production_entry_id=p.id AND wp.employee_id=p.employee_id
              AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                WHERE es.worker_payment_id=wp.id)
              AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations woa
                WHERE woa.worker_payment_id=wp.id)),0)
          + COALESCE((SELECT SUM(hm.amount_snapshot) FROM historical_production_settlement_marks hm
            WHERE hm.production_entry_id=p.id AND hm.employee_id=p.employee_id
              AND hm.status='PAID_PREVIOUSLY'),0) AS paid_amount,
          (
            COALESCE(p.total_earning_amount,p.earning_amount,0)<0
            OR EXISTS(SELECT 1 FROM source_conflicts sc
              WHERE EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa
                JOIN employee_earnings_settlements es ON es.id=sa.settlement_id
                WHERE es.worker_payment_id=sc.id AND sa.production_entry_id=p.id)
                 OR EXISTS(SELECT 1 FROM worker_payment_order_allocations oa
                WHERE oa.worker_payment_id=sc.id AND oa.production_entry_id=p.id)
                 OR EXISTS(SELECT 1 FROM worker_payment_allocations la
                WHERE la.worker_payment_id=sc.id AND la.production_entry_id=p.id))
            OR EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa
              JOIN employee_earnings_settlements es ON es.id=sa.settlement_id
              WHERE sa.production_entry_id=p.id AND es.employee_id<>p.employee_id)
            OR EXISTS(SELECT 1 FROM worker_payment_order_allocations oa
              JOIN worker_payments wp ON wp.id=oa.worker_payment_id
              WHERE oa.production_entry_id=p.id AND wp.employee_id<>p.employee_id)
            OR EXISTS(SELECT 1 FROM worker_payment_allocations la
              JOIN worker_payments wp ON wp.id=la.worker_payment_id
              WHERE la.production_entry_id=p.id AND wp.employee_id<>p.employee_id)
            OR EXISTS(SELECT 1 FROM unlinked_allocation_conflicts uac
              WHERE uac.employee_id=p.employee_id AND uac.production_entry_id=p.id)
            OR (
              EXISTS(SELECT 1 FROM historical_production_settlement_marks hm
                WHERE hm.production_entry_id=p.id AND hm.employee_id=p.employee_id
                  AND hm.status='PAID_PREVIOUSLY')
              AND (
                EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa
                  JOIN employee_earnings_settlements es ON es.id=sa.settlement_id
                  WHERE sa.production_entry_id=p.id AND es.employee_id=p.employee_id)
                OR EXISTS(SELECT 1 FROM worker_payment_order_allocations oa
                  JOIN worker_payments wp ON wp.id=oa.worker_payment_id
                  WHERE oa.production_entry_id=p.id AND wp.employee_id=p.employee_id)
                OR EXISTS(SELECT 1 FROM worker_payment_allocations la
                  JOIN worker_payments wp ON wp.id=la.worker_payment_id
                  WHERE la.production_entry_id=p.id AND wp.employee_id=p.employee_id)
              )
            )
          ) AS payment_conflict
        FROM production_entries p
        LEFT JOIN order_stages os ON os.id=p.order_stage_id
        LEFT JOIN production_orders o ON o.id=os.order_id
        LEFT JOIN stages s ON s.id=os.stage_id
        WHERE p.employee_id=$1 AND p.status='APPROVED'
      )
      SELECT *,GREATEST(total_earned-paid_amount,0) AS remaining_amount,
        CASE
          WHEN payment_conflict OR paid_amount>total_earned+0.009 THEN 'NEEDS_REVIEW'
          WHEN paid_amount>=total_earned-0.009 THEN 'PAID'
          WHEN paid_amount>0.009 THEN 'PARTIAL'
          ELSE 'UNPAID'
        END AS payment_status
      FROM production_payment
      ORDER BY work_date ASC,id ASC
    `,[parsed.data.employeeId]);
    return {data:result.rows};
  });

  // List historical payments that still need an explicit order allocation.
  app.get("/api/worker-payments/historical-unallocated", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async () => {
    const result = await pool.query(`
      SELECT wp.id AS payment_id,wp.gross_amount,wp.created_at,wp.employee_id,
             LEAST(wp.gross_amount,GREATEST(0,
               COALESCE((SELECT SUM(COALESCE(p.total_earning_amount,p.earning_amount))
                 FROM production_entries p
                 WHERE p.employee_id=wp.employee_id AND p.status='APPROVED' AND p.work_date<=wp.created_at::date),0)
               - COALESCE((SELECT SUM(
                   CASE
                     WHEN EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa WHERE sa.settlement_id=prior_es.id)
                       THEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=prior_es.id),0)
                     WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations po WHERE po.worker_payment_id=prior_wp.id)
                       THEN COALESCE((SELECT SUM(po.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=po.id),0)) FROM worker_payment_order_allocations po WHERE po.worker_payment_id=prior_wp.id),0)
                     ELSE COALESCE((SELECT SUM(wa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wa.id),0)) FROM worker_payment_allocations wa WHERE wa.worker_payment_id=prior_wp.id),0)
                   END)
                 FROM worker_payments prior_wp
                 LEFT JOIN employee_earnings_settlements prior_es ON prior_es.worker_payment_id=prior_wp.id
                 WHERE prior_wp.employee_id=wp.employee_id
                   AND (prior_wp.created_at<wp.created_at OR (prior_wp.created_at=wp.created_at AND prior_wp.id<wp.id))),0)
             )) AS expected_production_amount,
             e.code AS employee_code,e.full_name AS employee_name,
             ae.order_id,ae.order_stage_id,o.code AS order_code,o.order_name,original_stage_lookup.name AS order_stage_name,es.id AS settlement_id,
             CASE
               WHEN EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=es.id)
                 THEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=es.id),0)
               WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations a WHERE a.worker_payment_id=wp.id)
                 THEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a WHERE a.worker_payment_id=wp.id),0)
               ELSE COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id),0)
             END AS production_allocated,
             CASE
               WHEN EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=es.id)
                 THEN COALESCE((SELECT COUNT(*) FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=es.id),0)
               WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations a WHERE a.worker_payment_id=wp.id)
                 THEN COALESCE((SELECT COUNT(*) FROM worker_payment_order_allocations a WHERE a.worker_payment_id=wp.id),0)
               ELSE COALESCE((SELECT COUNT(*) FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id),0)
             END::int AS production_allocation_count
        FROM worker_payments wp
        JOIN employees e ON e.id=wp.employee_id
        LEFT JOIN employee_earnings_settlements es ON es.worker_payment_id=wp.id
        LEFT JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
        LEFT JOIN production_orders o ON o.id=ae.order_id
        LEFT JOIN order_stages original_stage ON original_stage.id=ae.order_stage_id
        LEFT JOIN stages original_stage_lookup ON original_stage_lookup.id=original_stage.stage_id
       WHERE NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wp.id)
         AND NOT EXISTS(SELECT 1 FROM financial_reversal_lines fr WHERE fr.source_type='WORKER_PAYMENT' AND fr.source_id=wp.id)
         AND (
           (es.id IS NOT NULL AND (
             ABS(COALESCE((SELECT SUM(esa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=esa.id),0)) FROM employee_earnings_settlement_allocations esa WHERE esa.settlement_id=es.id),0)-LEAST(wp.gross_amount,GREATEST(0,
               COALESCE((SELECT SUM(COALESCE(p.total_earning_amount,p.earning_amount))
                 FROM production_entries p
                 WHERE p.employee_id=wp.employee_id AND p.status='APPROVED' AND p.work_date<=wp.created_at::date),0)
               - COALESCE((SELECT SUM(
                   CASE
                     WHEN EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa WHERE sa.settlement_id=prior_es.id)
                       THEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=prior_es.id),0)
                     WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations po WHERE po.worker_payment_id=prior_wp.id)
                       THEN COALESCE((SELECT SUM(po.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=po.id),0)) FROM worker_payment_order_allocations po WHERE po.worker_payment_id=prior_wp.id),0)
                     ELSE COALESCE((SELECT SUM(wa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wa.id),0)) FROM worker_payment_allocations wa WHERE wa.worker_payment_id=prior_wp.id),0)
                   END)
                 FROM worker_payments prior_wp
                 LEFT JOIN employee_earnings_settlements prior_es ON prior_es.worker_payment_id=prior_wp.id
                 WHERE prior_wp.employee_id=wp.employee_id
                   AND (prior_wp.created_at<wp.created_at OR (prior_wp.created_at=wp.created_at AND prior_wp.id<wp.id))),0)
             )))>0.009
             OR EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations esa
                       LEFT JOIN production_entries p ON p.id=esa.production_entry_id
                       LEFT JOIN order_stages os ON os.id=p.order_stage_id
                       WHERE esa.settlement_id=es.id AND (p.id IS NULL OR p.employee_id<>wp.employee_id
                         OR (ae.order_id IS NOT NULL AND os.order_id IS DISTINCT FROM ae.order_id)
                         OR (ae.order_stage_id IS NOT NULL AND p.order_stage_id IS DISTINCT FROM ae.order_stage_id)))
           ))
           OR (es.id IS NULL AND (
             NOT EXISTS(SELECT 1 FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id)
             OR ABS(COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id),0)-LEAST(wp.gross_amount,GREATEST(0,
               COALESCE((SELECT SUM(COALESCE(p.total_earning_amount,p.earning_amount))
                 FROM production_entries p
                 WHERE p.employee_id=wp.employee_id AND p.status='APPROVED' AND p.work_date<=wp.created_at::date),0)
               - COALESCE((SELECT SUM(
                   CASE
                     WHEN EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa WHERE sa.settlement_id=prior_es.id)
                       THEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=prior_es.id),0)
                     WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations po WHERE po.worker_payment_id=prior_wp.id)
                       THEN COALESCE((SELECT SUM(po.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=po.id),0)) FROM worker_payment_order_allocations po WHERE po.worker_payment_id=prior_wp.id),0)
                     ELSE COALESCE((SELECT SUM(wa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wa.id),0)) FROM worker_payment_allocations wa WHERE wa.worker_payment_id=prior_wp.id),0)
                   END)
                 FROM worker_payments prior_wp
                 LEFT JOIN employee_earnings_settlements prior_es ON prior_es.worker_payment_id=prior_wp.id
                 WHERE prior_wp.employee_id=wp.employee_id
                   AND (prior_wp.created_at<wp.created_at OR (prior_wp.created_at=wp.created_at AND prior_wp.id<wp.id))),0)
             )))>0.009
             OR EXISTS(SELECT 1 FROM worker_payment_allocations wpa
                        LEFT JOIN production_entries p ON p.id=wpa.production_entry_id
                        LEFT JOIN order_stages os ON os.id=p.order_stage_id
                        WHERE wpa.worker_payment_id=wp.id AND (p.id IS NULL OR p.employee_id<>wp.employee_id
                          OR os.order_id IS DISTINCT FROM ae.order_id
                          OR (ae.order_stage_id IS NOT NULL AND p.order_stage_id IS DISTINCT FROM ae.order_stage_id)))
           ))
         )
       ORDER BY wp.created_at,wp.id
    `);
    return {data:result.rows};
  });

  // Read-only forensic view for historical payment allocation conflicts.
  // It deliberately exposes every allocation source instead of collapsing them into one total.
  app.get("/api/worker-payments/:id/historical-allocation-diagnostics", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async (request) => {
    const id=(request.params as {id:string}).id;
    const payment=await pool.query(`
      SELECT wp.id,wp.employee_id,wp.gross_amount,wp.created_at,
             e.code AS employee_code,e.full_name AS employee_name,
             ae.order_id,ae.order_stage_id,o.code AS order_code,o.order_name,
             os.sequence_no,st.name AS stage_name,es.id AS settlement_id
        FROM worker_payments wp
        JOIN employees e ON e.id=wp.employee_id
        LEFT JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
        LEFT JOIN production_orders o ON o.id=ae.order_id
        LEFT JOIN order_stages os ON os.id=ae.order_stage_id
        LEFT JOIN stages st ON st.id=os.stage_id
        LEFT JOIN employee_earnings_settlements es ON es.worker_payment_id=wp.id
       WHERE wp.id=$1
    `,[id]);
    if(!payment.rowCount) throw new AppError("HISTORICAL_PAYMENT_NOT_FOUND","الدفعة القديمة غير موجودة",404);
    const rows=await pool.query(`
      WITH allocations AS (
        SELECT 'LEGACY'::text AS source,wpa.production_entry_id,wpa.amount
          FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=$1
        UNION ALL
        SELECT 'ORDER'::text,owa.production_entry_id,owa.amount
          FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=$1
        UNION ALL
        SELECT 'SETTLEMENT'::text,esa.production_entry_id,esa.amount
          FROM employee_earnings_settlement_allocations esa
          JOIN employee_earnings_settlements es ON es.id=esa.settlement_id
         WHERE es.worker_payment_id=$1
      )
      SELECT a.source,a.production_entry_id,a.amount,
             p.code AS production_code,p.employee_id AS production_employee_id,
             pe.code AS production_employee_code,pe.full_name AS production_employee_name,
             p.status AS production_status,p.work_date,
             p.order_stage_id,os.order_id,o.code AS production_order_code,o.order_name AS production_order_name,
             st.name AS production_stage_name,
             CASE
               WHEN p.id IS NULL THEN 'MISSING_PRODUCTION'
               WHEN p.employee_id<>$2 THEN 'EMPLOYEE_MISMATCH'
               WHEN $3::uuid IS NOT NULL AND os.order_id IS DISTINCT FROM $3::uuid THEN 'ORDER_MISMATCH'
               WHEN $4::uuid IS NOT NULL AND p.order_stage_id IS DISTINCT FROM $4::uuid THEN 'STAGE_MISMATCH'
               WHEN p.status<>'APPROVED' THEN 'PRODUCTION_NOT_APPROVED'
               ELSE 'OK'
             END AS validation
        FROM allocations a
        LEFT JOIN production_entries p ON p.id=a.production_entry_id
        LEFT JOIN employees pe ON pe.id=p.employee_id
        LEFT JOIN order_stages os ON os.id=p.order_stage_id
        LEFT JOIN production_orders o ON o.id=os.order_id
        LEFT JOIN stages st ON st.id=os.stage_id
       ORDER BY a.source,p.work_date,p.created_at,a.production_entry_id
    `,[id,payment.rows[0].employee_id,payment.rows[0].order_id,payment.rows[0].order_stage_id]);
    const summary={
      paymentAmount:Number(payment.rows[0].gross_amount),
      legacyAmount:0,orderAmount:0,settlementAmount:0,
      legacyCount:0,orderCount:0,settlementCount:0,
      invalidCount:0,overAllocated:false,duplicateProductionIds:[] as string[]
    };
    const seen=new Set<string>(),duplicates=new Set<string>();
    for(const row of rows.rows){
      const amount=Number(row.amount);
      if(row.source==="LEGACY"){summary.legacyAmount+=amount;summary.legacyCount++;}
      if(row.source==="ORDER"){summary.orderAmount+=amount;summary.orderCount++;}
      if(row.source==="SETTLEMENT"){summary.settlementAmount+=amount;summary.settlementCount++;}
      if(row.validation!=="OK")summary.invalidCount++;
      const allocationKey=row.production_entry_id?`${row.source}:${row.production_entry_id}`:null;
      if(allocationKey&&seen.has(allocationKey))duplicates.add(row.production_entry_id);
      if(allocationKey)seen.add(allocationKey);
    }
    summary.overAllocated=[summary.legacyAmount,summary.orderAmount,summary.settlementAmount]
      .some(value=>value>summary.paymentAmount+0.009);
    summary.duplicateProductionIds=[...duplicates];
    return {data:{payment:payment.rows[0],summary,allocations:rows.rows}};
  });

  // Order choices for historical payment review. This uses the review permission, not orders.view.
  // Completed orders remain eligible for historical attribution; cancelled orders do not.
  app.get("/api/worker-payments/historical-allocation-orders", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async () => {
    const result = await pool.query(`
      SELECT id,code,order_name,status
        FROM production_orders
       WHERE status<>'CANCELLED'
       ORDER BY created_at DESC,id
    `);
    return {data:result.rows};
  });

  app.get("/api/worker-payments/historical-allocation-stages", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async (request) => {
    const parsed=z.object({orderId:z.string().uuid()}).safeParse(request.query);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","اختيار الطلبية غير صحيح",422);
    const result=await pool.query(`
      SELECT os.id,os.sequence_no,s.name AS stage_name,os.status
        FROM order_stages os JOIN stages s ON s.id=os.stage_id
       WHERE os.order_id=$1 AND os.status<>'CANCELLED'
       ORDER BY os.sequence_no,os.id
    `,[parsed.data.orderId]);
    return {data:result.rows};
  });

  // Explicitly assign a historical payment to a chosen order. No cash or payment record is created.
  app.post("/api/worker-payments/:id/allocate-historical", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async (request) => {
    const id=(request.params as {id:string}).id;
    const parsed=z.object({orderId:z.string().uuid(),orderStageId:z.string().uuid().optional()}).safeParse(request.body);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","اختر الطلبية والمرحلة بشكل صحيح",422);
    return {data:await withTransaction(async client=>{
      const owner=await client.query("SELECT employee_id FROM worker_payments WHERE id=$1",[id]);
      if(!owner.rowCount)throw new AppError("HISTORICAL_PAYMENT_NOT_FOUND","الدفعة القديمة غير موجودة",404);
      // Serialize allocations for one employee so two concurrent historical payments
      // cannot consume the same remaining production earnings.
      await client.query("SELECT id FROM employees WHERE id=$1 FOR UPDATE",[owner.rows[0].employee_id]);
      const paymentResult=await client.query(`
        SELECT wp.*,e.full_name AS employee_name,ae.id AS expense_id,ae.order_id,ae.order_stage_id,es.id AS settlement_id,
               to_char(wp.created_at,'YYYY-MM-DD') AS payment_date
          FROM worker_payments wp
          JOIN employees e ON e.id=wp.employee_id
          LEFT JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
          LEFT JOIN employee_earnings_settlements es ON es.worker_payment_id=wp.id
         WHERE wp.id=$1 AND wp.employee_id=$2 FOR UPDATE OF wp
      `,[id,owner.rows[0].employee_id]);
      if(!paymentResult.rowCount)throw new AppError("HISTORICAL_PAYMENT_NOT_FOUND","الدفعة القديمة غير موجودة",404);
      const payment=paymentResult.rows[0];
      const amount=Math.round(Number(payment.gross_amount)*100)/100;
      const settlementId=payment.settlement_id as string|null;
      if(await client.query("SELECT 1 FROM worker_payment_order_allocations WHERE worker_payment_id=$1",[id]).then(r=>r.rowCount))throw new AppError("HISTORICAL_PAYMENT_ALREADY_ALLOCATED","الدفعة موزعة على طلبية بالفعل",409);
      if(payment.order_id&&payment.order_id!==parsed.data.orderId)throw new AppError("HISTORICAL_PAYMENT_ORDER_MISMATCH","الدفعة مرتبطة محاسبيًا بطلبية مختلفة؛ لا يمكن تغييرها من هنا",409);
      if(payment.order_stage_id&&payment.order_stage_id!==(parsed.data.orderStageId??null))throw new AppError("HISTORICAL_PAYMENT_STAGE_MISMATCH","الدفعة مرتبطة محاسبيًا بمرحلة مختلفة؛ اختر المرحلة المرتبطة بها",409);
      const order=await client.query("SELECT id FROM production_orders WHERE id=$1 AND status<>'CANCELLED'",[parsed.data.orderId]);
      if(!order.rowCount)throw new AppError("ORDER_NOT_FOUND","الطلبية غير موجودة أو ملغاة",404);
      if(parsed.data.orderStageId){
        const stage=await client.query("SELECT id FROM order_stages WHERE id=$1 AND order_id=$2 AND (status<>'CANCELLED' OR id=$3)",[parsed.data.orderStageId,parsed.data.orderId,payment.order_stage_id]);
        if(!stage.rowCount)throw new AppError("ORDER_STAGE_MISMATCH","المرحلة لا تتبع الطلبية المختارة",422);
      }
      const oldAllocations=await client.query(`
        SELECT wpa.production_entry_id,wpa.amount,p.employee_id,os.order_id,p.order_stage_id
          FROM worker_payment_allocations wpa
          LEFT JOIN production_entries p ON p.id=wpa.production_entry_id
          LEFT JOIN order_stages os ON os.id=p.order_stage_id
         WHERE wpa.worker_payment_id=$1
         ORDER BY p.work_date,p.created_at,p.id
         FOR UPDATE OF wpa
      `,[id]);
      const existingSettlementAllocations=settlementId?await client.query(`
        SELECT esa.production_entry_id,esa.amount,p.employee_id,os.order_id,p.order_stage_id
          FROM employee_earnings_settlement_allocations esa
          LEFT JOIN production_entries p ON p.id=esa.production_entry_id
          LEFT JOIN order_stages os ON os.id=p.order_stage_id
         WHERE esa.settlement_id=$1
         ORDER BY p.work_date,p.created_at,p.id
         FOR UPDATE OF esa
      `,[settlementId]):{rows:[],rowCount:0};
      if(existingSettlementAllocations.rowCount&&oldAllocations.rowCount)throw new AppError("HISTORICAL_PAYMENT_ALLOCATION_AMBIGUOUS","توجد توزيعات قديمة في أكثر من سجل؛ يلزم مراجعة محاسبية قبل التعديل",409);
      let remaining=amount;
      if(existingSettlementAllocations.rowCount){
        const existingTotal=existingSettlementAllocations.rows.reduce((sum,row)=>sum+Number(row.amount),0);
        const valid=existingSettlementAllocations.rows.every(row=>row.employee_id===payment.employee_id&&row.order_id===parsed.data.orderId&&(!parsed.data.orderStageId||row.order_stage_id===parsed.data.orderStageId));
        if(!valid||existingTotal>amount+0.009)throw new AppError("HISTORICAL_PAYMENT_ALLOCATION_AMBIGUOUS","التوزيع الحالي لا يطابق العامل/الطلبية أو يتجاوز قيمة الدفعة؛ يلزم مراجعة محاسبية",409);
        if(existingTotal>=amount-0.009)throw new AppError("HISTORICAL_PAYMENT_ALREADY_ALLOCATED","الدفعة موزعة بالكامل على سجلات الإنتاج بالفعل",409);
        remaining=Math.round((amount-existingTotal)*100)/100;
      }else if(oldAllocations.rowCount){
        const oldTotal=oldAllocations.rows.reduce((sum,row)=>sum+Number(row.amount),0);
        const valid=oldAllocations.rows.every(row=>row.employee_id===payment.employee_id&&row.order_id===parsed.data.orderId&&(!parsed.data.orderStageId||row.order_stage_id===parsed.data.orderStageId));
        if(!valid||oldTotal>amount+0.009)throw new AppError("HISTORICAL_PAYMENT_ALLOCATION_AMBIGUOUS","توزيع الإنتاج القديم لا يطابق الموظف/الطلبية أو يتجاوز إجمالي الدفعة؛ يلزم مراجعة محاسبية يدوية",409);
        for(const row of oldAllocations.rows){
          if(settlementId){
            await client.query("INSERT INTO employee_earnings_settlement_allocations(settlement_id,production_entry_id,amount) VALUES($1,$2,$3)",[settlementId,row.production_entry_id,row.amount]);
          }else{
            await client.query("INSERT INTO worker_payment_order_allocations(worker_payment_id,production_entry_id,amount) VALUES($1,$2,$3)",[id,row.production_entry_id,row.amount]);
          }
        }
        remaining=Math.round((amount-oldTotal)*100)/100;
      }
      if(remaining>0.009){
        const eligible=await client.query(`
          SELECT p.id,GREATEST(COALESCE(p.total_earning_amount,p.earning_amount,0)
            -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
            -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a
              JOIN worker_payments wpa_wp ON wpa_wp.id=a.worker_payment_id
              WHERE a.production_entry_id=p.id
                AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                  JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                  WHERE es.worker_payment_id=wpa_wp.id)),0)
            -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=a.id),0)) FROM worker_payment_allocations a
              JOIN worker_payments wpa_wp ON wpa_wp.id=a.worker_payment_id
              WHERE a.production_entry_id=p.id
                AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                  JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                  WHERE es.worker_payment_id=wpa_wp.id)
                AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wpa_wp.id)),0)
            -COALESCE((SELECT SUM(hm.amount_snapshot) FROM historical_production_settlement_marks hm
              WHERE hm.production_entry_id=p.id AND hm.status='PAID_PREVIOUSLY'),0),0) AS remaining
            FROM production_entries p JOIN order_stages os ON os.id=p.order_stage_id
           WHERE p.employee_id=$1 AND p.status='APPROVED' AND os.order_id=$2
             AND ($3::uuid IS NULL OR p.order_stage_id=$3)
           ORDER BY p.work_date,p.created_at,p.id
           FOR UPDATE OF p
        `,[payment.employee_id,parsed.data.orderId,parsed.data.orderStageId??null]);
        const available=eligible.rows.reduce((sum,row)=>sum+Number(row.remaining??0),0);
        if(available+0.009<remaining)throw new AppError("HISTORICAL_PAYMENT_EXCEEDS_ORDER_DUE",`المستحق المتاح في الطلبية/المرحلة ${available.toFixed(2)} ج.م فقط، أقل من المبلغ غير الموزع ${remaining.toFixed(2)} ج.م`,409);
        for(const row of eligible.rows){
          if(remaining<=0.009)break;
          const take=Math.round(Math.min(remaining,Number(row.remaining??0))*100)/100;
          if(take<=0)continue;
          if(settlementId){
            await client.query("INSERT INTO employee_earnings_settlement_allocations(settlement_id,production_entry_id,amount) VALUES($1,$2,$3)",[settlementId,row.id,take]);
          }else{
            await client.query("INSERT INTO worker_payment_order_allocations(worker_payment_id,production_entry_id,amount) VALUES($1,$2,$3)",[id,row.id,take]);
          }
          remaining=Math.round((remaining-take)*100)/100;
        }
        if(remaining>0.009)throw new AppError("HISTORICAL_ALLOCATION_INCOMPLETE","تعذر توزيع كامل الدفعة القديمة؛ تم إلغاء العملية لحماية الحسابات",409);
      }
      if(payment.expense_id)await client.query("UPDATE accounting_expenses SET order_id=$1,order_stage_id=COALESCE(order_stage_id,$2) WHERE id=$3",[parsed.data.orderId,parsed.data.orderStageId??null,payment.expense_id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"allocate_historical_worker_payment",module:"payments",entityType:"worker_payment",entityId:id,metadata:{employeeId:payment.employee_id,orderId:parsed.data.orderId,orderStageId:parsed.data.orderStageId??null,amount,allocationMode:oldAllocations.rowCount?"MIRRORED_EXISTING_ALLOCATION":"ALLOCATED_FIFO",expenseLinked:Boolean(payment.expense_id)},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return {paymentId:id,employeeName:payment.employee_name,amount,orderId:parsed.data.orderId,orderStageId:parsed.data.orderStageId??null};
    })};
  });

  // Complete employee statement for the finance settlement screen. Includes approved,
  // pending and rejected work separately so pending production is visible but never payable.
  app.get("/api/worker-payments/employee-statement", {
    preHandler: [authenticateRequest]
  }, async (request) => {
    const parsed=z.object({employeeId:z.string().uuid().optional()}).safeParse(request.query);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","اختيار العامل غير صحيح",422);
    const ownId=await ownEmployeeId(request.user!.userId);
    const employeeId=parsed.data.employeeId??ownId;
    if(!employeeId)throw new AppError("EMPLOYEE_REQUIRED","اختار العامل لعرض كشف الحساب",422);
    const client=await pool.connect();
    try{
      const canManage=await hasPermission(client,request.user!.userId,"worker_payments.pay");
      if(!canManage&&ownId!==employeeId)throw new AppError("EMPLOYEE_STATEMENT_FORBIDDEN","يمكنك عرض كشف حسابك أنت فقط",403);
      const employee=await client.query("SELECT id,code,full_name FROM employees WHERE id=$1 AND is_active=TRUE",[employeeId]);
      if(!employee.rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","العامل غير موجود أو غير نشط",404);
      const [production,orders,payments,priceChanges,ledgerEntries,totals]=await Promise.all([
        client.query(`
          SELECT p.id,p.code,p.work_date,p.quantity,p.earning_amount,p.total_earning_amount,
                 p.bonus_amount,p.deduction_amount,p.status,p.rate_snapshot,p.wage_type_method_snapshot,
                 o.id AS order_id,o.code AS order_code,o.order_name,
                 os.id AS order_stage_id,os.sequence_no,s.name AS stage_name,
                 COALESCE(pt.name,'') AS production_type_name,
                 COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
                 + COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a
                   JOIN worker_payments awp ON awp.id=a.worker_payment_id
                   WHERE a.production_entry_id=p.id
                     AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements aes
                       JOIN employee_earnings_settlement_allocations aesa ON aesa.settlement_id=aes.id
                       WHERE aes.worker_payment_id=awp.id)),0)
                 + COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa
                    JOIN worker_payments wp ON wp.id=wpa.worker_payment_id
                    WHERE wpa.production_entry_id=p.id
                      AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                        JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                        WHERE es.worker_payment_id=wp.id)
                      AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations woa WHERE woa.worker_payment_id=wp.id)),0)
                  + COALESCE((SELECT SUM(hm.amount_snapshot) FROM historical_production_settlement_marks hm
                    WHERE hm.production_entry_id=p.id AND hm.status='PAID_PREVIOUSLY'),0) AS paid_amount
            FROM production_entries p
            LEFT JOIN order_stages os ON os.id=p.order_stage_id
            LEFT JOIN production_orders o ON o.id=os.order_id
            LEFT JOIN stages s ON s.id=p.stage_id
            LEFT JOIN production_types pt ON pt.id=p.production_type_id
           WHERE p.employee_id=$1
           ORDER BY p.work_date DESC,p.created_at DESC,p.id
        `,[employeeId]),
        client.query(`
          SELECT o.id AS order_id,o.code AS order_code,o.order_name,
                 COUNT(p.id)::int AS production_records,
                 COUNT(p.id) FILTER(WHERE p.status='APPROVED')::int AS approved_records,
                 COUNT(p.id) FILTER(WHERE p.status='PENDING')::int AS pending_records,
                 COALESCE(SUM(COALESCE(p.total_earning_amount,p.earning_amount)) FILTER(WHERE p.status='APPROVED'),0) AS approved_earned,
                 COALESCE(SUM(COALESCE(p.total_earning_amount,p.earning_amount)) FILTER(WHERE p.status='PENDING'),0) AS pending_earned,
                 COALESCE(SUM(
                   COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
                   + COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a
                   JOIN worker_payments awp ON awp.id=a.worker_payment_id
                   WHERE a.production_entry_id=p.id
                     AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements aes
                       JOIN employee_earnings_settlement_allocations aesa ON aesa.settlement_id=aes.id
                       WHERE aes.worker_payment_id=awp.id)),0)
                   + COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa
                      JOIN worker_payments wp ON wp.id=wpa.worker_payment_id
                      WHERE wpa.production_entry_id=p.id
                        AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                          JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                          WHERE es.worker_payment_id=wp.id)
                        AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations woa WHERE woa.worker_payment_id=wp.id)),0)
                 ) FILTER(WHERE p.status='APPROVED'),0)
                  + COALESCE((SELECT SUM(hm.amount_snapshot) FROM historical_production_settlement_marks hm
                    JOIN production_entries hp ON hp.id=hm.production_entry_id
                    LEFT JOIN order_stages hos ON hos.id=hp.order_stage_id
                   WHERE hm.employee_id=$1 AND hm.status='PAID_PREVIOUSLY' AND hos.order_id=o.id),0) AS paid_against_approved
            FROM production_entries p
            JOIN order_stages os ON os.id=p.order_stage_id
            JOIN production_orders o ON o.id=os.order_id
           WHERE p.employee_id=$1 AND p.status<>'CANCELLED'
           GROUP BY o.id,o.code,o.order_name
           ORDER BY o.order_name,o.code
        `,[employeeId]),
        client.query(`
          SELECT wp.id,wp.gross_amount,wp.amount AS cash_paid_amount,wp.advance_repayment_amount,
                 wp.method,wp.created_at,es.settlement_date,
                 o.code AS order_code,o.order_name,s.name AS stage_name,
                 CASE
                   WHEN EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=es.id)
                     THEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=es.id),0)
                   WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations a WHERE a.worker_payment_id=wp.id)
                     THEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a WHERE a.worker_payment_id=wp.id),0)
                   ELSE COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=a.id),0)) FROM worker_payment_allocations a WHERE a.worker_payment_id=wp.id),0)
                 END AS allocated_amount,
                 CASE
                   WHEN EXISTS(SELECT 1 FROM financial_reversal_lines fr WHERE fr.source_type='WORKER_PAYMENT' AND fr.source_id=wp.id) THEN 'REVERSED'
                   WHEN es.id IS NOT NULL AND COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=es.id),0)>=LEAST(wp.gross_amount,GREATEST(0,
               COALESCE((SELECT SUM(COALESCE(p.total_earning_amount,p.earning_amount))
                 FROM production_entries p
                 WHERE p.employee_id=wp.employee_id AND p.status='APPROVED' AND p.work_date<=wp.created_at::date),0)
               - COALESCE((SELECT SUM(
                   CASE
                   WHEN EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa WHERE sa.settlement_id=prior_es.id)
                       THEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=prior_es.id),0)
                     WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations po WHERE po.worker_payment_id=prior_wp.id)
                       THEN COALESCE((SELECT SUM(po.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=po.id),0)) FROM worker_payment_order_allocations po WHERE po.worker_payment_id=prior_wp.id),0)
                     ELSE COALESCE((SELECT SUM(wa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wa.id),0)) FROM worker_payment_allocations wa WHERE wa.worker_payment_id=prior_wp.id),0)
                   END)
                 FROM worker_payments prior_wp
                 LEFT JOIN employee_earnings_settlements prior_es ON prior_es.worker_payment_id=prior_wp.id
                 WHERE prior_wp.employee_id=wp.employee_id
                   AND (prior_wp.created_at<wp.created_at OR (prior_wp.created_at=wp.created_at AND prior_wp.id<wp.id))),0)
             ))-0.009 THEN 'SETTLED'
                   WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations a WHERE a.worker_payment_id=wp.id) THEN 'ALLOCATED'
                   WHEN EXISTS(SELECT 1 FROM worker_payment_allocations a WHERE a.worker_payment_id=wp.id) THEN 'ALLOCATED'
                   WHEN es.id IS NOT NULL THEN 'UNALLOCATED'
                   ELSE 'UNALLOCATED'
                 END AS allocation_status
            FROM worker_payments wp
            LEFT JOIN employee_earnings_settlements es ON es.worker_payment_id=wp.id
            LEFT JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
            LEFT JOIN production_orders o ON o.id=ae.order_id
            LEFT JOIN order_stages os ON os.id=ae.order_stage_id
            LEFT JOIN stages s ON s.id=os.stage_id
           WHERE wp.employee_id=$1
           ORDER BY wp.created_at DESC,wp.id
        `,[employeeId]),
        client.query(`
          SELECT pc.id,pc.code AS price_change_code,pc.created_at,pc.reason,pc.previous_rate,pc.new_rate,
                 pci.previous_earning,pci.revised_earning,pci.delta_amount,
                 pe.code AS production_code,pe.work_date,o.code AS order_code,o.order_name,s.name AS stage_name
            FROM order_price_change_items pci
            JOIN order_price_changes pc ON pc.id=pci.price_change_id
            JOIN production_entries pe ON pe.id=pci.production_entry_id
            JOIN production_orders o ON o.id=pc.order_id
            JOIN order_stages os ON os.id=pc.order_stage_id
            JOIN stages s ON s.id=os.stage_id
           WHERE pci.employee_id=$1
           ORDER BY pc.created_at DESC,pc.id DESC
        `,[employeeId]),
        client.query(`
          SELECT l.id,l.entry_type,l.credit_amount,l.debit_amount,l.notes,l.created_at,
                 pe.code AS production_code,wp.id AS worker_payment_id,
                 es.id AS settlement_id,ar.id AS advance_repayment_id
            FROM employee_earnings_ledger l
            LEFT JOIN production_entries pe ON pe.id=l.production_entry_id
            LEFT JOIN worker_payments wp ON wp.id=l.worker_payment_id
            LEFT JOIN employee_earnings_settlements es ON es.id=l.settlement_id
            LEFT JOIN advance_repayments ar ON ar.id=l.advance_repayment_id
           WHERE l.employee_id=$1
           ORDER BY l.created_at DESC,l.id DESC
        `,[employeeId]),
        client.query(`
          SELECT
            COALESCE(SUM(COALESCE(p.total_earning_amount,p.earning_amount)) FILTER(WHERE p.status='APPROVED'),0) AS approved_earnings,
            COALESCE(SUM(COALESCE(p.total_earning_amount,p.earning_amount)) FILTER(WHERE p.status='PENDING'),0) AS pending_earnings,
            COUNT(p.id) FILTER(WHERE p.status='APPROVED')::int AS approved_count,
            COUNT(p.id) FILTER(WHERE p.status='PENDING')::int AS pending_count,
            COALESCE((SELECT SUM(es.gross_amount-CASE WHEN es.worker_payment_id IS NOT NULL THEN COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=es.worker_payment_id),0) ELSE 0 END) FROM employee_earnings_settlements es WHERE es.employee_id=$1),0)
              + COALESCE((SELECT SUM(wp.gross_amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)) FROM worker_payments wp
                           WHERE wp.employee_id=$1 AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es WHERE es.worker_payment_id=wp.id)),0)
              + COALESCE((SELECT SUM(hm.amount_snapshot) FROM historical_production_settlement_marks hm
                JOIN production_entries hp ON hp.id=hm.production_entry_id
                WHERE hm.employee_id=$1 AND hm.status='PAID_PREVIOUSLY' AND hp.status='APPROVED'),0) AS paid_gross,
            COALESCE((SELECT SUM(CASE WHEN a.adjustment_type='BONUS' THEN a.amount ELSE -a.amount END)
                       FROM employee_earnings_adjustments a LEFT JOIN production_entries ap ON ap.id=a.production_entry_id
                      WHERE a.employee_id=$1 AND (a.production_entry_id IS NULL OR ap.status='APPROVED')),0) AS adjustments
          FROM production_entries p WHERE p.employee_id=$1
        `,[employeeId])
      ]);
      const advances=await getOutstandingAdvanceAmount(client,employeeId);
      const availableForSettlement=await getAvailableEarnings(client,employeeId);
      const ledger=await getBalance(client,employeeId);
      const reconciliation=await getSettlementReconciliation(client,employeeId,availableForSettlement);
      return {data:{
        reconciliation,
        employee:employee.rows[0],
        totals:{
          approvedEarnings:Number(totals.rows[0]?.approved_earnings??0),
          pendingEarnings:Number(totals.rows[0]?.pending_earnings??0),
          approvedCount:Number(totals.rows[0]?.approved_count??0),
          pendingCount:Number(totals.rows[0]?.pending_count??0),
          paidGross:Number(totals.rows[0]?.paid_gross??0),
          adjustments:Number(totals.rows[0]?.adjustments??0),
          outstandingAdvances:advances,
          availableForSettlement,
          ledgerBalance:ledger
        },
        orders:orders.rows.map((row:any)=>({...row,
          approved_earned:Number(row.approved_earned??0),
          pending_earned:Number(row.pending_earned??0),
          paid_against_approved:Number(row.paid_against_approved??0),
          remaining:Number(row.approved_earned??0)-Number(row.paid_against_approved??0)
        })),
        production:production.rows,
        payments:payments.rows,
        priceChanges:priceChanges.rows,
        ledgerEntries:ledgerEntries.rows
      }};
    }finally{client.release();}
  });

  app.get("/api/worker-payments/settlement-summary", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async (request) => {
    const parsed = z.object({ employeeId: z.string().uuid(), orderId: z.string().uuid().optional(), orderStageId: z.string().uuid().optional() }).safeParse(request.query);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "اختيار العامل غير صحيح", 422);
    const client = await pool.connect();
    try {
      const employee = await client.query(
        "SELECT id,code,full_name FROM employees WHERE id=$1 AND is_active=TRUE",
        [parsed.data.employeeId]
      );
      if (!employee.rowCount) throw new AppError("EMPLOYEE_NOT_FOUND", "العامل غير موجود أو غير نشط", 404);
      const [production, adjustments, settlements, legacyPayments, advances, ledger, orderAccount, availabilityBreakdown] = await Promise.all([
        client.query(`SELECT COALESCE(SUM(COALESCE(total_earning_amount,earning_amount)),0) AS amount
          FROM production_entries WHERE employee_id=$1 AND status='APPROVED'`, [parsed.data.employeeId]),
        client.query(`SELECT
          COALESCE(SUM(CASE WHEN a.adjustment_type='BONUS' THEN a.amount ELSE 0 END),0) AS bonuses,
          COALESCE(SUM(CASE WHEN a.adjustment_type='DEDUCTION' THEN a.amount ELSE 0 END),0) AS deductions
          FROM employee_earnings_adjustments a
          LEFT JOIN production_entries p ON p.id=a.production_entry_id
          LEFT JOIN order_stages os ON os.id=p.order_stage_id
          WHERE a.employee_id=$1 AND (a.production_entry_id IS NULL OR p.status='APPROVED')
            AND ($2::uuid IS NULL OR os.order_id=$2)
            AND ($3::uuid IS NULL OR p.order_stage_id=$3)`, [parsed.data.employeeId,parsed.data.orderId??null,parsed.data.orderStageId??null]),
        client.query(`SELECT COALESCE(SUM(gross_amount),0) AS amount
          FROM employee_earnings_settlements WHERE employee_id=$1`, [parsed.data.employeeId]),
        client.query(`SELECT COALESCE(SUM(wp.gross_amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)),0) AS amount
          FROM worker_payments wp LEFT JOIN employee_earnings_settlements s ON s.worker_payment_id=wp.id
          WHERE wp.employee_id=$1 AND s.id IS NULL`, [parsed.data.employeeId]),
        client.query(`SELECT COALESCE(SUM(GREATEST(a.amount-COALESCE(r.paid,0),0)),0) AS amount
          FROM advance_requests a
          LEFT JOIN (SELECT advance_id,SUM(amount) AS paid FROM advance_repayments GROUP BY advance_id) r ON r.advance_id=a.id
          WHERE a.employee_id=$1 AND a.status='PAID' AND a.repayment_status='OPEN'`, [parsed.data.employeeId]),
        client.query(`SELECT COALESCE(SUM(credit_amount),0) AS credits,
          COALESCE(SUM(debit_amount),0) AS debits
          FROM employee_earnings_ledger WHERE employee_id=$1`, [parsed.data.employeeId]),
        parsed.data.orderId ? client.query(orderAccountSql(),[parsed.data.employeeId,parsed.data.orderId,parsed.data.orderStageId??null]) : Promise.resolve({rows:[{earned:null,allocated_paid:null,legacy_order_paid:null}]}),
        client.query(`
          SELECT
            (SELECT COUNT(*)::int FROM production_entries p WHERE p.employee_id=$1 AND p.status='APPROVED') AS approved_count,
            COALESCE((SELECT SUM(COALESCE(p.total_earning_amount,p.earning_amount))
              FROM production_entries p WHERE p.employee_id=$1 AND p.status='APPROVED'),0) AS production_net,
            COALESCE((SELECT SUM(CASE WHEN a.adjustment_type='BONUS' THEN a.amount ELSE -a.amount END)
              FROM employee_earnings_adjustments a
              WHERE a.employee_id=$1 AND a.production_entry_id IS NULL),0) AS standalone_adjustments_net,
            COALESCE((SELECT SUM(l.credit_amount-l.debit_amount)
              FROM employee_earnings_ledger l
              WHERE l.employee_id=$1 AND l.entry_type='ADJUSTMENT' AND l.production_entry_id IS NULL
                AND l.advance_repayment_id IS NULL
                AND l.payroll_item_id IS NULL
                AND l.payroll_adjustment_line_id IS NULL
                AND l.payroll_payment_id IS NULL
                AND l.settlement_id IS NULL AND l.financial_reversal_id IS NULL
                AND NOT EXISTS(SELECT 1 FROM employee_earnings_adjustments a WHERE a.ledger_id=l.id)),0) + ${projectionAdjustmentBridgeSql("$1")} AS ledger_only_adjustments_net,
            COALESCE((SELECT json_agg(json_build_object(
              'id',l.id,'code',l.code,'createdAt',l.created_at,
              'credit',l.credit_amount,'debit',l.debit_amount,
              'net',l.credit_amount-l.debit_amount,'notes',l.notes
            ) ORDER BY l.created_at,l.id)
              FROM employee_earnings_ledger l
              WHERE l.employee_id=$1 AND l.entry_type='ADJUSTMENT' AND l.production_entry_id IS NULL
                AND l.advance_repayment_id IS NULL
                AND l.payroll_item_id IS NULL
                AND l.payroll_adjustment_line_id IS NULL
                AND l.payroll_payment_id IS NULL
                AND l.settlement_id IS NULL AND l.financial_reversal_id IS NULL
                AND NOT EXISTS(SELECT 1 FROM employee_earnings_adjustments a WHERE a.ledger_id=l.id)
            ),'[]'::json) AS ledger_only_adjustment_entries,
            COALESCE((SELECT SUM(s.gross_amount-CASE WHEN s.worker_payment_id IS NOT NULL THEN COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=s.worker_payment_id),0) ELSE 0 END) FROM employee_earnings_settlements s WHERE s.employee_id=$1),0) AS settled,
            COALESCE((SELECT SUM(wp.gross_amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='WORKER_PAYMENT' AND rl.source_id=wp.id),0)) FROM worker_payments wp
              LEFT JOIN employee_earnings_settlements s ON s.worker_payment_id=wp.id
              WHERE wp.employee_id=$1 AND s.id IS NULL),0) AS legacy_paid,
            COALESCE((SELECT SUM(m.amount_snapshot) FROM historical_production_settlement_marks m
              JOIN production_entries hp ON hp.id=m.production_entry_id
              WHERE m.employee_id=$1 AND m.status='PAID_PREVIOUSLY' AND hp.status='APPROVED'),0) AS historical_paid
        `,[parsed.data.employeeId])
      ]);
      const earned = Number(production.rows[0]?.amount ?? 0);
      const bonus = Number(adjustments.rows[0]?.bonuses ?? 0);
      const deductions = Number(adjustments.rows[0]?.deductions ?? 0);
      const settled = Number(settlements.rows[0]?.amount ?? 0);
      const legacyPaid = Number(legacyPayments.rows[0]?.amount ?? 0);
      const historicalPaid = Number(availabilityBreakdown.rows[0]?.historical_paid ?? 0);
      const available = parsed.data.orderId
        ? Number(orderAccount.rows[0]?.remaining??0)
        : await getAvailableEarnings(client, parsed.data.employeeId);
      const globalAvailable=parsed.data.orderId?await getAvailableEarnings(client,parsed.data.employeeId):available;
      const reconciliation=await getSettlementReconciliation(client,parsed.data.employeeId,globalAvailable);
      return { data: {
        reconciliation,
        employee: employee.rows[0],
        productionEarnings: earned,
        bonuses: bonus,
        deductions,
        previouslySettled: settled + legacyPaid + historicalPaid,
        outstandingAdvances: Number(advances.rows[0]?.amount ?? 0),
        availableForSettlement: available,
        availableBreakdown: {
          productionNet: Number(availabilityBreakdown.rows[0]?.production_net ?? 0),
          standaloneAdjustmentsNet: Number(availabilityBreakdown.rows[0]?.standalone_adjustments_net ?? 0),
          ledgerOnlyAdjustmentsNet: Number(availabilityBreakdown.rows[0]?.ledger_only_adjustments_net ?? 0),
          ledgerOnlyAdjustmentEntries: availabilityBreakdown.rows[0]?.ledger_only_adjustment_entries ?? [],
          previouslySettled: Number(availabilityBreakdown.rows[0]?.settled ?? 0) + Number(availabilityBreakdown.rows[0]?.legacy_paid ?? 0),
          historicalPaid: Number(availabilityBreakdown.rows[0]?.historical_paid ?? 0),
          calculationMode: Number(availabilityBreakdown.rows[0]?.approved_count ?? 0) > 0 ? "PRODUCTION" : "LEDGER_FALLBACK",
          approvedProductionCount: Number(availabilityBreakdown.rows[0]?.approved_count ?? 0),
          ledgerBalance: Number(ledger.rows[0]?.credits ?? 0) - Number(ledger.rows[0]?.debits ?? 0),
          outstandingAdvances: Number(advances.rows[0]?.amount ?? 0),
          calculatedAvailable: globalAvailable
        },
        orderAccount: parsed.data.orderId ? {
          orderId: parsed.data.orderId,
          orderStageId: parsed.data.orderStageId ?? null,
          earned: Number(orderAccount.rows[0]?.earned ?? 0),
          paid: Number(orderAccount.rows[0]?.allocated_paid ?? 0)+Number(orderAccount.rows[0]?.legacy_order_paid ?? 0),
          remaining: available
        } : null,
        ledgerCredits: Number(ledger.rows[0]?.credits ?? 0),
        ledgerDebits: Number(ledger.rows[0]?.debits ?? 0)
      }};
    } finally {
      client.release();
    }
  });

  app.get("/api/worker-payments/preview", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async (request) => {
    const parsed = z.object({
      employeeId: z.string().uuid(),
      cashCustodyEmployeeId: z.string().uuid()
    }).safeParse(request.query);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "اختيار العامل أو العهدة غير صحيح", 422);
    const client = await pool.connect();
    try {
      const availableEarnings = await getAvailableEarnings(client, parsed.data.employeeId);
      const custody = await client.query(
        `SELECT COALESCE(SUM(CASE WHEN direction='IN' THEN amount ELSE -amount END),0) AS balance
           FROM cash_custody_transactions
          WHERE employee_id=$1 AND transaction_date<=CURRENT_DATE`,
        [parsed.data.cashCustodyEmployeeId]
      );
      const cashCustodyBalance = Math.round(Number(custody.rows[0]?.balance ?? 0) * 100) / 100;
      return { data: {
        availableEarnings,
        cashCustodyBalance,
        maxGrossPayoutWithoutManualOffset: Math.min(availableEarnings, cashCustodyBalance)
      }};
    } finally {
      client.release();
    }
  });

  // Finance may settle an employee's available production earnings directly without a prior payment request.
    app.post("/api/worker-payments/direct", {
    preHandler: [authenticateRequest, requirePermission("worker_payments.pay")]
  }, async (request, reply) => {
    const parsed = z.object({
      employeeId: z.string().uuid(),
      cashCustodyEmployeeId: z.string().uuid().nullable().optional(),
      settlementSource: z.enum(["CURRENT_CUSTODY", "PREVIOUS_CUSTODY"]).default("CURRENT_CUSTODY"),
      settlementMode: z.enum(["SELECTED_PRODUCTION", "ALL_DUES"]).default("ALL_DUES"),
      productionEntryIds: z.array(z.string().uuid()).max(2000).optional(),
      orderId: z.string().uuid().nullable().optional(),
      orderStageId: z.string().uuid().nullable().optional(),
      idempotencyKey: z.string().uuid(),
      amount: z.number().positive().max(100000000),
      method: z.string().trim().min(1).max(50).default("CASH"),
      transferReference: z.string().trim().max(120).nullable().optional(),
      advanceRepaymentAmount: z.number().nonnegative().default(0),
      notes: z.string().trim().max(500).nullable().optional(),
      allowOverpayment: z.boolean().default(false),
      overpaymentMode: z.enum(["WITHIN", "CARRY_NEGATIVE", "ORDER_BORNE"]).default("WITHIN")
    }).superRefine((value, ctx) => {
      if (value.settlementSource === "CURRENT_CUSTODY" && !value.cashCustodyEmployeeId) {
        ctx.addIssue({ code: "custom", path: ["cashCustodyEmployeeId"], message: "اختار العهدة الحالية التي سيتم الخصم منها" });
      }
      if (value.orderStageId && !value.orderId) {
        ctx.addIssue({ code: "custom", path: ["orderId"], message: "اختيار مرحلة الطلبية يتطلب تحديد الطلبية" });
      }
      if (value.settlementMode === "SELECTED_PRODUCTION" && !value.productionEntryIds?.length) {
        ctx.addIssue({ code: "custom", path: ["productionEntryIds"], message: "اختيار سجلات إنتاج محددة يتطلب سجل إنتاج واحدًا على الأقل" });
      }
      if (value.productionEntryIds && new Set(value.productionEntryIds).size !== value.productionEntryIds.length) {
        ctx.addIssue({ code: "custom", path: ["productionEntryIds"], message: "لا يمكن تكرار سجل الإنتاج في التسوية نفسها" });
      }
      const requestedMode = value.allowOverpayment && value.overpaymentMode === "WITHIN" ? "CARRY_NEGATIVE" : value.overpaymentMode;
      if (requestedMode === "CARRY_NEGATIVE" && !(
        (value.settlementMode === "ALL_DUES" && !value.productionEntryIds?.length && !value.orderId)
        || (value.settlementSource === "PREVIOUS_CUSTODY" && Boolean(value.orderId))
      )) {
        ctx.addIssue({ code: "custom", path: ["overpaymentMode"], message: "ترحيل زيادة التسوية على حساب العامل متاح مع التصفية الإجمالية للعامل، أو مع تسوية العهدة السابقة المرتبطة بطلبية" });
      }
      if (requestedMode === "ORDER_BORNE" && (value.orderId || !["ALL_DUES", "SELECTED_PRODUCTION"].includes(value.settlementMode))) {
        ctx.addIssue({ code: "custom", path: ["overpaymentMode"], message: "تحميل فرق التسوية على الطلبيات متاح مع التصفية الإجمالية للعامل أو مع سجلات إنتاج مختارة، وليس مع طلبية محددة" });
      }
      if (["VODAFONE_CASH", "INSTAPAY", "BANK"].includes(value.method) && !value.transferReference?.trim()) {
        ctx.addIssue({ code: "custom", path: ["transferReference"], message: "رقم التحويل مطلوب لطريقة الدفع المختارة" });
      }
    }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "راجع بيانات صرف مستحقات العامل واختيار العهدة أو الطلبية", 422);

    const result = await withTransaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('worker-payment:' || $1))", [parsed.data.idempotencyKey]);
      await lockEmployee(client, parsed.data.employeeId);

      const fingerprint = JSON.stringify({
        employeeId: parsed.data.employeeId,
        settlementSource: parsed.data.settlementSource,
        settlementMode: parsed.data.settlementMode,
        productionEntryIds: [...(parsed.data.productionEntryIds ?? [])].sort(),
        cashCustodyEmployeeId: parsed.data.cashCustodyEmployeeId ?? null,
        orderId: parsed.data.orderId ?? null,
        orderStageId: parsed.data.orderStageId ?? null,
        amount: parsed.data.amount,
        method: parsed.data.method,
        transferReference: parsed.data.transferReference ?? null,
        advanceRepaymentAmount: parsed.data.advanceRepaymentAmount,
        notes: parsed.data.notes ?? null,
        allowOverpayment: parsed.data.allowOverpayment,
        overpaymentMode: parsed.data.overpaymentMode
      });
      const prior = await client.query(
        `SELECT wp.*,
                c.employee_id AS custody_employee_id
           FROM worker_payments wp
           LEFT JOIN cash_custody_transactions c
             ON c.source_type='WORKER_PAYMENT' AND c.source_id=wp.id
          WHERE wp.idempotency_key=$1
          LIMIT 1`,
        [parsed.data.idempotencyKey]
      );
      if (prior.rowCount) {
        const payment = prior.rows[0];
        const sameRequest = payment.employee_id === parsed.data.employeeId
          && (Number(payment.amount) <= 0.009 || payment.custody_employee_id === (parsed.data.settlementSource === "CURRENT_CUSTODY" ? parsed.data.cashCustodyEmployeeId : null))
          && payment.idempotency_fingerprint === fingerprint;
        if (!sameRequest) throw new AppError("IDEMPOTENCY_KEY_REUSED", "مفتاح العملية مستخدم مع بيانات صرف مختلفة", 409);
        return {
          payment,
          grossAmount: Number(payment.gross_amount),
          cashPaid: Number(payment.amount),
          advanceRepaymentAmount: Number(payment.advance_repayment_amount),
          repayments: [],
          replayed: true
        };
      }

      await assertAccountingPeriodOpen(client);
      if((parsed.data.productionEntryIds?.length??0)>0){
        const unresolvedHistory=await client.query(`
          SELECT wp.id,wp.gross_amount
            FROM worker_payments wp
            LEFT JOIN employee_earnings_settlements es ON es.worker_payment_id=wp.id
            LEFT JOIN accounting_expenses ae ON ae.idempotency_key=wp.idempotency_key AND ae.source_worker_payment_id IS NULL
           WHERE wp.employee_id=$1
             AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations owa WHERE owa.worker_payment_id=wp.id)
             -- A reversed payment paid nothing and is excluded from the allocation review list
             -- (GET /api/worker-payments/historical-unallocated), so it can never be cleared from
             -- there. Blocking on it would leave the worker permanently unable to settle selected
             -- records while the message points at a list that does not contain it.
             AND NOT EXISTS(SELECT 1 FROM financial_reversal_lines fr WHERE fr.source_type='WORKER_PAYMENT' AND fr.source_id=wp.id)
             AND (
               (es.id IS NOT NULL AND (
                 ABS(COALESCE((SELECT SUM(esa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=esa.id),0)) FROM employee_earnings_settlement_allocations esa WHERE esa.settlement_id=es.id),0)-LEAST(wp.gross_amount,GREATEST(0,
               COALESCE((SELECT SUM(COALESCE(p.total_earning_amount,p.earning_amount))
                 FROM production_entries p
                 WHERE p.employee_id=wp.employee_id AND p.status='APPROVED' AND p.work_date<=wp.created_at::date),0)
               - COALESCE((SELECT SUM(
                   CASE
                     WHEN EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa WHERE sa.settlement_id=prior_es.id)
                       THEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=prior_es.id),0)
                     WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations po WHERE po.worker_payment_id=prior_wp.id)
                       THEN COALESCE((SELECT SUM(po.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=po.id),0)) FROM worker_payment_order_allocations po WHERE po.worker_payment_id=prior_wp.id),0)
                     ELSE COALESCE((SELECT SUM(wa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wa.id),0)) FROM worker_payment_allocations wa WHERE wa.worker_payment_id=prior_wp.id),0)
                   END)
                 FROM worker_payments prior_wp
                 LEFT JOIN employee_earnings_settlements prior_es ON prior_es.worker_payment_id=prior_wp.id
                 WHERE prior_wp.employee_id=wp.employee_id
                   AND (prior_wp.created_at<wp.created_at OR (prior_wp.created_at=wp.created_at AND prior_wp.id<wp.id))),0)
             )))>0.009
                 OR EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations esa
                           LEFT JOIN production_entries p ON p.id=esa.production_entry_id
                           LEFT JOIN order_stages os ON os.id=p.order_stage_id
                           WHERE esa.settlement_id=es.id AND (p.id IS NULL OR p.employee_id<>wp.employee_id
                             OR (ae.order_id IS NOT NULL AND os.order_id IS DISTINCT FROM ae.order_id)
                             OR (ae.order_stage_id IS NOT NULL AND p.order_stage_id IS DISTINCT FROM ae.order_stage_id)))
               ))
               OR (es.id IS NULL AND (
                 NOT EXISTS(SELECT 1 FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id)
                 OR ABS(COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa WHERE wpa.worker_payment_id=wp.id),0)-LEAST(wp.gross_amount,GREATEST(0,
               COALESCE((SELECT SUM(COALESCE(p.total_earning_amount,p.earning_amount))
                 FROM production_entries p
                 WHERE p.employee_id=wp.employee_id AND p.status='APPROVED' AND p.work_date<=wp.created_at::date),0)
               - COALESCE((SELECT SUM(
                   CASE
                     WHEN EXISTS(SELECT 1 FROM employee_earnings_settlement_allocations sa WHERE sa.settlement_id=prior_es.id)
                       THEN COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=prior_es.id),0)
                     WHEN EXISTS(SELECT 1 FROM worker_payment_order_allocations po WHERE po.worker_payment_id=prior_wp.id)
                       THEN COALESCE((SELECT SUM(po.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=po.id),0)) FROM worker_payment_order_allocations po WHERE po.worker_payment_id=prior_wp.id),0)
                     ELSE COALESCE((SELECT SUM(wa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wa.id),0)) FROM worker_payment_allocations wa WHERE wa.worker_payment_id=prior_wp.id),0)
                   END)
                 FROM worker_payments prior_wp
                 LEFT JOIN employee_earnings_settlements prior_es ON prior_es.worker_payment_id=prior_wp.id
                 WHERE prior_wp.employee_id=wp.employee_id
                   AND (prior_wp.created_at<wp.created_at OR (prior_wp.created_at=wp.created_at AND prior_wp.id<wp.id))),0)
             )))>0.009
                 OR EXISTS(SELECT 1 FROM worker_payment_allocations wpa
                           LEFT JOIN production_entries p ON p.id=wpa.production_entry_id
                           LEFT JOIN order_stages os ON os.id=p.order_stage_id
                           WHERE wpa.worker_payment_id=wp.id AND (p.id IS NULL OR p.employee_id<>wp.employee_id
                             OR os.order_id IS DISTINCT FROM ae.order_id
                             OR (ae.order_stage_id IS NOT NULL AND p.order_stage_id IS DISTINCT FROM ae.order_stage_id)))
               ))
             )
           ORDER BY wp.created_at,wp.id LIMIT 1
        `,[parsed.data.employeeId]);
        if(unresolvedHistory.rowCount)throw new AppError("HISTORICAL_PAYMENTS_NEED_ALLOCATION","لدى العامل دفعة تاريخية تحتاج توزيعًا. وزّع الدفعة من قسم «مراجعة وتوزيع الدفعات القديمة غير الموزعة» أولًا حتى لا يتم صرف سجل إنتاج سبق دفعه.",409);
      }
      const available = await getAvailableEarnings(client, parsed.data.employeeId);
      const overpaymentMode = parsed.data.allowOverpayment && parsed.data.overpaymentMode === "WITHIN"
        ? "CARRY_NEGATIVE"
        : parsed.data.overpaymentMode;
      let orderAvailable: number | null = null;
      let orderProductionCount = 0;
      let selectedProductionDue: number | null = null;
      if(parsed.data.orderId){
        const orderDue=await client.query(orderAccountSql(),[parsed.data.employeeId,parsed.data.orderId,parsed.data.orderStageId??null]);
        orderProductionCount=Number(orderDue.rows[0]?.production_count??0);
        orderAvailable=Number(orderDue.rows[0]?.remaining??0);
        if(orderProductionCount===0)throw new AppError("ORDER_HAS_NO_WORKER_PRODUCTION","لا يمكن تحميل تسوية العامل على طلبية أو مرحلة لا تحتوي سجلات إنتاج معتمدة تخص هذا العامل؛ نفّذ التسوية العامة بدلًا من ذلك.",409);
      }
      if (parsed.data.orderId) {
        const order = await client.query("SELECT id,code,order_name,status FROM production_orders WHERE id=$1 FOR UPDATE", [parsed.data.orderId]);
        if (!order.rowCount) throw new AppError("ORDER_NOT_FOUND", "الطلبية غير موجودة", 404);
        if (order.rows[0].status === "CANCELLED") throw new AppError("ORDER_CANCELLED", "لا يمكن تحميل تسوية على طلبية ملغاة", 409);
        if (order.rows[0].status === "COMPLETED") throw new AppError("ORDER_NOT_EXPENSABLE", "لا يمكن تحميل تكلفة جديدة على طلبية مكتملة؛ أعد فتحها أولًا", 409);
        if (parsed.data.orderStageId) {
          const stage = await client.query("SELECT id,order_id,status FROM order_stages WHERE id=$1 FOR SHARE", [parsed.data.orderStageId]);
          if (!stage.rowCount) throw new AppError("ORDER_STAGE_NOT_FOUND", "مرحلة الطلبية غير موجودة", 404);
          if (stage.rows[0].order_id !== parsed.data.orderId) throw new AppError("ORDER_STAGE_ORDER_MISMATCH", "المرحلة لا تتبع الطلبية المختارة", 422);
          if (stage.rows[0].status === "CANCELLED") throw new AppError("ORDER_STAGE_CANCELLED", "لا يمكن تحميل تكلفة على مرحلة ملغاة", 409);
        }
      }

      if(parsed.data.productionEntryIds !== undefined && (parsed.data.settlementSource==="CURRENT_CUSTODY" || parsed.data.settlementMode==="SELECTED_PRODUCTION")){
        const selected=await client.query(`
          SELECT p.id,os.order_id,p.order_stage_id,GREATEST(COALESCE(p.total_earning_amount,p.earning_amount,0)
            -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
            -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a
              JOIN worker_payments wp ON wp.id=a.worker_payment_id
              WHERE a.production_entry_id=p.id
                AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                  JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                  WHERE es.worker_payment_id=wp.id)),0)
            -COALESCE((SELECT SUM(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0)) FROM worker_payment_allocations wpa
              JOIN worker_payments wp ON wp.id=wpa.worker_payment_id
              WHERE wpa.production_entry_id=p.id
                AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                  JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                  WHERE es.worker_payment_id=wp.id)
                AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations woa WHERE woa.worker_payment_id=wp.id)),0)
             - COALESCE((SELECT SUM(hm.amount_snapshot) FROM historical_production_settlement_marks hm
               WHERE hm.production_entry_id=p.id AND hm.status='PAID_PREVIOUSLY'),0),0) AS remaining
          FROM production_entries p LEFT JOIN order_stages os ON os.id=p.order_stage_id
          WHERE p.employee_id=$1 AND p.status='APPROVED' AND p.id=ANY($2::uuid[])
          ORDER BY p.work_date,p.created_at,p.id
          FOR UPDATE OF p
        `,[parsed.data.employeeId,parsed.data.productionEntryIds]);
        if(selected.rowCount!==new Set(parsed.data.productionEntryIds).size)throw new AppError("PRODUCTION_SELECTION_INVALID","بعض سجلات الإنتاج المختارة لا تخص العامل أو لم تعد معتمدة",409);
        if(parsed.data.orderId && selected.rows.some(row=>row.order_id!==parsed.data.orderId || (parsed.data.orderStageId && row.order_stage_id!==parsed.data.orderStageId)))throw new AppError("PRODUCTION_ORDER_MISMATCH","كل سجلات الإنتاج المختارة يجب أن تخص الطلبية والمرحلة المحددتين",409);
        if(parsed.data.settlementMode==="SELECTED_PRODUCTION"){
          const selectedDue=Math.round(selected.rows.reduce((sum,row)=>sum+Number(row.remaining??0),0)*100)/100;
          if(selectedDue<=0.009)throw new AppError("PRODUCTION_ALREADY_SETTLED","سجلات الإنتاج المختارة تمت تسويتها بالفعل",409);
          selectedProductionDue=selectedDue;
          // The records cover their own due. An order-borne settlement may pay more than that, with the excess
          // charged to the orders those records belong to, so only the other modes must match the due exactly.
          const selectedOverpayment = overpaymentMode==="ORDER_BORNE" && parsed.data.amount>selectedDue+0.009;
          if(Math.abs(parsed.data.amount-selectedDue)>0.009 && !selectedOverpayment)throw new AppError("PRODUCTION_SETTLEMENT_AMOUNT_MISMATCH",`إجمالي السجلات المحددة ${selectedDue.toFixed(2)} ج.م؛ حدّث الاختيار قبل اعتماد التسوية.`,409);
        }
      }

      // Amount the worker account actually covers; anything above it is either carried on the
      // worker (CARRY_NEGATIVE) or charged to the orders that carry the settlement (ORDER_BORNE).
      // Selected records settle their own due; the worker-wide available balance is not the ceiling there.
      const coveredAmount = Math.round(Math.max(0, parsed.data.orderId
        ? (orderAvailable ?? 0)
        : (selectedProductionDue ?? available)) * 100) / 100;
      const orderBorneExcess = overpaymentMode === "ORDER_BORNE" && parsed.data.amount > coveredAmount + 0.009
        ? Math.round((parsed.data.amount - coveredAmount) * 100) / 100
        : 0;
      if (overpaymentMode === "ORDER_BORNE" && orderBorneExcess > 0.009 && coveredAmount <= 0.009) {
        throw new AppError("NO_AVAILABLE_BALANCE", "لا يوجد متاح للتسوية؛ سجّل التسوية في حدود المتاح أو راجع حساب العامل قبل تحميل فرق على الطلبيات.", 409);
      }
      if (overpaymentMode === "WITHIN" && parsed.data.amount > coveredAmount + 0.009) {
        throw new AppError(
          parsed.data.orderId ? "ORDER_BALANCE_EXCEEDED" : "INSUFFICIENT_BALANCE",
          parsed.data.orderId
            ? `المتبقي على الطلبية المختارة ${coveredAmount.toFixed(2)} ج.م فقط؛ راجع حساب الطلبية قبل الصرف.`
            : `المستحقات المتاحة ${coveredAmount.toFixed(2)} ج.م فقط`,
          409
        );
      }

      const settlement = await executeWorkerPayment(client, {
        userId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId,
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"] ?? null,
        custodyEmployeeId: parsed.data.cashCustodyEmployeeId ?? parsed.data.employeeId,
        employeeId: parsed.data.employeeId,
        requestId: null,
        requestCode: parsed.data.settlementSource === "PREVIOUS_CUSTODY" ? "تسوية من عهدة سابقة" : "صرف مباشر بدون طلب قبض",
        grossAmount: parsed.data.amount,
        method: parsed.data.method,
        transferReference: parsed.data.transferReference ?? null,
        manualRepaymentAmount: parsed.data.advanceRepaymentAmount,
        settlementSource: parsed.data.settlementSource,
        idempotencyKey: parsed.data.idempotencyKey,
        idempotencyFingerprint: fingerprint,
        skipCashCustodyOut: parsed.data.settlementSource === "PREVIOUS_CUSTODY",
        allowOverpayment: parsed.data.allowOverpayment,
        // Only CARRY_NEGATIVE parks the excess on the worker. An order-borne excess is carried by the orders, so it must not
        // be described (or reported) as a worker carry-forward.
        carryForwardOverpayment: overpaymentMode === "CARRY_NEGATIVE" && !parsed.data.orderId && parsed.data.settlementMode === "ALL_DUES",
        skipProductionAllocations: Boolean(parsed.data.orderId),
        availableBalanceOverride: parsed.data.orderId ? (orderProductionCount > 0 ? orderAvailable : available) : null,
        productionEntryIds: parsed.data.orderId ? null : parsed.data.productionEntryIds ?? null
      });
      if (parsed.data.orderId) {
        let amountToAllocate=Math.round(parsed.data.amount*100)/100;
        const productionRows=await client.query(`
          SELECT p.id,GREATEST(COALESCE(p.total_earning_amount,p.earning_amount,0)
            -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=a.id),0)) FROM employee_earnings_settlement_allocations a WHERE a.production_entry_id=p.id),0)
            -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=a.id),0)) FROM worker_payment_order_allocations a
              JOIN worker_payments wp ON wp.id=a.worker_payment_id
              WHERE a.production_entry_id=p.id
                AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                  JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                  WHERE es.worker_payment_id=wp.id)),0)
            -COALESCE((SELECT SUM(a.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=a.id),0)) FROM worker_payment_allocations a
              JOIN worker_payments wp ON wp.id=a.worker_payment_id
              WHERE a.production_entry_id=p.id
                AND NOT EXISTS(SELECT 1 FROM employee_earnings_settlements es
                  JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                  WHERE es.worker_payment_id=wp.id)
                AND NOT EXISTS(SELECT 1 FROM worker_payment_order_allocations oa WHERE oa.worker_payment_id=wp.id)),0)
            -COALESCE((SELECT SUM(hm.amount_snapshot) FROM historical_production_settlement_marks hm
              WHERE hm.production_entry_id=p.id AND hm.status='PAID_PREVIOUSLY'),0),0) AS remaining
            FROM production_entries p LEFT JOIN order_stages os ON os.id=p.order_stage_id
           WHERE p.employee_id=$1 AND p.status='APPROVED' AND os.order_id=$2
             AND ($3::uuid IS NULL OR p.order_stage_id=$3)
             AND ($4::uuid[] IS NULL OR p.id=ANY($4::uuid[]))
           ORDER BY p.work_date,p.created_at,p.id
           FOR UPDATE OF p
        `,[parsed.data.employeeId,parsed.data.orderId,parsed.data.orderStageId??null,parsed.data.settlementMode==="SELECTED_PRODUCTION"?parsed.data.productionEntryIds??null:null]);
        for(const row of productionRows.rows){
          const rowRemaining=Number(row.remaining);
          // Unallocated historical payments are counted against the order-level balance,
          // but are intentionally not attributed to an individual production row.
          // Keep this new payment's allocation tied only to the actual new payment.
          if(amountToAllocate<=0.009)break;
          const amount=Math.round(Math.min(amountToAllocate,rowRemaining)*100)/100;
          if(amount<=0)continue;
          await client.query(
            `INSERT INTO worker_payment_order_allocations(worker_payment_id,production_entry_id,amount)
             SELECT $1,$2,$3
              WHERE NOT EXISTS(
                SELECT 1 FROM worker_payment_order_allocations
                 WHERE worker_payment_id=$1 AND production_entry_id=$2
              )`,
            [settlement.payment.id,row.id,amount]
          );
          amountToAllocate=Math.round((amountToAllocate-amount)*100)/100;
        }
        // Final invariant: allocations from different payment records must never
        // push a production entry above its approved earning. Prefer the canonical
        // settlement allocation for a payment; otherwise prefer order allocations;
        // use legacy direct allocations only when neither canonical source exists.
        // This check runs inside the same transaction, so any conflict rolls back
        // the payment, settlement, custody and expense writes together.
        const overallocatedProduction = await client.query(`
          SELECT p.code,
                 COALESCE(p.total_earning_amount,p.earning_amount,0) AS earned,
                 COALESCE((
                   SELECT SUM(c.amount) FROM (
                     SELECT esa.production_entry_id,GREATEST(esa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=esa.id),0),0) AS amount
                       FROM employee_earnings_settlement_allocations esa
                       JOIN employee_earnings_settlements es ON es.id=esa.settlement_id
                      WHERE esa.production_entry_id=p.id
                     UNION ALL
                     SELECT owa.production_entry_id,GREATEST(owa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=owa.id),0),0) AS amount
                       FROM worker_payment_order_allocations owa
                      WHERE owa.production_entry_id=p.id
                        AND NOT EXISTS (
                          SELECT 1 FROM employee_earnings_settlements es
                          JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                          WHERE es.worker_payment_id=owa.worker_payment_id
                        )
                     UNION ALL
                     SELECT wpa.production_entry_id,GREATEST(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0),0) AS amount
                       FROM worker_payment_allocations wpa
                      WHERE wpa.production_entry_id=p.id
                        AND NOT EXISTS (
                          SELECT 1 FROM employee_earnings_settlements es
                          JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                          WHERE es.worker_payment_id=wpa.worker_payment_id
                        )
                        AND NOT EXISTS (
                          SELECT 1 FROM worker_payment_order_allocations owa
                          WHERE owa.worker_payment_id=wpa.worker_payment_id
                        )
                     UNION ALL
                     SELECT hm.production_entry_id,hm.amount_snapshot
                       FROM historical_production_settlement_marks hm
                      WHERE hm.production_entry_id=p.id AND hm.status='PAID_PREVIOUSLY'
                   ) c
                 ),0) AS paid
            FROM production_entries p
           WHERE p.id=ANY($1::uuid[])
             AND COALESCE((
               SELECT SUM(c.amount) FROM (
                 SELECT esa.production_entry_id,GREATEST(esa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='EMPLOYEE_EARNINGS_SETTLEMENT' AND r.source_allocation_id=esa.id),0),0) AS amount
                   FROM employee_earnings_settlement_allocations esa
                   JOIN employee_earnings_settlements es ON es.id=esa.settlement_id
                  WHERE esa.production_entry_id=p.id
                 UNION ALL
                 SELECT owa.production_entry_id,GREATEST(owa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_ORDER' AND r.source_allocation_id=owa.id),0),0) AS amount
                   FROM worker_payment_order_allocations owa
                  WHERE owa.production_entry_id=p.id
                    AND NOT EXISTS (
                      SELECT 1 FROM employee_earnings_settlements es
                      JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                      WHERE es.worker_payment_id=owa.worker_payment_id
                    )
                 UNION ALL
                 SELECT wpa.production_entry_id,GREATEST(wpa.amount-COALESCE((SELECT SUM(r.amount) FROM worker_payment_allocation_reversals r WHERE r.allocation_source='WORKER_PAYMENT_LEGACY' AND r.source_allocation_id=wpa.id),0),0) AS amount
                   FROM worker_payment_allocations wpa
                  WHERE wpa.production_entry_id=p.id
                    AND NOT EXISTS (
                      SELECT 1 FROM employee_earnings_settlements es
                      JOIN employee_earnings_settlement_allocations esa ON esa.settlement_id=es.id
                      WHERE es.worker_payment_id=wpa.worker_payment_id
                    )
                    AND NOT EXISTS (
                      SELECT 1 FROM worker_payment_order_allocations owa
                      WHERE owa.worker_payment_id=wpa.worker_payment_id
                    )
                 UNION ALL
                 SELECT hm.production_entry_id,hm.amount_snapshot
                   FROM historical_production_settlement_marks hm
                  WHERE hm.production_entry_id=p.id AND hm.status='PAID_PREVIOUSLY'
               ) c
             ),0) > COALESCE(p.total_earning_amount,p.earning_amount,0)+0.009
           LIMIT 1
        `,[productionRows.rows.map((row:any)=>row.id)]);
        if(overallocatedProduction.rowCount){
          const conflict=overallocatedProduction.rows[0];
          throw new AppError("PRODUCTION_ALREADY_SETTLED",
            `تم إيقاف التسوية: سجل الإنتاج ${conflict.code} وصل إلى ${Number(conflict.paid).toFixed(2)} ج.م من أصل ${Number(conflict.earned).toFixed(2)} ج.م بعد جمع كل الدفعات؛ راجع توزيع الدفعات القديمة.`,409);
        }
        if(amountToAllocate>0.009 && Number(productionRows.rowCount??0)>0 && !parsed.data.allowOverpayment)throw new AppError("ORDER_ALLOCATION_INCOMPLETE","تعذر توزيع كامل مبلغ الصرف على سجلات الإنتاج المتاحة للطلبية؛ لم يتم اعتماد العملية.",409);
      }
      const expenseAllocations = parsed.data.orderId
        ? await client.query(
            `SELECT os.order_id,p.order_stage_id,o.code AS order_code,o.order_name,
                    os.sequence_no,st.name AS stage_name,SUM(a.amount)::numeric AS amount
               FROM worker_payment_order_allocations a
               JOIN production_entries p ON p.id=a.production_entry_id
               LEFT JOIN order_stages os ON os.id=p.order_stage_id
               LEFT JOIN production_orders o ON o.id=os.order_id
               LEFT JOIN stages st ON st.id=os.stage_id
              WHERE a.worker_payment_id=$1
              GROUP BY os.order_id,p.order_stage_id,o.code,o.order_name,os.sequence_no,st.name
              ORDER BY os.order_id NULLS LAST,p.order_stage_id NULLS LAST`,
            [settlement.payment.id]
          )
        : await client.query(
            `SELECT os.order_id,p.order_stage_id,o.code AS order_code,o.order_name,
                    os.sequence_no,st.name AS stage_name,SUM(a.amount)::numeric AS amount
               FROM employee_earnings_settlement_allocations a
               JOIN production_entries p ON p.id=a.production_entry_id
               LEFT JOIN order_stages os ON os.id=p.order_stage_id
               LEFT JOIN production_orders o ON o.id=os.order_id
               LEFT JOIN stages st ON st.id=os.stage_id
              WHERE a.settlement_id=(
                SELECT id FROM employee_earnings_settlements WHERE worker_payment_id=$1
              )
              GROUP BY os.order_id,p.order_stage_id,o.code,o.order_name,os.sequence_no,st.name
              ORDER BY os.order_id NULLS LAST,p.order_stage_id NULLS LAST`,
            [settlement.payment.id]
          );
      const expenseBuckets: Array<{
        order_id:string|null;order_stage_id:string|null;order_code:string|null;order_name:string|null;
        sequence_no:number|null;stage_name:string|null;amount:number;scope:string
      }> = [];
      let generalExpenseAmount=0;
      let allocatedExpenseAmount=0;
      const orderExpenseIds=new Map<string,{expenseId:string;amount:number}>();
      const orderBorneParts:Array<{orderId:string;orderCode:string|null;orderName:string|null;amount:number;stages:Array<{orderStageId:string|null;stageName:string|null;amount:number}>}> = [];
      for(const row of expenseAllocations.rows){
        const amount=Math.round(Number(row.amount)*100)/100;
        if(amount<=0.009)continue;
        allocatedExpenseAmount=Math.round((allocatedExpenseAmount+amount)*100)/100;
        if(row.order_id){
          expenseBuckets.push({
            order_id:row.order_id,order_stage_id:row.order_stage_id,order_code:row.order_code,
            order_name:row.order_name,sequence_no:row.sequence_no,stage_name:row.stage_name,
            amount,scope:`ORDER:${row.order_id}:STAGE:${row.order_stage_id??"NONE"}`
          });
        }else{
          generalExpenseAmount=Math.round((generalExpenseAmount+amount)*100)/100;
        }
      }
      if(allocatedExpenseAmount>settlement.grossAmount+0.009){
        throw new AppError("WORKER_EXPENSE_ALLOCATION_EXCEEDED","توزيع تكلفة العامل تجاوز إجمالي التسوية؛ تم إلغاء العملية بالكامل.",409);
      }
      if(orderBorneExcess>0.009){
        const orderWeights=new Map<string,{amount:number;code:string|null;name:string|null;bucketIndexes:number[]}>();
        expenseBuckets.forEach((bucket,index)=>{
          if(!bucket.order_id)return;
          const current=orderWeights.get(bucket.order_id);
          if(current){
            current.amount=Math.round((current.amount+bucket.amount)*100)/100;
            current.bucketIndexes.push(index);
          }else{
            orderWeights.set(bucket.order_id,{amount:bucket.amount,code:bucket.order_code,name:bucket.order_name,bucketIndexes:[index]});
          }
        });
        if(!orderWeights.size){
          throw new AppError("ORDER_BORNE_WITHOUT_ORDERS","التسوية مش مربوطة بأي طلبية، فمفيش جهة تتحمّل فرق الزيادة. اربط التسوية بطلبية أو راجع سجلات الإنتاج.",409);
        }
        const shares=distributeProportionally(orderBorneExcess,[...orderWeights.entries()].map(([orderId,info])=>({key:orderId,value:info.amount})));
        for(const share of shares){
          if(share.amount<=0.009)continue;
          const info=orderWeights.get(share.key)!;
          // Spread the order's share over the stages the worker actually worked in, in proportion to what each
          // stage earned in this settlement, so the printed report and the expense ledger carry the same split.
          const stageShares=distributeProportionally(share.amount,info.bucketIndexes.map(index=>({key:String(index),value:expenseBuckets[index]!.amount})));
          const stageAmounts:Array<{orderStageId:string|null;stageName:string|null;amount:number}>=[];
          for(const stageShare of stageShares){
            const bucket=expenseBuckets[Number(stageShare.key)]!;
            bucket.amount=Math.round((bucket.amount+stageShare.amount)*100)/100;
            stageAmounts.push({orderStageId:bucket.order_stage_id,stageName:bucket.stage_name,amount:stageShare.amount});
          }
          const covered=Math.round(stageShares.reduce((sum,part)=>sum+part.amount,0)*100)/100;
          if(covered<share.amount-0.009){
            // No stage bucket could take a weight (all zero): keep the rest on the order's first bucket.
            const bucket=expenseBuckets[info.bucketIndexes[0]!]!;
            const rest=Math.round((share.amount-covered)*100)/100;
            bucket.amount=Math.round((bucket.amount+rest)*100)/100;
            stageAmounts.push({orderStageId:bucket.order_stage_id,stageName:bucket.stage_name,amount:rest});
          }
          allocatedExpenseAmount=Math.round((allocatedExpenseAmount+share.amount)*100)/100;
          orderBorneParts.push({orderId:share.key,orderCode:info.code,orderName:info.name,amount:share.amount,stages:stageAmounts});
        }
      }
      generalExpenseAmount=Math.round((generalExpenseAmount+Math.max(0,settlement.grossAmount-allocatedExpenseAmount))*100)/100;
      if(generalExpenseAmount>0.009){
        expenseBuckets.push({
          order_id:null,order_stage_id:null,order_code:null,order_name:null,
          sequence_no:null,stage_name:null,amount:generalExpenseAmount,scope:"GENERAL"
        });
      }
      if(!expenseBuckets.length){
        expenseBuckets.push({
          order_id:null,order_stage_id:null,order_code:null,order_name:null,
          sequence_no:null,stage_name:null,amount:settlement.grossAmount,scope:"GENERAL"
        });
      }
      const custodyMovement = parsed.data.settlementSource === "CURRENT_CUSTODY" && settlement.cashPaid > 0.009
        ? await client.query(
            "SELECT id FROM cash_custody_transactions WHERE source_type='WORKER_PAYMENT' AND source_id=$1 AND direction='OUT'",
            [settlement.payment.id]
          )
        : { rows: [] as Array<{id:string}> };
      if (parsed.data.settlementSource === "CURRENT_CUSTODY" && settlement.cashPaid > 0.009 && custodyMovement.rows.length !== 1) {
        throw new AppError("WORKER_PAYMENT_CUSTODY_LINK_MISSING","تعذر ربط حركة العهدة بالمصروف؛ تم إلغاء التسوية بالكامل.",409);
      }
      let settlementDifferenceExpenseId:string|null=null;
      let settlementDifferenceAmount=0;
      for(let index=0;index<expenseBuckets.length;index++){
        const bucket=expenseBuckets[index]!;
        const bucketHash=createHash("sha256").update(`${parsed.data.idempotencyKey}:${bucket.scope}`).digest("hex");
        const expenseIdempotencyKey=index===0
          ? parsed.data.idempotencyKey
          : `${bucketHash.slice(0,8)}-${bucketHash.slice(8,12)}-4${bucketHash.slice(13,16)}-a${bucketHash.slice(17,20)}-${bucketHash.slice(20,32)}`;
        const expenseDescription=bucket.order_id
          ? `تسوية مستحقات العامل ${String(settlement.payment.code)} — الطلبية ${String(bucket.order_code??bucket.order_id)}${bucket.order_name?` — ${String(bucket.order_name)}`:""}${bucket.stage_name?` — المرحلة ${String(bucket.stage_name)}`:""}`
          : `تسوية مستحقات العامل ${String(settlement.payment.code)} — مستحقات عامة غير مرتبطة بإنتاج محدد`;
        const insertedExpense=await client.query(
          `INSERT INTO accounting_expenses(
             order_id,order_stage_id,category,description,amount,expense_date,payment_method,created_by,
             expense_type,paid_from_employee_id,idempotency_key,idempotency_payload_hash,
             cash_custody_transaction_id,allocation_type,source_worker_payment_id
           )
           VALUES($1,$2,'WORKER_PAYMENT',$3,$4,CURRENT_DATE,$5,$6,'DIRECT',$7,$8,$9,$10,$11,$12)
           RETURNING id`,
          [
            bucket.order_id,
            bucket.order_stage_id,
            expenseDescription,
            bucket.amount,
            parsed.data.method,
            request.user!.userId,
            index===0 && parsed.data.settlementSource==="CURRENT_CUSTODY" && settlement.cashPaid>0.009 ? parsed.data.cashCustodyEmployeeId : null,
            expenseIdempotencyKey,
            createHash("sha256").update(`${fingerprint}:${bucket.scope}:${bucket.amount.toFixed(2)}`).digest("hex"),
            index===0 ? custodyMovement.rows[0]?.id ?? null : null,
            bucket.order_id ? "DIRECT" : "GENERAL",
            settlement.payment.id
          ]
        );
        if(bucket.order_id){
          const expenseId=String(insertedExpense.rows[0]?.id??"");
          const previous=orderExpenseIds.get(bucket.order_id);
          if(expenseId&&(!previous||bucket.amount>previous.amount))orderExpenseIds.set(bucket.order_id,{expenseId,amount:bucket.amount});
        }
        if(bucket.scope==="GENERAL" && parsed.data.allowOverpayment && parsed.data.orderId && parsed.data.settlementSource==="PREVIOUS_CUSTODY"){
          if(settlementDifferenceExpenseId)throw new AppError("WORKER_PAYMENT_DIFFERENCE_EXPENSE_AMBIGUOUS","توجد أكثر من حركة مصروف عام لفرق التسوية؛ أوقفنا التسجيل للمراجعة.",409);
          settlementDifferenceExpenseId=insertedExpense.rows[0]?.id??null;
          settlementDifferenceAmount=bucket.amount;
        }
      }
      let settlementDifferenceId:string|null=null;
      if(settlementDifferenceAmount>0.009){
        if(!settlementDifferenceExpenseId||!parsed.data.orderId||!parsed.data.allowOverpayment||parsed.data.settlementSource!=="PREVIOUS_CUSTODY"){
          throw new AppError("WORKER_PAYMENT_DIFFERENCE_SOURCE_MISSING","تعذر ربط فرق التسوية بمصروفه وطلبيته الأصلية؛ تم إلغاء العملية بالكامل.",409);
        }
        const difference=await client.query(
          `INSERT INTO worker_payment_settlement_differences(
             worker_payment_id,employee_id,source_order_id,source_order_stage_id,source_expense_id,
             original_amount,payment_date,eligible_at,created_by
           ) VALUES($1,$2,$3,$4,$5,$6,$7::date,$7::date+30,$8)
           ON CONFLICT(worker_payment_id) DO NOTHING
           RETURNING id`,
          [settlement.payment.id,parsed.data.employeeId,parsed.data.orderId,parsed.data.orderStageId??null,
           settlementDifferenceExpenseId,settlementDifferenceAmount,new Date(settlement.payment.created_at).toISOString().slice(0,10),request.user!.userId]
        );
        if(difference.rowCount!==1)throw new AppError("WORKER_PAYMENT_DIFFERENCE_ALREADY_EXISTS","يوجد فرق تسوية مسجل مسبقًا لهذه الدفعة؛ راجع سجل الفروق قبل المتابعة.",409);
        settlementDifferenceId=difference.rows[0].id;
      }
      if(orderBorneParts.length&&orderBorneExcess>0.009){
        const largest=[...orderExpenseIds.entries()].sort((left,right)=>right[1].amount-left[1].amount)[0];
        if(!largest)throw new AppError("ORDER_BORNE_EXPENSE_MISSING","تعذر ربط فرق التسوية بمصروف الطلبية؛ تم إلغاء العملية بالكامل.",409);
        const [sourceOrderId,sourceExpense]=largest;
        const orderBorneDifference=await client.query(
          `INSERT INTO worker_payment_settlement_differences(
             worker_payment_id,employee_id,source_order_id,source_order_stage_id,source_expense_id,
             original_amount,payment_date,eligible_at,created_by,status
           ) VALUES($1,$2,$3,NULL,$4,$5,$6::date,$6::date+30,$7,'ALLOCATED')
           ON CONFLICT(worker_payment_id) DO NOTHING
           RETURNING id`,
          [settlement.payment.id,parsed.data.employeeId,sourceOrderId,sourceExpense.expenseId,
           orderBorneExcess,new Date(settlement.payment.created_at).toISOString().slice(0,10),request.user!.userId]
        );
        if(orderBorneDifference.rowCount!==1)throw new AppError("WORKER_PAYMENT_DIFFERENCE_ALREADY_EXISTS","يوجد فرق تسوية مسجل مسبقًا لهذه الدفعة؛ راجع سجل الفروق قبل المتابعة.",409);
        settlementDifferenceId=orderBorneDifference.rows[0].id;
        settlementDifferenceAmount=orderBorneExcess;
        const borneNote=`فرق زيادة التسوية ${orderBorneExcess.toFixed(2)} ج.م محمّل على الطلبيات: ${orderBorneParts.map(part=>`${part.orderCode??part.orderId} ${part.amount.toFixed(2)}`).join("، ")}`;
        await client.query("UPDATE worker_payments SET notes=concat_ws(' | ',notes,$1::text) WHERE id=$2",[borneNote,settlement.payment.id]);
        await client.query("UPDATE employee_earnings_settlements SET notes=concat_ws(' | ',notes,$1::text) WHERE worker_payment_id=$2",[borneNote,settlement.payment.id]);
      }
      if (parsed.data.notes?.trim()) {
        await client.query("UPDATE worker_payments SET notes=concat_ws(' | ',notes,$1::text) WHERE id=$2", [parsed.data.notes.trim(), settlement.payment.id]);
      }
      await writeAudit(client, {
        actorUserId: request.user!.userId,
        actorEmployeeId: request.user!.employeeId,
        action: parsed.data.settlementSource === "PREVIOUS_CUSTODY" ? "previous_custody_worker_settlement" : "direct_worker_payment",
        module: "payments",
        entityType: "worker_payment",
        entityId: settlement.payment.id,
        afterData: settlement.payment,
        metadata: {
          employeeId: parsed.data.employeeId,
          settlementSource: parsed.data.settlementSource,
          orderId: parsed.data.orderId ?? null,
          orderStageId: parsed.data.orderStageId ?? null,
          grossAmount: settlement.grossAmount,
          cashPaid: settlement.cashPaid,
          advanceRepaymentAmount: settlement.advanceRepaymentAmount,
          settlementDifferenceId,
          settlementDifferenceAmount,
          overpaymentMode,
          orderBorneParts
        },
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"] ?? null
      });
      return { ...settlement, replayed: false, settlementSource: parsed.data.settlementSource,
        overpayment:{mode:overpaymentMode,requestedAmount:parsed.data.amount,coveredAmount,excess:orderBorneExcess,parts:orderBorneParts} };
    });
    const { replayed, ...responseData } = result;
    return reply.code(replayed ? 200 : 201).send({ data: responseData });
  });

}
