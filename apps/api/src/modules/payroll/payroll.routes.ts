import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requirePermission } from "../rbac/permission.guard.js";
import { assertAccountingMonthOpen, assertAccountingPeriodOpen } from "../accounting/period-lock.service.js";
import { calculatePayrollDeduction, calculatePayrollExpenseAmount } from "./payroll-calculation.js";
import { pgDateKey } from "./pg-date-key.js";
import { assertLeaveAllowanceFinalizable, calculatePayrollAttendance, type PayrollAttendanceDay } from "./payroll-attendance-calculation.js";
import { buildAttendanceReport } from "../attendance/attendance-report.service.js";
import { applySalaryComponentsToDraft } from "./salary-components.service.js";

// An item is approved when its own approval_status says so, or (legacy rows, tests) its period is approved or closed.
const itemApproved=(row:{approval_status?:string|null;period_status?:string|null})=>row.approval_status==="APPROVED"||row.period_status==="APPROVED"||row.period_status==="CLOSED";

const monthSchema = z.string().regex(/^(?!0000-)\d{4}-(0[1-9]|1[0-2])$/, "الشهر يجب أن يكون بصيغة YYYY-MM وبشهر صحيح");
const profileSchema = z.object({
  employeeId: z.string().uuid(),
  monthlySalary: z.number().min(0).max(100000000),
  effectiveFrom: z.string().date(),
  notes: z.string().trim().max(1000).nullable().optional()
});
const adjustmentSchema = z.object({
  bonusAmount: z.number().min(0).max(100000000).optional(),
  deductionAmount: z.number().min(0).max(100000000).optional(),
  deductionMode: z.enum(["FIXED", "PERCENTAGE"]).optional(),
  deductionPercentage: z.number().positive().max(100).optional(),
  deductionBasis: z.enum(["BASE_SALARY", "BASE_PLUS_BONUS"]).optional(),
  notes: z.string().trim().max(1000).nullable().optional()
});
const paymentSchema = z.object({
  idempotencyKey: z.string().uuid(),
  amount: z.number().positive().max(100000000),
  paymentDate: z.string().date().optional(),
  paymentMethod: z.string().trim().max(80).nullable().optional(),
  reference: z.string().trim().max(200).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  fromCustody: z.boolean().optional(),
  custodyEmployeeId: z.string().uuid().nullable().optional(),
  settlementSource: z.enum(["CURRENT_CUSTODY","PREVIOUS_CUSTODY"]).optional()
});

const approveBodyIgnoresAttendance=(body:unknown)=>z.object({ignoreAttendance:z.boolean().optional()}).safeParse(body??{}).data?.ignoreAttendance===true;

export async function payrollRoutes(app: FastifyInstance) {
  app.get("/api/payroll/my-account", { preHandler: [authenticateRequest, requirePermission("payroll.view_own","own")] }, async request => {
    const employeeId=request.user!.employeeId;
    if(!employeeId)throw new AppError("EMPLOYEE_LINK_REQUIRED","حسابك غير مرتبط بملف موظف؛ اطلب من الإدارة ربط الحساب",403);
    const employee=await pool.query("SELECT id,code,full_name FROM employees WHERE id=$1",[employeeId]);
    if(!employee.rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","ملف الموظف غير موجود",404);
    const [profiles,items]=await Promise.all([
      pool.query(`SELECT id,monthly_salary,effective_from,effective_to,notes
        FROM employee_salary_profiles WHERE employee_id=$1
        ORDER BY effective_from DESC,created_at DESC LIMIT 24`,[employeeId]),
      pool.query(`SELECT i.id,i.employee_id,p.period_month::text AS period_month,p.status AS period_status,i.base_salary,i.bonus_amount,i.deduction_amount,
          i.advance_repayment_amount,i.net_amount,i.status,i.notes,
          COALESCE((SELECT SUM(pp.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='PAYROLL_PAYMENT' AND rl.source_id=pp.id),0)) FROM payroll_payments pp WHERE pp.payroll_item_id=i.id),0) AS paid_amount,
          GREATEST(i.net_amount-COALESCE((SELECT SUM(pp.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='PAYROLL_PAYMENT' AND rl.source_id=pp.id),0)) FROM payroll_payments pp WHERE pp.payroll_item_id=i.id),0),0) AS remaining_amount,
          COALESCE((SELECT json_agg(json_build_object(
            'id',pp.id,'amount',pp.amount,'payment_date',pp.payment_date,'payment_method',pp.payment_method,
            'reference',pp.reference,'notes',pp.notes
          ) ORDER BY pp.payment_date DESC,pp.created_at DESC) FROM payroll_payments pp WHERE pp.payroll_item_id=i.id),'[]'::json) AS payments
        FROM payroll_items i JOIN payroll_periods p ON p.id=i.period_id
        WHERE i.employee_id=$1 AND (p.status IN ('APPROVED','CLOSED') OR i.approval_status='APPROVED')
        ORDER BY p.period_month DESC LIMIT 24`,[employeeId])
    ]);
    return {data:{employee:employee.rows[0],salaryHistory:profiles.rows,payrollItems:items.rows}};
  });

  app.get("/api/payroll/employees", { preHandler: [authenticateRequest, requirePermission("payroll.view")] }, async () => {
    // Payroll is the staff register: a production hand (worker role) is paid through worker
    // payments, not a monthly salary, so the two lists never mix here.
    const r = await pool.query(`SELECT e.id,e.code,e.full_name,e.department_id,d.name AS department_name,e.is_active,
      p.id AS salary_profile_id,p.monthly_salary,p.effective_from,p.effective_to,p.notes AS salary_notes
      FROM employees e LEFT JOIN departments d ON d.id=e.department_id
      LEFT JOIN employee_salary_profiles p ON p.employee_id=e.id AND p.effective_to IS NULL
      WHERE NOT EXISTS (
        SELECT 1 FROM users u
          JOIN user_roles ur ON ur.user_id=u.id
          JOIN roles r ON r.id=ur.role_id AND r.code='worker' AND r.is_active=TRUE
         WHERE u.employee_id=e.id AND u.is_active=TRUE)
      ORDER BY e.is_active DESC,e.full_name`);
    return { data: r.rows };
  });

  app.get("/api/payroll/employees/:employeeId/attendance-policy", { preHandler: [authenticateRequest, requirePermission("payroll.view")] }, async request => {
    const employeeId=(request.params as {employeeId:string}).employeeId;
    if(!z.string().uuid().safeParse(employeeId).success)throw new AppError("VALIDATION_ERROR","معرف الموظف غير صحيح",422);
    const result=await pool.query(`SELECT e.id AS employee_id,
      COALESCE(p.work_days_per_month,26)::int AS work_days_per_month,
      COALESCE(p.daily_work_minutes,480)::int AS daily_work_minutes,
      COALESCE(p.day_off_pay_amount,0)::numeric AS day_off_pay_amount,
      COALESCE(p.overtime_multiplier,1.5)::numeric AS overtime_multiplier,
      p.allowed_leave_days_per_month::float AS allowed_leave_days_per_month
      FROM employees e LEFT JOIN employee_payroll_attendance_policies p ON p.employee_id=e.id
      WHERE e.id=$1`,[employeeId]);
    if(!result.rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","الموظف غير موجود",404);
    return {data:result.rows[0]};
  });

  app.put("/api/payroll/employees/:employeeId/attendance-policy", { preHandler: [authenticateRequest, requirePermission("payroll.manage")] }, async request => {
    const employeeId=(request.params as {employeeId:string}).employeeId;
    const parsed=z.object({
      workDaysPerMonth:z.number().int().min(1).max(31),
      dailyWorkMinutes:z.number().int().min(1).max(1440),
      dayOffPayAmount:z.number().min(0).max(100000000),
      overtimeMultiplier:z.number().min(0).max(5),
      // Monthly allowed-leave allowance is configuration for follow-up only; it never
      // feeds the attendance pay calculation. Omitting it keeps the saved value.
      allowedLeaveDaysPerMonth:z.number().min(0).max(31).nullable().optional()
    }).safeParse(request.body);
    if(!z.string().uuid().safeParse(employeeId).success||!parsed.success)throw new AppError("VALIDATION_ERROR","إعدادات احتساب الأجر غير صحيحة",422);
    const saved=await withTransaction(async client=>{
      if(!(await client.query("SELECT id FROM employees WHERE id=$1",[employeeId])).rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","الموظف غير موجود",404);
      const leaveProvided=parsed.data.allowedLeaveDaysPerMonth!==undefined;
      const result=await client.query(`INSERT INTO employee_payroll_attendance_policies(employee_id,work_days_per_month,daily_work_minutes,day_off_pay_amount,overtime_multiplier,allowed_leave_days_per_month,updated_by)
        VALUES($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(employee_id) DO UPDATE SET work_days_per_month=EXCLUDED.work_days_per_month,
          daily_work_minutes=EXCLUDED.daily_work_minutes,day_off_pay_amount=EXCLUDED.day_off_pay_amount,
          overtime_multiplier=EXCLUDED.overtime_multiplier,
          allowed_leave_days_per_month=CASE WHEN $8 THEN EXCLUDED.allowed_leave_days_per_month ELSE employee_payroll_attendance_policies.allowed_leave_days_per_month END,
          updated_by=EXCLUDED.updated_by,updated_at=now()
        RETURNING employee_id,work_days_per_month,daily_work_minutes,day_off_pay_amount,overtime_multiplier,allowed_leave_days_per_month`,
        [employeeId,parsed.data.workDaysPerMonth,parsed.data.dailyWorkMinutes,parsed.data.dayOffPayAmount,parsed.data.overtimeMultiplier,parsed.data.allowedLeaveDaysPerMonth??null,request.user!.userId,leaveProvided]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"update_attendance_pay_policy",module:"payroll",entityType:"employee_payroll_attendance_policy",entityId:employeeId,afterData:result.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return result.rows[0];
    });
    return {data:saved};
  });

  app.post("/api/payroll/salary-profiles", { preHandler: [authenticateRequest, requirePermission("payroll.manage")] }, async (request, reply) => {
    const parsed = profileSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات الراتب الأساسي غير صحيحة", 422);
    const result = await withTransaction(async client => {
      await assertAccountingMonthOpen(client,parsed.data.effectiveFrom);
      const employee = await client.query("SELECT id,full_name FROM employees WHERE id=$1 AND is_active=TRUE FOR UPDATE", [parsed.data.employeeId]);
      if (!employee.rowCount) throw new AppError("EMPLOYEE_NOT_FOUND", "الموظف غير موجود أو غير نشط", 404);
      const profiles = await client.query(
        "SELECT * FROM employee_salary_profiles WHERE employee_id=$1 ORDER BY effective_from FOR UPDATE",
        [parsed.data.employeeId]
      );
      const effectiveFrom = parsed.data.effectiveFrom;
      const previous = { rows: profiles.rows.filter(profile => profile.effective_to === null) };
      const futureOverlap = profiles.rows.find(profile =>
        String(profile.effective_from).slice(0,10) > effectiveFrom &&
        (profile.effective_to === null || String(profile.effective_to).slice(0,10) >= effectiveFrom)
      );
      if (futureOverlap) {
        throw new AppError("SALARY_DATE_OVERLAP", "يوجد سجل راتب بتاريخ لاحق يتداخل مع تاريخ السريان الجديد. راجع سجل الرواتب وعدّل التاريخ قبل الحفظ.", 409);
      }
      const closedOverlap = profiles.rows.find(profile =>
        profile.effective_to !== null &&
        String(profile.effective_from).slice(0,10) <= effectiveFrom &&
        String(profile.effective_to).slice(0,10) >= effectiveFrom
      );
      if (closedOverlap) {
        throw new AppError("SALARY_DATE_OVERLAP", "تاريخ السريان الجديد يقع داخل فترة راتب مسجلة بالفعل.", 409);
      }
      if (previous.rows.length) {
        const previousStart = String(previous.rows[0].effective_from).slice(0,10);
        if (effectiveFrom <= previousStart) throw new AppError("SALARY_DATE_INVALID", "تاريخ سريان الراتب الجديد يجب أن يكون بعد تاريخ بداية الراتب الحالي", 409);
        const end = new Date(effectiveFrom + "T00:00:00Z"); end.setUTCDate(end.getUTCDate()-1);
        await client.query("UPDATE employee_salary_profiles SET effective_to=$1 WHERE id=$2", [end.toISOString().slice(0,10), previous.rows[0].id]);
      }
      const inserted = await client.query("INSERT INTO employee_salary_profiles(employee_id,monthly_salary,effective_from,notes,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *",
        [parsed.data.employeeId,parsed.data.monthlySalary,effectiveFrom,parsed.data.notes??null,request.user!.userId]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"set_salary",module:"payroll",entityType:"employee_salary_profile",entityId:inserted.rows[0].id,afterData:inserted.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return inserted.rows[0];
    });
    return reply.code(201).send({ data: result });
  });

  const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/,"التاريخ بصيغة YYYY-MM-DD");
  const componentSchema = z.object({
    lineType: z.enum(["BONUS","DEDUCTION"]),
    name: z.string().trim().min(2).max(240),
    amount: z.number().positive().max(100000000),
    effectiveFrom: dateString,
    effectiveTo: dateString.nullable().optional(),
    isActive: z.boolean().optional(),
    notes: z.string().trim().max(1000).nullable().optional()
  }).strict().refine(d=>!d.effectiveTo||d.effectiveTo>=d.effectiveFrom,{message:"تاريخ نهاية السريان قبل بدايته"});

  // مفردات المرتب الثابتة: بدلات وخصومات متكررة تُطبق تلقائيًا عند توليد المسير.
  app.get("/api/payroll/employees/:id/salary-components", { preHandler: [authenticateRequest, requirePermission("payroll.manage")] }, async request => {
    const employeeId=(request.params as {id:string}).id;
    const employee=await pool.query("SELECT id,full_name,code FROM employees WHERE id=$1",[employeeId]);
    if(!employee.rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","الموظف غير موجود",404);
    const components=await pool.query(`SELECT c.*,u.username AS created_by_username
      FROM employee_salary_components c LEFT JOIN users u ON u.id=c.created_by
      WHERE c.employee_id=$1 ORDER BY c.line_type,c.name`,[employeeId]);
    return {data:{employee:employee.rows[0],components:components.rows}};
  });

  app.post("/api/payroll/employees/:id/salary-components", { preHandler: [authenticateRequest, requirePermission("payroll.manage")] }, async (request, reply) => {
    const employeeId=(request.params as {id:string}).id;
    const parsed=componentSchema.safeParse(request.body);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","أدخل نوع المفردة واسمها وقيمتها بصورة صحيحة",422);
    const result=await withTransaction(async client=>{
      const employee=await client.query("SELECT id FROM employees WHERE id=$1 AND is_active=TRUE FOR UPDATE",[employeeId]);
      if(!employee.rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","الموظف غير موجود أو غير نشط",404);
      const duplicate=await client.query(
        `SELECT 1 FROM employee_salary_components
         WHERE employee_id=$1 AND line_type=$2 AND lower(name)=lower($3) AND is_active=TRUE
           AND effective_from<=COALESCE($5::date,'9999-12-31') AND $4::date<=COALESCE(effective_to,'9999-12-31'::date)`,
        [employeeId,parsed.data.lineType,parsed.data.name,parsed.data.effectiveFrom,parsed.data.effectiveTo??null]);
      if(duplicate.rowCount)throw new AppError("SALARY_COMPONENT_DUPLICATE","توجد مفردة نشطة بنفس الاسم والنوع لهذا الموظف في فترة سريان متقاطعة",409);
      const inserted=await client.query(
        `INSERT INTO employee_salary_components(employee_id,line_type,name,amount,effective_from,effective_to,is_active,notes,created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [employeeId,parsed.data.lineType,parsed.data.name,parsed.data.amount,parsed.data.effectiveFrom,parsed.data.effectiveTo??null,parsed.data.isActive??true,parsed.data.notes??null,request.user!.userId]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"create_salary_component",module:"payroll",entityType:"employee_salary_component",entityId:inserted.rows[0].id,afterData:inserted.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return inserted.rows[0];
    });
    return reply.code(201).send({data:result});
  });

  app.patch("/api/payroll/salary-components/:componentId", { preHandler: [authenticateRequest, requirePermission("payroll.manage")] }, async request => {
    const componentId=(request.params as {componentId:string}).componentId;
    const parsed=componentSchema.safeParse(request.body);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","أدخل نوع المفردة واسمها وقيمتها بصورة صحيحة",422);
    return withTransaction(async client=>{
      const before=await client.query("SELECT * FROM employee_salary_components WHERE id=$1 FOR UPDATE",[componentId]);
      if(!before.rowCount)throw new AppError("SALARY_COMPONENT_NOT_FOUND","مفردة المرتب غير موجودة",404);
      const duplicate=await client.query(
        `SELECT 1 FROM employee_salary_components
         WHERE employee_id=$1 AND line_type=$2 AND lower(name)=lower($3) AND is_active=TRUE AND id<>$4
           AND effective_from<=COALESCE($6::date,'9999-12-31') AND $5::date<=COALESCE(effective_to,'9999-12-31'::date)`,
        [before.rows[0].employee_id,parsed.data.lineType,parsed.data.name,componentId,parsed.data.effectiveFrom,parsed.data.effectiveTo??null]);
      if(duplicate.rowCount)throw new AppError("SALARY_COMPONENT_DUPLICATE","توجد مفردة نشطة بنفس الاسم والنوع لهذا الموظف في فترة سريان متقاطعة",409);
      const updated=await client.query(
        `UPDATE employee_salary_components SET line_type=$1,name=$2,amount=$3,effective_from=$4,effective_to=$5,is_active=$6,notes=$7,updated_at=now()
         WHERE id=$8 RETURNING *`,
        [parsed.data.lineType,parsed.data.name,parsed.data.amount,parsed.data.effectiveFrom,parsed.data.effectiveTo??null,parsed.data.isActive??before.rows[0].is_active,parsed.data.notes===undefined?before.rows[0].notes:parsed.data.notes,componentId]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"update_salary_component",module:"payroll",entityType:"employee_salary_component",entityId:componentId,beforeData:before.rows[0],afterData:updated.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return {data:updated.rows[0]};
    });
  });

  // الإيقاف وليس الحذف: البنود المولدة سابقًا تحتفظ بمرجعها للمفردة.
  app.delete("/api/payroll/salary-components/:componentId", { preHandler: [authenticateRequest, requirePermission("payroll.manage")] }, async request => {
    const componentId=(request.params as {componentId:string}).componentId;
    return withTransaction(async client=>{
      const before=await client.query("SELECT * FROM employee_salary_components WHERE id=$1 FOR UPDATE",[componentId]);
      if(!before.rowCount)throw new AppError("SALARY_COMPONENT_NOT_FOUND","مفردة المرتب غير موجودة",404);
      const updated=await client.query("UPDATE employee_salary_components SET is_active=FALSE,updated_at=now() WHERE id=$1 RETURNING *",[componentId]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"deactivate_salary_component",module:"payroll",entityType:"employee_salary_component",entityId:componentId,beforeData:before.rows[0],afterData:updated.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return {data:updated.rows[0]};
    });
  });

  app.get("/api/payroll/employees/:id/salary-history", { preHandler: [authenticateRequest, requirePermission("payroll.manage")] }, async request => {
    const employeeId=(request.params as {id:string}).id;
    const employee=await pool.query("SELECT id,full_name,code FROM employees WHERE id=$1",[employeeId]);
    if(!employee.rowCount)throw new AppError("EMPLOYEE_NOT_FOUND","الموظف غير موجود",404);
    const history=await pool.query(`SELECT p.*,u.username AS created_by_username
      FROM employee_salary_profiles p LEFT JOIN users u ON u.id=p.created_by
      WHERE p.employee_id=$1 ORDER BY p.effective_from DESC,p.created_at DESC`,[employeeId]);
    return {data:{employee:employee.rows[0],history:history.rows}};
  });

  app.get("/api/payroll", { preHandler: [authenticateRequest, requirePermission("payroll.view")] }, async request => {
    const q = request.query as { month?: string };
    const parsedMonth = monthSchema.safeParse(q.month ?? new Date().toISOString().slice(0,7));
    if (!parsedMonth.success) throw new AppError("VALIDATION_ERROR", "حدد الشهر بصيغة YYYY-MM", 422);
    const month = parsedMonth.data + "-01";
    const period = await pool.query("SELECT * FROM payroll_periods WHERE period_month=$1::date", [month]);
    if (!period.rowCount) return { data: { period: null, items: [], totals: { employees: 0, net: 0, paid: 0, remaining: 0 } } };
    const items = await pool.query(`SELECT i.*,e.code AS employee_code,e.full_name AS employee_name,d.name AS department_name,
      COALESCE(p.paid,0) AS paid_amount,GREATEST(i.net_amount-COALESCE(p.paid,0),0) AS remaining_amount,
      COALESCE(ae.amount,0) AS recorded_expense_amount
      FROM payroll_items i JOIN employees e ON e.id=i.employee_id LEFT JOIN departments d ON d.id=e.department_id
      LEFT JOIN (SELECT pp.payroll_item_id,SUM(pp.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='PAYROLL_PAYMENT' AND rl.source_id=pp.id),0)) AS paid FROM payroll_payments pp GROUP BY pp.payroll_item_id) p ON p.payroll_item_id=i.id
      LEFT JOIN accounting_expenses ae ON ae.id=i.accounting_expense_id
      WHERE i.period_id=$1 ORDER BY e.full_name`, [period.rows[0].id]);
    const totals = items.rows.reduce((a, x) => {
      // Accounting records the salary expense before advance recovery; advance repayment
      // reduces the employee's take-home cash, not the employer's salary expense.
      const expectedExpense = calculatePayrollExpenseAmount(Number(x.net_amount), Number(x.advance_repayment_amount ?? 0));
      const expenseDifference = x.accounting_expense_id ? Math.abs(expectedExpense - Number(x.recorded_expense_amount)) : 0;
      const missingExpense = !x.accounting_expense_id && expectedExpense > 0;
      return {
        employees:a.employees+1,
        net:a.net+Number(x.net_amount),
        paid:a.paid+Number(x.paid_amount),
        remaining:a.remaining+Number(x.remaining_amount),
        recordedExpense:a.recordedExpense+Number(x.recorded_expense_amount),
        expenseDifference:a.expenseDifference+expenseDifference,
        missingExpenseCount:a.missingExpenseCount+(missingExpense?1:0),
        missingExpenseAmount:a.missingExpenseAmount+(missingExpense?expectedExpense:0),
        expenseMismatchCount:a.expenseMismatchCount+(x.accounting_expense_id && expenseDifference>0.01?1:0)
      };
    }, { employees:0, net:0, paid:0, remaining:0, recordedExpense:0, expenseDifference:0, missingExpenseCount:0, missingExpenseAmount:0, expenseMismatchCount:0 });
    return { data: { period: period.rows[0], items: items.rows, totals } };
  });

  app.post("/api/payroll/generate", { preHandler: [authenticateRequest, requirePermission("payroll.generate")] }, async (request, reply) => {
    const parsed = z.object({ month: monthSchema }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "حدد شهرًا صحيحًا بصيغة YYYY-MM", 422);
    const month = parsed.data.month + "-01";
    const result = await withTransaction(async client => {
      await assertAccountingMonthOpen(client,month);
      const periodResult = await client.query("INSERT INTO payroll_periods(period_month,generated_by) VALUES($1::date,$2) ON CONFLICT(period_month) DO UPDATE SET period_month=EXCLUDED.period_month RETURNING *", [month,request.user!.userId]);
      const period = periodResult.rows[0];
      if (period.status !== "DRAFT") throw new AppError("PAYROLL_PERIOD_LOCKED", "الفترة معتمدة أو مغلقة ولا يمكن إعادة توليدها", 409);
      // A draft period may be regenerated; remove its uncommitted fixed-installment allocations first.
      await client.query("DELETE FROM payroll_advance_deductions WHERE payroll_item_id IN (SELECT id FROM payroll_items WHERE period_id=$1 AND approval_status<>'APPROVED')",[period.id]);
      await client.query("UPDATE payroll_items SET advance_repayment_amount=0 WHERE period_id=$1 AND approval_status<>'APPROVED'",[period.id]);
      // Prorate each salary profile by the calendar days it was effective in this month.
      // The latest overlapping profile is retained as the item's reference profile, while
      // base_salary is the rounded sum across all profile periods for the employee.
      await client.query(`WITH month_bounds AS (
          SELECT $2::date AS month_start,
            ($2::date + INTERVAL '1 month - 1 day')::date AS month_end,
            (($2::date + INTERVAL '1 month')::date - $2::date)::numeric AS days_in_month
        ), profile_days AS (
          SELECT e.id AS employee_id, p.id AS profile_id, p.monthly_salary,
            GREATEST(p.effective_from,b.month_start) AS overlap_start,
            LEAST(COALESCE(p.effective_to,b.month_end),b.month_end) AS overlap_end,
            b.days_in_month
          FROM employees e
          JOIN employee_salary_profiles p ON p.employee_id=e.id
          CROSS JOIN month_bounds b
          WHERE e.is_active=TRUE
            AND p.effective_from <= b.month_end
            AND (p.effective_to IS NULL OR p.effective_to >= b.month_start)
        ), employee_totals AS (
          SELECT employee_id,
            (ARRAY_AGG(profile_id ORDER BY overlap_start DESC,profile_id DESC))[1] AS salary_profile_id,
            ROUND(SUM(monthly_salary * (overlap_end-overlap_start+1)::numeric / days_in_month),2) AS base_salary
          FROM profile_days
          GROUP BY employee_id
        )
        INSERT INTO payroll_items(period_id,employee_id,salary_profile_id,base_salary)
        SELECT $1,e.id,t.salary_profile_id,t.base_salary
        FROM employees e JOIN employee_totals t ON t.employee_id=e.id
        ON CONFLICT(period_id,employee_id) DO NOTHING`, [period.id,month]);
      // Fixed monthly installments are allocated only to the take-home pay available in this draft.
      // Repayments are committed when the payroll period is approved, not on draft generation.
      // Apply each employee's active salary components (مفردات المرتب) before
      // advance allocation so repayments see the final bonus/deduction totals.
      await applySalaryComponentsToDraft(client, period.id, request.user!.userId);
      const payrollItems = await client.query(
        "SELECT id,employee_id,base_salary,bonus_amount,deduction_amount FROM payroll_items WHERE period_id=$1 AND approval_status<>'APPROVED' ORDER BY employee_id FOR UPDATE",
        [period.id]
      );
      for (const item of payrollItems.rows) {
        let available = Math.max(0,Number(item.base_salary)+Number(item.bonus_amount)-Number(item.deduction_amount));
        if (available <= 0) continue;
        const advances = await client.query(
          `SELECT a.*,
                  GREATEST(a.amount
                    -COALESCE((SELECT SUM(ar.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='ADVANCE_REPAYMENT' AND rl.source_id=ar.id),0)) FROM advance_repayments ar WHERE ar.advance_id=a.id),0)
                    -COALESCE((SELECT SUM(d.amount)
                                 FROM payroll_advance_deductions d
                                 JOIN payroll_items ri ON ri.id=d.payroll_item_id
                                 JOIN payroll_periods rp ON rp.id=ri.period_id
                                WHERE d.advance_id=a.id AND rp.status IN ('DRAFT','APPROVED','CLOSED') AND ri.status IN ('UNPAID','PARTIAL')),0),0) AS outstanding
             FROM advance_requests a
            WHERE a.employee_id=$1 AND a.status='PAID' AND a.repayment_status='OPEN'
              AND (
                (a.repayment_method='FIXED_INSTALLMENT' AND a.installment_amount>0)
                OR (a.repayment_method='SALARY_PERCENTAGE' AND a.salary_percentage>0)
              )
              AND a.paid_at < ($2::date + INTERVAL '1 month')
            ORDER BY a.paid_at,a.created_at,a.id
            FOR UPDATE OF a`,
          [item.employee_id,month]
        );
        let allocated = 0;
        for (const advance of advances.rows) {
          if (available <= 0) break;
          const outstanding = Number(advance.outstanding);
          const repaymentType = advance.repayment_method === "SALARY_PERCENTAGE" ? "SALARY_PERCENTAGE" : "FIXED_INSTALLMENT";
          const scheduledAmount = repaymentType === "SALARY_PERCENTAGE"
            ? Number(item.base_salary) * Number(advance.salary_percentage) / 100
            : Number(advance.installment_amount);
          const amount = Math.round(Math.min(outstanding,scheduledAmount,available)*100)/100;
          if (amount <= 0) continue;
          await client.query(
            "INSERT INTO payroll_advance_deductions(payroll_item_id,advance_id,amount,repayment_type) VALUES($1,$2,$3,$4)",
            [item.id,advance.id,amount,repaymentType]
          );
          allocated += amount;
          available = Math.max(0,available-amount);
        }
        if (allocated > 0) await client.query("UPDATE payroll_items SET advance_repayment_amount=$1 WHERE id=$2",[Math.round(allocated*100)/100,item.id]);
      }
      const count = await client.query("SELECT COUNT(*)::int AS count FROM payroll_items WHERE period_id=$1", [period.id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"generate",module:"payroll",entityType:"payroll_period",entityId:period.id,afterData:{period,count:Number(count.rows[0].count)},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      // Payroll is built from the registered employees, so anyone missing a salary profile would
      // quietly drop out of the month. Report them instead of letting the list shrink in silence.
      const skipped = await client.query(
        `SELECT e.code, e.full_name FROM employees e
          WHERE e.is_active = TRUE
            AND NOT EXISTS (SELECT 1 FROM employee_salary_profiles p WHERE p.employee_id = e.id AND p.effective_to IS NULL)
          ORDER BY e.full_name`
      );
      return { period, generatedItems:Number(count.rows[0].count), skippedEmployees: skipped.rows };
    });
    return reply.code(201).send({ data: result });
  });

  app.patch("/api/payroll/items/:id", { preHandler: [authenticateRequest, requirePermission("payroll.manage")] }, async request => {
    const id = (request.params as {id:string}).id;
    const parsed = adjustmentSchema.safeParse(request.body);
    if (!parsed.success || (parsed.data.bonusAmount===undefined && parsed.data.deductionAmount===undefined && parsed.data.deductionMode===undefined && parsed.data.deductionPercentage===undefined && parsed.data.deductionBasis===undefined && parsed.data.notes===undefined)) throw new AppError("VALIDATION_ERROR", "بيانات تعديل مسير الراتب غير صحيحة", 422);
    if(parsed.data.bonusAmount!==undefined||parsed.data.deductionAmount!==undefined||parsed.data.deductionMode!==undefined||parsed.data.deductionPercentage!==undefined||parsed.data.deductionBasis!==undefined)
      throw new AppError("USE_NAMED_PAYROLL_ADJUSTMENTS","استخدم بنود المكافآت والخصومات المسماة حتى يظل سجل المفردات والإجمالي متطابقين",409);
    return withTransaction(async client => {
      const before = await client.query("SELECT i.*,p.status AS period_status,p.period_month AS accounting_period_month FROM payroll_items i JOIN payroll_periods p ON p.id=i.period_id WHERE i.id=$1 FOR UPDATE OF i,p", [id]);
      if (!before.rowCount) throw new AppError("PAYROLL_ITEM_NOT_FOUND", "بند الراتب غير موجود", 404);
      if (itemApproved(before.rows[0])) throw new AppError("PAYROLL_PERIOD_LOCKED", "لا يمكن تعديل مسير راتب معتمد", 409);
      const accountingDate=pgDateKey(before.rows[0].accounting_period_month);
      await assertAccountingMonthOpen(client,accountingDate);
      const bonus = parsed.data.bonusAmount ?? Number(before.rows[0].bonus_amount);
      const deductionMode = parsed.data.deductionMode ?? before.rows[0].deduction_mode ?? "FIXED";
      const deductionBasis = parsed.data.deductionBasis ?? before.rows[0].deduction_basis ?? "BASE_SALARY";
      const deductionPercentage = parsed.data.deductionPercentage ?? (before.rows[0].deduction_percentage===null ? null : Number(before.rows[0].deduction_percentage));
      let deduction: number;
      if (deductionMode === "PERCENTAGE" && (deductionPercentage === null || deductionPercentage === undefined)) {
        throw new AppError("DEDUCTION_PERCENTAGE_REQUIRED", "حدد نسبة الخصم أولًا", 422);
      }
      try {
        deduction = calculatePayrollDeduction({
          baseSalary: Number(before.rows[0].base_salary),
          bonusAmount: bonus,
          mode: deductionMode,
          basis: deductionBasis,
          percentage: deductionPercentage,
          fixedAmount: parsed.data.deductionAmount ?? Number(before.rows[0].deduction_amount)
        }).amount;
      } catch {
        throw new AppError("DEDUCTION_PERCENTAGE_INVALID", "نسبة الخصم يجب أن تكون أكبر من صفر وحتى ١٠٠٪", 422);
      }
      if (Number(before.rows[0].base_salary)+bonus < deduction+Number(before.rows[0].advance_repayment_amount??0)) throw new AppError("PAYROLL_NET_NEGATIVE", "إجمالي الخصومات والسلف أكبر من الراتب والمكافآت", 422);
      const updated = await client.query("UPDATE payroll_items SET bonus_amount=$1,deduction_amount=$2,deduction_mode=$3,deduction_percentage=$4,deduction_basis=$5,notes=$6 WHERE id=$7 RETURNING *",
        [bonus,deduction,deductionMode,deductionMode==="PERCENTAGE"?deductionPercentage:null,deductionBasis,parsed.data.notes===undefined?before.rows[0].notes:parsed.data.notes,id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"adjust",module:"payroll",entityType:"payroll_item",entityId:id,beforeData:before.rows[0],afterData:updated.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return { data: updated.rows[0] };
    });
  });

  app.get("/api/payroll/items/:id/attendance-snapshot", { preHandler: [authenticateRequest, requirePermission("payroll.view")] }, async request => {
    const id=(request.params as {id:string}).id;
    const item=await pool.query("SELECT i.id,i.approval_status,p.status AS period_status FROM payroll_items i JOIN payroll_periods p ON p.id=i.period_id WHERE i.id=$1",[id]);
    if(!item.rowCount)throw new AppError("PAYROLL_ITEM_NOT_FOUND","بند الراتب غير موجود",404);
    const [rows,calculation]=await Promise.all([
      pool.query('SELECT attendance_date::text AS date,snapshot_data AS "snapshotData",captured_at AS "capturedAt" FROM payroll_attendance_snapshots WHERE payroll_item_id=$1 ORDER BY attendance_date',[id]),
      pool.query("SELECT calculation_data FROM payroll_attendance_calculations WHERE payroll_item_id=$1",[id])
    ]);
    return {data:rows.rows, frozen:rows.rows.length>0, periodStatus:itemApproved(item.rows[0])?(item.rows[0].period_status==="CLOSED"?"CLOSED":"APPROVED"):"DRAFT", calculation:calculation.rows[0]?.calculation_data??null};
  });

  app.get("/api/payroll/items/:id/employee-profile", { preHandler: [authenticateRequest, requirePermission("payroll.view")] }, async request => {
    const id=(request.params as {id:string}).id;
    const result=await pool.query(`SELECT e.id,e.code,e.full_name,e.phone,e.hired_at,e.is_active,
        d.name AS department_name,j.name AS job_title_name,u.username
      FROM payroll_items i
      JOIN employees e ON e.id=i.employee_id
      LEFT JOIN departments d ON d.id=e.department_id
      LEFT JOIN job_titles j ON j.id=e.job_title_id
      LEFT JOIN users u ON u.employee_id=e.id
      WHERE i.id=$1
      ORDER BY u.id
      LIMIT 1`,[id]);
    if(!result.rowCount)throw new AppError("PAYROLL_ITEM_NOT_FOUND","بند الراتب غير موجود",404);
    return {data:result.rows[0]};
  });

  // Shared approval engine. onlyItemId=null approves every draft item (whole period);
  // otherwise only that employee's item is approved, and the period closes its draft state
  // only once no draft item remains.
  const runPayrollApproval=async(request:FastifyRequest,id:string,onlyItemId:string|null,ignoreAttendance=false)=>{
    const result = await (async()=>{try{return await withTransaction(async client => {
      // Keep punches, schedules, overrides and permissions on one serializable read snapshot.
      // A concurrent attendance edit must abort approval rather than produce a mixed calculation.
      await client.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
      const period = await client.query("SELECT * FROM payroll_periods WHERE id=$1 FOR UPDATE", [id]);
      if (!period.rowCount) throw new AppError("PAYROLL_PERIOD_NOT_FOUND", "فترة الرواتب غير موجودة", 404);
      if (period.rows[0].status !== "DRAFT") throw new AppError("PAYROLL_PERIOD_LOCKED", "الفترة ليست مسودة", 409);
      const accountingDate=pgDateKey(period.rows[0].period_month);
      await assertAccountingMonthOpen(client,accountingDate);
      const count = await client.query("SELECT COUNT(*)::int AS count FROM payroll_items WHERE period_id=$1", [id]);
      if (!Number(count.rows[0].count)) throw new AppError("PAYROLL_EMPTY", "لا يوجد موظفون برواتب محددة في هذه الفترة", 409);
      const monthLabel=pgDateKey(period.rows[0].period_month).slice(0,7);
      const monthStart=monthLabel+"-01";
      const monthEndDate=new Date(Date.UTC(Number(monthLabel.slice(0,4)),Number(monthLabel.slice(5,7)),0));
      const monthEnd=monthLabel+"-"+String(monthEndDate.getUTCDate()).padStart(2,"0");
      const daysInMonth=monthEndDate.getUTCDate();
      const salaryItems = await client.query("SELECT id,employee_id,base_salary,bonus_amount,advance_repayment_amount FROM payroll_items WHERE period_id=$1 AND approval_status<>'APPROVED' AND ($2::uuid IS NULL OR id=$2::uuid) ORDER BY employee_id FOR UPDATE",[id,onlyItemId]);
      if (!salaryItems.rowCount) throw new AppError(onlyItemId?"PAYROLL_ITEM_ALREADY_APPROVED":"PAYROLL_EMPTY", onlyItemId?"راتب هذا الموظف معتمد بالفعل أو غير موجود في المسير":"لا توجد رواتب غير معتمدة في هذه الفترة", 409);
      const approvingItemIds=salaryItems.rows.map(row=>String(row.id));
      if(!ignoreAttendance){
      // Rebuild the full month from persisted punches, schedules, corrections, overrides and approved permissions.
      // Never accept client-supplied minutes as a source of payroll truth.
      const attendanceReport=await buildAttendanceReport(client,monthStart,monthEnd,true);
      const payrollEmployeeIds=new Set<string>(salaryItems.rows.map(item=>String(item.employee_id)));
      const snapshot=attendanceReport.data
        .filter(row=>payrollEmployeeIds.has(String(row.employeeId)))
        .map(row=>({
          ...row,
          date:String(row.date),employeeId:String(row.employeeId),status:String(row.status),
          workedMinutes:Number(row.workedMinutes??0),lateMinutes:Number(row.lateMinutes??0),
          earlyMinutes:Number(row.earlyMinutes??0),overtimeMinutes:Number(row.overtimeMinutes??0),
          paidPermissionMinutes:Number(row.paidPermissionMinutes??0),
          unpaidPermissionMinutes:Number(row.unpaidPermissionMinutes??0),
          isDayOff:Boolean(row.isDayOff),needsReview:Boolean(row.needsReview),manualOverride:Boolean(row.manualOverride)
        }));

      const expectedKeys=new Set<string>();
      for(const item of salaryItems.rows)for(let day=1;day<=daysInMonth;day++)expectedKeys.add(item.employee_id+"|"+monthLabel+"-"+String(day).padStart(2,"0"));
      const suppliedKeys=new Set<string>();
      const daysByEmployee=new Map<string,typeof snapshot>();
      for(const row of snapshot){
        const key=row.employeeId+"|"+row.date;
        if(row.date<monthStart||row.date>monthEnd||!expectedKeys.has(key)||suppliedKeys.has(key))
          throw new AppError("ATTENDANCE_SNAPSHOT_INVALID","تعذر تكوين سجل حضور كامل من قاعدة البيانات؛ راجع الموظفين وتواريخ المسير.",409);
        suppliedKeys.add(key);
        const employeeDays=daysByEmployee.get(row.employeeId);
        if(employeeDays)employeeDays.push(row);
        else daysByEmployee.set(row.employeeId,[row]);
      }
      if(suppliedKeys.size!==expectedKeys.size)
        throw new AppError("ATTENDANCE_SNAPSHOT_INCOMPLETE","سجل الحضور المحسوب من قاعدة البيانات غير مكتمل لكل موظفي المسير وأيام الشهر.",409);

      // Persist all employee/day snapshots in one SQL statement rather than one
      // round-trip per day. This keeps approval latency predictable as headcount grows.
      const snapshotRows=snapshot.map(row=>({employee_id:row.employeeId,attendance_date:row.date,snapshot_data:row}));
      await client.query(
        `INSERT INTO payroll_attendance_snapshots(payroll_item_id,attendance_date,snapshot_data,captured_by)
         SELECT item.id,source.attendance_date,source.snapshot_data,$2
           FROM jsonb_to_recordset($1::jsonb) AS source(employee_id uuid,attendance_date date,snapshot_data jsonb)
           JOIN payroll_items item ON item.period_id=$3 AND item.employee_id=source.employee_id
         ON CONFLICT(payroll_item_id,attendance_date) DO NOTHING`,
        [JSON.stringify(snapshotRows),request.user!.userId,id]
      );

      // Load all policies and active salary-profile ranges once. The approval transaction
      // already locks every payroll item; maps avoid repeated DB round-trips and full-array scans.
      const employeeIds=salaryItems.rows.map(item=>item.employee_id);
      const [policiesResult,profilesResult]=await Promise.all([
        client.query(`SELECT employee_id,COALESCE(work_days_per_month,26)::int AS work_days_per_month,
            COALESCE(daily_work_minutes,480)::int AS daily_work_minutes,
            COALESCE(day_off_pay_amount,0)::numeric AS day_off_pay_amount,
            COALESCE(overtime_multiplier,1.5)::numeric AS overtime_multiplier,
            allowed_leave_days_per_month
          FROM employee_payroll_attendance_policies WHERE employee_id=ANY($1::uuid[])`,[employeeIds]),
        client.query(`SELECT employee_id,effective_from::text AS effective_from,effective_to::text AS effective_to
          FROM employee_salary_profiles
          WHERE employee_id=ANY($1::uuid[]) AND effective_from<=$2::date
            AND (effective_to IS NULL OR effective_to>=$3::date)`,[employeeIds,monthEnd,monthStart])
      ]);
      const policiesByEmployee=new Map<string,(typeof policiesResult.rows)[number]>(
        policiesResult.rows.map(policy=>[String(policy.employee_id),policy] as const)
      );
      const profilesByEmployee=new Map<string,typeof profilesResult.rows>();
      for(const profile of profilesResult.rows){
        const employeeProfiles=profilesByEmployee.get(String(profile.employee_id));
        if(employeeProfiles)employeeProfiles.push(profile);
        else profilesByEmployee.set(String(profile.employee_id),[profile]);
      }

      // Convert reviewed attendance minutes into auditable payroll lines. Policy defaults
      // are 26 workdays x 8 hours; each employee can override the work pattern and rest-day rate.
      for (const item of salaryItems.rows) {
        const rawPolicy=policiesByEmployee.get(String(item.employee_id))??{work_days_per_month:26,daily_work_minutes:480,day_off_pay_amount:0,overtime_multiplier:1.5,allowed_leave_days_per_month:null};
        const rawEmployeeDays=(daysByEmployee.get(String(item.employee_id))??[]) as unknown as PayrollAttendanceDay[];
        const activeProfiles=profilesByEmployee.get(String(item.employee_id))??[];
        const salaryActiveDays=rawEmployeeDays.filter(day=>activeProfiles.some(profile=>
          day.date>=String(profile.effective_from).slice(0,10)&&(profile.effective_to===null||day.date<=String(profile.effective_to).slice(0,10))
        )).length;
        if(salaryActiveDays===0)throw new AppError("PAYROLL_SALARY_PROFILE_REQUIRED","لا توجد فترة راتب سارية لهذا الموظف داخل الشهر المحدد.",409);
        // payroll_items.base_salary is prorated by calendar days across salary-profile versions.
        // Prorate the denominator by the same active-day fraction so new hires and mid-month
        // salary changes retain the correct per-minute rate.
        const effectiveScheduledMinutes=Number(rawPolicy.work_days_per_month)*Number(rawPolicy.daily_work_minutes)*salaryActiveDays/daysInMonth;
        const employeeDays=rawEmployeeDays.map(day=>{
          const salaryActive=activeProfiles.some(profile=>day.date>=String(profile.effective_from).slice(0,10)&&(profile.effective_to===null||day.date<=String(profile.effective_to).slice(0,10)));
          if(salaryActive)return day;
          if(day.status==="NO_SCHEDULE_WITH_PUNCH"||day.status==="MISSING_PUNCH"||day.needsReview||Number(day.workedMinutes??0)>0)
            throw new AppError("PAYROLL_ATTENDANCE_OUTSIDE_SALARY_PROFILE","يوجد حضور أو بصمة خارج فترة سريان الراتب؛ راجع تاريخ سريان الراتب أو سوِّ الحركة قبل الاعتماد.",409);
          return {...day,status:"NOT_STARTED",needsReview:false,workedMinutes:0,lateMinutes:0,earlyMinutes:0,overtimeMinutes:0,paidPermissionMinutes:0,unpaidPermissionMinutes:0,isDayOff:false};
        });
        // Provisional guard: with the shared allowance configured, the month must be fully past
        // before approval, so rest consumption and payout reflect actual reviewed nonattendance only.
        const cairoToday=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Cairo",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
        try {
          assertLeaveAllowanceFinalizable({allowedLeaveDaysPerMonth:rawPolicy.allowed_leave_days_per_month===null||rawPolicy.allowed_leave_days_per_month===undefined?null:Number(rawPolicy.allowed_leave_days_per_month),monthEnd,today:cairoToday});
        } catch {
          throw new AppError("LEAVE_PAYOUT_EARLY_FINALIZATION","لا يمكن اعتماد مسير لموظف له رصيد راحة مشترك قبل اكتمال الشهر؛ اعتمد بعد نهايته حتى لا تتجمد مستحقات غير محسومة.",409);
        }
        let calculation;
        try {
          calculation=calculatePayrollAttendance({
            baseSalary:Number(item.base_salary),
            existingBonus:Number(item.bonus_amount),
            policy:{workDaysPerMonth:Number(rawPolicy.work_days_per_month),dailyWorkMinutes:Number(rawPolicy.daily_work_minutes),dayOffPayAmount:Number(rawPolicy.day_off_pay_amount),overtimeMultiplier:Number(rawPolicy.overtime_multiplier),allowedLeaveDaysPerMonth:rawPolicy.allowed_leave_days_per_month===null||rawPolicy.allowed_leave_days_per_month===undefined?null:Number(rawPolicy.allowed_leave_days_per_month),scheduledMinutes:effectiveScheduledMinutes},
            days:employeeDays
          });
        } catch(error) {
          const code=error instanceof Error?error.message:"ATTENDANCE_CALCULATION_INVALID";
          if(code==="ATTENDANCE_REVIEW_REQUIRED")throw new AppError(code,"لا يمكن احتساب المرتب قبل مراجعة أيام الحضور التي عليها ملاحظات.",409);
          if(code==="ATTENDANCE_ABSENCE_UNCONFIRMED")throw new AppError(code,"يوجد أيام عمل بلا بصمات لم تُسوَّ؛ سوِّها من مراجعة الحضور (إجازة مدفوعة أو غياب مؤكد) قبل اعتماد المسير.",409);
          if(code==="LEAVE_PAYOUT_PERIOD_UNRESOLVED")throw new AppError(code,"لا يمكن صرف بدل الرصيد غير المستخدم لفترة مرتب جزئية قبل اعتماد قاعدة واضحة لها.",409);
          if(code==="ATTENDANCE_MISSING_PUNCH")throw new AppError(code,"يوجد يوم ببصمة ناقصة؛ صحح البصمة أو سوِّ اليوم يدويًا قبل اعتماد المسير.",409);
          if(code==="ATTENDANCE_SCHEDULE_REQUIRED")throw new AppError(code,"يوجد يوم في الشهر بلا جدول وردية مضبوط؛ حدّد أيام العمل والراحة لكل موظف قبل اعتماد المسير.",409);
          if(code==="PAYROLL_ATTENDANCE_OUTSIDE_SALARY_PROFILE")throw new AppError(code,"يوجد حضور أو بصمة خارج فترة سريان الراتب؛ راجع تاريخ سريان الراتب أو سوِّ الحركة قبل الاعتماد.",409);
          if(code==="DAY_OFF_RATE_REQUIRED")throw new AppError(code,"يوجد عمل مسجل في يوم راحة، لكن لم يتم تحديد أجر اليوم الزيادة/الراحة لهذا الموظف.",409);
          throw new AppError("ATTENDANCE_CALCULATION_INVALID","تعذر احتساب مستحقات الحضور؛ راجع إعدادات الموظف وسجل الشهر.",422);
        }
        const policySnapshot={workDaysPerMonth:Number(rawPolicy.work_days_per_month),dailyWorkMinutes:Number(rawPolicy.daily_work_minutes),dayOffPayAmount:Number(rawPolicy.day_off_pay_amount),overtimeMultiplier:Number(rawPolicy.overtime_multiplier),allowedLeaveDaysPerMonth:rawPolicy.allowed_leave_days_per_month===null||rawPolicy.allowed_leave_days_per_month===undefined?null:Number(rawPolicy.allowed_leave_days_per_month),salaryActiveDays,scheduledMinutes:effectiveScheduledMinutes};
        if(calculation.deductionAmount>0)await client.query(`INSERT INTO payroll_adjustment_lines(payroll_item_id,line_type,description,amount,notes,created_by,source_key)
          VALUES($1,'DEDUCTION','خصم دقائق التأخير والانصراف المبكر والإذن غير المدفوع والغياب والإجازة غير المدفوعة',$2,$3,$4,'attendance:deduction')
          ON CONFLICT(payroll_item_id,source_key) WHERE source_key IS NOT NULL DO NOTHING`,
          [item.id,calculation.deductionAmount,`سعر الدقيقة ${calculation.minuteRate.toFixed(4)} ج.م؛ التأخير ${calculation.lateMinutes} د، الانصراف المبكر ${calculation.earlyMinutes} د، الإذن غير المدفوع ${calculation.unpaidPermissionMinutes} د، الغياب ${calculation.absenceMinutes} د، الإجازة غير المدفوعة ${calculation.unpaidLeaveMinutes} د.`,request.user!.userId]);
        if(calculation.overtimeBonus>0)await client.query(`INSERT INTO payroll_adjustment_lines(payroll_item_id,line_type,description,amount,notes,created_by,source_key)
          VALUES($1,'BONUS','مقابل الوقت الإضافي',$2,$3,$4,'attendance:overtime')
          ON CONFLICT(payroll_item_id,source_key) WHERE source_key IS NOT NULL DO NOTHING`,
          [item.id,calculation.overtimeBonus,`${calculation.overtimeMinutes} دقيقة × ${calculation.minuteRate.toFixed(4)} ج.م × معامل ${policySnapshot.overtimeMultiplier}.`,request.user!.userId]);
        if(calculation.dayOffBonus>0)await client.query(`INSERT INTO payroll_adjustment_lines(payroll_item_id,line_type,description,amount,notes,created_by,source_key)
          VALUES($1,'BONUS','مقابل العمل في أيام الراحة والإجازات',$2,$3,$4,'attendance:day-off')
          ON CONFLICT(payroll_item_id,source_key) WHERE source_key IS NOT NULL DO NOTHING`,
          [item.id,calculation.dayOffBonus,`${calculation.dayOffWorkedMinutes} دقيقة عمل؛ أجر اليوم الكامل ${policySnapshot.dayOffPayAmount} ج.م على أساس ${policySnapshot.dailyWorkMinutes} دقيقة.`,request.user!.userId]);
        if(calculation.leavePayoutAmount>0)await client.query(`INSERT INTO payroll_adjustment_lines(payroll_item_id,line_type,description,amount,notes,created_by,source_key)
          VALUES($1,'BONUS','بدل أيام الراحة والإجازة غير المستخدمة وأيام العمل الزيادة',$2,$3,$4,'attendance:leave-payout')
          ON CONFLICT(payroll_item_id,source_key) WHERE source_key IS NOT NULL DO NOTHING`,
          [item.id,calculation.leavePayoutAmount,`${calculation.leavePayoutDays} يوم × ${policySnapshot.dayOffPayAmount} ج.م؛ الحضور ${calculation.attendedDays} يوم، الراحة والإجازة المستخدمة من الرصيد ${calculation.restDaysUsed} يوم، الرصيد المشترك المحدد ${policySnapshot.allowedLeaveDaysPerMonth} يوم.`,request.user!.userId]);
        const totals=await client.query(`SELECT COALESCE(SUM(amount) FILTER(WHERE line_type='BONUS'),0) AS bonus,
          COALESCE(SUM(amount) FILTER(WHERE line_type='DEDUCTION'),0) AS deduction
          FROM payroll_adjustment_lines WHERE payroll_item_id=$1 AND status='ACTIVE'`,[item.id]);
        const bonus=Number(totals.rows[0].bonus),deduction=Number(totals.rows[0].deduction);
        if(Number(item.base_salary)+bonus<deduction+Number(item.advance_repayment_amount??0))
          throw new AppError("PAYROLL_NET_NEGATIVE","خصومات الحضور والبنود الأخرى أكبر من إجمالي المستحقات؛ راجع المسير قبل الاعتماد.",409);
        await client.query("UPDATE payroll_items SET bonus_amount=$1,deduction_amount=$2 WHERE id=$3",[bonus,deduction,item.id]);
        await client.query(`INSERT INTO payroll_attendance_calculations(payroll_item_id,calculation_data,captured_by)
          VALUES($1,$2::jsonb,$3) ON CONFLICT(payroll_item_id) DO NOTHING`,
          [item.id,JSON.stringify({month:monthLabel,policy:policySnapshot,...calculation}),request.user!.userId]);
        await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"calculate_attendance_pay",module:"payroll",entityType:"payroll_item",entityId:item.id,afterData:{policy:policySnapshot,...calculation},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      }
      }else{
        // Explicit "approve without attendance": no punches/schedules are read and no attendance
        // deduction or bonus is created. A calculation record flags the item, and an audit row names who chose it.
        for(const item of salaryItems.rows){
          await client.query(`INSERT INTO payroll_attendance_calculations(payroll_item_id,calculation_data,captured_by)
            VALUES($1,$2::jsonb,$3) ON CONFLICT(payroll_item_id) DO NOTHING`,
            [item.id,JSON.stringify({month:monthLabel,mode:"ATTENDANCE_NOT_APPLIED",note:"اعتماد بدون احتساب الحضور بقرار المسؤول"}),request.user!.userId]);
          await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"approve_payroll_without_attendance",module:"payroll",entityType:"payroll_item",entityId:item.id,afterData:{month:monthLabel,attendanceApplied:false},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
        }
      }

      const salaryItemsForPosting = await client.query(`SELECT i.id,i.employee_id,i.base_salary,i.bonus_amount,i.deduction_amount,
          i.advance_repayment_amount,i.net_amount,
          (i.base_salary+i.bonus_amount-i.deduction_amount) AS salary_expense_amount,i.accounting_expense_id,e.full_name
        FROM payroll_items i JOIN employees e ON e.id=i.employee_id WHERE i.id=ANY($1::uuid[]) ORDER BY i.employee_id FOR UPDATE OF i`, [approvingItemIds]);
      for (const item of salaryItemsForPosting.rows) {
        const grossSalary=Number(item.salary_expense_amount);
        if(grossSalary< -0.0001)throw new AppError("PAYROLL_NET_NEGATIVE","إجمالي الراتب بعد البونص والخصومات لا يمكن أن يكون بالسالب",409);
        if(grossSalary>0&&!item.accounting_expense_id){
          const expense = await client.query(`INSERT INTO accounting_expenses(order_id,category,description,amount,expense_date,payment_method,created_by,expense_type)
            VALUES(NULL,'SALARIES',$1,$2,$3::date,'PAYROLL',$4,'ADMINISTRATIVE') RETURNING id`,
            [`راتب شهر ${monthLabel} - ${item.full_name}`,grossSalary,period.rows[0].period_month,request.user!.userId]);
          await client.query("UPDATE payroll_items SET accounting_expense_id=$1 WHERE id=$2", [expense.rows[0].id,item.id]);
        }
        // Base salary is posted once per payroll item. Each named bonus/deduction
        // gets its own source-linked ledger entry so employee balances can be audited
        // back to the exact line printed on the payslip.
        if(Number(item.base_salary)>0){
          await client.query(
            `INSERT INTO employee_earnings_ledger(employee_id,entry_type,credit_amount,created_by,notes,payroll_item_id)
             VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)
             ON CONFLICT (payroll_item_id) WHERE payroll_item_id IS NOT NULL DO NOTHING`,
            [item.employee_id,Number(item.base_salary),request.user!.userId,`الراتب الأساسي لشهر ${monthLabel}`,item.id]
          );
        }
        const adjustmentLines=await client.query(
          `SELECT id,line_type,description,amount FROM payroll_adjustment_lines
            WHERE payroll_item_id=$1 AND status='ACTIVE' ORDER BY created_at,id`,[item.id]
        );
        for(const line of adjustmentLines.rows){
          if(line.line_type==="BONUS"){
            await client.query(
              `INSERT INTO employee_earnings_ledger(employee_id,entry_type,credit_amount,created_by,notes,payroll_adjustment_line_id)
               VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)
               ON CONFLICT (payroll_adjustment_line_id) WHERE payroll_adjustment_line_id IS NOT NULL DO NOTHING`,
              [item.employee_id,Number(line.amount),request.user!.userId,`مكافأة راتب شهر ${monthLabel}: ${line.description}`,line.id]
            );
          }else{
            await client.query(
              `INSERT INTO employee_earnings_ledger(employee_id,entry_type,debit_amount,created_by,notes,payroll_adjustment_line_id)
               VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)
               ON CONFLICT (payroll_adjustment_line_id) WHERE payroll_adjustment_line_id IS NOT NULL DO NOTHING`,
              [item.employee_id,Number(line.amount),request.user!.userId,`خصم راتب شهر ${monthLabel}: ${line.description}`,line.id]
            );
          }
        }

        // A zero take-home payroll is a non-cash settlement: the salary entitlement
        // is fully consumed by advance recovery. Commit the advance repayments now,
        // clear the employee ledger with a source-keyed debit, and never touch cash custody.
        const netAmount=Number(item.net_amount);
        const advanceAmount=Number(item.advance_repayment_amount??0);
        if(netAmount<=0.0001 && advanceAmount>0.0001){
          if(Math.abs(grossSalary-advanceAmount)>0.01)
            throw new AppError("ZERO_NET_ADVANCE_RECONCILIATION_MISMATCH","صافي الراتب صفر لكن إجمالي السلف لا يساوي مستحق الراتب بعد الخصومات؛ راجع مفردات المسير قبل الاعتماد.",409);
          const deductions=await client.query(
            `SELECT d.*,a.amount AS advance_amount,a.code AS advance_code,a.repayment_status
               FROM payroll_advance_deductions d
               JOIN advance_requests a ON a.id=d.advance_id
              WHERE d.payroll_item_id=$1
              ORDER BY a.id FOR UPDATE OF a`,[item.id]
          );
          const allocated=deductions.rows.reduce((sum,row)=>sum+Number(row.amount),0);
          if(Math.abs(allocated-advanceAmount)>0.01)
            throw new AppError("ZERO_NET_ADVANCE_ALLOCATION_MISMATCH","تفاصيل أقساط السلف لا تطابق إجمالي السداد المحسوب؛ لم يتم اعتماد المسير.",409);
          for(const deduction of deductions.rows){
            const prior=await client.query("SELECT id,amount FROM advance_repayments WHERE source_payroll_item_id=$1 AND advance_id=$2",[item.id,deduction.advance_id]);
            if(prior.rowCount){
              if(Math.abs(Number(prior.rows[0].amount)-Number(deduction.amount))>0.01)
                throw new AppError("ADVANCE_REPAYMENT_CONFLICT","يوجد سداد سابق مختلف لنفس قسط السلفة؛ راجع الحسابات.",409);
              continue;
            }
            if(deduction.repayment_status!=="OPEN")
              throw new AppError("ADVANCE_NOT_OPEN","إحدى السلف المحجوزة في المسير لم تعد مفتوحة؛ راجع الحسابات.",409);
            const repaid=await client.query("SELECT COALESCE(SUM(ar.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='ADVANCE_REPAYMENT' AND rl.source_id=ar.id),0)),0) AS amount FROM advance_repayments ar WHERE ar.advance_id=$1",[deduction.advance_id]);
            const balance=Number(deduction.advance_amount)-Number(repaid.rows[0].amount);
            if(Number(deduction.amount)>balance+0.0001)
              throw new AppError("ADVANCE_BALANCE_CHANGED","تغير رصيد إحدى السلف؛ أعد مراجعة المسير قبل الاعتماد.",409);
            const repayment=await client.query(
              `INSERT INTO advance_repayments(advance_id,amount,repayment_type,payment_date,notes,created_by,source_payroll_item_id)
               VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
              [deduction.advance_id,deduction.amount,deduction.repayment_type,monthEnd,
               `تسوية قسط سلفة ${deduction.advance_code} من راتب بصافي صفر`,request.user!.userId,item.id]
            );
            await client.query(
              `INSERT INTO employee_earnings_ledger(employee_id,entry_type,credit_amount,advance_repayment_id,created_by,notes)
               VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)
               ON CONFLICT (advance_repayment_id) WHERE advance_repayment_id IS NOT NULL DO NOTHING`,
              [item.employee_id,deduction.amount,repayment.rows[0].id,request.user!.userId,
               `سداد قسط سلفة ${deduction.advance_code} بالتسوية غير النقدية للراتب`]
            );
            const nextBalance=balance-Number(deduction.amount);
            await client.query("UPDATE advance_requests SET repayment_status=$1,updated_at=now() WHERE id=$2",
              [nextBalance<=0.0001?"SETTLED":"OPEN",deduction.advance_id]);
            await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,
              action:"payroll_zero_net_advance_repayment",module:"advances",entityType:"advance_request",
              entityId:deduction.advance_id,metadata:{payrollItemId:item.id,amount:Number(deduction.amount),
                remaining:Math.max(0,nextBalance),settlementType:"ZERO_NET_NON_CASH"},
              ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
          }
          await client.query(
            `INSERT INTO employee_earnings_ledger(employee_id,entry_type,debit_amount,created_by,notes,payroll_advance_offset_item_id)
             VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)
             ON CONFLICT (payroll_advance_offset_item_id) WHERE payroll_advance_offset_item_id IS NOT NULL DO NOTHING`,
            [item.employee_id,grossSalary,request.user!.userId,
             `تسوية مستحق راتب شهر ${monthLabel} بالكامل مقابل السلف - دون صرف نقدي`,item.id]
          );
          await client.query("UPDATE payroll_items SET status='PAID' WHERE id=$1",[item.id]);
          await client.query(
            `INSERT INTO user_notifications(user_id,type,title,message,entity_type,entity_id)
             SELECT u.id,'PAYROLL_PAYMENT_RECORDED','تمت تسوية راتبك دون صرف نقدي',
               'تمت تسوية صافي راتب شهر ' || $2::text || ' بالكامل مقابل أقساط السلف المستحقة، دون حركة نقدية.',
               'payroll_item',$1::uuid
               FROM users u WHERE u.employee_id=$3 AND u.is_active=TRUE`,
            [item.id,monthLabel,item.employee_id]
          );
          await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,
            action:"settle_zero_net_payroll",module:"payroll",entityType:"payroll_item",entityId:item.id,
            afterData:{status:"PAID",netAmount:0,advanceRepaymentAmount:advanceAmount,
              grossSalary,settlementType:"ZERO_NET_NON_CASH"},
            ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
        }else if(netAmount<=0.0001){
          // A zero-net item fully consumed by named payroll deductions is settled as well.
          await client.query("UPDATE payroll_items SET status='PAID' WHERE id=$1",[item.id]);
        }
      }
      // Positive net balances remain reserved until a real payment is recorded.
      await client.query("UPDATE payroll_items SET approval_status='APPROVED',approved_at=now(),approved_by=$1 WHERE id=ANY($2::uuid[])",[request.user!.userId,approvingItemIds]);
      const remainingDrafts = await client.query("SELECT COUNT(*)::int AS count FROM payroll_items WHERE period_id=$1 AND approval_status<>'APPROVED'",[id]);
      // The period becomes APPROVED only when no draft item remains; a partly approved period stays DRAFT.
      const updated = Number(remainingDrafts.rows[0].count)===0
        ? await client.query("UPDATE payroll_periods SET status='APPROVED',approved_by=$1,approved_at=now() WHERE id=$2 RETURNING *", [request.user!.userId,id])
        : await client.query("SELECT * FROM payroll_periods WHERE id=$1",[id]);
      await client.query(
        `INSERT INTO user_notifications(user_id,type,title,message,entity_type,entity_id)
         SELECT DISTINCT u.id,'PAYROLL_APPROVED','تم اعتماد راتبك',
           'تم اعتماد راتبك لشهر ' || $2::text || '. راجع حسابك لمتابعة مستحقاتك.',
           'payroll_period',$1::uuid
         FROM payroll_items i JOIN users u ON u.employee_id=i.employee_id
         WHERE i.id=ANY($3::uuid[]) AND u.is_active=TRUE`,
        [id,monthLabel,approvingItemIds]
      );
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:onlyItemId?"approve_item":"approve",module:"payroll",entityType:"payroll_period",entityId:id,beforeData:period.rows[0],afterData:updated.rows[0],metadata:{approvedItemIds:approvingItemIds,partial:Number(remainingDrafts.rows[0].count)>0},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return updated.rows[0];
    })}catch(error){
      // A concurrent approval/attendance edit aborts this serializable transaction; nothing was posted.
      if((error as {code?:string}).code==="40001")throw new AppError("PAYROLL_APPROVAL_CONFLICT","تم تغيير بيانات الحضور أو المسير أثناء الاعتماد؛ لم يُسجل شيء. أعد المحاولة.",409);
      throw error;
    }})();
    return { data: result };
  };

  app.post("/api/payroll/periods/:id/approve", { preHandler: [authenticateRequest, requirePermission("payroll.approve")] }, async request => {
    const id = (request.params as {id:string}).id;
    return runPayrollApproval(request,id,null,approveBodyIgnoresAttendance(request.body));
  });

  // Approve one employee's salary only. The period stays a draft for everyone else.
  app.post("/api/payroll/items/:id/approve", { preHandler: [authenticateRequest, requirePermission("payroll.approve")] }, async request => {
    const itemId = (request.params as {id:string}).id;
    if(!z.string().uuid().safeParse(itemId).success)throw new AppError("VALIDATION_ERROR","معرف بند الراتب غير صحيح",422);
    let periodId:string;
    try{
      const found=await pool.query("SELECT i.period_id,i.approval_status FROM payroll_items i WHERE i.id=$1",[itemId]);
      if(!found.rowCount)throw new AppError("PAYROLL_ITEM_NOT_FOUND","بند الراتب غير موجود",404);
      if(found.rows[0].approval_status==="APPROVED")throw new AppError("PAYROLL_ITEM_ALREADY_APPROVED","راتب هذا الموظف معتمد بالفعل",409);
      periodId=String(found.rows[0].period_id);
      return await runPayrollApproval(request,periodId,itemId,approveBodyIgnoresAttendance(request.body));
    }catch(error){
      if((error as {code?:string}).code==="42703")throw new AppError("PAYROLL_ITEM_APPROVAL_MIGRATION_REQUIRED","اعتماد موظف واحد يحتاج تشغيل تحديث قاعدة البيانات أولًا؛ لم يتم اعتماد أي راتب.",409);
      throw error;
    }
  });

  // Reopen one approved item that was never paid, so it can be approved again (for example without attendance).
  // The derived approval effects are removed in one transaction and a full pre-image is kept in the audit log.
  app.post("/api/payroll/items/:id/reopen", { preHandler: [authenticateRequest, requirePermission("payroll.approve")] }, async request => {
    const itemId=(request.params as {id:string}).id;
    const body=z.object({reason:z.string().trim().min(3).max(500)}).safeParse(request.body);
    if(!z.string().uuid().safeParse(itemId).success||!body.success)throw new AppError("VALIDATION_ERROR","اكتب سبب إعادة الفتح",422);
    return withTransaction(async client=>{
      await client.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
      const found=await client.query(`SELECT i.*,p.status AS period_status,p.period_month FROM payroll_items i JOIN payroll_periods p ON p.id=i.period_id WHERE i.id=$1 FOR UPDATE OF i,p`,[itemId]);
      if(!found.rowCount)throw new AppError("PAYROLL_ITEM_NOT_FOUND","بند الراتب غير موجود",404);
      const item=found.rows[0];
      if(item.approval_status!=="APPROVED")throw new AppError("PAYROLL_ITEM_NOT_APPROVED","راتب هذا الموظف غير معتمد أصلًا",409);
      if(item.period_status!=="DRAFT")throw new AppError("PAYROLL_PERIOD_LOCKED","المسير معتمد بالكامل؛ لا يمكن إعادة فتح بند منه",409);
      await assertAccountingMonthOpen(client,pgDateKey(item.period_month));
      const [pay,rep,ded]=await Promise.all([
        client.query("SELECT 1 FROM payroll_payments WHERE payroll_item_id=$1 LIMIT 1",[itemId]),
        client.query("SELECT 1 FROM advance_repayments WHERE source_payroll_item_id=$1 LIMIT 1",[itemId]),
        client.query("SELECT 1 FROM payroll_advance_deductions WHERE payroll_item_id=$1 LIMIT 1",[itemId])
      ]);
      if(pay.rowCount||item.status!=="UNPAID")throw new AppError("PAYROLL_ITEM_HAS_PAYMENTS","تم صرف أو تسوية جزء من هذا الراتب؛ لا يمكن إعادة فتحه",409);
      if(rep.rowCount||ded.rowCount||Number(item.advance_repayment_amount??0)>0)throw new AppError("PAYROLL_ITEM_HAS_ADVANCE","على هذا الراتب قسط سلفة؛ لا يمكن إعادة فتحه",409);
      const lines=await client.query("SELECT * FROM payroll_adjustment_lines WHERE payroll_item_id=$1 ORDER BY created_at,id",[itemId]);
      const lineIds=lines.rows.map(r=>r.id);
      const ledger=await client.query("SELECT * FROM employee_earnings_ledger WHERE payroll_item_id=$1 OR payroll_adjustment_line_id=ANY($2::uuid[])",[itemId,lineIds]);
      if(ledger.rows.some(r=>r.payroll_payment_id||r.financial_reversal_id||r.advance_repayment_id))throw new AppError("PAYROLL_ITEM_HAS_PAYMENTS","للراتب حركات مالية لاحقة؛ لا يمكن إعادة فتحه",409);
      const expense=item.accounting_expense_id?await client.query("SELECT * FROM accounting_expenses WHERE id=$1",[item.accounting_expense_id]):{rows:[],rowCount:0};
      const calc=await client.query("SELECT * FROM payroll_attendance_calculations WHERE payroll_item_id=$1",[itemId]);
      const snaps=await client.query("SELECT payroll_item_id,attendance_date,snapshot_data FROM payroll_attendance_snapshots WHERE payroll_item_id=$1 ORDER BY attendance_date",[itemId]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"reopen_approved_payroll_item",module:"payroll",entityType:"payroll_item",entityId:itemId,
        beforeData:{item,expense:expense.rows[0]??null,ledger:ledger.rows,adjustmentLines:lines.rows,attendanceCalculation:calc.rows[0]??null,snapshotDays:snaps.rowCount,snapshots:snaps.rows},
        metadata:{reason:body.data.reason},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      // Unapprove first: the snapshot guard only allows changes on unapproved items.
      await client.query("UPDATE payroll_items SET approval_status='DRAFT',approved_at=NULL,approved_by=NULL,accounting_expense_id=NULL WHERE id=$1",[itemId]);
      await client.query("DELETE FROM employee_earnings_ledger WHERE payroll_item_id=$1 OR payroll_adjustment_line_id=ANY($2::uuid[])",[itemId,lineIds]);
      if(item.accounting_expense_id)await client.query("DELETE FROM accounting_expenses WHERE id=$1",[item.accounting_expense_id]);
      await client.query("DELETE FROM payroll_attendance_snapshots WHERE payroll_item_id=$1",[itemId]);
      await client.query("DELETE FROM payroll_attendance_calculations WHERE payroll_item_id=$1",[itemId]);
      await client.query("DELETE FROM payroll_adjustment_lines WHERE payroll_item_id=$1 AND source_key LIKE 'attendance:%'",[itemId]);
      // Remove exactly what the attendance calculation added; manual lines and the item's own deduction rules stay.
      const removed=lines.rows.filter(r=>r.status==="ACTIVE"&&String(r.source_key??"").startsWith("attendance:"));
      const sum=(t:string)=>removed.filter(r=>r.line_type===t).reduce((n,r)=>n+Number(r.amount),0);
      const updated=await client.query("UPDATE payroll_items SET bonus_amount=GREATEST(bonus_amount-$1,0),deduction_amount=GREATEST(deduction_amount-$2,0) WHERE id=$3 RETURNING *",[sum("BONUS"),sum("DEDUCTION"),itemId]);
      return {data:updated.rows[0]};
    });
  });

  app.get("/api/payroll/custody-holders", { preHandler: [authenticateRequest, requirePermission("payroll.pay")] }, async request => {
    const q=request.query as {date?:string};
    const parsedDate=z.string().date().safeParse(q.date??new Date().toISOString().slice(0,10));
    if(!parsedDate.success)throw new AppError("VALIDATION_ERROR","تاريخ العهدة غير صحيح",422);
    const result=await pool.query(`SELECT e.id,e.code,e.full_name,
        COALESCE(SUM(CASE WHEN c.direction='IN' THEN c.amount ELSE -c.amount END),0) AS balance
      FROM employees e
      LEFT JOIN cash_custody_transactions c ON c.employee_id=e.id AND c.transaction_date <= $1::date
      WHERE e.is_active=TRUE
      GROUP BY e.id,e.code,e.full_name
      ORDER BY e.full_name`,[parsedDate.data]);
    return {data:result.rows};
  });

  app.post("/api/payroll/items/:id/payments", { preHandler: [authenticateRequest, requirePermission("payroll.pay")] }, async (request, reply) => {
    const id = (request.params as {id:string}).id;
    const parsed = paymentSchema.safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات صرف الراتب غير صحيحة", 422);
    const settlementSource=parsed.data.settlementSource??"CURRENT_CUSTODY";
    if(settlementSource==="PREVIOUS_CUSTODY"&&parsed.data.paymentMethod!=="CASH")
      throw new AppError("PREVIOUS_CUSTODY_CASH_ONLY","التسوية من عهدة سابقة مخصصة للصرف النقدي فقط",422);
    const fromCustody=settlementSource==="PREVIOUS_CUSTODY"?false:(parsed.data.fromCustody ?? (parsed.data.paymentMethod==="CASH"));
    const custodyEmployeeId=fromCustody ? (parsed.data.custodyEmployeeId ?? request.user!.employeeId) : null;
    if(fromCustody && parsed.data.paymentMethod!=="CASH")throw new AppError("CUSTODY_CASH_ONLY","لا يمكن تسجيل تحويل أو محفظة كحركة صرف من عهدة نقدية؛ اختر النقدي أو ألغِ ربط العهدة",422);
    const result = await withTransaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('payroll-payment:' || $1))", [parsed.data.idempotencyKey]);
      const paymentDate=parsed.data.paymentDate??new Date().toISOString().slice(0,10);
      const fingerprint=JSON.stringify({
        payrollItemId:id,
        paidByUserId:request.user!.userId,
        amount:parsed.data.amount,
        paymentDate,
        paymentMethod:parsed.data.paymentMethod??null,
        reference:parsed.data.reference??null,
        notes:parsed.data.notes??null,
        fromCustody,
        custodyEmployeeId,
        settlementSource
      });
      const prior=await client.query(
        `SELECT pp.id,pp.payroll_item_id,pp.amount,pp.payment_date,pp.payment_method,pp.reference,pp.notes,pp.paid_by,pp.created_at,
                pp.idempotency_fingerprint,i.net_amount,i.status AS item_status
           FROM payroll_payments pp JOIN payroll_items i ON i.id=pp.payroll_item_id
          WHERE pp.idempotency_key=$1 LIMIT 1`,
        [parsed.data.idempotencyKey]
      );
      if(prior.rowCount){
        const saved=prior.rows[0];
        if(saved.payroll_item_id!==id||saved.idempotency_fingerprint!==fingerprint)
          throw new AppError("IDEMPOTENCY_KEY_REUSED","مفتاح العملية مستخدم مع بيانات صرف راتب مختلفة",409);
        const paid=await client.query("SELECT COALESCE(SUM(pp.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='PAYROLL_PAYMENT' AND rl.source_id=pp.id),0)),0) AS amount FROM payroll_payments pp WHERE pp.payroll_item_id=$1",[id]);
        const paidAmount=Number(paid.rows[0].amount);
        const payment={id:saved.id,payroll_item_id:saved.payroll_item_id,amount:saved.amount,payment_date:saved.payment_date,payment_method:saved.payment_method,reference:saved.reference,notes:saved.notes,paid_by:saved.paid_by,created_at:saved.created_at};
        const netAmount=Number(saved.net_amount);
        const itemStatus=saved.item_status;
        return {payment,paidAmount,remainingAmount:Math.max(0,netAmount-paidAmount),status:itemStatus,replayed:true};
      }
      await assertAccountingPeriodOpen(client,paymentDate);
      const item = await client.query("SELECT i.*,p.status AS period_status FROM payroll_items i JOIN payroll_periods p ON p.id=i.period_id WHERE i.id=$1 FOR UPDATE OF i,p", [id]);
      if (!item.rowCount) throw new AppError("PAYROLL_ITEM_NOT_FOUND", "بند الراتب غير موجود", 404);
      if (!itemApproved(item.rows[0])) throw new AppError("PAYROLL_NOT_APPROVED", "يجب اعتماد مسير الرواتب قبل الصرف", 409);
      const paid = await client.query("SELECT COALESCE(SUM(pp.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='PAYROLL_PAYMENT' AND rl.source_id=pp.id),0)),0) AS amount FROM payroll_payments pp WHERE pp.payroll_item_id=$1", [id]);
      const remaining = Number(item.rows[0].net_amount)-Number(paid.rows[0].amount);
      if (parsed.data.amount > remaining + 0.0001) throw new AppError("PAYROLL_OVERPAYMENT", "مبلغ الصرف أكبر من الراتب المتبقي", 409);
      const newPaid = Number(paid.rows[0].amount)+parsed.data.amount;
      const status = newPaid >= Number(item.rows[0].net_amount)-0.0001 ? "PAID" : "PARTIAL";
      const advanceDeductions = status==="PAID" ? await client.query(
        `SELECT d.*,a.amount AS advance_amount,a.code AS advance_code,a.repayment_status
           FROM payroll_advance_deductions d
           JOIN advance_requests a ON a.id=d.advance_id
          WHERE d.payroll_item_id=$1
          ORDER BY a.id FOR UPDATE OF a`,[id]
      ) : {rows:[] as any[]};
      let committedAdvanceRepayment=0;
      for(const deduction of advanceDeductions.rows){
        const prior=await client.query("SELECT ar.id FROM advance_repayments ar WHERE ar.source_payroll_item_id=$1 AND ar.advance_id=$2 AND ar.amount>COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='ADVANCE_REPAYMENT' AND rl.source_id=ar.id),0)+0.0001",[id,deduction.advance_id]);
        if(prior.rowCount)continue;
        if(deduction.repayment_status!=="OPEN")throw new AppError("ADVANCE_NOT_OPEN","السلفة المرتبطة بالراتب لم تعد مفتوحة؛ راجع المسير قبل الصرف",409);
        const repaid=await client.query("SELECT COALESCE(SUM(ar.amount-COALESCE((SELECT SUM(rl.amount) FROM financial_reversal_lines rl WHERE rl.source_type='ADVANCE_REPAYMENT' AND rl.source_id=ar.id),0)),0) AS amount FROM advance_repayments ar WHERE ar.advance_id=$1",[deduction.advance_id]);
        const remaining=Number(deduction.advance_amount)-Number(repaid.rows[0].amount);
        if(Number(deduction.amount)>remaining+0.0001)throw new AppError("ADVANCE_BALANCE_CHANGED","تغير رصيد السلفة؛ أعد مراجعة مسير الرواتب قبل الصرف",409);
        const repayment=await client.query(
          `INSERT INTO advance_repayments(advance_id,amount,repayment_type,payment_date,notes,created_by,source_payroll_item_id)
           VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [deduction.advance_id,deduction.amount,deduction.repayment_type,paymentDate,`خصم قسط سلفة ${deduction.advance_code} عند صرف الراتب`,request.user!.userId,id]
        );
        await client.query(
          `INSERT INTO employee_earnings_ledger(employee_id,entry_type,credit_amount,advance_repayment_id,created_by,notes)
           VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)
           ON CONFLICT (advance_repayment_id) WHERE advance_repayment_id IS NOT NULL DO NOTHING`,
          [item.rows[0].employee_id,deduction.amount,repayment.rows[0].id,request.user!.userId,`سداد قسط سلفة ${deduction.advance_code} من مستحقات الراتب`]
        );
        const next=remaining-Number(deduction.amount);
        await client.query("UPDATE advance_requests SET repayment_status=$1,updated_at=now() WHERE id=$2",[next<=0.0001?"SETTLED":"OPEN",deduction.advance_id]);
        committedAdvanceRepayment+=Number(deduction.amount);
        await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"payroll_repayment",module:"advances",entityType:"advance_request",entityId:deduction.advance_id,metadata:{payrollItemId:id,amount:Number(deduction.amount),remaining:Math.max(0,next)},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      }
      if(fromCustody && !custodyEmployeeId)throw new AppError("CUSTODY_EMPLOYEE_REQUIRED","اختر الموظف صاحب العهدة التي سيتم الصرف منها",409);
      if(fromCustody){
        const holder=await client.query("SELECT id FROM employees WHERE id=$1 AND is_active=TRUE FOR UPDATE",[custodyEmployeeId]);
        if(!holder.rowCount)throw new AppError("CUSTODY_EMPLOYEE_NOT_FOUND","صاحب العهدة غير موجود أو غير نشط",409);
        const custodyBalance=await client.query(
          "SELECT COALESCE(SUM(CASE WHEN direction='IN' THEN amount ELSE -amount END),0) AS balance FROM cash_custody_transactions WHERE employee_id=$1 AND transaction_date<=$2::date",
          [custodyEmployeeId,paymentDate]
        );
        const requiredCustodyAmount=parsed.data.amount+committedAdvanceRepayment;
        if(requiredCustodyAmount>Number(custodyBalance.rows[0]?.balance??0)+0.0001)throw new AppError("INSUFFICIENT_CASH_CUSTODY_BALANCE","رصيد عهدة الموظف المختار لا يكفي لإجمالي الصرف والتسوية؛ لم يتم تسجيل أي حركة",409);
      }
      if(parsed.data.paymentMethod==="CASH" && !fromCustody && settlementSource!=="PREVIOUS_CUSTODY")throw new AppError("CASH_CUSTODY_REQUIRED","الصرف النقدي يجب أن يكون مرتبطًا بعهدة موظف محددة أو مسجلًا كتسوية من عهدة سابقة",422);
      const payment = await client.query("INSERT INTO payroll_payments(payroll_item_id,amount,payment_date,payment_method,settlement_source,reference,notes,paid_by,idempotency_key,idempotency_fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,payroll_item_id,amount,payment_date,payment_method,settlement_source,reference,notes,paid_by,created_at",
        [id,parsed.data.amount,paymentDate,parsed.data.paymentMethod??null,settlementSource,parsed.data.reference??null,parsed.data.notes??null,request.user!.userId,parsed.data.idempotencyKey,fingerprint]);
      if(committedAdvanceRepayment>0)await client.query("UPDATE advance_repayments SET source_payroll_payment_id=$1 WHERE source_payroll_item_id=$2 AND source_payroll_payment_id IS NULL",[payment.rows[0].id,id]);
      let custodyIn=null;
      if(fromCustody && committedAdvanceRepayment>0)custodyIn=await client.query(
        "INSERT INTO cash_custody_transactions(employee_id,direction,amount,transaction_date,description,notes,source_type,source_id,created_by) VALUES($1,'IN',$2,$3::date,$4,$5,'PAYROLL_ADVANCE_REPAYMENT_OFFSET',$6,$7) RETURNING id",
        [custodyEmployeeId,committedAdvanceRepayment,paymentDate,"استرداد سلف من مستحقات الراتب",`خصم سلف إجمالي ${committedAdvanceRepayment.toFixed(2)} ج.م`,payment.rows[0].id,request.user!.userId]
      );
      let custodyOut=null;
      if(fromCustody)custodyOut=await client.query(
        "INSERT INTO cash_custody_transactions(employee_id,direction,amount,transaction_date,description,notes,source_type,source_id,created_by) VALUES($1,'OUT',$2,$3::date,$4,$5,'PAYROLL_PAYMENT',$6,$7) RETURNING id",
        [custodyEmployeeId,parsed.data.amount+committedAdvanceRepayment,paymentDate,"صرف راتب الموظف "+item.rows[0].employee_id,committedAdvanceRepayment>0?`إجمالي التسوية النقدية ${(parsed.data.amount+committedAdvanceRepayment).toFixed(2)}؛ صافي النقد المدفوع ${parsed.data.amount.toFixed(2)}`:parsed.data.notes??null,payment.rows[0].id,request.user!.userId]
      );

      await client.query(
        `INSERT INTO employee_earnings_ledger(employee_id,entry_type,debit_amount,created_by,notes,payroll_payment_id)
         VALUES($1,'ADJUSTMENT',$2,$3,$4,$5)
         ON CONFLICT (payroll_payment_id) WHERE payroll_payment_id IS NOT NULL DO NOTHING`,
        [item.rows[0].employee_id,parsed.data.amount+committedAdvanceRepayment,request.user!.userId,
          committedAdvanceRepayment>0?`تسوية إجمالي راتب بعد خصم السلف - دفعة ${payment.rows[0].id}`:`صرف راتب - دفعة ${payment.rows[0].id}`,payment.rows[0].id]
      );
      await client.query("UPDATE payroll_items SET status=$1 WHERE id=$2", [status,id]);
      await client.query(
        `INSERT INTO user_notifications(user_id,type,title,message,entity_type,entity_id)
         SELECT u.id,'PAYROLL_PAYMENT_RECORDED',$2,$3,'payroll_item',$4::uuid
           FROM users u WHERE u.employee_id=$1 AND u.is_active=TRUE`,
        [item.rows[0].employee_id,status==="PAID"?"تم صرف راتبك بالكامل":"تم تسجيل دفعة من راتبك",
          status==="PAID"?"تم تسجيل صرف مستحقات راتبك بالكامل.":"تم تسجيل دفعة راتب جديدة بمبلغ "+parsed.data.amount.toFixed(2)+" ج.م.",id]
      );
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"payment",module:"payroll",entityType:"payroll_payment",entityId:payment.rows[0].id,afterData:payment.rows[0],metadata:{settlementSource,committedAdvanceRepayment,fromCustody,custodyEmployeeId,cashCustodyOutId:custodyOut?.rows[0]?.id??null,cashCustodyInId:custodyIn?.rows[0]?.id??null},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return { payment:payment.rows[0], paidAmount:newPaid, remainingAmount:Math.max(0,Number(item.rows[0].net_amount)-newPaid), status, replayed:false };
    });
    const {replayed,...responseData}=result;
    return reply.code(replayed?200:201).send({ data: responseData });
  });

  app.get("/api/payroll/items/:id/adjustments", { preHandler: [authenticateRequest, requirePermission("payroll.view")] }, async request => {
    const id = (request.params as {id:string}).id;
    const result = await pool.query(`SELECT l.*,u.username AS created_by_username,v.username AS voided_by_username
      FROM payroll_adjustment_lines l
      LEFT JOIN users u ON u.id=l.created_by
      LEFT JOIN users v ON v.id=l.voided_by
      WHERE l.payroll_item_id=$1 ORDER BY l.created_at,l.id`,[id]);
    return {data:result.rows};
  });

  app.post("/api/payroll/items/:id/adjustments", { preHandler: [authenticateRequest, requirePermission("payroll.manage")] }, async (request,reply) => {
    const id=(request.params as {id:string}).id;
    const parsed=z.object({
      lineType:z.enum(["BONUS","DEDUCTION"]),
      description:z.string().trim().min(2).max(240),
      amount:z.number().positive().max(100000000),
      notes:z.string().trim().max(1000).nullable().optional()
    }).safeParse(request.body);
    if(!parsed.success) throw new AppError("VALIDATION_ERROR","أدخل نوع البند والبيان والمبلغ بصورة صحيحة",422);
    const result=await withTransaction(async client=>{
      const item=await client.query(`SELECT i.*,p.status AS period_status,p.period_month
        FROM payroll_items i JOIN payroll_periods p ON p.id=i.period_id
        WHERE i.id=$1 FOR UPDATE OF i,p`,[id]);
      if(!item.rowCount) throw new AppError("PAYROLL_ITEM_NOT_FOUND","بند الراتب غير موجود",404);
      if(itemApproved(item.rows[0])) throw new AppError("PAYROLL_PERIOD_LOCKED","لا يمكن تعديل بنود مسير معتمد",409);
      const month=pgDateKey(item.rows[0].period_month);
      await assertAccountingMonthOpen(client,month);
      const line=await client.query(`INSERT INTO payroll_adjustment_lines(payroll_item_id,line_type,description,amount,notes,created_by)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,[id,parsed.data.lineType,parsed.data.description,parsed.data.amount,parsed.data.notes??null,request.user!.userId]);
      const totals=await client.query(`SELECT
        COALESCE(SUM(amount) FILTER(WHERE line_type='BONUS'),0) AS bonus,
        COALESCE(SUM(amount) FILTER(WHERE line_type='DEDUCTION'),0) AS deduction
        FROM payroll_adjustment_lines WHERE payroll_item_id=$1 AND status='ACTIVE'`,[id]);
      const bonus=Number(totals.rows[0].bonus), deduction=Number(totals.rows[0].deduction);
      if(Number(item.rows[0].base_salary)+bonus < deduction+Number(item.rows[0].advance_repayment_amount??0))
        throw new AppError("PAYROLL_NET_NEGATIVE","إجمالي الخصومات والسلف أكبر من الراتب والمكافآت",422);
      await client.query("UPDATE payroll_items SET bonus_amount=$1,deduction_amount=$2 WHERE id=$3",[bonus,deduction,id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"add_adjustment_line",module:"payroll",entityType:"payroll_adjustment_line",entityId:line.rows[0].id,afterData:line.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return line.rows[0];
    });
    return reply.code(201).send({data:result});
  });

  app.patch("/api/payroll/items/:id/adjustments/:lineId", { preHandler: [authenticateRequest, requirePermission("payroll.manage")] }, async request => {
    const params=request.params as {id:string;lineId:string};
    const parsed=z.object({
      lineType:z.enum(["BONUS","DEDUCTION"]),
      description:z.string().trim().min(2).max(240),
      amount:z.number().positive().max(100000000),
      notes:z.string().trim().max(1000).nullable().optional()
    }).safeParse(request.body);
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","بيانات تعديل بند المرتب غير صحيحة",422);
    return withTransaction(async client=>{
      const item=await client.query(`SELECT i.*,p.status AS period_status,p.period_month
        FROM payroll_items i JOIN payroll_periods p ON p.id=i.period_id
        WHERE i.id=$1 FOR UPDATE OF i,p`,[params.id]);
      if(!item.rowCount)throw new AppError("PAYROLL_ITEM_NOT_FOUND","بند الراتب غير موجود",404);
      if(itemApproved(item.rows[0]))throw new AppError("PAYROLL_PERIOD_LOCKED","لا يمكن تعديل بنود مسير معتمد",409);
      const month=pgDateKey(item.rows[0].period_month);
      await assertAccountingMonthOpen(client,month);
      const before=await client.query("SELECT * FROM payroll_adjustment_lines WHERE id=$1 AND payroll_item_id=$2 FOR UPDATE",[params.lineId,params.id]);
      if(!before.rowCount)throw new AppError("PAYROLL_ADJUSTMENT_NOT_FOUND","بند المكافأة أو الخصم غير موجود",404);
      if(before.rows[0].status!=="ACTIVE")throw new AppError("PAYROLL_ADJUSTMENT_VOIDED","لا يمكن تعديل بند تم إلغاؤه؛ أضف بندًا جديدًا إذا لزم الأمر.",409);
      const updated=await client.query(`UPDATE payroll_adjustment_lines SET line_type=$1,description=$2,amount=$3,notes=$4
        WHERE id=$5 AND payroll_item_id=$6 RETURNING *`,[parsed.data.lineType,parsed.data.description,parsed.data.amount,parsed.data.notes??null,params.lineId,params.id]);
      const totals=await client.query(`SELECT
        COALESCE(SUM(amount) FILTER(WHERE line_type='BONUS'),0) AS bonus,
        COALESCE(SUM(amount) FILTER(WHERE line_type='DEDUCTION'),0) AS deduction
        FROM payroll_adjustment_lines WHERE payroll_item_id=$1 AND status='ACTIVE'`,[params.id]);
      const bonus=Number(totals.rows[0].bonus),deduction=Number(totals.rows[0].deduction);
      if(Number(item.rows[0].base_salary)+bonus<deduction+Number(item.rows[0].advance_repayment_amount??0))
        throw new AppError("PAYROLL_NET_NEGATIVE","تعديل البند سيجعل صافي المرتب بالسالب؛ راجع الخصومات والسلف أولًا",422);
      await client.query("UPDATE payroll_items SET bonus_amount=$1,deduction_amount=$2 WHERE id=$3",[bonus,deduction,params.id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"edit_adjustment_line",module:"payroll",entityType:"payroll_adjustment_line",entityId:params.lineId,beforeData:before.rows[0],afterData:updated.rows[0],ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return {data:updated.rows[0]};
    });
  });

  app.delete("/api/payroll/items/:id/adjustments/:lineId", { preHandler: [authenticateRequest, requirePermission("payroll.manage")] }, async request => {
    const params=request.params as {id:string;lineId:string};
    const parsed=z.object({reason:z.string().trim().min(2).max(1000)}).safeParse(request.body??{});
    if(!parsed.success)throw new AppError("VALIDATION_ERROR","اكتب سبب إلغاء البند (حرفان على الأقل).",422);
    return withTransaction(async client=>{
      const item=await client.query(`SELECT i.*,p.status AS period_status,p.period_month
        FROM payroll_items i JOIN payroll_periods p ON p.id=i.period_id
        WHERE i.id=$1 FOR UPDATE OF i,p`,[params.id]);
      if(!item.rowCount) throw new AppError("PAYROLL_ITEM_NOT_FOUND","بند الراتب غير موجود",404);
      if(itemApproved(item.rows[0])) throw new AppError("PAYROLL_PERIOD_LOCKED","لا يمكن إلغاء بنود مسير معتمد؛ استخدم إجراء العكس المحاسبي.",409);
      const month=pgDateKey(item.rows[0].period_month);
      await assertAccountingMonthOpen(client,month);
      const before=await client.query("SELECT * FROM payroll_adjustment_lines WHERE id=$1 AND payroll_item_id=$2 FOR UPDATE",[params.lineId,params.id]);
      if(!before.rowCount)throw new AppError("PAYROLL_ADJUSTMENT_NOT_FOUND","بند المكافأة أو الخصم غير موجود",404);
      if(before.rows[0].status!=="ACTIVE")throw new AppError("PAYROLL_ADJUSTMENT_VOIDED","تم إلغاء هذا البند بالفعل.",409);
      const voided=await client.query(`UPDATE payroll_adjustment_lines
        SET status='VOIDED',void_reason=$1,voided_by=$2,voided_at=now()
        WHERE id=$3 AND payroll_item_id=$4 AND status='ACTIVE' RETURNING *`,
        [parsed.data.reason,request.user!.userId,params.lineId,params.id]);
      if(!voided.rowCount)throw new AppError("PAYROLL_ADJUSTMENT_VOIDED","تم إلغاء هذا البند بالفعل.",409);
      const totals=await client.query(`SELECT
        COALESCE(SUM(amount) FILTER(WHERE line_type='BONUS'),0) AS bonus,
        COALESCE(SUM(amount) FILTER(WHERE line_type='DEDUCTION'),0) AS deduction
        FROM payroll_adjustment_lines WHERE payroll_item_id=$1 AND status='ACTIVE'`,[params.id]);
      const bonus=Number(totals.rows[0].bonus), deduction=Number(totals.rows[0].deduction);
      const current=await client.query("SELECT base_salary,advance_repayment_amount FROM payroll_items WHERE id=$1",[params.id]);
      if(Number(current.rows[0].base_salary)+bonus < deduction+Number(current.rows[0].advance_repayment_amount??0))
        throw new AppError("PAYROLL_NET_NEGATIVE","إلغاء البند سيجعل صافي المرتب بالسالب؛ راجع الخصومات والسلف أولًا",422);
      await client.query("UPDATE payroll_items SET bonus_amount=$1,deduction_amount=$2 WHERE id=$3",[bonus,deduction,params.id]);
      await writeAudit(client,{actorUserId:request.user!.userId,actorEmployeeId:request.user!.employeeId,action:"void_adjustment_line",module:"payroll",entityType:"payroll_adjustment_line",entityId:params.lineId,beforeData:before.rows[0],afterData:voided.rows[0],metadata:{reason:parsed.data.reason},ipAddress:request.ip,userAgent:request.headers["user-agent"]??null});
      return {data:{voided:true,line:voided.rows[0],bonusAmount:bonus,deductionAmount:deduction}};
    });
  });

  app.get("/api/payroll/items/:id/payments", { preHandler: [authenticateRequest, requirePermission("payroll.view")] }, async request => {
    const id = (request.params as {id:string}).id;
    const r = await pool.query("SELECT pp.*,u.username AS paid_by_username FROM payroll_payments pp JOIN users u ON u.id=pp.paid_by WHERE pp.payroll_item_id=$1 ORDER BY pp.payment_date DESC,pp.created_at DESC", [id]);
    return { data:r.rows };
  });
}
