"use client";

import {PeriodCloseReport} from "../../components/period-close-report";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api";
import { Sidebar, usePermissions } from "../../components/sidebar";
import { SearchableSelect } from "../../components/searchable-select";
import {formatMoney} from "../../lib/format";
import { confirmAction } from "../../components/confirm-dialog";

type Order = { id: string; code: string; order_name: string; status?: string };
type Profit = {
  order: { id: string; code: string; order_name: string; customer_name: string | null; status: string; accrued_revenue?: number };
  accruedRevenue?: number; revenue: number; expenses: number; administrativeAllocation?: number; materialCost: number; laborCost: number; totalCost: number; profit: number; marginPercent: number | null;
};
type Employee = {id:string;full_name:string;code:string};
type AccountingPeriod = {id:string;code:string;name:string;period_start:string;period_end:string;status:"OPEN"|"UNDER_REVIEW"|"READY_FOR_APPROVAL"|"CLOSED";allocation_count:number;allocated_amount:number};
type PeriodExpense = {id:string;code:string;category:string;description:string;amount:number;expense_date:string};
type PeriodAllocation = {id:string;expense_id:string;order_id:string;amount:number;expense_code:string;expense_description:string;order_code:string;order_name:string};
type PeriodDetail = {period:AccountingPeriod;expenses:PeriodExpense[];allocations:PeriodAllocation[];openingBalances?:Array<{balance_type:string;entity_key:string;balance:Record<string,unknown>;source_period_id:string;created_at:string}>;orders:Order[]};
type WorkerSettlementDifference = {id:string;worker_payment_id:string;employee_id:string;employee_name:string;payment_code:string;payment_gross_amount:number|string;source_order_id:string;source_order_code:string;source_order_name:string;source_stage_name:string|null;original_amount:number|string;payment_date:string;eligible_at:string;status:"PENDING"|"PARTIALLY_ALLOCATED"|"ALLOCATED"|"TRANSFERRED_TO_SOURCE_ORDER"|"REQUIRES_REVIEW"|"REVERSED";allocated_amount:number|string;transferred_amount:number|string;reversed_amount:number|string;remaining_amount:number|string};
type WorkerSettlementDifferenceEvent = {id:string;event_type:string;amount:number|string;target_order_code:string|null;target_order_name:string|null;production_code:string|null;target_stage_name:string|null;actor_username:string|null;actor_type:"USER"|"SYSTEM";reason:string;created_at:string;reverses_event_id?:string|null;financial_reversal_id?:string|null};
type Expense = { id: string; code: string; order_code: string | null; stage_name?: string|null; category: string; description: string; amount: number; reversed_amount?:number; difference_allocated_amount?:number; effective_amount?:number; expense_date: string; created_at?: string; expense_type?: "DIRECT"|"ADMINISTRATIVE"; paid_from_employee_id?: string|null; created_by_username?: string|null };
type Revenue = { id: string; code: string; order_code: string | null; order_name?: string | null; amount: number; revenue_date: string; source: string; notes?: string | null; created_by_username?: string | null };
type OrderFinanceRow = {id:string;code:string;order_name:string;customer_name:string|null;status:string;order_date:string;due_date:string|null;contract_value?:number;accrued_revenue:number;revenue:number;direct_expenses:number;administrative_allocation:number;material_cost:number;labor_cost:number;total_cost:number;profit:number;accrued_profit?:number;margin_percent:number|null;accrued_margin_percent?:number|null};
type CashTx = {id:string;code:string;employee_id?:string;employee_name:string;source_type?:string|null;direction:"IN"|"OUT";amount:number;transaction_date:string;description:string;notes:string|null;balance:number;created_by_username?:string|null;order_code?:string|null;order_name?:string|null;revenue_code?:string|null;transfer_code?:string|null;payment_request_code?:string|null;worker_payment_id?:string|null};
type WorkerPaymentReconciliation = {
  checkedAt:string;
  paymentCount:number;
  issueCount:number;
  counts:Record<string,number>;
  issues:Array<{
    workerPaymentId:string;
    employeeId:string;
    employeeCode:string;
    employeeName:string;
    issueType:string;
    expected:number|string|null;
    actual:number|string|null;
    details:{grossAmount:number;cashPaidAmount:number;advanceRepaymentAmount:number};
  }>;
};
type PayrollReconciliation = {
  checkedAt:string;
  counts:{
    missingPayrollExpenses:number;missingAdjustmentLedgerEntries:number;cashPaymentsMissingCustodyOut:number;
    payrollPaymentMismatches:number;advanceDeductionMismatches:number;paidPayrollMissingAdvanceRepayments:number;
    expensesMissingCustodyLink:number;advanceRepaymentsMissingCustodyIn:number;
    zeroNetPayrollSettlementMismatches:number;advanceRepaymentLedgerMismatches:number;
    workerPaymentPostingMismatches:number;workerDifferenceEventReversalMismatches:number;
  };
  issues:{
    workerPaymentPostingMismatches:Array<{worker_payment_id:string;employee_id:string;gross_amount:string|number;cash_paid_amount:string|number;advance_repayment_amount:string|number;ledger_debit:string|number;expense_total:string|number;repayment_total:string|number;allocation_amount:string|number}>;
    workerDifferenceEventReversalMismatches:Array<{issue_type:string;source_event_id:string|null;reversal_id:string|null;journal_amount:string|number|null;original_amount:string|number|null;reversal_event_id:string|null;reversal_event_amount:string|number|null}>;
    missingPayrollExpenses:Array<{payroll_item_id:string;employee_id:string;full_name:string;period_month:string;net_amount:string|number;accounting_expense_id:string|null;expense_amount:string|number|null;category:string|null}>;
    missingAdjustmentLedgerEntries:Array<{adjustment_line_id:string;payroll_item_id:string;employee_id:string;full_name:string;period_month:string;line_type:string;description:string;amount:string|number}>;
    cashPaymentsMissingCustodyOut:Array<{payment_id:string;payroll_item_id:string;employee_id:string;full_name:string;period_month:string;payment_date:string;amount:string|number;reference:string|null}>;
    zeroNetPayrollSettlementMismatches:Array<{payroll_item_id:string;full_name:string;period_month:string;expected_offset:string|number;debit_amount:string|number|null;committed_repayments:string|number}>;
    advanceRepaymentLedgerMismatches:Array<{repayment_id:string;payroll_item_id:string|null;full_name:string;period_month:string;advance_code:string;expected_repayment_amount:string|number;repayment_amount:string|number;credit_amount:string|number|null}>;
  };
};

const orderLabel=(o:Order)=>o.code+" — "+o.order_name;
const localDateInput=(date:Date)=>`${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,"0")}-${String(date.getDate()).padStart(2,"0")}`;
const revenueSourceLabel=(source:string)=>(({ "CUSTOMER_COLLECTION":"تحصيل من عميل","MANUAL":"إيراد مسجل يدويًا","BANK_TRANSFER":"تحويل بنكي","OTHER":"إيراد آخر","EXTERNAL_CUSTODY_TOP_UP":"تمويل عهدة خارجي (ليس إيراد مبيعات)" } as Record<string,string>)[source]||source);

export default function AccountingPage() {
  const { has } = usePermissions();
  const [tab,setTab]=useState<"dashboard"|"in"|"out"|"profitability"|"periods"|"custody"|"reversals"|"differences">("dashboard");
  const [orders,setOrders]=useState<Order[]>([]);
  const [orderId,setOrderId]=useState("");
  const [profit,setProfit]=useState<Profit|null>(null);
  const [expenses,setExpenses]=useState<Expense[]>([]);
  const [revenues,setRevenues]=useState<Revenue[]>([]);
  const [orderFinance,setOrderFinance]=useState<OrderFinanceRow[]>([]);
  const [cashTransactions,setCashTransactions]=useState<CashTx[]>([]);
  const [eForm,setEForm]=useState({category:"مصاريف لخدمة المصنع",description:"",amount:"",expenseDate:new Date().toISOString().slice(0,10),orderId:"",orderStageId:"",expenseType:"DIRECT" as "DIRECT"|"ADMINISTRATIVE",paidFromEmployeeId:""});
  const [adminExpenseFrom,setAdminExpenseFrom]=useState("");
  const [adminExpenseTo,setAdminExpenseTo]=useState("");
  const [adminExpenseCategory,setAdminExpenseCategory]=useState("ALL");
  const [adminExpenseSearch,setAdminExpenseSearch]=useState("");
  const [expenseStages,setExpenseStages]=useState<Array<{id:string;stage_name:string;sequence_no:number;status:string}>>([]);
  const [topUpForm,setTopUpForm]=useState({employeeId:"",amount:"",transactionDate:new Date().toISOString().slice(0,10),description:"إضافة رصيد عهدة من خارج حسابات الشركة",notes:""});
  const [rForm,setRForm]=useState({orderId:"",amount:"",source:"MANUAL",notes:""});
  const [collectionForm,setCollectionForm]=useState({orderId:"",employeeId:"",amount:"",description:"تحصيل من العميل",notes:""});
  const collectionIdempotency=useRef<{fingerprint:string;key:string}|null>(null);
  const expenseIdempotency=useRef<{fingerprint:string;key:string}|null>(null);
  const revenueIdempotency=useRef<{fingerprint:string;key:string}|null>(null);
  const [employees,setEmployees]=useState<Employee[]>([]);
  const [periods,setPeriods]=useState<AccountingPeriod[]>([]);
  const [dashboardFrom,setDashboardFrom]=useState(localDateInput(new Date(new Date().getFullYear(),new Date().getMonth(),1)));
  const [dashboardTo,setDashboardTo]=useState(localDateInput(new Date()));
  const [selectedPeriodId,setSelectedPeriodId]=useState("");
  const [periodDetail,setPeriodDetail]=useState<PeriodDetail|null>(null);
  type CloseCheckRow={key:string;label:string;ok:boolean;blocking:boolean;detail:string};
  const [closeCheck,setCloseCheck]=useState<{primaryWarehouse:{id:string;name:string}|null;checks:CloseCheckRow[];blocked:boolean}|null>(null);
  const [closeCheckLoading,setCloseCheckLoading]=useState(false);
  async function loadCloseCheck(id:string){
    setCloseCheckLoading(true);
    try{setCloseCheck((await api<{data:{primaryWarehouse:{id:string;name:string}|null;checks:CloseCheckRow[];blocked:boolean}}>("/api/accounting/periods/"+id+"/close-check")).data)}
    catch(e){setCloseCheck(null);setError(e instanceof Error?e.message:"تعذر تحميل فحوصات الإقفال")}
    finally{setCloseCheckLoading(false)}
  }
  useEffect(()=>{if(tab==="periods"&&selectedPeriodId&&has("finance.period_close.view"))void loadCloseCheck(selectedPeriodId);else setCloseCheck(null)},[tab,selectedPeriodId,periodDetail?.period.status]);
  const [periodForm,setPeriodForm]=useState({name:"",periodStart:new Date(new Date().getFullYear(),new Date().getMonth(),1).toISOString().slice(0,10),periodEnd:new Date().toISOString().slice(0,10),notes:""});
  const [periodSaving,setPeriodSaving]=useState(false);
  const [error,setError]=useState("");
  const [message,setMessage]=useState("");
  const [payrollReconciliation,setPayrollReconciliation]=useState<PayrollReconciliation|null>(null);
  const [reconciliationLoading,setReconciliationLoading]=useState(false);
  const [workerPaymentReconciliation,setWorkerPaymentReconciliation]=useState<WorkerPaymentReconciliation|null>(null);
  const [workerPaymentReconciliationLoading,setWorkerPaymentReconciliationLoading]=useState(false);

  const [reversalForm,setReversalForm]=useState({sourceType:"PAYROLL_PAYMENT" as "PAYROLL_PAYMENT"|"ADVANCE_REPAYMENT"|"ZERO_NET_PAYROLL_SETTLEMENT"|"WORKER_PAYMENT",sourceId:"",amount:"",reason:""});
  const [reversalSaving,setReversalSaving]=useState(false);
  const [reversals,setReversals]=useState<Array<{id:string;code:string;reason:string;reversal_date:string;created_at:string;created_by_username:string;source_type:string;source_id:string;amount:string|number}>>([]);
  const [workerDifferences,setWorkerDifferences]=useState<WorkerSettlementDifference[]>([]);
  const [workerDifferenceEvents,setWorkerDifferenceEvents]=useState<WorkerSettlementDifferenceEvent[]>([]);
  const [selectedWorkerDifference,setSelectedWorkerDifference]=useState("");
  const [workerDifferencesLoading,setWorkerDifferencesLoading]=useState(false);
  const [workerDifferencesProcessing,setWorkerDifferencesProcessing]=useState(false);



  async function load() {
    setError("");
    try {
      const [o,e,r]=await Promise.all([
        api<{data:Order[]}>("/api/orders"),
        api<{data:Expense[]}>("/api/accounting/expenses"),
        api<{data:Revenue[]}>("/api/accounting/revenues")
      ]);
      setOrders(o.data);setExpenses(e.data);setRevenues(r.data.filter(x=>x.source!=="EXTERNAL_CUSTODY_TOP_UP"));

    } catch(e) { setError(e instanceof Error?e.message:"تعذر تحميل المالية"); }
  }
  useEffect(()=>{void load()},[]);
  useEffect(()=>{if(tab==="dashboard")void loadDashboardCustody()},[has,tab]);
  useEffect(()=>{if(tab==="reversals")void loadReversals();if(tab==="differences")void loadWorkerDifferences();if(tab==="custody"&&(has("cash_custody.view")||has("cash_custody.view_own")))void loadCustodyData();if(tab==="periods"&&has("finance.period_close.view"))void loadPeriods();if(tab==="profitability"&&has("finance.profitability.view"))void loadOrderFinance("");},[tab,has]);

  useEffect(()=>{
    let active=true;
    if(!eForm.orderId||eForm.expenseType!=="DIRECT"){setExpenseStages([]);return;}
    api<{data:{stages:Array<{id:string;stage_name:string;sequence_no:number;status:string}>}}>(`/api/orders/${eForm.orderId}`)
      .then(r=>{if(active)setExpenseStages(r.data.stages||[])})
      .catch(()=>{if(active)setExpenseStages([])});
    return()=>{active=false};
  },[eForm.orderId,eForm.expenseType]);
  async function loadCustodyData(){try{const [eligible,cashResult]=await Promise.all([api<{data:Employee[]}>("/api/custodies/eligible-employees"),has("cash_custody.view")||has("cash_custody.view_own")?api<{data:CashTx[]}>("/api/cash-custody"):Promise.resolve({data:[] as CashTx[]})]);setEmployees(eligible.data);setCashTransactions(cashResult.data)}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل بيانات العهدة")}}
  async function loadDashboardCustody(){if(!has("cash_custody.view")&&!has("cash_custody.view_own")){setCashTransactions([]);return;}try{setCashTransactions((await api<{data:CashTx[]}>("/api/cash-custody")).data)}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل ملخص العهدة النقدية")}}
  async function loadReversals(){
    if(!has("finance.expenses.view"))return;
    try{setReversals((await api<{data:typeof reversals}>("/api/accounting/reversals")).data)}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل سجل العكسيات")}
  }

  async function loadWorkerDifferences(){
    if(!has("finance.worker_settlement_differences.view"))return;
    setWorkerDifferencesLoading(true);
    try{setWorkerDifferences((await api<{data:WorkerSettlementDifference[]}>("/api/accounting/worker-settlement-differences")).data)}
    catch(e){setError(e instanceof Error?e.message:"تعذر تحميل فروق تسويات العمال")}
    finally{setWorkerDifferencesLoading(false)}
  }
  async function loadWorkerDifferenceEvents(id:string){
    setSelectedWorkerDifference(id);setWorkerDifferenceEvents([]);
    try{setWorkerDifferenceEvents((await api<{data:WorkerSettlementDifferenceEvent[]}>(`/api/accounting/worker-settlement-differences/${id}/events`)).data)}
    catch(e){setError(e instanceof Error?e.message:"تعذر تحميل سجل حركات فرق التسوية")}
  }
  async function reverseWorkerDifferenceEvent(event:WorkerSettlementDifferenceEvent){
    if(!has("finance.reversals.create")||!["ALLOCATED_TO_PRODUCTION","TRANSFERRED_TO_SOURCE_ORDER"].includes(event.event_type))return;
    const reason=window.prompt("اكتب سبب عكس حركة فرق التسوية:");
    if(reason===null)return;
    if(reason.trim().length<2){setError("سبب العكس مطلوب ويجب ألا يقل عن حرفين.");return;}
    if(!await confirmAction("سيتم عكس الحركة بالكامل من خلال دفتر العكسيات المالي، وسيُوقف الفرق للمراجعة حتى إعادة اعتماده. هل تريد المتابعة؟"))return;
    setError("");setMessage("");
    try{
      await api("/api/accounting/reversals",{method:"POST",body:JSON.stringify({
        sourceType:"WORKER_SETTLEMENT_DIFFERENCE_EVENT",sourceId:event.id,
        amount:Number(event.amount),reason:reason.trim(),idempotencyKey:crypto.randomUUID()
      })});
      setMessage("تم عكس الحركة وإيقاف فرق التسوية للمراجعة المحاسبية.");
      await loadWorkerDifferences();
      await loadWorkerDifferenceEvents(selectedWorkerDifference);
      await loadReversals();
    }catch(e){setError(e instanceof Error?e.message:"تعذر عكس حركة فرق التسوية");}
  }
  async function releaseWorkerDifference(id:string){
    if(!has("finance.worker_settlement_differences.manage"))return;
    const reason=window.prompt("اكتب سبب إعادة اعتماد فرق التسوية بعد المراجعة المحاسبية:");
    if(reason===null)return;
    if(reason.trim().length<2){setError("سبب إعادة الاعتماد مطلوب ويجب ألا يقل عن حرفين.");return;}
    if(!await confirmAction("سيعود الرصيد المتبقي إلى دورة معالجة فروق التسوية، وقد يُوزع على إنتاج لاحق أو يُرحّل عند استيفاء الشروط. هل تريد المتابعة؟"))return;
    setError("");setMessage("");
    try{
      await api("/api/accounting/worker-settlement-differences/"+id+"/release",{method:"POST",body:JSON.stringify({
        reason:reason.trim(),idempotencyKey:crypto.randomUUID()
      })});
      setMessage("تمت إعادة اعتماد فرق التسوية وتسجيل الحركة في سجل المراجعة.");
      await loadWorkerDifferences();
      if(selectedWorkerDifference===id)await loadWorkerDifferenceEvents(id);
    }catch(e){setError(e instanceof Error?e.message:"تعذرت إعادة اعتماد فرق التسوية");}
  }
  async function processWorkerDifferences(){
    if(!has("finance.worker_settlement_differences.manage"))return;
    if(!await confirmAction("سيتم ترحيل الفروق التي استوفت شروط الإقفال أو مدة الثلاثين يومًا فقط. هل تريد المتابعة؟"))return;
    setWorkerDifferencesProcessing(true);setError("");setMessage("");
    try{
      const result=await api<{data:{transferred:number}}>("/api/accounting/worker-settlement-differences/process",{method:"POST"});
      setMessage(`تمت معالجة ${result.data.transferred} فرق تسوية مستحق.`);
      await loadWorkerDifferences();
    }catch(e){setError(e instanceof Error?e.message:"تعذرت معالجة فروق التسوية")}
    finally{setWorkerDifferencesProcessing(false)}
  }
  async function submitReversal(){
    setError("");setMessage("");
    if(!reversalForm.sourceId.trim()||!reversalForm.amount||!reversalForm.reason.trim()){setError("أدخل معرّف الحركة والمبلغ وسبب العكس");return;}
    setReversalSaving(true);
    try{
      await api("/api/accounting/reversals",{method:"POST",body:JSON.stringify({
        sourceType:reversalForm.sourceType,sourceId:reversalForm.sourceId.trim(),amount:Number(reversalForm.amount),
        reason:reversalForm.reason.trim(),idempotencyKey:crypto.randomUUID()
      })});
      setReversalForm(v=>({...v,sourceId:"",amount:"",reason:""}));
      await loadReversals();
      setMessage("تم تسجيل العكس المحاسبي مع الاحتفاظ بالحركة الأصلية.");
    }catch(e){setError(e instanceof Error?e.message:"تعذر تسجيل العكس المحاسبي");}
    finally{setReversalSaving(false);}
  }

  async function runPayrollReconciliation(){
    if(!has("finance.expenses.view"))return;
    setReconciliationLoading(true);setError("");setMessage("");
    try{
      const result=await api<{data:PayrollReconciliation}>("/api/accounting/reconciliation/payroll");
      setPayrollReconciliation(result.data);
      const total=Object.values(result.data.counts).reduce((sum,value)=>sum+value,0);
      setMessage(total===0?"فحص الرواتب اكتمل: لم تظهر فروق في الاختبارات الحالية.":"اكتمل فحص الرواتب؛ توجد "+total+" ملاحظة تحتاج مراجعة.");
    }catch(e){setError(e instanceof Error?e.message:"تعذر تنفيذ فحص الترابط المالي");}
    finally{setReconciliationLoading(false);}
  }

  async function runWorkerPaymentReconciliation(){
    if(!has("finance.expenses.view"))return;
    setWorkerPaymentReconciliationLoading(true);setError("");setMessage("");
    try{
      const result=await api<{data:WorkerPaymentReconciliation}>("/api/accounting/reconciliation/worker-payments");
      setWorkerPaymentReconciliation(result.data);
      setMessage(result.data.issueCount===0
        ?"مطابقة دفعات العمال اكتملت: لم تظهر فروق في السجلات المفحوصة."
        :`اكتملت مطابقة دفعات العمال؛ ظهرت ${result.data.issueCount} ملاحظة على ${new Set(result.data.issues.map(x=>x.workerPaymentId)).size} دفعة.`);
    }catch(e){setError(e instanceof Error?e.message:"تعذر تنفيذ المطابقة المستقلة لدفعات العمال");}
    finally{setWorkerPaymentReconciliationLoading(false);}
  }

  async function loadOrderFinance(periodId="") {
    try {
      const suffix=periodId?"?periodId="+encodeURIComponent(periodId):"";
      const result=await api<{data:OrderFinanceRow[]}>("/api/accounting/orders-dashboard"+suffix);
      setOrderFinance(result.data);
    } catch(e) { setError(e instanceof Error?e.message:"تعذر تحميل تحليل الطلبيات"); }
  }

  async function loadPeriods(){
    if(!has("finance.period_close.view"))return;
    try{setPeriods((await api<{data:AccountingPeriod[]}>("/api/accounting/periods")).data)}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل فترات التصفية")}
  }
  async function loadPeriodDetail(id:string){
    setSelectedPeriodId(id);setPeriodDetail(null);if(!id)return;
    try{setPeriodDetail((await api<{data:PeriodDetail}>("/api/accounting/periods/"+id)).data)}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل تفاصيل التصفية")}
  }
  async function createPeriod(){
    setError("");setMessage("");
    try{
      const r=await api<{data:AccountingPeriod}>("/api/accounting/periods",{method:"POST",body:JSON.stringify(periodForm)});
      setPeriodForm(v=>({...v,name:"",notes:""}));await loadPeriods();await loadPeriodDetail(r.data.id);setMessage("تم إنشاء فترة التصفية");
    }catch(e){setError(e instanceof Error?e.message:"تعذر إنشاء فترة التصفية")}
  }
  async function autoAllocate(){
    if(!selectedPeriodId)return;setPeriodSaving(true);setError("");setMessage("");
    try{await api("/api/accounting/periods/"+selectedPeriodId+"/auto-allocate",{method:"POST",body:"{}"});await loadPeriodDetail(selectedPeriodId);await loadPeriods();setMessage("تم توزيع المصروفات الإدارية حسب تكلفة الطلبيات، ويمكنك تعديل التوزيع قبل الإقفال");}
    catch(e){setError(e instanceof Error?e.message:"تعذر توزيع المصروفات الإدارية")}finally{setPeriodSaving(false)}
  }
  async function endToday(){
    if(!selectedPeriodId)return;
    if(!await confirmAction("تحديد نهاية الفترة بتاريخ اليوم؟ سيُمسح التوزيع الحالي للمصروفات الإدارية وتحتاج إعادة التوزيع."))return;
    setPeriodSaving(true);setError("");setMessage("");
    try{await api("/api/accounting/periods/"+selectedPeriodId+"/end-today",{method:"POST",body:"{}"});await loadPeriodDetail(selectedPeriodId);await loadPeriods();setMessage("أصبحت نهاية الفترة اليوم. أعد توزيع المصروفات الإدارية.");}
    catch(e){setError(e instanceof Error?e.message:"تعذر تحديد نهاية الفترة")}finally{setPeriodSaving(false)}
  }
  async function saveAllocations(){
    if(!selectedPeriodId||!periodDetail)return;setPeriodSaving(true);setError("");setMessage("");
    try{
      await api("/api/accounting/periods/"+selectedPeriodId+"/allocations",{method:"PUT",body:JSON.stringify({allocations:periodDetail.allocations.map(a=>({expenseId:a.expense_id,orderId:a.order_id,amount:Number(a.amount)}))})});
      await loadPeriodDetail(selectedPeriodId);setMessage("تم حفظ توزيع المصروفات");
    }catch(e){setError(e instanceof Error?e.message:"تعذر حفظ توزيع المصروفات")}finally{setPeriodSaving(false)}
  }
  async function closePeriod(){
    if(!selectedPeriodId||!periodDetail)return;
    const status=periodDetail.period.status;
    const action=status==="OPEN"?"submit-review":status==="UNDER_REVIEW"?"approve-review":"close";
    const confirmText=action==="submit-review"?"إرسال الفترة للمراجعة المحاسبية؟":action==="approve-review"?"اعتماد المراجعة المحاسبية وتجهيز الفترة لاعتماد المدير؟":"تأكيد الإقفال النهائي؟";
    if(!await confirmAction(confirmText))return;
    setPeriodSaving(true);setError("");setMessage("");
    try{await api("/api/accounting/periods/"+selectedPeriodId+"/"+action,{method:"POST",body:"{}"});await loadPeriodDetail(selectedPeriodId);await loadPeriods();setMessage(action==="submit-review"?"تم إرسال الفترة للمراجعة":action==="approve-review"?"تم اعتماد المراجعة المحاسبية، وتنتظر اعتماد المدير":"تم إقفال الفترة المالية بنجاح")}
    catch(e){setError(e instanceof Error?e.message:"تعذر تنفيذ خطوة التصفية")}finally{setPeriodSaving(false)}
  }

  async function returnPeriodForCorrections(){
    if(!selectedPeriodId||!periodDetail)return;
    const reason=window.prompt("اكتب سبب إعادة الفترة للتعديل (10 أحرف على الأقل):");
    if(reason===null)return;
    if(reason.trim().length<10){setError("سبب الإعادة يجب ألا يقل عن 10 أحرف");return;}
    setPeriodSaving(true);setError("");setMessage("");
    try{await api("/api/accounting/periods/"+selectedPeriodId+"/return-for-corrections",{method:"POST",body:JSON.stringify({reason})});await loadPeriodDetail(selectedPeriodId);await loadPeriods();setMessage("تمت إعادة الفترة للتعديل وتسجيل السبب")}
    catch(e){setError(e instanceof Error?e.message:"تعذر إعادة الفترة للتعديل")}finally{setPeriodSaving(false)}
  }

  async function reopenPeriod(){
    if(!selectedPeriodId||!periodDetail)return;
    const reason=window.prompt("اكتب سبب إعادة فتح الفترة (10 أحرف على الأقل):");
    if(reason===null)return;
    if(reason.trim().length<10){setError("سبب إعادة الفتح يجب ألا يقل عن 10 أحرف");return;}
    setPeriodSaving(true);setError("");setMessage("");
    try{await api("/api/accounting/periods/"+selectedPeriodId+"/reopen",{method:"POST",body:JSON.stringify({reason})});await loadPeriodDetail(selectedPeriodId);await loadPeriods();setMessage("تمت إعادة فتح الفترة مع تسجيل السبب")}
    catch(e){setError(e instanceof Error?e.message:"تعذر إعادة فتح الفترة")}finally{setPeriodSaving(false)}
  }

  async function loadProfit(id:string) {
    setOrderId(id);setProfit(null);if(!id)return;
    try{const x=await api<{data:Profit}>(`/api/accounting/orders/${id}/profitability`);setProfit(x.data)}
    catch(e){setError(e instanceof Error?e.message:"تعذر تحميل ربحية الطلبية")}
  }

  async function addExpense() {
    setError("");setMessage("");
    const payload={orderId:eForm.expenseType==="ADMINISTRATIVE"?null:(eForm.orderId||null),orderStageId:eForm.expenseType==="ADMINISTRATIVE"?null:(eForm.orderStageId||null),category:eForm.category,description:eForm.description,amount:Number(eForm.amount),expenseDate:eForm.expenseDate,expenseType:eForm.expenseType,paidFromEmployeeId:eForm.paidFromEmployeeId&&eForm.paidFromEmployeeId!=="HISTORICAL"?eForm.paidFromEmployeeId:null,historicalSettlement:eForm.paidFromEmployeeId==="HISTORICAL"};
    const fingerprint=JSON.stringify(payload);
    const previous=expenseIdempotency.current;
    const operationKey=previous?.fingerprint===fingerprint?previous.key:crypto.randomUUID();
    expenseIdempotency.current={fingerprint,key:operationKey};
    try {
      await api("/api/accounting/expenses",{method:"POST",body:JSON.stringify({...payload,idempotencyKey:operationKey})});
      expenseIdempotency.current=null;
      setEForm(v=>({...v,description:"",amount:""}));setMessage("تم تسجيل المصروف"+(eForm.paidFromEmployeeId&&eForm.paidFromEmployeeId!=="HISTORICAL"?" وتم خصمه من عهدة الموظف":eForm.paidFromEmployeeId==="HISTORICAL"?" كتسوية سجل قديم بدون خصم عهدة":""));await load();if(orderId)await loadProfit(orderId);
    } catch(e){setError(e instanceof Error?e.message:"تعذر تسجيل المصروف")}
  }

  async function addExternalTopUp(){
    setError("");setMessage("");
    if(!topUpForm.employeeId||!topUpForm.amount||!topUpForm.description.trim()){setError("اختر الموظف واكتب المبلغ والبيان");return;}
    try{
      await api("/api/cash-custody/top-ups",{method:"POST",body:JSON.stringify({employeeId:topUpForm.employeeId,amount:Number(topUpForm.amount),transactionDate:topUpForm.transactionDate,description:topUpForm.description.trim(),notes:topUpForm.notes.trim()||null})});
      setTopUpForm(v=>({...v,amount:"",notes:""}));
      setMessage("تمت إضافة رصيد العهدة كتمويل، دون تسجيله كإيراد مبيعات.");
      await load();
    }catch(e){setError(e instanceof Error?e.message:"تعذر إضافة رصيد العهدة")}
  }

  async function addOrderCollection(){
    setError("");setMessage("");
    if(!collectionForm.orderId||(!has("cash_custody.order_collection")&&!has("cash_custody.order_collection_own"))||(has("cash_custody.order_collection")&&!collectionForm.employeeId)||!collectionForm.amount||!collectionForm.description.trim()){
      setError("اختر الطلبية والموظف واكتب المبلغ والبيان");return;
    }
    const payload={orderId:collectionForm.orderId,employeeId:has("cash_custody.order_collection")?collectionForm.employeeId:undefined,amount:Number(collectionForm.amount),description:collectionForm.description.trim(),notes:collectionForm.notes.trim()||null};
    const fingerprint=JSON.stringify(payload);
    if(!collectionIdempotency.current||collectionIdempotency.current.fingerprint!==fingerprint){
      collectionIdempotency.current={fingerprint,key:crypto.randomUUID()};
    }
    try{
      await api("/api/cash-custody/order-collections",{method:"POST",body:JSON.stringify({...payload,idempotencyKey:collectionIdempotency.current.key})});
      collectionIdempotency.current=null;
      setCollectionForm(v=>({...v,amount:"",notes:""}));setMessage("تم تسجيل تحصيل العميل كإيراد للطلبية ووارد في عهدة الموظف");await load();
    }catch(e){setError(e instanceof Error?e.message:"تعذر تسجيل التحصيل")}
  }

  async function addRevenue() {
    setError("");setMessage("");
    const payload={orderId:rForm.orderId||null,amount:Number(rForm.amount),source:rForm.source,notes:rForm.notes||null};
    const fingerprint=JSON.stringify(payload);
    const previous=revenueIdempotency.current;
    const operationKey=previous?.fingerprint===fingerprint?previous.key:crypto.randomUUID();
    revenueIdempotency.current={fingerprint,key:operationKey};
    try {
      await api("/api/accounting/revenues",{method:"POST",body:JSON.stringify({...payload,idempotencyKey:operationKey})});
      revenueIdempotency.current=null;
      setRForm(v=>({...v,amount:"",notes:""}));setMessage("تم تسجيل الإيراد");await load();if(orderId)await loadProfit(orderId);
    } catch(e){setError(e instanceof Error?e.message:"تعذر تسجيل الإيراد")}
  }

  const activeOrders=useMemo(()=>orders.filter(o=>o.status!=="COMPLETED"&&o.status!=="CANCELLED"),[orders]);
  const n=(x:number|null|undefined)=>formatMoney(x||0);
  const dashboardRevenues=useMemo(()=>revenues.filter(x=>(!dashboardFrom||x.revenue_date>=dashboardFrom)&&(!dashboardTo||x.revenue_date<=dashboardTo)),[revenues,dashboardFrom,dashboardTo]);
  const dashboardExpenses=useMemo(()=>expenses.filter(x=>(!dashboardFrom||x.expense_date>=dashboardFrom)&&(!dashboardTo||x.expense_date<=dashboardTo)),[expenses,dashboardFrom,dashboardTo]);
  const filteredAdministrativeExpenses=useMemo(()=>expenses.filter(x=>x.expense_type==="ADMINISTRATIVE"&&(!adminExpenseFrom||x.expense_date>=adminExpenseFrom)&&(!adminExpenseTo||x.expense_date<=adminExpenseTo)&&(adminExpenseCategory==="ALL"||x.category===adminExpenseCategory)&&(!adminExpenseSearch||(x.description+" "+x.code+" "+x.category).toLowerCase().includes(adminExpenseSearch.toLowerCase()))),[expenses,adminExpenseFrom,adminExpenseTo,adminExpenseCategory,adminExpenseSearch]);
  const totalIn=useMemo(()=>dashboardRevenues.reduce((s,x)=>s+Number(x.amount||0),0),[dashboardRevenues]);
  const totalOut=useMemo(()=>dashboardExpenses.reduce((s,x)=>s+Number(x.amount||0),0),[dashboardExpenses]);
  const directExpenseTotal=useMemo(()=>dashboardExpenses.filter(x=>x.expense_type!=="ADMINISTRATIVE").reduce((s,x)=>s+Number(x.amount||0),0),[dashboardExpenses]);
  const administrativeExpenseTotal=useMemo(()=>dashboardExpenses.filter(x=>x.expense_type==="ADMINISTRATIVE").reduce((s,x)=>s+Number(x.amount||0),0),[dashboardExpenses]);
  const custodyTotals=useMemo(()=>{
    const incoming=cashTransactions.filter(tx=>tx.direction==="IN").reduce((sum,tx)=>sum+Number(tx.amount||0),0);
    const outgoing=cashTransactions.filter(tx=>tx.direction==="OUT").reduce((sum,tx)=>sum+Number(tx.amount||0),0);
    const latest=new Map<string,number>();
    for(const tx of cashTransactions){const key=tx.employee_id||tx.employee_name;if(!latest.has(key))latest.set(key,Number(tx.balance||0));}
    return {incoming,outgoing,available:[...latest.values()].reduce((sum,balance)=>sum+balance,0)};
  },[cashTransactions]);
  const latestCashBalances=useMemo(()=>{
    const latest=new Map<string,number>();
    for(const tx of cashTransactions){
      const key=tx.employee_id||tx.employee_name;
      if(!latest.has(key))latest.set(key,Number(tx.balance||0));
    }
    return [...latest.values()].reduce((sum,balance)=>sum+balance,0);
  },[cashTransactions]);
  const net=totalIn-totalOut;

  return <div className="app-shell">
   <Sidebar active="/accounting"/>
   <main className="main">
    <header className="topbar"><div><h1 className="page-title">المالية</h1><p className="page-subtitle">لوحة مالية واضحة: الداخل، الخارج، وربحية كل طلبية.</p></div></header>
    <section className="content">
     {error&&<div className="alert error">{error}</div>}
     {message&&<div className="success-box">{message}</div>}

<div className="tabs finance-tabs">
      <button className={"tab "+(tab==="dashboard"?"active":"")} onClick={()=>setTab("dashboard")}>الرئيسية المالية</button>
      <button className={"tab "+(tab==="in"?"active":"")} onClick={()=>setTab("in")}>الداخل</button>
      <button className={"tab "+(tab==="out"?"active":"")} onClick={()=>setTab("out")}>الخارج</button>
      {has("finance.profitability.view")&&<button className={"tab "+(tab==="profitability"?"active":"")} onClick={()=>setTab("profitability")}>ربحية الطلبيات</button>}
      {(has("cash_custody.view")||has("cash_custody.view_own"))&&<button className={"tab "+(tab==="custody"?"active":"")} onClick={()=>setTab("custody")}>حركة العهدة النقدية</button>}
      {has("finance.period_close.view")&&<button className={"tab "+(tab==="periods"?"active":"")} onClick={()=>setTab("periods")}>تصفية الفترة</button>}
      {has("finance.reversals.create")&&<button className={"tab "+(tab==="reversals"?"active":"")} onClick={()=>setTab("reversals")}>العكس المحاسبي</button>}
      {has("finance.worker_settlement_differences.view")&&<button className={"tab "+(tab==="differences"?"active":"")} onClick={()=>setTab("differences")}>فروق تسويات العمال</button>}
     </div>

     {tab==="reversals"&&has("finance.reversals.create")&&<>
{has("finance.reversals.create")&&<section className="card" style={{marginBottom:16}}>
      <div className="card-header"><div><h2 className="card-title">العكس المحاسبي</h2><div className="form-hint">يعكس دفعة راتب أو دفعة عامل أو سداد سلفة أو تسوية راتب بصافي صفر دون حذف القيود الأصلية. عكس دفعة العامل يتطلب إجمالي المبلغ بالكامل ومطابقة جميع روابطه. عكس التسوية غير النقدية يعيد أقساط السلف ولا ينشئ حركات عهدة.</div></div></div>
      <div className="form-grid" style={{padding:"0 16px 16px"}}>
       <label>نوع الحركة الأصلية<SearchableSelect value={reversalForm.sourceType} onChange={v=>setReversalForm(prev=>({...prev,sourceType:v as "PAYROLL_PAYMENT"|"ADVANCE_REPAYMENT"|"ZERO_NET_PAYROLL_SETTLEMENT"|"WORKER_PAYMENT"}))} options={[{value:"PAYROLL_PAYMENT",label:"دفعة راتب"},{value:"WORKER_PAYMENT",label:"دفعة عامل"},{value:"ADVANCE_REPAYMENT",label:"سداد سلفة يدوي"},{value:"ZERO_NET_PAYROLL_SETTLEMENT",label:"تسوية راتب بصافي صفر"}]} placeholder="اختر نوع الحركة" searchPlaceholder="ابحث في أنواع الحركات"/></label>
       <label>معرّف الحركة الأصلية (UUID)<input value={reversalForm.sourceId} onChange={e=>setReversalForm(v=>({...v,sourceId:e.target.value}))} placeholder="الصق معرّف الحركة"/></label>
       <label>مبلغ العكس (ج.م)<input type="number" min="0.01" step="0.01" value={reversalForm.amount} onChange={e=>setReversalForm(v=>({...v,amount:e.target.value}))}/></label>
       <label style={{gridColumn:"1 / -1"}}>سبب العكس<textarea rows={2} value={reversalForm.reason} onChange={e=>setReversalForm(v=>({...v,reason:e.target.value}))} placeholder="اكتب سبب التصحيح بالتفصيل"/></label>
       <div className="form-actions" style={{gridColumn:"1 / -1"}}><button className="primary-button" type="button" disabled={reversalSaving} onClick={()=>void submitReversal()}>{reversalSaving?"جارٍ التسجيل...":"تسجيل العكس"}</button></div>
      </div>
      {reversals.length>0&&<div className="table-wrap"><table><thead><tr><th>رقم العكس</th><th>التاريخ</th><th>نوع الأصل</th><th>معرّف الأصل</th><th>المبلغ</th><th>السبب</th><th>المنفّذ</th></tr></thead><tbody>{reversals.slice(0,20).map((r,i)=><tr key={r.id+"-"+i}><td>{r.code}</td><td>{String(r.reversal_date).slice(0,10)}</td><td>{r.source_type==="PAYROLL_PAYMENT"?"دفعة راتب":r.source_type==="WORKER_PAYMENT"?"دفعة عامل":r.source_type==="ZERO_NET_PAYROLL_SETTLEMENT"?"تسوية راتب بصافي صفر":r.source_type==="WORKER_SETTLEMENT_DIFFERENCE_EVENT"?"حدث فرق تسوية":"سداد سلفة"}</td><td><code>{r.source_id}</code></td><td>{formatMoney(Number(r.amount))}</td><td>{r.reason}</td><td>{r.created_by_username}</td></tr>)}</tbody></table></div>}
     </section>}
      </>}


      {tab==="differences"&&has("finance.worker_settlement_differences.view")&&<>
       <section className="card" style={{marginBottom:16}}>
        <div className="card-header">
         <div><h2 className="card-title">فروق تسويات العمال</h2><div className="form-hint">متابعة الجزء غير الموزع من تسوية العهدة السابقة. يوزع النظام الفرق على إنتاج العامل المعتمد لاحقًا، ويرحّل المتبقي للطلبية الأصلية بعد استيفاء شروط الثلاثين يومًا أو الإقفال.</div></div>
         <div className="form-actions">
          <button className="secondary-button" onClick={()=>void loadWorkerDifferences()} disabled={workerDifferencesLoading}>{workerDifferencesLoading?"جارٍ التحديث…":"تحديث"}</button>
          {has("finance.worker_settlement_differences.manage")&&<button className="primary-button" onClick={()=>void processWorkerDifferences()} disabled={workerDifferencesProcessing}>{workerDifferencesProcessing?"جارٍ المعالجة…":"معالجة الفروق المستحقة"}</button>}
         </div>
        </div>
        <div className="table-wrap"><table><thead><tr><th>العامل</th><th>الدفعة</th><th>الطلبية الأصلية</th><th>الفرق الأصلي</th><th>تم توزيعه</th><th>تم ترحيله</th><th>المتبقي</th><th>مؤهل من</th><th>الحالة</th><th></th></tr></thead><tbody>
         {workerDifferences.map(d=><tr key={d.id}>
          <td>{d.employee_name}</td><td className="mono">{d.payment_code}</td><td>{d.source_order_code} — {d.source_order_name}{d.source_stage_name?" / "+d.source_stage_name:""}</td>
          <td className="money">{n(Number(d.original_amount))}</td><td className="money">{n(Number(d.allocated_amount))}</td><td className="money">{n(Number(d.transferred_amount))}</td><td className="money strong">{n(Number(d.remaining_amount))}</td><td>{String(d.eligible_at).slice(0,10)}</td>
          <td>{d.status==="PENDING"?"معلق":d.status==="PARTIALLY_ALLOCATED"?"موزع جزئيًا":d.status==="ALLOCATED"?"موزع بالكامل":d.status==="TRANSFERRED_TO_SOURCE_ORDER"?"مُرحّل للطلبية":d.status==="REQUIRES_REVIEW"?"قيد المراجعة المحاسبية":"معكوس"}</td>
          <td><button className="secondary-button" onClick={()=>void loadWorkerDifferenceEvents(d.id)}>الحركات</button>
           {d.status==="REQUIRES_REVIEW"&&has("finance.worker_settlement_differences.manage")&&<button className="primary-button" style={{marginInlineStart:6}} onClick={()=>void releaseWorkerDifference(d.id)}>إعادة اعتماد</button>}
          </td>
         </tr>)}
         {!workerDifferences.length&&<tr><td colSpan={10}>{workerDifferencesLoading?"جارٍ تحميل الفروق…":"لا توجد فروق تسوية مسجلة."}</td></tr>}
        </tbody></table></div>
       </section>
       {selectedWorkerDifference&&<section className="card">
        <div className="card-header"><div><h2 className="card-title">سجل حركات فرق التسوية</h2><div className="form-hint">كل توزيع أو ترحيل أو عكس محفوظ كسجل مستقل دون حذف الحركة الأصلية.</div></div><button className="secondary-button" onClick={()=>{setSelectedWorkerDifference("");setWorkerDifferenceEvents([])}}>إغلاق</button></div>
        <div className="table-wrap"><table><thead><tr><th>التاريخ</th><th>نوع الحركة</th><th>الطلبية المستهدفة</th><th>المرحلة</th><th>الإنتاج</th><th>المبلغ</th><th>المنفذ</th><th>السبب</th><th>إجراء</th></tr></thead><tbody>
         {workerDifferenceEvents.map(e=><tr key={e.id}><td>{new Date(e.created_at).toLocaleString("ar-EG")}</td><td>{e.event_type==="ALLOCATED_TO_PRODUCTION"?"توزيع على إنتاج":e.event_type==="TRANSFERRED_TO_SOURCE_ORDER"?"ترحيل للطلبية الأصلية":e.event_type==="RELEASED_AFTER_REVIEW"?"إعادة اعتماد بعد المراجعة":"عكس الحركة"}</td><td>{e.target_order_code||"—"} {e.target_order_name||""}</td><td>{e.target_stage_name||"—"}</td><td>{e.production_code||"—"}</td><td className="money">{n(Number(e.amount))}</td><td>{e.actor_type==="SYSTEM"?"النظام":e.actor_username||"—"}</td><td>{e.reason}</td><td>{has("finance.reversals.create")&&["ALLOCATED_TO_PRODUCTION","TRANSFERRED_TO_SOURCE_ORDER"].includes(e.event_type)&&!workerDifferenceEvents.some(reversal=>reversal.reverses_event_id===e.id)&&<button className="reject-button" onClick={()=>void reverseWorkerDifferenceEvent(e)}>عكس الحركة</button>}</td></tr>)}
         {!workerDifferenceEvents.length&&<tr><td colSpan={8}>لا توجد حركات لهذا الفرق بعد.</td></tr>}
        </tbody></table></div>
       </section>}
      </>}
      {tab==="dashboard"&&<>
      <section className="card" style={{marginBottom:16}}>
       <div className="card-header"><div><h2 className="card-title">فترة عرض الملخص</h2><div className="form-hint">تؤثر التواريخ على الإيرادات والمصروفات المعروضة في هذه اللوحة فقط؛ رصيد العهدة يظل رصيدًا تراكميًا حتى آخر حركة مسجلة.</div></div><button className="secondary-button" onClick={()=>{setDashboardFrom(localDateInput(new Date(new Date().getFullYear(),new Date().getMonth(),1)));setDashboardTo(localDateInput(new Date()));}}>هذا الشهر</button></div>
       <div className="form-grid finance-four-grid" style={{padding:"0 16px 16px"}}>
        <label>من تاريخ<input type="date" value={dashboardFrom} max={dashboardTo||undefined} onChange={e=>setDashboardFrom(e.target.value)}/></label>
        <label>إلى تاريخ<input type="date" value={dashboardTo} min={dashboardFrom||undefined} onChange={e=>setDashboardTo(e.target.value)}/></label>
       </div>
      </section>
      <div className="stats finance-stats">
       <article className="card stat accent"><div className="stat-label">إجمالي الداخل</div><div className="stat-value">{n(totalIn)}</div><div className="stat-note">{dashboardRevenues.length} حركة خلال الفترة المحددة</div></article>
       <article className="card stat warning"><div className="stat-label">إجمالي الخارج</div><div className="stat-value">{n(totalOut)}</div><div className="stat-note">{dashboardExpenses.length} حركة خلال الفترة المحددة</div></article>
       <article className="card stat"><div className="stat-label">الصافي</div><div className="stat-value">{n(net)}</div><div className="stat-note">الداخل − الخارج</div></article>
       <article className="card stat neutral"><div className="stat-label">الطلبات</div><div className="stat-value">{orders.length}</div><div className="stat-note">متاحة للتحليل المالي</div></article>
       {(has("cash_custody.view")||has("cash_custody.view_own"))&&<>
        <article className="card stat accent"><div className="stat-label">إجمالي العهد الداخل</div><div className="stat-value">{n(custodyTotals.incoming)}</div><div className="stat-note">إجمالي حركات التمويل والتحصيل والتحويلات الواردة الظاهرة</div></article>
        <article className="card stat warning"><div className="stat-label">إجمالي العهد الخارج</div><div className="stat-value">{n(custodyTotals.outgoing)}</div><div className="stat-note">إجمالي الصرف والمصروفات والتحويلات الصادرة الظاهرة</div></article>
        <article className="card stat"><div className="stat-label">المتاح في العهد</div><div className="stat-value">{n(custodyTotals.available)}</div><div className="stat-note">مجموع آخر رصيد لكل موظف ضمن صلاحياتك</div></article>
       </>}
       <article className="card stat"><div className="stat-label">المصروفات المباشرة</div><div className="stat-value">{n(directExpenseTotal)}</div><div className="stat-note">مصروفات مرتبطة بتشغيل أو طلبية</div></article>
       <article className="card stat warning"><div className="stat-label">المصروفات الإدارية</div><div className="stat-value">{n(administrativeExpenseTotal)}</div><div className="stat-note">قبل توزيعها في التصفية المالية</div></article>
      </div>
      <div className="grid">
       <section className="card"><div className="card-header"><h2 className="card-title">آخر الداخل</h2><button className="link-button" onClick={()=>setTab("in")}>عرض الكل</button></div>
        <div className="table-wrap"><table><thead><tr><th>الكود</th><th>الطلبية</th><th>المصدر</th><th>المبلغ</th><th>التاريخ</th></tr></thead><tbody>
         {dashboardRevenues.slice(0,8).map(x=><tr key={x.id}><td className="mono">{x.code}</td><td>{x.order_code||"عام"}</td><td>{revenueSourceLabel(x.source)}</td><td className="money">{n(x.amount)}</td><td>{x.revenue_date}</td></tr>)}
         {!dashboardRevenues.length&&<tr><td colSpan={5}>لا توجد إيرادات خلال الفترة المحددة.</td></tr>}
        </tbody></table></div>
       </section>
       <section className="card"><div className="card-header"><h2 className="card-title">آخر الخارج</h2><button className="link-button" onClick={()=>setTab("out")}>عرض الكل</button></div>
        <div className="table-wrap"><table><thead><tr><th>الكود</th><th>الطلبية</th><th>التصنيف</th><th>المبلغ</th><th>التاريخ</th></tr></thead><tbody>
         {dashboardExpenses.slice(0,8).map(x=><tr key={x.id}><td className="mono">{x.code}</td><td>{x.order_code||"عام"}{x.stage_name?" — "+x.stage_name:""}</td><td>{x.category}</td><td className="money">{n(x.amount)}</td><td>{x.expense_date}</td></tr>)}
         {!dashboardExpenses.length&&<tr><td colSpan={5}>لا توجد مصروفات خلال الفترة المحددة.</td></tr>}
        </tbody></table></div>
       </section>
      </div>
      {has("finance.expenses.view")&&<section className="card" style={{marginTop:16}}>
       <div className="card-header">
        <div><h2 className="card-title">مراجعة الترابط المالي</h2><div className="form-hint">فحص للقراءة فقط: يبحث عن مصروف راتب ناقص أو غير مطابق، وبنود مكافآت وخصومات غير مرتبطة بحساب الموظف، ودفعات نقدية بلا حركة عهدة. لا يغيّر أي رصيد.</div></div>
        <button className="secondary-button" onClick={()=>void runPayrollReconciliation()} disabled={reconciliationLoading}>{reconciliationLoading?"جارٍ الفحص…":"فحص الترابط الآن"}</button>
       </div>
       {payrollReconciliation&&<>
        <div className="stats finance-stats">
         <article className="card stat"><div className="stat-label">مصروفات رواتب تحتاج مراجعة</div><div className="stat-value">{payrollReconciliation.counts.missingPayrollExpenses}</div></article>
         <article className="card stat"><div className="stat-label">بنود غير مرتبطة بدفتر الموظف</div><div className="stat-value">{payrollReconciliation.counts.missingAdjustmentLedgerEntries}</div></article>
         <article className="card stat"><div className="stat-label">دفعات نقدية بلا حركة عهدة</div><div className="stat-value">{payrollReconciliation.counts.cashPaymentsMissingCustodyOut}</div></article>
         <article className="card stat"><div className="stat-label">اختلافات سداد السلف</div><div className="stat-value">{payrollReconciliation.counts.advanceRepaymentLedgerMismatches}</div></article>
         <article className="card stat"><div className="stat-label">تسويات راتب بصافي صفر غير مكتملة</div><div className="stat-value">{payrollReconciliation.counts.zeroNetPayrollSettlementMismatches}</div></article>
         <article className="card stat"><div className="stat-label">عدم تطابق سداد السلف مع المسير</div><div className="stat-value">{payrollReconciliation.counts.advanceDeductionMismatches}</div></article>
         <article className="card stat"><div className="stat-label">مسيرات مدفوعة دون سداد السلف</div><div className="stat-value">{payrollReconciliation.counts.paidPayrollMissingAdvanceRepayments}</div></article>
         <article className="card stat"><div className="stat-label">دفعات رواتب غير متطابقة</div><div className="stat-value">{payrollReconciliation.counts.payrollPaymentMismatches}</div></article>
         <article className="card stat"><div className="stat-label">مصروفات بلا ربط بالعهدة</div><div className="stat-value">{payrollReconciliation.counts.expensesMissingCustodyLink}</div></article>
         <article className="card stat"><div className="stat-label">سلف يدوية بلا توريد للعهدة</div><div className="stat-value">{payrollReconciliation.counts.advanceRepaymentsMissingCustodyIn}</div></article>
         <article className="card stat"><div className="stat-label">دفعات العمال غير المطابقة</div><div className="stat-value">{payrollReconciliation.counts.workerPaymentPostingMismatches}</div></article>
         <article className="card stat"><div className="stat-label">عكسيات فروق التسوية غير المطابقة</div><div className="stat-value">{payrollReconciliation.counts.workerDifferenceEventReversalMismatches}</div></article>
        </div>
        <div className="form-hint">آخر فحص: {new Date(payrollReconciliation.checkedAt).toLocaleString("ar-EG")}. النتائج تنبيهات للمراجعة فقط، ولا يتم إصلاح السجلات تلقائيًا.</div>
        {payrollReconciliation.counts.missingPayrollExpenses>0&&<div className="table-wrap"><h3>مصروفات الرواتب</h3><table><thead><tr><th>الموظف</th><th>الشهر</th><th>صافي المسير</th><th>مصروف الحسابات</th><th>التصنيف</th></tr></thead><tbody>{payrollReconciliation.issues.missingPayrollExpenses.map(x=><tr key={x.payroll_item_id}><td>{x.full_name}</td><td>{x.period_month}</td><td>{n(Number(x.net_amount))}</td><td>{x.expense_amount==null?"غير موجود":n(Number(x.expense_amount))}</td><td>{x.category||"—"}</td></tr>)}</tbody></table></div>}
        {payrollReconciliation.counts.missingAdjustmentLedgerEntries>0&&<div className="table-wrap"><h3>المكافآت والخصومات</h3><table><thead><tr><th>الموظف</th><th>الشهر</th><th>النوع</th><th>البيان</th><th>المبلغ</th></tr></thead><tbody>{payrollReconciliation.issues.missingAdjustmentLedgerEntries.map(x=><tr key={x.adjustment_line_id}><td>{x.full_name}</td><td>{x.period_month}</td><td>{x.line_type==="BONUS"?"مكافأة":"خصم"}</td><td>{x.description}</td><td>{n(Number(x.amount))}</td></tr>)}</tbody></table></div>}
        {payrollReconciliation.counts.cashPaymentsMissingCustodyOut>0&&<div className="table-wrap"><h3>دفعات نقدية بلا حركة عهدة</h3><table><thead><tr><th>الموظف</th><th>الشهر</th><th>تاريخ الصرف</th><th>المبلغ</th><th>المرجع</th></tr></thead><tbody>{payrollReconciliation.issues.cashPaymentsMissingCustodyOut.map(x=><tr key={x.payment_id}><td>{x.full_name}</td><td>{x.period_month}</td><td>{x.payment_date}</td><td>{n(Number(x.amount))}</td><td>{x.reference||"—"}</td></tr>)}</tbody></table></div>}
        {payrollReconciliation.counts.zeroNetPayrollSettlementMismatches>0&&<div className="table-wrap"><h3>تسويات رواتب بصافي صفر غير مكتملة</h3><table><thead><tr><th>الموظف</th><th>الشهر</th><th>المستحق الواجب تسويته</th><th>قيد الخصم</th><th>السلف المسددة</th></tr></thead><tbody>{payrollReconciliation.issues.zeroNetPayrollSettlementMismatches.map(x=><tr key={x.payroll_item_id}><td>{x.full_name}</td><td>{x.period_month}</td><td>{n(Number(x.expected_offset))}</td><td>{x.debit_amount==null?"غير موجود":n(Number(x.debit_amount))}</td><td>{n(Number(x.committed_repayments))}</td></tr>)}</tbody></table></div>}
        {payrollReconciliation.counts.workerPaymentPostingMismatches>0&&<div className="table-wrap"><h3>دفعات العمال غير المطابقة</h3><table><thead><tr><th>معرف الدفعة</th><th>إجمالي المستحق</th><th>النقد المدفوع</th><th>السلف المسددة</th><th>قيد العامل</th><th>المصروفات</th><th>تخصيص الإنتاج</th></tr></thead><tbody>{payrollReconciliation.issues.workerPaymentPostingMismatches.map(x=><tr key={x.worker_payment_id}><td className="mono">{x.worker_payment_id}</td><td>{n(Number(x.gross_amount))}</td><td>{n(Number(x.cash_paid_amount))}</td><td>{n(Number(x.advance_repayment_amount))}</td><td>{n(Number(x.ledger_debit))}</td><td>{n(Number(x.expense_total))}</td><td>{n(Number(x.allocation_amount))}</td></tr>)}</tbody></table></div>}
        {payrollReconciliation.counts.workerDifferenceEventReversalMismatches>0&&<div className="table-wrap"><h3>عكسيات فروق التسوية غير المطابقة</h3><table><thead><tr><th>الحركة الأصلية</th><th>العكس المالي</th><th>مبلغ الحركة</th><th>مبلغ قيد العكس</th></tr></thead><tbody>{payrollReconciliation.issues.workerDifferenceEventReversalMismatches.map((x,i)=><tr key={x.reversal_event_id||x.source_event_id||i}><td className="mono">{x.source_event_id||"—"}</td><td className="mono">{x.reversal_id||"—"}</td><td>{x.original_amount==null?"—":n(Number(x.original_amount))}</td><td>{x.journal_amount==null?"غير موجود":n(Number(x.journal_amount))}</td></tr>)}</tbody></table></div>}
        {payrollReconciliation.counts.advanceRepaymentLedgerMismatches>0&&<div className="table-wrap"><h3>قيود سداد السلف غير المطابقة</h3><table><thead><tr><th>الموظف</th><th>الشهر</th><th>كود السلفة</th><th>قسط المسير</th><th>السداد المسجل</th><th>قيد الموظف</th></tr></thead><tbody>{payrollReconciliation.issues.advanceRepaymentLedgerMismatches.map(x=><tr key={x.repayment_id}><td>{x.full_name}</td><td>{x.period_month}</td><td>{x.advance_code}</td><td>{n(Number(x.expected_repayment_amount))}</td><td>{x.repayment_amount==null?"غير موجود":n(Number(x.repayment_amount))}</td><td>{x.credit_amount==null?"غير موجود":n(Number(x.credit_amount))}</td></tr>)}</tbody></table></div>}
       </>}
      </section>}
      {has("finance.expenses.view")&&<section className="card" style={{marginTop:16}}>
       <div className="card-header">
        <div><h2 className="card-title">المطابقة المستقلة لدفعات العمال</h2><div className="form-hint">يفحص كل دفعة على حدة ويربط المستحق بالنقد والسلف ودفتر العامل والمصروف والعهدة وتوزيعات الإنتاج وفروق التسوية والعكس المالي. الفحص للقراءة فقط ولا يصلح أو يغيّر أي سجل.</div></div>
        <button className="secondary-button" onClick={()=>void runWorkerPaymentReconciliation()} disabled={workerPaymentReconciliationLoading}>{workerPaymentReconciliationLoading?"جارٍ فحص الدفعات…":"ابدأ المطابقة المستقلة"}</button>
       </div>
       {workerPaymentReconciliation&&<>
        <div className="stats finance-stats">
         <article className="card stat"><div className="stat-label">دفعات تم فحصها</div><div className="stat-value">{workerPaymentReconciliation.paymentCount}</div></article>
         <article className="card stat"><div className="stat-label">إجمالي الملاحظات</div><div className="stat-value">{workerPaymentReconciliation.issueCount}</div></article>
         <article className="card stat"><div className="stat-label">دفعات بها ملاحظات</div><div className="stat-value">{new Set(workerPaymentReconciliation.issues.map(x=>x.workerPaymentId)).size}</div></article>
        </div>
        <div className="form-hint">آخر فحص: {new Date(workerPaymentReconciliation.checkedAt).toLocaleString("ar-EG")}. كل سطر يمثل اختبارًا غير مطابق، وقد تظهر أكثر من ملاحظة للدفعة نفسها.</div>
        {workerPaymentReconciliation.issueCount>0?<div className="table-wrap"><table><thead><tr><th>معرف الدفعة</th><th>العامل</th><th>معرف العامل</th><th>نوع الاختلاف</th><th>المتوقع</th><th>الفعلي</th><th>إجمالي الدفعة</th><th>النقد</th><th>السلف</th></tr></thead><tbody>
         {workerPaymentReconciliation.issues.map((x,i)=><tr key={x.workerPaymentId+"-"+x.issueType+"-"+i}>
          <td className="mono">{x.workerPaymentId}</td><td>{x.employeeName} ({x.employeeCode})</td><td className="mono">{x.employeeId}</td><td>{({
            PAYMENT_TOTAL_MISMATCH:"إجمالي الدفعة لا يساوي النقد والسلف",
            SETTLEMENT_LINK_MISMATCH:"رابط التسوية غير مطابق",
            EARNINGS_LEDGER_MISMATCH:"قيد دفتر العامل غير مطابق",
            ADVANCE_REPAYMENT_MISMATCH:"سداد السلف غير مطابق",
            WORKER_PAYMENT_EXPENSE_MISMATCH:"مصروف الدفعة غير مطابق",
            CASH_CUSTODY_MISMATCH:"حركة العهدة غير مطابقة",
            WORKER_PAYMENT_EXPENSE_CUSTODY_LINK_MISMATCH:"رابط مصروف الدفعة بحركة العهدة غير مطابق",
            PRODUCTION_ALLOCATION_MISMATCH:"توزيعات الإنتاج غير مطابقة",
            SETTLEMENT_DIFFERENCE_MISMATCH:"فرق التسوية غير مطابق",
            WORKER_PAYMENT_REVERSAL_MISMATCH:"عكس الدفعة أو المصروف غير مكتمل",
            WORKER_PAYMENT_CUSTODY_REVERSAL_MISMATCH:"عكس حركة العهدة غير مكتمل",
            WORKER_PAYMENT_REVERSAL_LEDGER_MISMATCH:"قيد عكس دفتر العامل غير مطابق",
            WORKER_PAYMENT_REVERSAL_ALLOCATIONS_MISMATCH:"عكس توزيعات الإنتاج غير مكتمل",
            WORKER_PAYMENT_REVERSAL_DIFFERENCE_EVENTS_ACTIVE:"أحداث فروق التسوية لم تُعكس بالكامل"
          } as Record<string,string>)[x.issueType]||x.issueType}</td>
          <td>{x.expected===null?"—":typeof x.expected==="number"?n(x.expected):x.expected}</td><td>{x.actual===null?"—":typeof x.actual==="number"?n(x.actual):x.actual}</td>
          <td>{n(x.details.grossAmount)}</td><td>{n(x.details.cashPaidAmount)}</td><td>{n(x.details.advanceRepaymentAmount)}</td>
         </tr>)}
        </tbody></table></div>:<div className="form-hint">لا توجد فروق في دفعات العمال التي تم فحصها.</div>}
       </>}
      </section>}
     </>}

     {tab==="in"&&<section className="card">
      <div className="card-header"><div><h2 className="card-title">الداخل — الإيرادات</h2><div className="form-hint">الإيرادات المرتبطة بالطلبات والواردات العامة أو الإدارية من المدير المالي.</div></div></div>
      {(has("cash_custody.order_collection")||has("cash_custody.order_collection_own"))&&<section className="card nested-card">
       <div className="card-header"><div><h3 className="card-title">تحصيل عميل على عهدة موظف</h3><div className="form-hint">يسجل إيراد الطلبية ووارد العهدة في حركة واحدة، من غير تكرار عند تحويل الأموال لاحقًا.</div></div></div>
       <div className="form-grid finance-four-grid">
        <label>الطلبية<SearchableSelect value={collectionForm.orderId} onChange={v=>setCollectionForm({...collectionForm,orderId:v})} options={orders.map(o=>({value:o.id,label:orderLabel(o),meta:o.code}))} placeholder="اختر الطلبية" searchPlaceholder="ابحث بكود أو اسم الطلبية"/></label>
        {has("cash_custody.order_collection")&&<label>الموظف المستلم<SearchableSelect value={collectionForm.employeeId} onChange={v=>setCollectionForm({...collectionForm,employeeId:v})} options={employees.map(e=>({value:e.id,label:e.full_name,meta:e.code}))} placeholder="اختر الموظف" searchPlaceholder="ابحث باسم الموظف"/></label>}
        <label>المبلغ<input type="number" min="0.01" step="0.01" value={collectionForm.amount} onChange={e=>setCollectionForm({...collectionForm,amount:e.target.value})}/></label>
        <label>البيان<input value={collectionForm.description} onChange={e=>setCollectionForm({...collectionForm,description:e.target.value})}/></label>
        <label>ملاحظات اختيارية<input value={collectionForm.notes} onChange={e=>setCollectionForm({...collectionForm,notes:e.target.value})}/></label>
       </div>
       <div className="form-actions"><button className="primary-button" onClick={addOrderCollection}>تسجيل التحصيل وإضافته للعهدة</button></div>
      </section>}
      {has("finance.revenues.create")&&<div className="form-grid finance-four-grid">
       <label>الطلبية <span className="optional">اختياري</span><SearchableSelect value={rForm.orderId} onChange={v=>setRForm({...rForm,orderId:v})} options={[{value:"",label:"وارد عام / إداري"},...activeOrders.map(o=>({value:o.id,label:orderLabel(o),meta:o.code}))]} placeholder="وارد عام / إداري" searchPlaceholder="ابحث بكود أو اسم الطلبية"/></label>
       <label>المبلغ<input type="number" min="0.01" step="0.01" value={rForm.amount} onChange={e=>setRForm({...rForm,amount:e.target.value})}/></label>
       <label>المصدر<input value={rForm.source} onChange={e=>setRForm({...rForm,source:e.target.value})}/></label>
       <label>ملاحظات<input value={rForm.notes} onChange={e=>setRForm({...rForm,notes:e.target.value})}/></label>
      </div>}
      {has("finance.revenues.create")&&<div className="form-actions"><button className="primary-button" onClick={addRevenue}>تسجيل الإيراد</button></div>}
      <div className="table-wrap"><table><thead><tr><th>الكود</th><th>الطلبية</th><th>المصدر</th><th>المبلغ</th><th>التاريخ</th><th>الملاحظات</th><th>سجل بواسطة</th></tr></thead><tbody>{revenues.map(x=><tr key={x.id}><td className="mono">{x.code}</td><td>{x.order_code||"عام"}</td><td>{revenueSourceLabel(x.source)}</td><td className="money">{n(x.amount)}</td><td>{x.revenue_date}</td><td>{x.notes||"—"}</td><td>{x.created_by_username||"غير مسجل"}</td></tr>)}{!revenues.length&&<tr><td colSpan={7}>لا توجد إيرادات.</td></tr>}</tbody></table></div>
     </section>}

     {tab==="out"&&<section className="card">
      <div className="card-header"><div><h2 className="card-title">الخارج — المصروفات</h2><div className="form-hint">المصروفات العامة أو المرتبطة بطلبية ومرحلة محددة. لو بتسدد مستحقات عمال مسجلة بالفعل، استخدم مدفوعات العمال بدل تسجيل مصروف جديد لتجنب تكرار التكلفة.</div></div></div>
      {has("finance.expenses.create")&&<div className="form-grid finance-four-grid">
       <label>نوع المصروف<SearchableSelect value={eForm.expenseType} onChange={v=>setEForm({...eForm,expenseType:v as "DIRECT"|"ADMINISTRATIVE",orderId:v==="ADMINISTRATIVE"?"":eForm.orderId,orderStageId:v==="ADMINISTRATIVE"?"":eForm.orderStageId})} options={[{value:"DIRECT",label:"مصروف مباشر"},{value:"ADMINISTRATIVE",label:"مصروف إداري — يوزع وقت التصفية"}]} placeholder="اختر نوع المصروف" searchPlaceholder="ابحث في أنواع المصروفات"/></label>
       {eForm.expenseType==="DIRECT"&&<label>الطلبية <span className="optional">اختياري</span><SearchableSelect value={eForm.orderId} onChange={v=>setEForm({...eForm,orderId:v,orderStageId:""})} options={[{value:"",label:"مصروف عام"},...activeOrders.map(o=>({value:o.id,label:orderLabel(o),meta:o.code}))]} placeholder="مصروف عام" searchPlaceholder="ابحث بكود أو اسم الطلبية"/></label>}
        {eForm.expenseType==="DIRECT"&&eForm.orderId&&<label>مرحلة الإنتاج <span className="optional">اختياري</span><SearchableSelect value={eForm.orderStageId} onChange={v=>setEForm({...eForm,orderStageId:v})} options={[{value:"",label:"تكلفة على الطلبية بالكامل"},...expenseStages.filter(st=>st.status!=="CANCELLED").map(st=>({value:st.id,label:`${st.sequence_no}. ${st.stage_name}`}))]} placeholder="تكلفة على الطلبية بالكامل" searchPlaceholder="ابحث باسم المرحلة"/></label>}
       <label>مصدر المصروف<SearchableSelect value={eForm.paidFromEmployeeId} onChange={v=>setEForm({...eForm,paidFromEmployeeId:v})} options={[{value:"",label:"مصروف عادي — بدون خصم عهدة"},{value:"HISTORICAL",label:"تسوية سجل قديم — بدون عهدة"},...employees.map(emp=>({value:emp.id,label:"من عهدة: "+emp.full_name,meta:emp.code}))]} placeholder="مصروف عادي — بدون خصم عهدة" searchPlaceholder="ابحث باسم الموظف"/></label>
       {eForm.paidFromEmployeeId==="HISTORICAL"&&<div className="form-hint" style={{gridColumn:"1/-1"}}>تسوية سجل قديم: لازم تاريخ المصروف يقع داخل فترة مالية مفتوحة. سيتم تسجيله في السجلات والتقارير دون إنشاء حركة خصم من عهدة أي موظف.</div>}
       <div className="form-hint" style={{gridColumn:"1/-1"}}>لو فيه تلفية أو تكلفة هتتخصم من مرتب عامل: سجّل المصروف هنا كمصروف محاسبي فقط، وسجّل خصم المرتب يدويًا في مسير الرواتب. اختَر عهدة موظف فقط لو المبلغ اتدفع فعلًا من رصيده النقدي.</div>
       <label>التصنيف<SearchableSelect value={eForm.category} onChange={v=>setEForm({...eForm,category:v})} options={["بوفيه","كهرباء","صيانة وتكاليف ماكينات","تلفيات وإهلاك","مصاريف لخدمة المصنع","نقل - بنزين","نقل - كارتة","نقل - أجرة تحميل وتنزيل","نقل - صيانة سيارات","نقل - أخرى","مياه","إنترنت واتصالات","نظافة","إيجار","أخرى"].map(name=>({value:name,label:name}))} placeholder="اختر التصنيف" searchPlaceholder="ابحث في التصنيفات"/></label>
       <label>الوصف<input value={eForm.description} onChange={e=>setEForm({...eForm,description:e.target.value})}/></label>
       <label>تاريخ المصروف<input type="date" value={eForm.expenseDate} onChange={e=>setEForm({...eForm,expenseDate:e.target.value})}/></label>
       <label>المبلغ<input type="number" min="0.01" step="0.01" value={eForm.amount} onChange={e=>setEForm({...eForm,amount:e.target.value})}/></label>
      </div>}
      {has("finance.expenses.create")&&<div className="form-actions"><button className="primary-button" onClick={addExpense}>تسجيل المصروف</button></div>}
      <div className="table-wrap"><table><thead><tr><th>الكود</th><th>الطلبية</th><th>التصنيف</th><th>الوصف</th><th>الأصلي</th><th>المعكوس</th><th>المعاد توزيعه</th><th>الصافي</th><th>التاريخ</th><th>سجل بواسطة</th></tr></thead><tbody>{expenses.map(x=><tr key={x.id}><td className="mono">{x.code}</td><td>{x.order_code||"عام"}</td><td>{x.category}</td><td>{x.description}</td><td className="money">{n(x.amount)}</td><td className="money">{n(x.reversed_amount??0)}</td><td className="money">{n(x.difference_allocated_amount??0)}</td><td className="money strong">{n(x.effective_amount??x.amount)}</td><td>{x.expense_date}</td><td>{x.created_by_username||"غير مسجل"}</td></tr>)}{!expenses.length&&<tr><td colSpan={10}>لا توجد مصروفات.</td></tr>}</tbody></table></div>
     </section>}

     {tab==="out"&&has("finance.expenses.view")&&<section className="card">
      <div className="card-header"><div><h2 className="card-title">المصروفات الإدارية</h2><div className="form-hint">سجل كل مصروف ببيان مستقل. عند تصفية الفترة يوزع النظام الإجمالي افتراضيًا على الطلبيات حسب تكلفة كل طلبية، ويمكن تعديل الأنصبة قبل الإقفال.</div></div><span className="count-badge">{expenses.filter(x=>x.expense_type==="ADMINISTRATIVE").length}</span></div>
      <div className="card-body">
       <h3 className="card-title">فلاتر المصروفات</h3>
       <div className="form-grid finance-four-grid">
        <label>من تاريخ<input type="date" value={adminExpenseFrom} onChange={e=>setAdminExpenseFrom(e.target.value)}/></label>
        <label>إلى تاريخ<input type="date" value={adminExpenseTo} onChange={e=>setAdminExpenseTo(e.target.value)}/></label>
        <label>التصنيف<SearchableSelect value={adminExpenseCategory} onChange={setAdminExpenseCategory} options={[{value:"ALL",label:"كل التصنيفات"},...Array.from(new Set(expenses.filter(x=>x.expense_type==="ADMINISTRATIVE").map(x=>x.category))).sort().map(c=>({value:c,label:c}))]} placeholder="كل التصنيفات" searchPlaceholder="ابحث في التصنيفات"/></label>
        <label>بحث في البيان أو الكود<input value={adminExpenseSearch} onChange={e=>setAdminExpenseSearch(e.target.value)} placeholder="اكتب جزءًا من البيان أو الكود"/></label>
       </div>
       <div className="form-actions"><button className="secondary-btn" onClick={()=>{setAdminExpenseFrom("");setAdminExpenseTo("");setAdminExpenseCategory("ALL");setAdminExpenseSearch("")}}>مسح الفلاتر</button><strong>عدد النتائج: {filteredAdministrativeExpenses.length}</strong></div>
       <div className="table-wrap"><table><thead><tr><th>الكود</th><th>التصنيف</th><th>البيان التفصيلي</th><th>المبلغ</th><th>التاريخ</th><th>دفع من عهدة</th><th>سجل بواسطة</th></tr></thead><tbody>{filteredAdministrativeExpenses.map(x=><tr key={x.id}><td className="mono">{x.code}</td><td>{x.category}</td><td>{x.description}</td><td className="money">{n(x.amount)}</td><td>{x.expense_date}</td><td>{x.paid_from_employee_id?employees.find(e=>e.id===x.paid_from_employee_id)?.full_name||"موظف":"—"}</td><td>{x.created_by_username||"غير مسجل"}</td></tr>)}{!filteredAdministrativeExpenses.length&&<tr><td colSpan={7}>{expenses.some(x=>x.expense_type==="ADMINISTRATIVE")?"لا توجد نتائج مطابقة للفلاتر الحالية.":"لا توجد مصروفات إدارية مسجلة."}</td></tr>}</tbody></table></div>
      </div>
     </section>}

     {tab==="periods"&&has("finance.period_close.view")&&<section className="card">
      <div className="card-header"><div><h2 className="card-title">تصفية وإقفال الفترة المالية</h2><div className="form-hint">المصروفات الإدارية تتجمع خلال الفترة، ثم توزع افتراضيًا بنسبة تكلفة كل طلبية. تقدر تعدل التوزيع قبل الإقفال.</div></div></div>
      {has("finance.period_close.create")&&<div className="card-body">
       <h3 className="card-title">إنشاء فترة جديدة</h3>
       <div className="form-grid finance-four-grid">
        <label>اسم الفترة<input value={periodForm.name} onChange={e=>setPeriodForm({...periodForm,name:e.target.value})} placeholder="مثال: تصفية أكتوبر ٢٠٢٦"/></label>
        <label>من تاريخ<input type="date" value={periodForm.periodStart} onChange={e=>setPeriodForm({...periodForm,periodStart:e.target.value})}/></label>
        <label>إلى تاريخ<input type="date" value={periodForm.periodEnd} onChange={e=>setPeriodForm({...periodForm,periodEnd:e.target.value})}/></label>
        <label>ملاحظات<input value={periodForm.notes} onChange={e=>setPeriodForm({...periodForm,notes:e.target.value})}/></label>
       </div>
       <div className="form-actions"><button className="primary-button" onClick={createPeriod}>إنشاء الفترة</button></div>
      </div>}
      <div className="card-body">
       <label className="finance-select">الفترة المسجلة<SearchableSelect value={selectedPeriodId} onChange={value=>void loadPeriodDetail(value)} options={[{value:"",label:"اختر فترة مالية"},...periods.map(p=>({value:p.id,label:p.name,meta:p.period_start+" إلى "+p.period_end+" · "+(p.status==="CLOSED"?"مقفلة":p.status==="READY_FOR_APPROVAL"?"بانتظار اعتماد المدير":p.status==="UNDER_REVIEW"?"قيد المراجعة":"مفتوحة")}))]} placeholder="اختر فترة مالية" searchPlaceholder="ابحث في الفترات"/></label>
       {periodDetail&&<>
        <div className="detail-grid finance-detail"><div><b>الفترة</b><span>{periodDetail.period.name}</span></div><div><b>المصروفات الإدارية</b><span>{n(periodDetail.expenses.reduce((s,x)=>s+Number(x.amount),0))}</span></div><div><b>الموزع</b><span>{n(periodDetail.allocations.reduce((s,x)=>s+Number(x.amount),0))}</span></div><div><b>الحالة</b><span>{periodDetail.period.status==="CLOSED"?"مقفلة":periodDetail.period.status==="READY_FOR_APPROVAL"?"بانتظار اعتماد المدير":periodDetail.period.status==="UNDER_REVIEW"?"قيد المراجعة المحاسبية":"مفتوحة"}</span></div></div>
        {(periodDetail.openingBalances?.length??0)>0&&<><h3 className="card-title">الأرصدة الافتتاحية المُرحّلة</h3><div className="form-hint">أرصدة من الفترة السابقة، وليست حركات قبض أو صرف جديدة.</div><div className="table-wrap"><table><thead><tr><th>نوع الرصيد</th><th>المعرّف</th><th>تفاصيل الرصيد</th><th>الفترة المصدر</th></tr></thead><tbody>{(periodDetail.openingBalances??[]).map((x,i)=><tr key={x.balance_type+":"+x.entity_key+":"+i}><td>{x.balance_type}</td><td className="mono">{x.entity_key}</td><td><code>{JSON.stringify(x.balance)}</code></td><td className="mono">{x.source_period_id}</td></tr>)}</tbody></table></div></>}
        {periodDetail.period.status!=="CLOSED"&&<div className="card" style={{margin:"12px 0"}}>
         <div className="card-header"><div><h3 className="card-title">فحوصات ما قبل الإقفال</h3><div className="form-hint">{closeCheck?.primaryWarehouse?"المخزن الأساسي: "+closeCheck.primaryWarehouse.name:"قراءة فقط، لا تغيّر أي بيانات."}</div></div><button type="button" className="secondary-button" disabled={closeCheckLoading} onClick={()=>void loadCloseCheck(selectedPeriodId)}>{closeCheckLoading?"جارٍ الفحص…":"إعادة الفحص"}</button></div>
         {closeCheck&&<div style={{padding:"0 16px 14px",display:"grid",gap:8}}>
          {closeCheck.blocked&&<div className="alert error" style={{fontWeight:700}}>الإقفال متوقف: يوجد فحص إلزامي لم يكتمل. أكمله قبل الاعتماد النهائي.</div>}
          {!closeCheck.blocked&&<div className="alert info" style={{background:"#ecfdf3",color:"#067647",border:"1px solid #12b76a",fontWeight:700}}>الفحوصات الإلزامية مكتملة.</div>}
          {closeCheck.checks.map(c=><div key={c.key} style={{display:"flex",gap:10,alignItems:"flex-start",padding:"8px 10px",borderRadius:10,border:"1px solid "+(c.ok?"#d1fadf":c.blocking?"#fecdca":"#fedf89"),background:c.ok?"#f6fef9":c.blocking?"#fffbfa":"#fffcf5"}}>
           <span aria-hidden style={{fontWeight:800,color:c.ok?"#067647":c.blocking?"#b42318":"#b54708"}}>{c.ok?"✓":c.blocking?"✕":"!"}</span>
           <div><strong>{c.label}</strong> <span className="form-hint">({c.blocking?"إلزامي":"تحذير"})</span><div className="form-hint">{c.detail}</div></div>
          </div>)}
         </div>}
        </div>}
        <h3 className="card-title">المصروفات الإدارية داخل الفترة</h3>
        <div className="table-wrap"><table><thead><tr><th>التاريخ</th><th>الكود</th><th>التصنيف</th><th>البيان</th><th>القيمة</th></tr></thead><tbody>{periodDetail.expenses.map(x=><tr key={x.id}><td>{x.expense_date}</td><td className="mono">{x.code}</td><td>{x.category}</td><td>{x.description}</td><td className="money">{n(x.amount)}</td></tr>)}{!periodDetail.expenses.length&&<tr><td colSpan={5}>لا توجد مصروفات إدارية في الفترة المحددة.</td></tr>}</tbody></table></div>
        <div className="card-header"><div><h3 className="card-title">توزيع المصروفات على الطلبيات</h3><div className="form-hint">عدّل المبالغ يدويًا إذا لزم الأمر، مع الحفاظ على إجمالي كل مصروف مساويًا لقيمته الأصلية.</div></div></div>
        <div className="detail-grid finance-detail"><div><b>إجمالي المصروفات</b><span>{n(periodDetail.expenses.reduce((s,x)=>s+Number(x.amount),0))}</span></div><div><b>إجمالي الموزع</b><span>{n(periodDetail.allocations.reduce((s,x)=>s+Number(x.amount),0))}</span></div><div><b>المتبقي</b><span>{n(periodDetail.expenses.reduce((s,x)=>s+Number(x.amount),0)-periodDetail.allocations.reduce((s,x)=>s+Number(x.amount),0))}</span></div></div>
        <div className="table-wrap"><table><thead><tr><th>المصروف</th><th>الطلبية المستفيدة</th><th>المبلغ الموزع</th><th>إجراء</th></tr></thead><tbody>{periodDetail.allocations.map((a,i)=><tr key={a.id}><td>{a.expense_code} — {a.expense_description}</td><td><SearchableSelect disabled={periodDetail.period.status==="CLOSED"} value={a.order_id} onChange={v=>{const order=periodDetail.orders.find(o=>o.id===v);setPeriodDetail(d=>d?({...d,allocations:d.allocations.map((x,j)=>j===i?({...x,order_id:v,order_code:order?.code||"",order_name:order?.order_name||""}):x)}):d)}} options={periodDetail.orders.map(o=>({value:o.id,label:orderLabel(o),meta:o.code}))} placeholder="اختر الطلبية" searchPlaceholder="ابحث بكود أو اسم الطلبية"/></td><td><input type="number" min="0" step="0.01" disabled={periodDetail.period.status==="CLOSED"} value={a.amount} onChange={e=>setPeriodDetail(d=>d?({...d,allocations:d.allocations.map((x,j)=>j===i?({...x,amount:Number(e.target.value)}):x)}):d)}/></td><td><button type="button" className="secondary-button" disabled={periodDetail.period.status==="CLOSED"} onClick={()=>setPeriodDetail(d=>d?({...d,allocations:d.allocations.filter((_,j)=>j!==i)}):d)}>حذف</button></td></tr>)}{!periodDetail.allocations.length&&<tr><td colSpan={4}>لم يتم إنشاء صفوف توزيع بعد. أضف توزيعًا لكل مصروف أو استخدم التوزيع التلقائي.</td></tr>}</tbody></table></div>
        {periodDetail.period.status==="OPEN"&&has("finance.period_close.create")&&periodDetail.expenses.length>0&&<div className="form-actions" style={{flexWrap:"wrap"}}>{periodDetail.expenses.map(expense=><button key={expense.id} type="button" className="secondary-button" disabled={periodSaving||!periodDetail.orders.length} onClick={()=>setPeriodDetail(d=>{if(!d)return d;const order=d.orders[0];if(!order)return d;return {...d,allocations:[...d.allocations,{id:"draft-"+crypto.randomUUID(),expense_id:expense.id,order_id:order.id,amount:0,expense_code:expense.code,expense_description:expense.description,order_code:order.code,order_name:order.order_name}]}})}>إضافة توزيع: {expense.code}</button>)}</div>}
        {periodDetail.period.status==="OPEN"&&has("finance.period_close.create")&&<div className="form-actions">
         <button className="secondary-button" disabled={periodSaving||periodDetail.period.status!=="OPEN"} onClick={endToday}>نهاية الفترة = اليوم</button>
         <button className="secondary-button" disabled={periodSaving||!periodDetail.expenses.length} onClick={autoAllocate}>توزيع تلقائي حسب التكلفة</button>
         <button className="secondary-button" disabled={periodSaving||!periodDetail.allocations.length} onClick={saveAllocations}>حفظ التوزيع المعدّل</button>
         {has("finance.period_close.review")&&<button className="primary-button" disabled={periodSaving||(periodDetail.expenses.length>0&&!periodDetail.allocations.length)} onClick={closePeriod}>إرسال للمراجعة المحاسبية</button>}
        </div>}
       </>}
      </div>
     </section>}
     {periodDetail?.period.status==="CLOSED"&&selectedPeriodId&&has("finance.period_close.view")&&<PeriodCloseReport key={selectedPeriodId} periodId={selectedPeriodId}/>}
     {periodDetail?.period.status==="CLOSED"&&has("finance.period_close.reopen")&&<section className="card"><div className="form-actions"><button className="secondary-button" disabled={periodSaving} onClick={reopenPeriod}>إعادة فتح الفترة (صلاحية خاصة)</button><button className="secondary-button" onClick={async()=>{try{const r=await api<{data:{report:unknown;report_sha256:string;snapshot_no:number;integrityVerified:boolean}}>("/api/accounting/periods/"+selectedPeriodId+"/report");window.alert(JSON.stringify(r.data.report,null,2));setMessage("تقرير الإقفال رقم "+r.data.snapshot_no+" — "+(r.data.integrityVerified?"تم التحقق من سلامة البصمة":"تحذير: فشل التحقق من سلامة التقرير")+". SHA-256: "+r.data.report_sha256);setError("")}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل تقرير الإقفال")}}}>عرض بيانات تقرير الإقفال</button></div></section>}
     {periodDetail&&(periodDetail.period.status==="UNDER_REVIEW"&&has("finance.period_close.review")||periodDetail.period.status==="READY_FOR_APPROVAL"&&has("finance.period_close.approve"))&&<section className="card"><div className="form-actions"><button className="primary-button" disabled={periodSaving} onClick={closePeriod}>{periodDetail.period.status==="UNDER_REVIEW"?"اعتماد المراجعة المحاسبية":"الإقفال النهائي"}</button>{has("finance.period_close.review")&&<button className="secondary-button" disabled={periodSaving} onClick={returnPeriodForCorrections}>إعادة للتعديل مع توثيق السبب</button>}</div></section>}
     {tab==="profitability"&&has("finance.profitability.view")&&<section className="card">
      <div className="card-header"><div><h2 className="card-title">لوحة كل الطلبيات</h2><div className="form-hint">الإيرادات والتكاليف المباشرة والإدارية وتكلفة المخزون وأجور الإنتاج وصافي الربح لكل طلبية. قيمة العقد تمثل الإيراد المستحق تعاقديًا، بينما الإيراد المسجل هو ما تم تسجيله فعليًا. التحصيل النقدي لا يُضاف مرة ثانية للإيرادات.</div></div><button className="secondary-button" onClick={()=>void load()}>تحديث البيانات</button></div>
      <div className="stats finance-stats">
       <article className="card stat"><div className="stat-label">عدد الطلبيات</div><div className="stat-value">{orderFinance.length}</div></article>
       <article className="card stat accent"><div className="stat-label">{"الإيراد المستحق تعاقديًا"}</div><div className="stat-value">{n(orderFinance.reduce((sum,x)=>sum+Number(x.accrued_revenue||0),0))}</div></article><article className="card stat"><div className="stat-label">الإيراد المسجل</div><div className="stat-value">{n(orderFinance.reduce((sum,x)=>sum+Number(x.revenue||0),0))}</div></article>
       <article className="card stat warning"><div className="stat-label">إجمالي التكلفة</div><div className="stat-value">{n(orderFinance.reduce((sum,x)=>sum+Number(x.total_cost||0),0))}</div></article>
       <article className="card stat"><div className="stat-label">صافي الربح</div><div className="stat-value">{n(orderFinance.reduce((sum,x)=>sum+Number(x.profit||0),0))}</div></article>
      </div>
      <div className="table-wrap"><table><thead><tr><th>كود الطلبية</th><th>اسم الطلبية</th><th>العميل</th><th>الحالة</th><th>{"الإيراد المستحق"}</th><th>الإيراد المسجل</th><th>مصروف مباشر</th><th>توزيع إداري مُقفل</th><th>تكلفة مخزون</th><th>أجور إنتاج</th><th>إجمالي التكلفة</th><th>صافي الربح</th><th>الهامش</th></tr></thead><tbody>
       {orderFinance.map(x=><tr key={x.id}><td className="mono">{x.code}</td><td>{x.order_name}</td><td>{x.customer_name||"—"}</td><td>{x.status}</td><td className="money">{n(x.accrued_revenue)}</td><td className="money">{n(x.revenue)}</td><td className="money">{n(x.direct_expenses)}</td><td className="money">{n(x.administrative_allocation)}</td><td className="money">{n(x.material_cost)}</td><td className="money">{n(x.labor_cost)}</td><td className="money">{n(x.total_cost)}</td><td className="money">{n(x.profit)}</td><td>{x.margin_percent==null?"—":n(x.margin_percent)+"%"}</td></tr>)}
       {!orderFinance.length&&<tr><td colSpan={12}>لا توجد بيانات طلبيات متاحة أو لا توجد صلاحية التحليل المالي.</td></tr>}
      </tbody></table></div>
     </section>}
     {tab==="custody"&&(has("cash_custody.view")||has("cash_custody.view_own"))&&<section className="card">
      {has("cash_custody.create")&&has("finance.expenses.create")&&<section className="nested-card">
       <div className="card-header"><div><h2 className="card-title">إضافة رصيد عهدة من خارج حسابات الشركة</h2><div className="form-hint">للمدير المالي فقط. تزيد رصيد الموظف كتمويل للعهدة، ولا تُسجل إيراد مبيعات أو تحصيلًا من عميل.</div></div></div>
       <div className="form-grid finance-four-grid">
        <label>الموظف<SearchableSelect value={topUpForm.employeeId} onChange={v=>setTopUpForm({...topUpForm,employeeId:v})} options={employees.map(emp=>({value:emp.id,label:emp.full_name,meta:emp.code}))} placeholder="اختر صاحب العهدة" searchPlaceholder="ابحث باسم الموظف"/></label>
        <label>المبلغ<input type="number" min="0.01" step="0.01" value={topUpForm.amount} onChange={e=>setTopUpForm({...topUpForm,amount:e.target.value})}/></label>
        <label>التاريخ<input type="date" value={topUpForm.transactionDate} onChange={e=>setTopUpForm({...topUpForm,transactionDate:e.target.value})}/></label>
        <label>البيان<input value={topUpForm.description} onChange={e=>setTopUpForm({...topUpForm,description:e.target.value})}/></label>
        <label>ملاحظات <span className="optional">اختياري</span><input value={topUpForm.notes} onChange={e=>setTopUpForm({...topUpForm,notes:e.target.value})}/></label>
       </div>
       <div className="form-actions"><button className="primary-button" onClick={addExternalTopUp}>إضافة الرصيد</button></div>
      </section>}
      <div className="card-header"><div><h2 className="card-title">سجل حركة العهدة النقدية</h2><div className="form-hint">كل وارد وصادر وتحويل، مع الموظف والبيان والطلبية إن وجدت واسم الحساب الذي سجّل الحركة. العهدة لا تُجمع مرة أخرى ضمن إيرادات الشركة.</div></div><button className="secondary-button" onClick={()=>void load()}>تحديث</button></div>
      <div className="stats finance-stats">
       <article className="card stat accent"><div className="stat-label">إجمالي الوارد المعروض</div><div className="stat-value">{n(cashTransactions.filter(x=>x.direction==="IN").reduce((sum,x)=>sum+Number(x.amount||0),0))}</div></article>
       <article className="card stat warning"><div className="stat-label">إجمالي الصادر المعروض</div><div className="stat-value">{n(cashTransactions.filter(x=>x.direction==="OUT").reduce((sum,x)=>sum+Number(x.amount||0),0))}</div></article>
       <article className="card stat"><div className="stat-label">صافي الحركة المعروضة</div><div className="stat-value">{n(cashTransactions.reduce((sum,x)=>sum+(x.direction==="IN"?1:-1)*Number(x.amount||0),0))}</div></article>
       <article className="card stat neutral"><div className="stat-label">عدد الحركات</div><div className="stat-value">{cashTransactions.length}</div></article>
      </div>
      <div className="table-wrap"><table><thead><tr><th>الكود</th><th>التاريخ</th><th>الاتجاه</th><th>الموظف</th><th>الطلبية / التحويل / طلب القبض</th><th>بيان الحركة</th><th>ملاحظات</th><th>المسجل بواسطة</th><th>الرصيد التراكمي</th><th>المبلغ</th></tr></thead><tbody>
       {cashTransactions.map(x=><tr key={x.id}><td className="mono">{x.code}</td><td>{x.transaction_date}</td><td>{x.direction==="IN"?"وارد للعهدة":"صادر من العهدة"}</td><td>{x.employee_name}</td><td>{x.source_type==="EXTERNAL_TOP_UP"?"إضافة رصيد خارجي":x.payment_request_code?"طلب قبض "+x.payment_request_code:x.order_code?x.order_code+" — "+(x.order_name||""):x.transfer_code||"—"}</td><td>{x.description}</td><td>{x.notes||"—"}</td><td>{x.created_by_username||"غير مسجل"}</td><td className="money">{n(x.balance)}</td><td className="money">{n(x.amount)}</td></tr>)}
       {!cashTransactions.length&&<tr><td colSpan={10}>لا توجد حركات عهدة ظاهرة حسب صلاحيات الحساب.</td></tr>}
      </tbody></table></div>
     </section>}
     {tab==="profitability"&&has("finance.profitability.view")&&<section className="card">
      <div className="card-header"><div><h2 className="card-title">ربحية الطلبية</h2><div className="form-hint">الإيراد − تكلفة المخزون − أجور الإنتاج − المصروفات المباشرة. لا تُضاف دفعات العمال مرة ثانية؛ أجور الإنتاج محسوبة ضمن تكلفة العمالة، ويظهر فقط فرق التسوية المرحّل دون إنتاج مقابل ضمن المصروفات.</div></div></div>
      <div className="card-body"><label className="finance-select">الطلبية<SearchableSelect value={orderId} onChange={value=>void loadProfit(value)} options={[{value:"",label:"اختر الطلبية"},...activeOrders.map(o=>({value:o.id,label:orderLabel(o)}))]} placeholder="اختر الطلبية" searchPlaceholder="ابحث في الطلبيات"/></label>
      {profit&&<><div className="stats finance-stats"><article className="card stat"><div className="stat-label">الإيراد</div><div className="stat-value">{n(profit.revenue)}</div></article><article className="card stat warning"><div className="stat-label">تكلفة المخزون</div><div className="stat-value">{n(profit.materialCost)}</div></article><article className="card stat neutral"><div className="stat-label">أجور الإنتاج</div><div className="stat-value">{n(profit.laborCost)}</div></article><article className="card stat accent"><div className="stat-label">صافي الربح</div><div className="stat-value">{n(profit.profit)}</div><div className="stat-note">{profit.marginPercent==null?"—":"هامش "+n(profit.marginPercent)+"%"}</div></article></div>
       <div className="detail-grid finance-detail"><div><b>إجمالي التكلفة</b><span>{n(profit.totalCost)}</span></div><div><b>المصروفات والتوزيع الإداري</b><span>{n(profit.expenses)}</span></div><div><b>نصيب المصروفات الإدارية</b><span>{n(profit.administrativeAllocation||0)}</span></div><div><b>الإيراد المستحق تعاقديًا</b><span>{n(profit.accruedRevenue??profit.order.accrued_revenue??0)}</span></div><div><b>الإيراد المسجل</b><span>{n(profit.revenue)}</span></div><div><b>حالة الطلب</b><span>{profit.order.status}</span></div></div></>}
      </div>
     </section>}
    </section>
   </main>
  </div>;
}
