"use client";
import { FormEvent, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { Sidebar, usePermissions } from "../../components/sidebar";
import { SearchableSelect } from "../../components/searchable-select";
import {formatMoney} from "../../lib/format";
import {confirmAction} from "../../components/confirm-dialog";
import {classifyItems,runBulkPay,type BulkRow} from "../../lib/bulk-payroll-pay.mjs";

type Employee={id:string;code:string;full_name:string;department_name:string|null;is_active:boolean;salary_profile_id:string|null;monthly_salary:string|number|null;effective_from:string|null};
type PayrollItem={id:string;employee_id:string;employee_code:string;employee_name:string;department_name:string|null;base_salary:string|number;bonus_amount:string|number;deduction_amount:string|number;advance_repayment_amount?:string|number;deduction_mode?:"FIXED"|"PERCENTAGE";deduction_percentage?:string|number|null;deduction_basis?:"BASE_SALARY"|"BASE_PLUS_BONUS";net_amount:string|number;paid_amount:string|number;remaining_amount:string|number;status:string;notes:string|null;approval_status?:string};
type PayrollData={period:{id:string;period_month:string;status:string}|null;items:PayrollItem[];totals:{employees:number;net:number;paid:number;remaining:number;recordedExpense?:number;expenseDifference?:number;missingExpenseCount?:number;missingExpenseAmount?:number;expenseMismatchCount?:number}};
type PayrollPayment={id:string;amount:string|number;payment_date:string;payment_method:string|null;settlement_source?:"CURRENT_CUSTODY"|"PREVIOUS_CUSTODY";reference:string|null;notes:string|null;paid_by_username:string|null;created_at:string};
type AdjustmentLine={id:string;payroll_item_id:string;line_type:"BONUS"|"DEDUCTION";description:string;amount:string|number;notes:string|null;status:"ACTIVE"|"VOIDED";void_reason?:string|null;voided_at?:string|null;voided_by_username?:string|null;created_by_username?:string|null};
type SalaryComponent={id:string;employee_id:string;line_type:"BONUS"|"DEDUCTION";name:string;amount:string|number;effective_from:string;effective_to:string|null;is_active:boolean;notes:string|null;created_at:string;created_by_username:string|null};
type SalaryHistoryItem={id:string;monthly_salary:string|number;effective_from:string;effective_to:string|null;notes:string|null;created_at:string;created_by_username:string|null};
type OwnPayrollPayment={id:string;amount:string|number;payment_date:string;payment_method:string|null;settlement_source?:"CURRENT_CUSTODY"|"PREVIOUS_CUSTODY";reference:string|null;notes:string|null};
type OwnPayrollItem={id:string;employee_id:string;period_month:string;period_status:string;base_salary:string|number;bonus_amount:string|number;deduction_amount:string|number;advance_repayment_amount:string|number;net_amount:string|number;status:string;notes:string|null;paid_amount:string|number;remaining_amount:string|number;payments:OwnPayrollPayment[]};
type OwnPayrollData={employee:{id:string;code:string;full_name:string};salaryHistory:Array<{id:string;monthly_salary:string|number;effective_from:string;effective_to:string|null;notes:string|null}>;payrollItems:OwnPayrollItem[]};
type EmployeeReportProfile={id:string;code:string;full_name:string;phone:string|null;hired_at:string|null;is_active:boolean;department_name:string|null;job_title_name:string|null;username:string|null};
type AttendancePunchDetail={id:string;punchAt:string;originalPunchAt:string;originalStatus:string;effectiveStatus:string;verifyMethod:string|null;suspicious:boolean;reviewStatus:string;correctionDecision:string|null;correctionNote:string|null;isNearDuplicate:boolean};
type AttendanceDay={date:string;employeeId:string;employeeCode:string;employeeName:string;firstIn:string|null;lastOut:string|null;scheduledStart?:string|null;scheduledEnd?:string|null;workedMinutes:number;workedHours:number;overtimeMinutes:number;paidPermissionMinutes?:number;earlyArrivalMinutes?:number;lateDepartureMinutes?:number;lateMinutes:number;earlyMinutes:number;unpaidPermissionMinutes?:number;permissionDetails?:Array<{type:string;minutes:number;startsAt:string;endsAt:string}>;isDayOff?:boolean;status:string;needsReview:boolean;suspiciousCount:number;duplicatePunchCount:number;punchCount:number;punchTimeline?:AttendancePunchDetail[]};
type CustodyHolder={id:string;code:string;full_name:string;balance:string|number};
type AttendanceCalculation={scheduledMinutes:number;minuteRate:number;lateMinutes:number;earlyMinutes:number;unpaidPermissionMinutes:number;absenceMinutes:number;deductionMinutes:number;overtimeMinutes:number;dayOffWorkedMinutes:number;deductionAmount:number;overtimeBonus:number;dayOffBonus:number;totalBonus:number;policy:{workDaysPerMonth:number;dailyWorkMinutes:number;dayOffPayAmount:number;overtimeMultiplier:number}};
const attendanceStatus:Record<string,string>={PRESENT:"حاضر",ABSENT:"غائب",MISSING_PUNCH:"بصمة ناقصة",DAY_OFF:"إجازة",DAY_OFF_WITH_PUNCH:"إجازة مع بصمة",NO_SCHEDULE:"بدون جدول",NO_SCHEDULE_WITH_PUNCH:"بصمة بدون جدول",NOT_STARTED:"لم يبدأ اليوم"};
const paymentMethodLabel:Record<string,string>={CASH:"نقدي",BANK_TRANSFER:"تحويل بنكي",WALLET:"محفظة إلكترونية",OTHER:"أخرى"};
const money=(v:string|number)=>formatMoney(v);
const monthNow=()=>new Date().toISOString().slice(0,7);
const today=()=>new Date().toISOString().slice(0,10);
function itemIsApproved(i:{approval_status?:string},ps?:string){return i.approval_status?i.approval_status==="APPROVED":(ps==="APPROVED"||ps==="CLOSED")}
const periodStatus:Record<string,string>={DRAFT:"مسودة",APPROVED:"معتمد",CLOSED:"مغلق"};
const itemStatus:Record<string,string>={UNPAID:"لم يُصرف",PARTIAL:"صرف جزئي",PAID:"مدفوع بالكامل",REVERSED:"تم عكس التسوية"};
function MoreMenu({label,children,align}:{label:string;children:React.ReactNode;align?:"start"|"end"}){
 const [open,setOpen]=useState(false);
 return <div className="more-menu" style={{position:"relative",display:"inline-block"}}>
  <button type="button" className="secondary-btn" aria-haspopup="menu" aria-expanded={open} onClick={()=>setOpen(o=>!o)}>{label}</button>
  {open&&<><div onClick={()=>setOpen(false)} style={{position:"fixed",inset:0,zIndex:40}}/><div role="menu" onClick={()=>setOpen(false)} style={{position:"absolute",zIndex:41,top:"calc(100% + 4px)",[align==="end"?"left":"right"]:0,minWidth:190,background:"var(--surface,#fff)",border:"1px solid var(--line,#dfe5ee)",borderRadius:10,boxShadow:"0 8px 24px rgba(15,23,42,.14)",padding:6,display:"flex",flexDirection:"column",gap:4}}>{children}</div></>}
 </div>;
}
export default function PayrollPage(){
 const {has,permissions}=usePermissions();
 const [employees,setEmployees]=useState<Employee[]>([]),[payroll,setPayroll]=useState<PayrollData>({period:null,items:[],totals:{employees:0,net:0,paid:0,remaining:0}});
 const [month,setMonth]=useState(monthNow()),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
 const [employeeId,setEmployeeId]=useState(""),[monthlySalary,setMonthlySalary]=useState(""),[effectiveFrom,setEffectiveFrom]=useState(today()),[salaryNotes,setSalaryNotes]=useState("");
 const [payTarget,setPayTarget]=useState<PayrollItem|null>(null),[payAmount,setPayAmount]=useState(""),[payDate,setPayDate]=useState(today()),[payMethod,setPayMethod]=useState("CASH"),[payReference,setPayReference]=useState(""),[payNotes,setPayNotes]=useState(""),[paymentIdempotencyKey,setPaymentIdempotencyKey]=useState(""),[fromCustody,setFromCustody]=useState(true),[custodyEmployeeId,setCustodyEmployeeId]=useState(""),[settlementSource,setSettlementSource]=useState<"CURRENT_CUSTODY"|"PREVIOUS_CUSTODY">("CURRENT_CUSTODY");
 const [attendanceTarget,setAttendanceTarget]=useState<PayrollItem|null>(null),[attendanceDays,setAttendanceDays]=useState<AttendanceDay[]>([]),[attendanceLoading,setAttendanceLoading]=useState(false); const [attendanceCalculation,setAttendanceCalculation]=useState<AttendanceCalculation|null>(null),[employeeReportProfile,setEmployeeReportProfile]=useState<EmployeeReportProfile|null>(null);
 const [showCols,setShowCols]=useState(false);
 const [bulkOpen,setBulkOpen]=useState(false),[bulkMethod,setBulkMethod]=useState("CASH"),[bulkSource,setBulkSource]=useState<"CURRENT_CUSTODY"|"PREVIOUS_CUSTODY">("CURRENT_CUSTODY"),[bulkCustody,setBulkCustody]=useState(""),[bulkDate,setBulkDate]=useState(today()),[bulkRef,setBulkRef]=useState(""),[bulkRunning,setBulkRunning]=useState(false),[bulkResult,setBulkResult]=useState<{paid:BulkRow[];skipped:BulkRow[];failed:BulkRow[]}|null>(null);
 const [custodyHolders,setCustodyHolders]=useState<CustodyHolder[]>([]),[custodyLoading,setCustodyLoading]=useState(false);
 const [historyTarget,setHistoryTarget]=useState<PayrollItem|null>(null),[paymentHistory,setPaymentHistory]=useState<PayrollPayment[]>([]),[historyLoading,setHistoryLoading]=useState(false);
 const [salaryHistory,setSalaryHistory]=useState<SalaryHistoryItem[]>([]),[salaryHistoryEmployeeId,setSalaryHistoryEmployeeId]=useState(""),[salaryHistoryLoading,setSalaryHistoryLoading]=useState(false);
 const [components,setComponents]=useState<SalaryComponent[]>([]),[componentsEmployeeId,setComponentsEmployeeId]=useState(""),[componentsLoading,setComponentsLoading]=useState(false),[editingComponentId,setEditingComponentId]=useState<string|null>(null);
 const [componentType,setComponentType]=useState<"BONUS"|"DEDUCTION">("BONUS"),[componentName,setComponentName]=useState(""),[componentAmount,setComponentAmount]=useState(""),[componentNotes,setComponentNotes]=useState(""),[componentFrom,setComponentFrom]=useState(today()),[componentTo,setComponentTo]=useState("");
 const [ownPayroll,setOwnPayroll]=useState<OwnPayrollData|null>(null);
 const [policyWorkDays,setPolicyWorkDays]=useState("26"),[policyDailyHours,setPolicyDailyHours]=useState("8"),[policyDayOffPay,setPolicyDayOffPay]=useState("0"),[policyOvertimeMultiplier,setPolicyOvertimeMultiplier]=useState("1.5"),[policyLoading,setPolicyLoading]=useState(false),[policyLoadedEmployeeId,setPolicyLoadedEmployeeId]=useState("");
 const [adjustmentTarget,setAdjustmentTarget]=useState<PayrollItem|null>(null),[adjustmentLines,setAdjustmentLines]=useState<AdjustmentLine[]>([]),[adjustmentLoading,setAdjustmentLoading]=useState(false);
 const [lineType,setLineType]=useState<"BONUS"|"DEDUCTION">("BONUS"),[lineDescription,setLineDescription]=useState(""),[lineAmount,setLineAmount]=useState(""),[lineNotes,setLineNotes]=useState(""),[editingLineId,setEditingLineId]=useState<string|null>(null);
 async function load(keepError?:boolean){setLoading(true);if(!keepError)setError("");try{
  if(!has("payroll.view")){
   if(!has("payroll.view_own")){setError("ليس لديك صلاحية عرض الرواتب.");return}
   const r=await api<{data:OwnPayrollData}>("/api/payroll/my-account");setOwnPayroll(r.data);return;
  }
  const [e,p]=await Promise.all([api<{data:Employee[]}>("/api/payroll/employees"),api<{data:PayrollData}>("/api/payroll?month="+encodeURIComponent(month))]);setEmployees(e.data);setPayroll(p.data);if(!employeeId&&e.data.find(x=>x.is_active))setEmployeeId(e.data.find(x=>x.is_active)!.id)
 }catch(e){setError(e instanceof Error?e.message:"تعذر تحميل الرواتب")}finally{setLoading(false)}}
 useEffect(()=>{if(permissions!==null)void load()},[month,permissions]);
 async function setSalary(e:FormEvent){e.preventDefault();setBusy(true);setError("");setNotice("");try{await api("/api/payroll/salary-profiles",{method:"POST",body:JSON.stringify({employeeId,monthlySalary:Number(monthlySalary),effectiveFrom,notes:salaryNotes||null})});setMonthlySalary("");setSalaryNotes("");setNotice("تم حفظ الراتب الأساسي مع الاحتفاظ بسجل الرواتب السابق.");await load();await showSalaryHistory()}catch(e){setError(e instanceof Error?e.message:"تعذر حفظ الراتب الأساسي")}finally{setBusy(false)}}
 async function showAttendancePolicy(id=employeeId){
  if(!id)return;setPolicyLoading(true);
  try{const r=await api<{data:{work_days_per_month:number;daily_work_minutes:number;day_off_pay_amount:string|number;overtime_multiplier:string|number}}>("/api/payroll/employees/"+id+"/attendance-policy");setPolicyWorkDays(String(r.data.work_days_per_month));setPolicyDailyHours(String(r.data.daily_work_minutes/60));setPolicyDayOffPay(String(r.data.day_off_pay_amount));setPolicyOvertimeMultiplier(String(r.data.overtime_multiplier));setPolicyLoadedEmployeeId(id);}
  catch(e){setError(e instanceof Error?e.message:"تعذر تحميل قواعد حساب الأجر")}
  finally{setPolicyLoading(false)}
 }
 async function saveAttendancePolicy(e:FormEvent){
  e.preventDefault();if(!employeeId||policyLoadedEmployeeId!==employeeId){setError("حمّل قواعد الموظف الحالي أولًا قبل الحفظ.");return}setBusy(true);setError("");setNotice("");
  try{await api("/api/payroll/employees/"+employeeId+"/attendance-policy",{method:"PUT",body:JSON.stringify({workDaysPerMonth:Number(policyWorkDays),dailyWorkMinutes:Number(policyDailyHours)*60,dayOffPayAmount:Number(policyDayOffPay),overtimeMultiplier:Number(policyOvertimeMultiplier)})});setNotice("تم حفظ قواعد حساب الأجر لهذا الموظف. ستُستخدم في المسيرات الجديدة التي لم تُعتمد بعد.");}
  catch(e){setError(e instanceof Error?e.message:"تعذر حفظ قواعد حساب الأجر")}
  finally{setBusy(false)}
 }
 async function showSalaryHistory(){
  if(!employeeId)return;
  setSalaryHistoryLoading(true);setError("");
  try{
   const r=await api<{data:{employee:{id:string;full_name:string;code:string};history:SalaryHistoryItem[]}}>("/api/payroll/employees/"+employeeId+"/salary-history");
   setSalaryHistory(r.data.history);setSalaryHistoryEmployeeId(employeeId);
  }catch(e){setError(e instanceof Error?e.message:"تعذر تحميل سجل تغييرات الراتب")}
  finally{setSalaryHistoryLoading(false)}
 }
 async function showComponents(id=employeeId){
  if(!id)return;setComponentsLoading(true);setError("");
  try{
   const r=await api<{data:{employee:{id:string;full_name:string;code:string};components:SalaryComponent[]}}>("/api/payroll/employees/"+id+"/salary-components");
   setComponents(r.data.components);setComponentsEmployeeId(id);setEditingComponentId(null);setComponentName("");setComponentAmount("");setComponentNotes("");setComponentFrom(today());setComponentTo("");
  }catch(e){setError(e instanceof Error?e.message:"تعذر تحميل مفردات المرتب")}
  finally{setComponentsLoading(false)}
 }
 async function saveComponent(e:FormEvent){
  e.preventDefault();if(!employeeId)return;setBusy(true);setError("");setNotice("");
  try{
   const body=JSON.stringify({lineType:componentType,name:componentName.trim(),amount:Number(componentAmount),effectiveFrom:componentFrom,effectiveTo:componentTo||null,notes:componentNotes.trim()||null});
   if(editingComponentId){
    const current=components.find(c=>c.id===editingComponentId);
    await api("/api/payroll/salary-components/"+editingComponentId,{method:"PATCH",body:JSON.stringify({lineType:componentType,name:componentName.trim(),amount:Number(componentAmount),effectiveFrom:componentFrom,effectiveTo:componentTo||null,isActive:current?current.is_active:true,notes:componentNotes.trim()||null})});
    setNotice("تم تحديث المفردة. تُطبق على مسيرات المسودة عند إعادة توليدها.");
   }else{
    await api("/api/payroll/employees/"+employeeId+"/salary-components",{method:"POST",body});
    setNotice("تمت إضافة المفردة. تُطبق تلقائيًا عند توليد مسير جديد.");
   }
   setEditingComponentId(null);setComponentName("");setComponentAmount("");setComponentNotes("");setComponentFrom(today());setComponentTo("");
   await showComponents();
  }catch(e){setError(e instanceof Error?e.message:"تعذر حفظ المفردة")}
  finally{setBusy(false)}
 }
 function editComponent(c:SalaryComponent){setEditingComponentId(c.id);setComponentType(c.line_type);setComponentName(c.name);setComponentAmount(String(c.amount));setComponentNotes(c.notes??"");setComponentFrom(String(c.effective_from).slice(0,10));setComponentTo(c.effective_to?String(c.effective_to).slice(0,10):"")}
 async function toggleComponent(c:SalaryComponent){
  setBusy(true);setError("");setNotice("");
  try{
   if(c.is_active){await api("/api/payroll/salary-components/"+c.id,{method:"DELETE"});setNotice("تم إيقاف المفردة. لن تُطبق على المسيرات الجديدة.")}
   else{await api("/api/payroll/salary-components/"+c.id,{method:"PATCH",body:JSON.stringify({lineType:c.line_type,name:c.name,amount:Number(c.amount),isActive:true,notes:c.notes})});setNotice("تم تفعيل المفردة من جديد.")}
   await showComponents();
  }catch(e){setError(e instanceof Error?e.message:"تعذر تغيير حالة المفردة")}
  finally{setBusy(false)}
 }
 function openBulk(){setBulkOpen(true);setBulkResult(null);setBulkMethod("CASH");setBulkSource("CURRENT_CUSTODY");setBulkCustody("");setBulkDate(today());setBulkRef("");void refreshCustodyHolders(today())}
 async function submitBulk(){
  if(bulkRunning)return;
  const needCustody=bulkMethod==="CASH"&&bulkSource==="CURRENT_CUSTODY";
  if(needCustody&&!bulkCustody){setError("اختر صاحب العهدة التي سيتم الصرف منها.");return}
  const plan=classifyItems(payroll.items,payroll.period?.status);
  if(!plan.toPay.length){setError("لا يوجد موظفون عليهم مبلغ متبقٍ.");return}
  const total=plan.toPay.reduce((a,r)=>a+(r.amount??0),0);
  const src=bulkMethod!=="CASH"?(bulkMethod==="BANK_TRANSFER"?"تحويل بنكي":bulkMethod==="WALLET"?"محفظة إلكترونية":"وسيلة أخرى")+" (بدون حركة عهدة)":bulkSource==="PREVIOUS_CUSTODY"?"عهدة سابقة (تسجيل فقط، لا يُخصم من أي عهدة)":"عهدة موظف: "+(custodyHolders.find(h=>h.id===bulkCustody)?.full_name??"");
  if(!await confirmAction("سيتم صرف المتبقي كاملًا لعدد "+plan.toPay.length+" موظف بإجمالي "+money(total)+" ج.م.\nالمصدر: "+src+".\nتاريخ الصرف: "+bulkDate+".\nسداد أقساط السلف المستحقة يُخصم تلقائيًا كما في الصرف الفردي. الموظفون المصروفون بالكامل أو صافيهم صفر يُتخطّون. هل تريد المتابعة؟",{confirmLabel:"صرف للكل"}))return;
  setBulkRunning(true);setError("");setNotice("");
  try{
   const r=await runBulkPay({opts:{paymentDate:bulkDate,paymentMethod:bulkMethod,settlementSource:bulkSource,custodyEmployeeId:bulkCustody,reference:bulkRef,notes:"صرف جماعي"},
    fetchItems:async()=>(await api<{data:PayrollData}>("/api/payroll?month="+encodeURIComponent(month))).data.items.map(x=>({...x,period_status:payroll.period?.status})),
    payItem:async(id,body)=>(await api<{data:{replayed?:boolean}}>("/api/payroll/items/"+id+"/payments",{method:"POST",body:JSON.stringify(body)})).data});
   if(r.busy)return;
   setBulkResult({paid:r.paid,skipped:r.skipped,failed:r.failed});
  }catch(e){setError(e instanceof Error?e.message:"تعذر تنفيذ الصرف الجماعي")}
  finally{setBulkRunning(false);await load(true)}
 }
 function showFail(e:unknown,fallback:string){setError(e instanceof Error?e.message:fallback);setNotice("");if(typeof window!=="undefined")window.scrollTo({top:0,behavior:"smooth"})}
 function noAttList(rows:PayrollItem[]){return rows.map(r=>"• "+r.employee_name+": "+money(Number(r.net_amount))+" ج.م").join("\n")}
 async function reopenOne(item:PayrollItem){
  if(busy)return;
  if(!await confirmAction("سيتم إعادة فتح راتب "+item.employee_name+" (لم يُصرف منه شيء): يُلغى اعتماده وقيد مصروفه ومستحقاته ويعود مسودة بالأساسي والبنود اليدوية فقط (بدون خصم أو إضافة من الحضور). بعدها يمكنك تجهيزه من جديد. يُحفظ سجل كامل بما كان قبل الإلغاء. هل تريد المتابعة؟",{confirmLabel:"إعادة فتح الراتب"}))return;
  setBusy(true);setError("");setNotice("");
  try{
   await api("/api/payroll/items/"+item.id+"/reopen",{method:"POST",body:JSON.stringify({reason:"إعادة فتح لإعادة الاعتماد"})});
   await load();
   setNotice("تمت إعادة فتح راتب "+item.employee_name+". جهّزه من جديد (مثلًا بدون حضور).");
  }catch(e){showFail(e,"تعذر إعادة فتح الراتب.");await load(true)}
  finally{setBusy(false)}
 }
 async function approveOneNoAttendance(item:PayrollItem){
  if(busy)return;
  if(!await confirmAction("سيتم تجهيز راتب "+item.employee_name+" بدون احتساب الحضور.\nلن يُخصم أي غياب أو تأخير ولن يُحسب أي وقت إضافي، وسيُعتمد الراتب على الأساسي والبنود اليدوية فقط.\nالصافي المتوقع:\n"+noAttList([item])+"\nبعد الاعتماد لا يمكن تغيير الراتب. هل تريد المتابعة؟",{confirmLabel:"اعتماد بدون حضور"}))return;
  setBusy(true);setError("");setNotice("");
  try{
   await api("/api/payroll/items/"+item.id+"/approve",{method:"POST",body:JSON.stringify({ignoreAttendance:true})});
   await load();
   setNotice("تم تجهيز راتب "+item.employee_name+" بدون احتساب الحضور. زر «صرف الراتب» ظهر في صفه.");
  }catch(e){showFail(e,"تعذر تجهيز الراتب.");await load(true)}
  finally{setBusy(false)}
 }
 async function approvePeriodNoAttendance(){
  if(!payroll.period||payroll.period.status!=="DRAFT"||busy)return;
  const drafts=payroll.items.filter(i=>!itemIsApproved(i,payroll.period?.status));
  if(!drafts.length)return;
  if(!await confirmAction("سيتم اعتماد مسير الشهر لعدد "+drafts.length+" موظف بدون احتساب الحضور.\nلن يُخصم أي غياب أو تأخير ولن يُحسب أي وقت إضافي لأي موظف.\nالصافي المتوقع لكل موظف:\n"+noAttList(drafts)+"\nبعد الاعتماد لا يمكن تغيير الرواتب. هل تريد المتابعة؟",{confirmLabel:"اعتماد المسير بدون حضور"}))return;
  setBusy(true);setError("");setNotice("");
  try{
   await api("/api/payroll/periods/"+payroll.period.id+"/approve",{method:"POST",body:JSON.stringify({ignoreAttendance:true})});
   await load();
   setNotice("تم اعتماد مسير الرواتب بدون احتساب الحضور.");
  }catch(e){showFail(e,"تعذر اعتماد مسير الرواتب.");await load(true)}
  finally{setBusy(false)}
 }
 async function approveOne(item:PayrollItem){
  if(busy)return;
  if(!await confirmAction("سيتم تجهيز راتب "+item.employee_name+" فقط: يُجمّد حضوره وتُسجل مستحقاته ومصروف راتبه. باقي الموظفين لا يتأثرون ولن يخرج أي مبلغ إلا بعد تأكيد الصرف. هل تريد المتابعة؟",{confirmLabel:"تجهيز الراتب"}))return;
  setBusy(true);setError("");setNotice("");
  try{
   await api("/api/payroll/items/"+item.id+"/approve",{method:"POST"});
   await load();
   setNotice("تم تجهيز راتب "+item.employee_name+". زر «صرف الراتب» ظهر في صفه.");
  }catch(e){showFail(e,"تعذر تجهيز الراتب.");await load(true)}
  finally{setBusy(false)}
 }
 async function approveThenPay(item:PayrollItem|null){
  if(!payroll.period||payroll.period.status!=="DRAFT"||busy)return;
  const total=payroll.items.length;
  if(!await confirmAction("سيتم اعتماد مسير الشهر كله لعدد "+total+" موظف، وليس هذا الموظف فقط: يُعاد احتساب الحضور ويُجمّد، وتُسجل مصروفات الرواتب ومستحقات كل الموظفين. لن يخرج أي مبلغ إلا بعد تأكيد الصرف في الخطوة التالية. تأكد من مراجعة البصمات الناقصة والبونص والخصم لكل الموظفين. هل تريد الاعتماد؟",{confirmLabel:"اعتماد المسير"}))return;
  setBusy(true);setError("");setNotice("");
  try{
   await api("/api/payroll/periods/"+payroll.period.id+"/approve",{method:"POST"});
   const r=await api<{data:PayrollData}>("/api/payroll?month="+encodeURIComponent(month));setPayroll(r.data);
   setNotice("تم اعتماد مسير الرواتب. أكمل الصرف.");
   if(item){setNotice("تم اعتماد مسير الشهر لكل الموظفين.")}
   else if(classifyItems(r.data.items,r.data.period?.status).toPay.length>0)openBulk();
  }catch(e){showFail(e,"تعذر اعتماد مسير الرواتب.");await load(true)}
  finally{setBusy(false)}
 }
 async function generate(){setBusy(true);setError("");setNotice("");try{const r=await api<{data:{generatedItems:number;skippedEmployees?:{code:string;full_name:string}[]}}>("/api/payroll/generate",{method:"POST",body:JSON.stringify({month})});
   const skipped=r.data.skippedEmployees??[];
   setNotice("تم تجهيز مسير الشهر. عدد بنود الرواتب: "+r.data.generatedItems+(skipped.length?` — ${skipped.length} موظف نشط مش داخل المسير لأن مفيش له راتب مسجل: `+skipped.slice(0,6).map(x=>x.full_name).join("، ")+(skipped.length>6?" وغيرهم":""):""));
await load()}catch(e){setError(e instanceof Error?e.message:"تعذر إنشاء مسير الرواتب")}finally{setBusy(false)}}
 async function showPaymentHistory(item:PayrollItem){setHistoryTarget(item);setPaymentHistory([]);setHistoryLoading(true);setError("");try{const result=await api<{data:PayrollPayment[]}>("/api/payroll/items/"+item.id+"/payments");setPaymentHistory(result.data)}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل سجل صرف الراتب")}finally{setHistoryLoading(false)}}
 async function refreshCustodyHolders(date:string){
  setCustodyLoading(true);
  try{const r=await api<{data:CustodyHolder[]}>("/api/payroll/custody-holders?date="+encodeURIComponent(date));setCustodyHolders(r.data)}
  catch(e){setError(e instanceof Error?e.message:"تعذر تحميل أرصدة العهد. تأكد من صلاحية صرف الرواتب.")}
  finally{setCustodyLoading(false)}
 }
 async function openAttendance(item:PayrollItem){
  setAttendanceTarget(item);setAttendanceDays([]);setAttendanceCalculation(null);setEmployeeReportProfile(null);setAttendanceLoading(true);setError("");
  try{
   const [frozen,profile]=await Promise.all([
    api<{data:Array<{date:string;snapshotData:AttendanceDay}>;frozen:boolean;periodStatus:string;calculation:AttendanceCalculation|null}>("/api/payroll/items/"+item.id+"/attendance-snapshot"),
    api<{data:EmployeeReportProfile}>("/api/payroll/items/"+item.id+"/employee-profile")
   ]);
   setEmployeeReportProfile(profile.data);
   setAttendanceCalculation(frozen.calculation);
   if(frozen.frozen){
    setAttendanceDays(frozen.data.map(row=>row.snapshotData).sort((a,b)=>a.date.localeCompare(b.date)));
   }else{
    const [year,monthNumber]=month.split("-").map(Number);const lastDay=new Date(year,monthNumber,0).getDate();
    const from=month+"-01",to=month+"-"+String(lastDay).padStart(2,"0");
    const r=await api<{data:AttendanceDay[];summary:Record<string,number>}>("/api/attendance/report?from="+encodeURIComponent(from)+"&to="+encodeURIComponent(to)+"&includeInactive=true");
    setAttendanceDays(r.data.filter(row=>row.employeeId===item.employee_id).sort((a,b)=>a.date.localeCompare(b.date)));
   }
  }catch(e){setError(e instanceof Error?e.message:"تعذر تحميل سجل الحضور والانصراف. تأكد من صلاحية عرض الحضور.")}
  finally{setAttendanceLoading(false)}
 }
 async function openAdjustments(item:PayrollItem){
  setAdjustmentTarget(item);setAdjustmentLines([]);setAdjustmentLoading(true);setError("");setLineType("BONUS");setLineDescription("");setLineAmount("");setLineNotes("");setEditingLineId(null);
  try{const r=await api<{data:AdjustmentLine[]}>("/api/payroll/items/"+item.id+"/adjustments");setAdjustmentLines(r.data)}
  catch(e){setError(e instanceof Error?e.message:"تعذر تحميل بنود المرتب")}
  finally{setAdjustmentLoading(false)}
 }
 async function addAdjustment(e:FormEvent){
  e.preventDefault();if(!adjustmentTarget)return;
  setBusy(true);setError("");setNotice("");
  try{
   const body=JSON.stringify({lineType,description:lineDescription,amount:Number(lineAmount),notes:lineNotes||null});
   const r=await api<{data:AdjustmentLine}>("/api/payroll/items/"+adjustmentTarget.id+"/adjustments"+(editingLineId?"/"+editingLineId:""),{method:editingLineId?"PATCH":"POST",body});
   setAdjustmentLines(lines=>editingLineId?lines.map(line=>line.id===editingLineId?r.data:line):[...lines,r.data]);
   setNotice(editingLineId?"تم تعديل البند وإعادة حساب المرتب.":lineType==="BONUS"?"تمت إضافة بند المكافأة.":"تمت إضافة بند الخصم.");
   setEditingLineId(null);setLineType("BONUS");setLineDescription("");setLineAmount("");setLineNotes("");
   await load();
  }catch(e){setError(e instanceof Error?e.message:"تعذر حفظ بند المكافأة أو الخصم")}
  finally{setBusy(false)}
 }
 async function deleteAdjustment(line:AdjustmentLine){
  if(!adjustmentTarget||line.status==="VOIDED")return;
  const reason=window.prompt("اكتب سبب إلغاء بند المرتب. سيظل البند محفوظًا في سجل المراجعة:");
  if(reason===null)return;
  if(reason.trim().length<2){setError("سبب الإلغاء يجب ألا يقل عن حرفين.");return}
  setBusy(true);setError("");
  try{
   const result=await api<{data:{voided:boolean;line:AdjustmentLine}}>("/api/payroll/items/"+adjustmentTarget.id+"/adjustments/"+line.id,{method:"DELETE",body:JSON.stringify({reason:reason.trim()})});
   setAdjustmentLines(s=>s.map(x=>x.id===line.id?result.data.line:x));
   setNotice("تم إلغاء البند مع الاحتفاظ به وسبب الإلغاء في سجل المراجعة.");await load()
  }
  catch(e){setError(e instanceof Error?e.message:"تعذر إلغاء البند")}
  finally{setBusy(false)}
 }
 async function approve(){if(!payroll.period)return;setBusy(true);setError("");setNotice("");try{
   await api("/api/payroll/periods/"+payroll.period.id+"/approve",{method:"POST"});
   setNotice("تم اعتماد مسير الرواتب بعد إعادة احتساب الحضور من سجلات النظام وحفظ نسخة ثابتة لكل موظف.");await load()
  }catch(e){showFail(e,"تعذر اعتماد مسير الرواتب.")}finally{setBusy(false)}}
 async function submitPayment(e:FormEvent){e.preventDefault();if(!payTarget||!paymentIdempotencyKey||(fromCustody&&!custodyEmployeeId))return;if(!await confirmAction("سيتم صرف "+money(Number(payAmount))+" ج.م للموظف "+payTarget.employee_name+(payMethod!=="CASH"?" (بدون حركة عهدة).":settlementSource==="PREVIOUS_CUSTODY"?" من عهدة سابقة (تسجيل فقط، لا يُخصم من أي عهدة).":" من العهدة المحددة."),{confirmLabel:"تأكيد الصرف"}))return;setBusy(true);setError("");try{await api("/api/payroll/items/"+payTarget.id+"/payments",{method:"POST",body:JSON.stringify({idempotencyKey:paymentIdempotencyKey,amount:Number(payAmount),paymentDate:payDate,paymentMethod:payMethod,reference:payReference||null,notes:payNotes||null,fromCustody:settlementSource==="PREVIOUS_CUSTODY"?false:fromCustody,custodyEmployeeId:settlementSource==="PREVIOUS_CUSTODY"?null:(fromCustody?custodyEmployeeId:null),settlementSource})});setPayTarget(null);setPayAmount("");setPayReference("");setPayNotes("");setPaymentIdempotencyKey("");setNotice("تم تسجيل صرف الراتب.");await load()}catch(e){setError(e instanceof Error?e.message:"تعذر تسجيل الصرف")}finally{setBusy(false)}}
  const hasApprovedItem=payroll.items.some(i=>i.approval_status==="APPROVED");
  const draftNoApproved=payroll.period?.status==="DRAFT"&&!hasApprovedItem;
 if(!has("payroll.view"))return <div className="app-shell"><Sidebar active="/payroll"/><main className="main"><header className="topbar"><div><h1 className="page-title">مرتباتي</h1><p className="page-subtitle">الراتب الأساسي، المسيرات المعتمدة، الخصومات، أقساط السلف، والمدفوعات الفعلية.</p></div></header><section className="content">
   {error&&<div className="alert error">{error}</div>}
   {loading?<div className="empty">جارٍ تحميل بيانات الراتب...</div>:ownPayroll&&<>
    <section className="card"><div className="card-header"><div><h2 className="card-title">{ownPayroll.employee.full_name}</h2><div className="form-hint">كود الموظف: {ownPayroll.employee.code}</div></div></div>
     <div className="stats"><article className="card stat"><div className="stat-label">الراتب الأساسي الحالي</div><div className="stat-value">{money(ownPayroll.salaryHistory.find(x=>!x.effective_to)?.monthly_salary??ownPayroll.salaryHistory[0]?.monthly_salary??0)} ج.م</div></article><article className="card stat"><div className="stat-label">عدد مسيرات الرواتب</div><div className="stat-value">{ownPayroll.payrollItems.length}</div></article><article className="card stat"><div className="stat-label">إجمالي المتبقي للصرف</div><div className="stat-value">{money(ownPayroll.payrollItems.reduce((sum,x)=>sum+Number(x.remaining_amount),0))} ج.م</div></article></div>
    </section>
    <section className="card"><div className="card-header"><h2 className="card-title">كشف الرواتب والمدفوعات</h2></div>
     {!ownPayroll.payrollItems.length?<div className="empty">لا توجد مسيرات رواتب معتمدة حتى الآن.</div>:<div className="table-wrap"><table><thead><tr><th>الشهر</th><th>الأساسي</th><th>المكافآت</th><th>الخصومات</th><th>سداد السلف</th><th>صافي الراتب</th><th>المدفوع</th><th>المتبقي</th><th>الحالة</th><th>سجل الصرف</th></tr></thead><tbody>{ownPayroll.payrollItems.map(item=><tr key={item.id}><td>{String(item.period_month).slice(0,7)}</td><td>{money(item.base_salary)}</td><td>{money(item.bonus_amount)}</td><td>{money(item.deduction_amount)}</td><td>{money(item.advance_repayment_amount)}</td><td className="strong">{money(item.net_amount)} ج.م</td><td>{money(item.paid_amount)} ج.م</td><td>{money(item.remaining_amount)} ج.م</td><td><span className={"status "+(item.status==="PAID"?"success":item.status==="PARTIAL"?"warning":"muted")}>{item.status==="PAID"&&Number(item.net_amount)<=0.0001?"تمت التسوية دون صرف نقدي":itemStatus[item.status]||item.status}</span></td><td>{item.payments.length?item.payments.map(p=><div key={p.id} className="form-hint">{String(p.payment_date).slice(0,10)} · {money(p.amount)} ج.م{p.settlement_source==="PREVIOUS_CUSTODY"?" · تسوية عهدة سابقة":p.settlement_source==="CURRENT_CUSTODY"?" · عهدة حالية":""}{p.reference?" · "+p.reference:""}</div>):"—"}</td></tr>)}</tbody></table></div>}
    </section>
    <section className="card"><div className="card-header"><h2 className="card-title">سجل تغييرات الراتب الأساسي</h2></div>{!ownPayroll.salaryHistory.length?<div className="empty">لم يتم تعريف راتب أساسي بعد.</div>:<div className="table-wrap"><table><thead><tr><th>الراتب</th><th>ساري من</th><th>ساري حتى</th><th>ملاحظات</th></tr></thead><tbody>{ownPayroll.salaryHistory.map(profile=><tr key={profile.id}><td className="strong">{money(profile.monthly_salary)} ج.م</td><td>{String(profile.effective_from).slice(0,10)}</td><td>{profile.effective_to?String(profile.effective_to).slice(0,10):"حالي"}</td><td>{profile.notes||"—"}</td></tr>)}</tbody></table></div>}</section>
   </>}
  </section></main></div>;
return <div className="app-shell"><Sidebar active="/payroll"/><main className="main"><header className="topbar"><div><h1 className="page-title">مسيرات الرواتب والحضور</h1><p className="page-subtitle">جهّز مسير الشهر كمسودة، راجع سجل كل موظف من يوم ١ لآخر يوم، أضف المكافآت والخصومات ببيان مستقل، ثم اعتمد المسير وسجّل الصرف من العهدة أو بوسيلة غير نقدية.</p></div></header><section className="content">
  {error&&<div className="alert error" role="alert" style={{position:"sticky",top:8,zIndex:30}}>{error}</div>}{notice&&<div className="alert success">{notice}</div>}
  {has("payroll.manage")&&<form className="card form-card" onSubmit={setSalary}><div className="card-header"><h2 className="card-title">تعريف راتب أساسي</h2><span className="form-hint">تغيير الراتب ينشئ سجلًا جديدًا ولا يمس الرواتب السابقة</span></div><div className="form-grid">
   <label>الموظف<SearchableSelect value={employeeId} onChange={v=>{setEmployeeId(v);setSalaryHistory([]);setSalaryHistoryEmployeeId("");setPolicyLoadedEmployeeId("");setPolicyWorkDays("26");setPolicyDailyHours("8");setPolicyDayOffPay("0");setPolicyOvertimeMultiplier("1.5")}} placeholder="اختر الموظف" options={[{value:"",label:"اختر الموظف"},...employees.filter(x=>x.is_active).map(e=>({value:e.id,label:e.full_name,meta:e.code+(e.monthly_salary!==null?" · الحالي "+money(e.monthly_salary)+" ج.م":"")}))]}/></label>
   <label>الراتب الشهري (ج.م)<input type="number" min="0" step="0.01" value={monthlySalary} onChange={e=>setMonthlySalary(e.target.value)} required/></label>
   <label>ساري من تاريخ<input type="date" value={effectiveFrom} onChange={e=>setEffectiveFrom(e.target.value)} required/></label>
   <label>ملاحظات<input value={salaryNotes} onChange={e=>setSalaryNotes(e.target.value)} maxLength={1000}/></label>
  </div><div className="form-actions"><button className="primary-button" disabled={busy||!employeeId||monthlySalary===""}>حفظ الراتب الأساسي</button><button type="button" className="secondary-btn" disabled={!employeeId||salaryHistoryLoading} onClick={()=>void showSalaryHistory()}>{salaryHistoryLoading?"جارٍ تحميل السجل...":"عرض سجل تغييرات الراتب"}</button></div></form>}
     {has("payroll.manage")&&employeeId&&<form className="card form-card" onSubmit={saveAttendancePolicy}>
    <div className="card-header"><div><h2 className="card-title">قواعد حساب الأجر بالحضور</h2><div className="form-hint">سعر الدقيقة = (الراتب الأساسي + البونصات) ÷ (أيام العمل الشهرية × دقائق العمل اليومية). الافتراضي 26 يومًا × 8 ساعات.</div></div></div>
    <div className="form-grid">
     <label>أيام العمل في الشهر<input type="number" min="1" max="31" step="1" value={policyWorkDays} onChange={e=>setPolicyWorkDays(e.target.value)} required/></label>
     <label>ساعات العمل في اليوم<input type="number" min="1" max="24" step="0.25" value={policyDailyHours} onChange={e=>setPolicyDailyHours(e.target.value)} required/></label>
     <label>أجر اليوم الزيادة/الراحة الكامل (ج.م)<input type="number" min="0" step="0.01" value={policyDayOffPay} onChange={e=>setPolicyDayOffPay(e.target.value)} required/><span className="form-hint">يُصرف عن العمل في يوم الراحة بنسبة دقائق العمل الفعلية إلى دقائق الوردية اليومية.</span></label>
     <label>معامل أجر الوقت الإضافي<input type="number" min="0" max="5" step="0.05" value={policyOvertimeMultiplier} onChange={e=>setPolicyOvertimeMultiplier(e.target.value)} required/></label>
    </div>
    <div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>void showAttendancePolicy()} disabled={policyLoading||!employeeId}>{policyLoading?"جارٍ التحميل...":"تحميل قواعد الموظف"}</button><button className="primary-button" disabled={busy||policyLoading||!employeeId||policyLoadedEmployeeId!==employeeId}>حفظ قواعد الحساب</button><span className="form-hint">حمّل قواعد الموظف أولًا قبل تعديلها؛ تُحفظ لكل موظف بصورة مستقلة.</span></div>
   </form>}
   {salaryHistoryEmployeeId&&salaryHistoryEmployeeId===employeeId&&<section className="card"><div className="card-header"><div><h2 className="card-title">سجل تغييرات الراتب الأساسي</h2><div className="form-hint">{employees.find(e=>e.id===salaryHistoryEmployeeId)?.full_name||""} · كل تعديل محفوظ بتاريخ سريانه</div></div><button className="secondary-btn" onClick={()=>{setSalaryHistoryEmployeeId("");setSalaryHistory([])}}>إخفاء السجل</button></div><div className="table-wrap"><table><thead><tr><th>الراتب الشهري</th><th>ساري من</th><th>ساري حتى</th><th>ملاحظات</th><th>سُجل بواسطة</th><th>تاريخ التسجيل</th></tr></thead><tbody>{salaryHistory.map(x=><tr key={x.id}><td className="strong">{money(x.monthly_salary)} ج.م</td><td>{String(x.effective_from).slice(0,10)}</td><td>{x.effective_to?String(x.effective_to).slice(0,10):"الحالي"}</td><td>{x.notes||"—"}</td><td>{x.created_by_username||"—"}</td><td>{new Date(x.created_at).toLocaleDateString("ar-EG")}</td></tr>)}{!salaryHistory.length&&<tr><td colSpan={6}>لا توجد تغييرات مسجلة لهذا الموظف.</td></tr>}</tbody></table></div></section>}
  {has("payroll.manage")&&<section className="card form-card"><div className="card-header"><div><h2 className="card-title">مفردات المرتب الثابتة</h2><div className="form-hint">بدلات وخصومات متكررة (مواصلات، حافز ثابت، تأمينات...) تُضاف تلقائيًا كبنود مستقلة عند تجهيز مسير كل شهر، وتظهر في قسيمة المرتب باسمها.</div></div><button type="button" className="secondary-btn" disabled={!employeeId||componentsLoading} onClick={()=>void showComponents()}>{componentsLoading?"جارٍ التحميل...":componentsEmployeeId===employeeId?"تحديث القائمة":"عرض مفردات الموظف"}</button></div>
   {componentsEmployeeId===employeeId&&<>
    <form className="form-grid" onSubmit={saveComponent} style={{marginBottom:12}}>
     <label>النوع<select value={componentType} onChange={e=>setComponentType(e.target.value as "BONUS"|"DEDUCTION")}><option value="BONUS">بدل / إضافي</option><option value="DEDUCTION">خصم ثابت</option></select></label>
     <label>اسم المفردة<input value={componentName} onChange={e=>setComponentName(e.target.value)} maxLength={240} placeholder="مثال: بدل مواصلات" required/></label>
     <label>القيمة الشهرية (ج.م)<input type="number" min="0.01" step="0.01" value={componentAmount} onChange={e=>setComponentAmount(e.target.value)} required/></label>
     <label>ساري من تاريخ<input type="date" value={componentFrom} onChange={e=>setComponentFrom(e.target.value)} required/></label>
     <label>ساري حتى تاريخ (اختياري)<input type="date" value={componentTo} min={componentFrom} onChange={e=>setComponentTo(e.target.value)} /><span className="form-hint">اتركه فارغًا لو المفردة مستمرة بلا نهاية.</span></label>
     <label>ملاحظات<input value={componentNotes} onChange={e=>setComponentNotes(e.target.value)} maxLength={1000}/></label>
     <div className="form-actions" style={{gridColumn:"1 / -1"}}><button className="primary-button" disabled={busy||!componentName.trim()||!componentAmount}>{editingComponentId?"حفظ التعديل":"إضافة المفردة"}</button>{editingComponentId&&<button type="button" className="secondary-btn" onClick={()=>{setEditingComponentId(null);setComponentName("");setComponentAmount("");setComponentNotes("");setComponentFrom(today());setComponentTo("")}}>إلغاء التعديل</button>}</div>
    </form>
    {!components.length?<div className="empty">لا توجد مفردات ثابتة لهذا الموظف بعد.</div>:<div className="table-wrap"><table><thead><tr><th>المفردة</th><th>النوع</th><th>القيمة الشهرية</th><th>السريان</th><th>الحالة</th><th>ملاحظات</th><th>إجراءات</th></tr></thead><tbody>{components.map(c=><tr key={c.id}><td className="strong">{c.name}</td><td>{c.line_type==="BONUS"?"بدل / إضافي":"خصم ثابت"}</td><td>{money(c.amount)} ج.م</td><td>{String(c.effective_from).slice(0,10)}{c.effective_to?" ← "+String(c.effective_to).slice(0,10):" ← مفتوح"}</td><td><span className={"status "+(c.is_active?"success":"muted")}>{c.is_active?"نشطة":"موقوفة"}</span></td><td>{c.notes||"—"}</td><td><div className="row-actions"><button type="button" className="secondary-btn" disabled={busy} onClick={()=>editComponent(c)}>تعديل</button><button type="button" className={c.is_active?"danger-button":"secondary-btn"} disabled={busy} onClick={()=>void toggleComponent(c)}>{c.is_active?"إيقاف":"تفعيل"}</button></div></td></tr>)}</tbody></table></div>}
   </>}
  </section>}
  <section className="card"><div className="card-header"><div><h2 className="card-title">مسير الرواتب الشهري</h2><details style={{marginTop:6}}><summary className="form-hint" style={{cursor:"pointer"}}>ملاحظات عن المسير</summary><div className="form-hint">يتم تثبيت الراتب في المسير عند إنشائه، وأي تغيير لاحق لا يغير المسيرات السابقة. الخصم هنا يدوي ولا ينشئ مصروفًا تلقائيًا؛ سجّل التلفيات أو الإهلاك يدويًا في المالية بشكل منفصل، ولا تخصم القيمة من العهدة النقدية إلا لو دُفعت منها فعلًا.</div></details></div></div>
   <div className="toolbar"><style>{`.toolbar .form-actions button,.row-actions button{white-space:nowrap}`}</style><label>الشهر<input type="month" value={month} onChange={e=>setMonth(e.target.value)}/></label><div className="form-actions">{!payroll.period&&has("payroll.generate")&&<button className="primary-button" onClick={generate} disabled={busy}>تجهيز المسير من الرواتب السارية</button>}{payroll.period&&payroll.period.status==="DRAFT"&&has("payroll.approve")&&has("payroll.pay")&&payroll.items.length>0&&<button className="primary-button" onClick={()=>void approveThenPay(null)} disabled={busy||bulkRunning}>اعتماد وصرف للكل</button>}{payroll.period&&has("payroll.pay")&&classifyItems(payroll.items,payroll.period.status).toPay.length>0&&<button className="primary-button" onClick={openBulk} disabled={busy||bulkRunning}>صرف للكل</button>}{payroll.period&&((payroll.period.status==="DRAFT"&&has("payroll.approve"))||has("payroll.generate"))&&<MoreMenu label="المزيد ▾" align="end">{payroll.period.status==="DRAFT"&&has("payroll.approve")&&<button type="button" className="secondary-btn" onClick={approve} disabled={busy}>اعتماد المسير (كل الموظفين)</button>}{payroll.period.status==="DRAFT"&&has("payroll.approve")&&<button type="button" className="secondary-btn" onClick={()=>void approvePeriodNoAttendance()} disabled={busy}>اعتماد المسير بدون حضور</button>}{has("payroll.generate")&&<button type="button" className="secondary-btn" onClick={generate} disabled={busy}>تجهيز المسير من الرواتب السارية</button>}</MoreMenu>}{payroll.items.length>0&&<button type="button" className="secondary-btn" onClick={()=>setShowCols(v=>!v)}>{showCols?"إخفاء التفاصيل":"عرض التفاصيل"}</button>}</div></div>
   {payroll.period&&<div className="form-hint" style={{margin:"10px 0"}}>حالة الفترة: <strong>{periodStatus[payroll.period.status]||payroll.period.status}</strong>{payroll.period.status==="DRAFT"&&hasApprovedItem&&<> (بها رواتب معتمدة)</>}</div>}
   <div className="stats"><article className="card stat"><div className="stat-label">عدد الموظفين</div><div className="stat-value">{payroll.totals.employees}</div></article><article className="card stat"><div className="stat-label">صافي الرواتب</div><div className="stat-value">{money(payroll.totals.net)} ج.م</div></article><article className="card stat accent"><div className="stat-label">تم صرفه</div><div className="stat-value">{money(payroll.totals.paid)} ج.م</div></article><article className="card stat warning"><div className="stat-label">المتبقي للصرف</div><div className="stat-value">{money(payroll.totals.remaining)} ج.م</div></article></div>
    <div className="stats">
      <article className="card stat"><div className="stat-label">المصروف المسجل محاسبيًا</div><div className="stat-value">{draftNoApproved ? "بعد الاعتماد" : money(payroll.totals.recordedExpense ?? 0) + " ج.م"}</div></article>
      <article className={"card stat " + (((payroll.totals.missingExpenseCount ?? 0) + (payroll.totals.expenseMismatchCount ?? 0)) > 0 && !draftNoApproved ? "warning" : "")}><div className="stat-label">بنود تحتاج مراجعة محاسبية</div><div className="stat-value">{draftNoApproved ? "بعد الاعتماد" : ((payroll.totals.missingExpenseCount ?? 0) + (payroll.totals.expenseMismatchCount ?? 0))}</div><div className="form-hint">فرق المبالغ في المصروفات المرتبطة: {draftNoApproved ? "—" : money(payroll.totals.expenseDifference ?? 0) + " ج.م"}</div><div className="form-hint">قيمة الرواتب التي ينقصها ربط مصروف: {draftNoApproved ? "—" : money(payroll.totals.missingExpenseAmount ?? 0) + " ج.م"}</div></article>
    </div>
   {loading?<div className="empty">جارٍ تحميل مسير الرواتب...</div>:!payroll.period?<div className="empty">لا يوجد مسير لهذا الشهر. اضغط «تجهيز المسير من الرواتب السارية» بعد تعريف الرواتب الأساسية.</div>:!payroll.items.length?<div className="empty">لا توجد بنود رواتب في هذه الفترة.</div>:<div className="table-wrap"><table><thead><tr><th>الموظف</th>{showCols&&<><th>الأساسي</th><th>مكافأة</th><th>خصم</th><th>سداد السلفة</th></>}<th>الصافي</th><th>المدفوع</th><th>المتبقي</th><th>الحالة</th><th>إجراءات</th></tr></thead><tbody>{payroll.items.map((i) => {
        return (
      <tr key={i.id}>
        <td><button type="button" className="secondary-btn" onClick={() => has("attendance.view") && void openAttendance(i)} title="عرض الملف الشهري للموظف">{i.employee_name}</button><div className="form-hint">{i.employee_code} · {i.department_name || "بدون قسم"}</div></td>
        {showCols&&<><td>{money(i.base_salary)}</td>
        <td>{money(i.bonus_amount)}</td>
        <td>{money(i.deduction_amount)}</td>
        <td className="money">{money(i.advance_repayment_amount??0)}</td></>}
        <td className="strong">{money(i.net_amount)}</td>
        <td>{money(i.paid_amount)}</td>
        <td>{money(i.remaining_amount)}</td>
        <td><span className={"status " + (i.status === "PAID" ? "success" : i.status === "PARTIAL" ? "warning" : "muted")}>{i.status==="PAID"&&Number(i.net_amount)<=0.0001?"تمت التسوية دون صرف نقدي":itemStatus[i.status] || i.status}</span></td>
        <td><div className="row-actions">
          {payroll.period?.status === "DRAFT" && !itemIsApproved(i, payroll.period?.status) && has("payroll.approve") && has("payroll.pay") && <button className="primary-button" disabled={busy} onClick={() => void approveOne(i)}>تجهيز الراتب</button>}
          {itemIsApproved(i, payroll.period?.status) && has("payroll.pay") && Number(i.remaining_amount) > 0 && <button className="primary-button" onClick={() => {setPayTarget(i);setPayAmount(String(i.remaining_amount));setPayDate(today());setPayMethod("CASH");setFromCustody(true);setSettlementSource("CURRENT_CUSTODY");setCustodyEmployeeId("");setPayReference("");setPayNotes("");setPaymentIdempotencyKey(crypto.randomUUID());void refreshCustodyHolders(today());}}>صرف الراتب</button>}
          {(has("attendance.view")||has("payroll.view")||(payroll.period?.status==="DRAFT"&&has("payroll.approve"))) && <MoreMenu label="⋯" align="end">
          {payroll.period?.status === "DRAFT" && i.approval_status==="APPROVED" && Number(i.paid_amount) <= 0 && i.status==="UNPAID" && Number(i.advance_repayment_amount??0) <= 0 && has("payroll.approve") && <button type="button" className="secondary-btn" disabled={busy} onClick={() => void reopenOne(i)}>إعادة فتح الراتب</button>}
          {payroll.period?.status === "DRAFT" && !itemIsApproved(i, payroll.period?.status) && has("payroll.approve") && has("payroll.pay") && <button type="button" className="secondary-btn" disabled={busy} onClick={() => void approveOneNoAttendance(i)}>تجهيز الراتب بدون حضور</button>}
          {has("attendance.view") && <button type="button" className="secondary-btn" onClick={() => void openAttendance(i)}>سجل الحضور والانصراف</button>}
          {has("payroll.view") && <button className="secondary-btn" onClick={() => window.open("/payroll/slip?month="+encodeURIComponent(month)+"&item="+encodeURIComponent(i.id), "_blank", "noopener,noreferrer")}>مفردات المرتب</button>}
          {has("payroll.view") && Number(i.paid_amount) > 0 && <button className="secondary-btn" onClick={() => void showPaymentHistory(i)}>سجل الصرف</button>}
          </MoreMenu>}
        </div></td>
      </tr>
    );
  })}</tbody></table></div>}
  </section>
   {payroll.period?.status === "DRAFT" && has("payroll.manage") && <section className="card">
    <div className="card-header"><div><h2 className="card-title">البونصات والخصومات المستحقة آخر الشهر</h2><div className="form-hint">اختار الموظف من القائمة وسجل كل مكافأة أو خصم ببيان مستقل قبل اعتماد المسير.</div></div></div>
    {!payroll.items.length ? <div className="empty">جهّز مسير الشهر أولًا لعرض الموظفين.</div> : <div className="table-wrap"><table><thead><tr><th>الموظف</th><th>القسم</th><th>إجمالي البونصات</th><th>إجمالي الخصومات</th><th>صافي المسير الحالي</th><th>الإجراء</th></tr></thead><tbody>{payroll.items.map(item => <tr key={item.id}>
     <td><div className="strong">{item.employee_name}</div><div className="form-hint">{item.employee_code}</div></td>
     <td>{item.department_name || "—"}</td><td>{money(item.bonus_amount)} ج.م</td><td>{money(item.deduction_amount)} ج.م</td><td className="strong">{money(item.net_amount)} ج.م</td>
     <td><button className="secondary-btn" disabled={busy} onClick={() => void openAdjustments(item)}>إدارة البنود</button></td>
    </tr>)}</tbody></table></div>}
   </section>}
  <section className="card"><div className="card-header"><h2 className="card-title">الرواتب الأساسية الحالية</h2></div><div className="table-wrap"><table><thead><tr><th>الموظف</th><th>القسم</th><th>الراتب الشهري</th><th>ساري من</th><th>الحالة</th></tr></thead><tbody>{employees.filter(e=>e.salary_profile_id).map(e=><tr key={e.id}><td>{e.full_name}<div className="form-hint">{e.code}</div></td><td>{e.department_name||"—"}</td><td>{money(e.monthly_salary||0)} ج.م</td><td>{e.effective_from?new Date(e.effective_from+"T00:00:00").toLocaleDateString("ar-EG"):"—"}</td><td><span className={"status "+(e.is_active?"success":"muted")}>{e.is_active?"نشط":"غير نشط"}</span></td></tr>)}{!employees.some(e=>e.salary_profile_id)&&<tr><td colSpan={5} className="empty">لم يتم تعريف رواتب أساسية بعد.</td></tr>}</tbody></table></div></section>
 </section>
 {adjustmentTarget&&<div className="modal-backdrop" onClick={()=>setAdjustmentTarget(null)}><div className="modal-card" onClick={e=>e.stopPropagation()}><div className="card-header"><div><h2 className="card-title">بنود المكافآت والخصومات</h2><div className="form-hint">{adjustmentTarget.employee_name} · كل مكافأة أو خصم يُسجل ببيان مستقل</div></div><button className="secondary-btn" onClick={()=>setAdjustmentTarget(null)}>إغلاق</button></div>
  {payroll.period?.status==="DRAFT"&&has("payroll.manage")&&<form onSubmit={addAdjustment}><div className="form-grid">
   <label>نوع البند<SearchableSelect value={lineType} onChange={v=>setLineType(v as "BONUS"|"DEDUCTION")} options={[{value:"BONUS",label:"مكافأة / بونص"},{value:"DEDUCTION",label:"خصم"}]}/></label>
   <label>البيان<input value={lineDescription} onChange={e=>setLineDescription(e.target.value)} placeholder={lineType==="BONUS"?"مثال: بونص إنتاج":"مثال: خصم تأخير"} minLength={2} maxLength={240} required/></label>
   <label>المبلغ بالجنيه<input type="number" min="0.01" step="0.01" value={lineAmount} onChange={e=>setLineAmount(e.target.value)} required/></label>
   <label>ملاحظات (اختياري)<input value={lineNotes} onChange={e=>setLineNotes(e.target.value)} maxLength={1000}/></label>
  </div><div className="form-actions"><button className="primary-button" disabled={busy||!lineDescription.trim()||Number(lineAmount)<=0}>{editingLineId?"حفظ التعديل":"إضافة البند"}</button>{editingLineId&&<button type="button" className="secondary-btn" onClick={()=>{setEditingLineId(null);setLineType("BONUS");setLineDescription("");setLineAmount("");setLineNotes("")}}>إلغاء التعديل</button>}</div></form>}
  {adjustmentLoading?<div className="empty">جارٍ تحميل البنود...</div>:<div className="table-wrap adj-table"><style>{`.adj-table{overflow-x:visible}.adj-table table{table-layout:fixed;width:100%;min-width:0}.adj-table th,.adj-table td{white-space:normal;overflow-wrap:anywhere;word-break:break-word;vertical-align:top}.adj-table th:nth-child(1){width:15%}.adj-table th:nth-child(2){width:28%}.adj-table th:nth-child(3){width:14%}.adj-table th:nth-child(4){width:20%}.adj-table th:nth-child(5){width:23%}.adj-table .row-actions{display:flex;flex-direction:row;flex-wrap:wrap;gap:6px}.adj-table .row-actions button{padding:4px 10px;font-size:12px;min-height:0}`}</style><table><thead><tr><th>النوع</th><th>البيان</th><th>المبلغ</th><th>ملاحظات</th><th>إجراء</th></tr></thead><tbody>{adjustmentLines.map(line=><tr key={line.id}><td>{line.line_type==="BONUS"?"مكافأة / بونص":"خصم"}{line.status==="VOIDED"&&<div className="muted">ملغي</div>}</td><td>{line.description}{line.status==="VOIDED"&&<div className="muted">سبب الإلغاء: {line.void_reason||"—"}{line.voided_by_username?" — بواسطة "+line.voided_by_username:""}{line.voided_at?" — "+new Date(line.voided_at).toLocaleString("ar-EG"):""}</div>}</td><td className="strong">{money(line.amount)} ج.م</td><td title={line.notes||undefined}>{line.notes||"—"}</td><td>{line.status==="ACTIVE"&&payroll.period?.status==="DRAFT"&&has("payroll.manage")&&<div className="row-actions"><button className="secondary-btn" disabled={busy} onClick={()=>{setEditingLineId(line.id);setLineType(line.line_type);setLineDescription(line.description);setLineAmount(String(line.amount));setLineNotes(line.notes||"")}}>تعديل</button><button className="secondary-btn" disabled={busy} onClick={()=>void deleteAdjustment(line)}>إلغاء</button></div>}</td></tr>)}{!adjustmentLines.length&&<tr><td colSpan={5} className="empty">لا توجد بنود مسجلة لهذا الموظف.</td></tr>}</tbody></table></div>}
  <div className="stats"><article className="card stat"><div className="stat-label">إجمالي المكافآت</div><div className="stat-value">{money(adjustmentLines.filter(x=>x.status==="ACTIVE"&&x.line_type==="BONUS").reduce((s,x)=>s+Number(x.amount),0))} ج.م</div></article><article className="card stat"><div className="stat-label">إجمالي الخصومات</div><div className="stat-value">{money(adjustmentLines.filter(x=>x.status==="ACTIVE"&&x.line_type==="DEDUCTION").reduce((s,x)=>s+Number(x.amount),0))} ج.م</div></article></div>
 </div></div>}
 {historyTarget&&<div className="modal-backdrop" onClick={()=>setHistoryTarget(null)}><div className="modal-card" onClick={e=>e.stopPropagation()}><div className="card-header"><div><h2 className="card-title">سجل صرف الراتب</h2><div className="form-hint">{historyTarget.employee_name} · إجمالي المدفوع {money(historyTarget.paid_amount)} ج.م</div></div><button className="secondary-btn" onClick={()=>setHistoryTarget(null)}>إغلاق</button></div>{historyLoading?<div className="empty">جارٍ تحميل سجل الصرف...</div>:!paymentHistory.length?<div className="empty">لا توجد عمليات صرف مسجلة.</div>:<div className="table-wrap"><table><thead><tr><th>تاريخ الصرف</th><th>المبلغ</th><th>الطريقة</th><th>مصدر الصرف</th><th>معرّف الحركة (للعكس)</th><th>المرجع/الإيصال</th><th>المسجل بواسطة</th><th>ملاحظات</th></tr></thead><tbody>{paymentHistory.map(p=><tr key={p.id}><td>{String(p.payment_date).slice(0,10)}</td><td className="strong">{money(p.amount)} ج.م</td><td>{paymentMethodLabel[p.payment_method||""]||p.payment_method||"—"}</td><td>{p.settlement_source==="PREVIOUS_CUSTODY"?"تسوية عهدة سابقة":p.settlement_source==="CURRENT_CUSTODY"?"عهدة حالية":"—"}</td><td><code>{p.id}</code></td><td>{p.reference||"—"}</td><td>{p.paid_by_username||"—"}</td><td>{p.notes||"—"}</td></tr>)}</tbody></table></div>}</div></div>}
 {attendanceTarget&&<div className="modal-backdrop" onClick={()=>setAttendanceTarget(null)}><div className="modal-card" style={{maxWidth:1100}} onClick={e=>e.stopPropagation()}><div className="card-header"><div><h2 className="card-title">الملف الشهري للموظف</h2><div className="form-hint">{attendanceTarget.employee_name} · {attendanceTarget.employee_code} · {attendanceTarget.department_name||"بدون قسم"} · شهر {month}</div></div><button className="secondary-btn" onClick={()=>setAttendanceTarget(null)}>إغلاق</button></div><div className="card" style={{margin:"12px 0",padding:12}}><div className="card-header"><h3 className="card-title">البيانات الوظيفية</h3><span className={"status "+(employeeReportProfile?.is_active?"success":"muted")}>{employeeReportProfile?.is_active?"على رأس العمل":"غير نشط"}</span></div><div className="form-grid"><div><div className="form-hint">الاسم</div><strong>{employeeReportProfile?.full_name||attendanceTarget.employee_name}</strong></div><div><div className="form-hint">كود الموظف</div><strong>{employeeReportProfile?.code||attendanceTarget.employee_code}</strong></div><div><div className="form-hint">القسم</div><strong>{employeeReportProfile?.department_name||attendanceTarget.department_name||"—"}</strong></div><div><div className="form-hint">الوظيفة</div><strong>{employeeReportProfile?.job_title_name||"—"}</strong></div><div><div className="form-hint">رقم الهاتف</div><strong>{employeeReportProfile?.phone||"—"}</strong></div><div><div className="form-hint">تاريخ التعيين</div><strong>{employeeReportProfile?.hired_at?String(employeeReportProfile.hired_at).slice(0,10):"—"}</strong></div><div><div className="form-hint">اسم المستخدم</div><strong>{employeeReportProfile?.username||"—"}</strong></div></div></div><div className="stats" style={{margin:"12px 0"}}><article className="card stat"><div className="stat-label">الراتب الأساسي</div><div className="stat-value">{money(attendanceTarget.base_salary)} ج.م</div></article><article className="card stat"><div className="stat-label">البونصات</div><div className="stat-value">{money(attendanceTarget.bonus_amount)} ج.م</div></article><article className="card stat"><div className="stat-label">الخصومات</div><div className="stat-value">{money(attendanceTarget.deduction_amount)} ج.م</div></article><article className="card stat"><div className="stat-label">سداد السلف</div><div className="stat-value">{money(attendanceTarget.advance_repayment_amount||0)} ج.م</div></article><article className="card stat"><div className="stat-label">صافي المستحق</div><div className="stat-value">{money(attendanceTarget.net_amount)} ج.م</div></article><article className="card stat"><div className="stat-label">المدفوع / المتبقي</div><div className="stat-value">{money(attendanceTarget.paid_amount)} / {money(attendanceTarget.remaining_amount)} ج.م</div></article></div>{attendanceCalculation&&<div className="stats" style={{margin:"12px 0"}}><article className="card stat"><div className="stat-label">سعر الدقيقة</div><div className="stat-value">{attendanceCalculation.minuteRate.toFixed(4)} ج.م</div></article><article className="card stat"><div className="stat-label">دقائق الشهر المعتمدة</div><div className="stat-value">{attendanceCalculation.scheduledMinutes.toLocaleString("ar-EG")}</div></article><article className="card stat warning"><div className="stat-label">خصم الدقائق</div><div className="stat-value">{attendanceCalculation.deductionMinutes.toLocaleString("ar-EG")} · {money(attendanceCalculation.deductionAmount)} ج.م</div></article><article className="card stat"><div className="stat-label">الإضافي والعمل في الراحة</div><div className="stat-value">{money(attendanceCalculation.totalBonus)} ج.م</div><div className="form-hint">إضافي {money(attendanceCalculation.overtimeBonus)} · راحة {money(attendanceCalculation.dayOffBonus)}</div></article></div>}<div className="form-hint" style={{marginBottom:12}}>السجل مأخوذ من تقرير الحضور والانصراف وجدول الورديات. عند اعتماد المسير يحسب النظام سعر الدقيقة من الراتب وإعدادات الموظف، ويحوّل التأخير والانصراف المبكر والإذن غير المدفوع والغياب إلى خصومات، ويحسب الإضافي والعمل في أيام الراحة كبنود مستقلة. نقص البصمة أو أي حركة تحتاج مراجعة يمنع الاعتماد حتى التسوية.</div>{attendanceLoading?<div className="empty">جارٍ تحميل سجل الشهر...</div>:<><div className="stats" style={{margin:"12px 0"}}><article className="card stat"><div className="stat-label">إجمالي ساعات العمل</div><div className="stat-value">{(attendanceDays.reduce((n,d)=>n+Number(d.workedMinutes||0),0)/60).toFixed(2)} ساعة</div></article><article className="card stat"><div className="stat-label">إجمالي دقائق التأخير</div><div className="stat-value">{attendanceDays.reduce((n,d)=>n+Number(d.lateMinutes||0),0).toLocaleString("ar-EG")} دقيقة</div></article><article className="card stat"><div className="stat-label">إجمالي دقائق الإضافي</div><div className="stat-value">{attendanceDays.reduce((n,d)=>n+Number(d.overtimeMinutes||0),0).toLocaleString("ar-EG")} دقيقة</div></article><article className="card stat"><div className="stat-label">أيام تحتاج مراجعة</div><div className="stat-value">{attendanceDays.filter(d=>d.needsReview).length}</div></article><article className="card stat"><div className="stat-label">إجمالي الأذونات المدفوعة</div><div className="stat-value">{attendanceDays.reduce((n,d)=>n+Number(d.paidPermissionMinutes||0),0).toLocaleString("ar-EG")} دقيقة</div></article><article className="card stat"><div className="stat-label">إجمالي الأذونات غير المدفوعة</div><div className="stat-value">{attendanceDays.reduce((n,d)=>n+Number(d.unpaidPermissionMinutes||0),0).toLocaleString("ar-EG")} دقيقة</div></article></div><div className="table-wrap"><table><thead><tr><th>اليوم</th><th>التاريخ</th><th>الحالة</th><th>الوردية المجدولة</th><th>أول حضور</th><th>آخر انصراف</th><th>ساعات العمل</th><th>حضور مبكر (د)</th><th>انصراف متأخر (د)</th><th>تأخير (د)</th><th>انصراف مبكر (د)</th><th>إذن مدفوع (د)</th><th>إذن غير مدفوع (د)</th><th>إضافي إجمالي (د)</th><th>مراجعة</th><th>سجل البصمات</th></tr></thead><tbody>{Array.from({length:new Date(Number(month.slice(0,4)),Number(month.slice(5,7)),0).getDate()},(_,idx)=>{const date=month+"-"+String(idx+1).padStart(2,"0");const day=attendanceDays.find(x=>x.date===date);return <tr key={date}><td>{idx+1}</td><td>{date}</td><td>{day?(day.isDayOff||day.status==="DAY_OFF"||day.status==="DAY_OFF_WITH_PUNCH"?"يوم راحة":attendanceStatus[day.status]||day.status):"لا توجد بيانات"}</td><td>{day?.scheduledStart&&day?.scheduledEnd?day.scheduledStart.slice(0,5)+" – "+day.scheduledEnd.slice(0,5):"—"}</td><td>{day?.firstIn?new Date(day.firstIn).toLocaleTimeString("ar-EG",{hour:"2-digit",minute:"2-digit"}):"—"}</td><td>{day?.lastOut?new Date(day.lastOut).toLocaleTimeString("ar-EG",{hour:"2-digit",minute:"2-digit"}):"—"}</td><td>{day?(Number(day.workedMinutes)/60).toFixed(2):"—"}</td><td>{day?Number(day.earlyArrivalMinutes??0):"—"}</td><td>{day?Number(day.lateDepartureMinutes??0):"—"}</td><td>{day?.lateMinutes??"—"}</td><td>{day?.earlyMinutes??"—"}</td><td>{day?Number(day.paidPermissionMinutes??0):"—"}</td><td>{day?Number(day.unpaidPermissionMinutes??0):"—"}</td><td>{day?Number(day.overtimeMinutes??0):"—"}</td><td>{day?.needsReview?"تحتاج مراجعة":day?"—":"—"}{day&&(day.suspiciousCount>0||day.duplicatePunchCount>0)?" · بصمات مشتبه بها/مكررة":""}</td><td>{day?.punchTimeline?.length?<details><summary>عرض {day.punchTimeline.length} بصمة</summary>{day.punchTimeline.map(p=><div key={p.id} className="form-hint" style={{padding:"5px 0",borderBottom:"1px solid var(--border)"}}><strong>{new Date(p.punchAt).toLocaleString("ar-EG",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"})}</strong> · {p.effectiveStatus==="IN"?"دخول":p.effectiveStatus==="OUT"?"انصراف":p.effectiveStatus==="OVERTIME_IN"?"بداية إضافي":p.effectiveStatus==="OVERTIME_OUT"?"نهاية إضافي":p.effectiveStatus} · {p.verifyMethod||"طريقة غير محددة"} · {p.reviewStatus==="APPROVED"?"مراجعة معتمدة":p.reviewStatus==="AUTO_ACCEPTED"?"مقبولة تلقائيًا":p.reviewStatus==="PENDING"?"بانتظار المراجعة":"مرفوضة"}{p.suspicious?" · مشتبه بها":""}{p.isNearDuplicate?" · مكررة":""}{p.correctionDecision?" · مصححة":""}</div>)}</details>:day?"تفاصيل البصمات غير محفوظة في هذه النسخة":"—"}</td></tr>})}</tbody></table></div></>}</div></div>}
 {bulkOpen&&<div className="modal-backdrop" onClick={()=>!bulkRunning&&setBulkOpen(false)}><div className="modal-card" onClick={e=>e.stopPropagation()}><div className="card-header"><div><h2 className="card-title">صرف للكل</h2><div className="form-hint">{(()=>{const p=classifyItems(payroll.items);return "سيُصرف المتبقي كاملًا لـ "+p.toPay.length+" موظف بإجمالي "+money(p.toPay.reduce((a,r)=>a+(r.amount??0),0))+" ج.م · يُتخطى "+p.skipped.length+" (مصروف أو صافيه صفر)"})()}</div></div><button className="secondary-btn" disabled={bulkRunning} onClick={()=>setBulkOpen(false)}>إغلاق</button></div>{!bulkResult?<form onSubmit={e=>{e.preventDefault();void submitBulk()}}><div className="form-grid"><label>تاريخ الصرف<input type="date" value={bulkDate} onChange={e=>{setBulkDate(e.target.value);if(bulkMethod==="CASH"&&bulkSource==="CURRENT_CUSTODY")void refreshCustodyHolders(e.target.value)}} required/></label><label>طريقة الصرف<select value={bulkMethod} onChange={e=>{setBulkMethod(e.target.value);setBulkSource("CURRENT_CUSTODY");setBulkCustody("")}}><option value="CASH">نقدي</option><option value="BANK_TRANSFER">تحويل بنكي</option><option value="WALLET">محفظة إلكترونية</option><option value="OTHER">أخرى</option></select></label>{bulkMethod==="CASH"&&<label>مصدر الصرف<select value={bulkSource} onChange={e=>{const v=e.target.value as "CURRENT_CUSTODY"|"PREVIOUS_CUSTODY";setBulkSource(v);setBulkCustody("");if(v==="CURRENT_CUSTODY")void refreshCustodyHolders(bulkDate)}}><option value="CURRENT_CUSTODY">صرف من عهدة موظف</option><option value="PREVIOUS_CUSTODY">صرف من عهدة سابقة (تسجيل فقط)</option></select><span className="form-hint">{bulkSource==="PREVIOUS_CUSTODY"?"يسجل الصرف فقط ولا يخصم من أي عهدة.":"سيُخصم إجمالي الصرف من رصيد العهدة المختارة."}</span></label>}{bulkMethod==="CASH"&&bulkSource==="CURRENT_CUSTODY"&&<label>عهدة الموظف التي سيتم الصرف منها<select value={bulkCustody} onChange={e=>setBulkCustody(e.target.value)} required><option value="">اختر صاحب العهدة</option>{custodyHolders.map(h=><option key={h.id} value={h.id}>{h.full_name} · {h.code} · الرصيد {money(h.balance)} ج.م</option>)}</select></label>}<label>رقم مرجعي<input value={bulkRef} onChange={e=>setBulkRef(e.target.value)}/></label></div><div className="form-actions"><button className="secondary-btn" type="button" onClick={()=>setBulkOpen(false)}>إلغاء</button><button className="primary-button" type="submit" disabled={bulkRunning}>{bulkRunning?"جارٍ الصرف...":"صرف للكل"}</button></div></form>:<div><div className="form-hint">النتيجة</div><div className="table-wrap"><table><thead><tr><th>الموظف</th><th>الحالة</th><th>المبلغ / السبب</th></tr></thead><tbody>{bulkResult.paid.map(r=><tr key={"p"+r.id}><td>{r.name}</td><td><span className="status success">تم الصرف</span></td><td>{money(r.amount??0)} ج.م</td></tr>)}{bulkResult.failed.map(r=><tr key={"f"+r.id}><td>{r.name}</td><td><span className="status warning">فشل</span></td><td>{r.reason}</td></tr>)}{bulkResult.skipped.map(r=><tr key={"s"+r.id}><td>{r.name}</td><td><span className="status muted">تم التخطي</span></td><td>{r.reason}</td></tr>)}</tbody></table></div><div className="form-hint">تم صرف {bulkResult.paid.length} · فشل {bulkResult.failed.length} · تخطي {bulkResult.skipped.length}. {bulkResult.failed.length>0?"أعد الضغط على «صرف للكل» لإعادة المحاولة للفاشلين فقط؛ المصروفون لن يُصرفوا مرة أخرى.":""}</div><div className="form-actions"><button className="secondary-btn" onClick={()=>setBulkOpen(false)}>إغلاق</button></div></div>}</div></div>}
 {payTarget&&<div className="modal-backdrop" onClick={()=>setPayTarget(null)}><div className="modal-card" onClick={e=>e.stopPropagation()}><div className="card-header"><div><h2 className="card-title">صرف راتب</h2><div className="form-hint">{payTarget.employee_name} · المتبقي {money(payTarget.remaining_amount)} ج.م</div></div><button className="secondary-btn" onClick={()=>setPayTarget(null)}>إغلاق</button></div><form onSubmit={submitPayment}><div className="form-grid"><label>مبلغ الصرف (ج.م)<input type="number" min="0.01" max={Number(payTarget.remaining_amount)} step="0.01" value={payAmount} onChange={e=>{setPayAmount(e.target.value);setPaymentIdempotencyKey(crypto.randomUUID())}} required/></label><label>تاريخ الصرف<input type="date" value={payDate} onChange={e=>{setPayDate(e.target.value);setPaymentIdempotencyKey(crypto.randomUUID());if(payMethod==="CASH"&&settlementSource==="CURRENT_CUSTODY")void refreshCustodyHolders(e.target.value)}} required/></label><label>طريقة الصرف<select value={payMethod} onChange={e=>{const method=e.target.value;setPayMethod(method);setFromCustody(method==="CASH");setSettlementSource("CURRENT_CUSTODY");setCustodyEmployeeId("");setPaymentIdempotencyKey(crypto.randomUUID())}}><option value="CASH">نقدي</option><option value="BANK_TRANSFER">تحويل بنكي</option><option value="WALLET">محفظة إلكترونية</option><option value="OTHER">أخرى</option></select></label>{payMethod==="CASH"&&<label>مصدر الصرف<select value={settlementSource} onChange={e=>{const source=e.target.value as "CURRENT_CUSTODY"|"PREVIOUS_CUSTODY";setSettlementSource(source);setFromCustody(source==="CURRENT_CUSTODY");setCustodyEmployeeId("");setPaymentIdempotencyKey(crypto.randomUUID());if(source==="CURRENT_CUSTODY")void refreshCustodyHolders(payDate)}}><option value="CURRENT_CUSTODY">صرف من عهدة موظف</option><option value="PREVIOUS_CUSTODY">صرف من عهدة سابقة (تسجيل فقط)</option></select><span className="form-hint">{settlementSource==="PREVIOUS_CUSTODY"?"تم دفع المبلغ فعليًا من عهدة سابقة؛ سيتم إثبات صرف الراتب دون خصم عهدة مرة أخرى.":"سيتم خصم إجمالي الصرف وتسوية السلف من العهدة المحددة."}</span></label>}{payMethod==="CASH"&&settlementSource==="CURRENT_CUSTODY"&&<label>العهدة التي تم الصرف منها<select value={custodyEmployeeId} onChange={e=>{setCustodyEmployeeId(e.target.value);setPaymentIdempotencyKey(crypto.randomUUID())}} required><option value="">اختر صاحب العهدة</option>{custodyHolders.map(e=><option key={e.id} value={e.id}>{e.full_name} · {e.code} · الرصيد {money(e.balance)} ج.م</option>)}</select><span className="form-hint">{custodyLoading?"جارٍ تحديث أرصدة العهد...":"سيُخصم الصرف من رصيد عهدة الموظف المحدد، وليس بالضرورة عهدة المستخدم الذي يسجل العملية."}</span></label>}<label>رقم مرجعي/إيصال<input value={payReference} onChange={e=>{setPayReference(e.target.value);setPaymentIdempotencyKey(crypto.randomUUID())}}/></label><label style={{gridColumn:"1 / -1"}}>ملاحظات<textarea rows={2} value={payNotes} onChange={e=>{setPayNotes(e.target.value);setPaymentIdempotencyKey(crypto.randomUUID())}}/></label></div>{payMethod!=="CASH"&&<div className="form-hint">سيُسجل الدفع كتحويل/وسيلة غير نقدية، ولن تُسجل حركة خروج من عهدة نقدية.</div>}{payMethod==="CASH"&&settlementSource==="PREVIOUS_CUSTODY"&&<div className="form-hint">تسوية تاريخية: لن يتم خصم المبلغ من رصيد أي عهدة حاليًا، منعًا لتكرار الخصم.</div>}<div className="form-actions"><button className="secondary-btn" type="button" onClick={()=>setPayTarget(null)}>إلغاء</button><button className="primary-button" disabled={busy||Number(payAmount)<=0||Number(payAmount)>Number(payTarget.remaining_amount)||(payMethod==="CASH"&&settlementSource==="CURRENT_CUSTODY"&&!custodyEmployeeId)}>تأكيد الصرف</button></div></form></div></div>}
 </main></div>;
}
