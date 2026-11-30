"use client";
import {FormEvent,useEffect,useRef,useState} from "react";
import {api} from "../../lib/api";
import {Sidebar,usePermissions} from "../../components/sidebar";
import {formatMoney,formatQuantity} from "../../lib/format";
import {SearchableSelect} from "../../components/searchable-select";
import {AdvanceDirectDeduct} from "../../components/advance-direct-deduct";
import {DuesRepaymentApprovals,DuesRepaymentWorkerCard} from "../../components/advance-dues-repayment";

type Advance={id:string;code:string;employee_id:string;employee_name:string;amount:number;reason:string;status:string;created_at:string;rejection_reason:string|null;repayment_method:string;installment_amount:number|null;salary_percentage:number|null;production_percentage:number|null;production_period_days?:number;production_minimum_earning?:number|null;production_installment_amount?:number|null;repaid_amount:number;remaining_amount:number;account_balance?:number;repayment_status:string};
type SettlementResult={employee:{full_name:string};grossAmount:number;cashPaid:number;advanceRepaymentAmount:number;availableBefore:number;repayments:Array<{advanceCode:string;amount:number;remaining:number}>};
type Employee={id:string;full_name:string;code:string;pays_by_salary?:boolean};
const normalizeNumber=(v:string)=>v.replace(/[٠-٩]/g,d=>String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/[٬،]/g,"").replace(/٫/g,".");
const labels:Record<string,string>={PENDING:"قيد الاعتماد",APPROVED:"معتمدة",REJECTED:"مرفوضة",PAID:"مصروفة",CANCELLED:"ملغاة"};
const repaymentLabels:Record<string,string>={FIXED_INSTALLMENT:"قسط شهري ثابت",SALARY_PERCENTAGE:"نسبة من الراتب",PRODUCTION_PERCENTAGE:"استقطاع دوري من الإنتاج",CUSTOM:"سداد يدوي حسب الاتفاق"};

export default function AdvancesPage(){
 const {has,permissions}=usePermissions();
 const [items,setItems]=useState<Advance[]>([]),[employees,setEmployees]=useState<Employee[]>([]),[employeeId,setEmployeeId]=useState(""),[amount,setAmount]=useState(""),[reason,setReason]=useState(""),[method,setMethod]=useState("CUSTOM"),[installment,setInstallment]=useState(""),[salaryPercentage,setSalaryPercentage]=useState(""),[percentage,setPercentage]=useState(""),[productionPeriodDays,setProductionPeriodDays]=useState("15"),[productionMinimumEarning,setProductionMinimumEarning]=useState(""),[productionInstallmentAmount,setProductionInstallmentAmount]=useState(""),[error,setError]=useState(""),[saving,setSaving]=useState(false);
 const [settleEmployeeId,setSettleEmployeeId]=useState(""),[settleGrossAmount,setSettleGrossAmount]=useState(""),[settleNotes,setSettleNotes]=useState(""),[settling,setSettling]=useState(false),[settlementResult,setSettlementResult]=useState<SettlementResult|null>(null);
 const [repaymentHistoryTarget,setRepaymentHistoryTarget]=useState<Advance|null>(null);
 const [repaymentHistory,setRepaymentHistory]=useState<Array<{id:string;amount:string|number;payment_date:string;notes:string|null;created_by_username:string;source_payroll_item_id:string|null;source_payroll_payment_id?:string|null}>>([]);
 const [repaymentHistoryLoading,setRepaymentHistoryLoading]=useState(false);
 const repaymentKeys=useRef(new Map<string,string>());
 const selectedBySalary=employees.find(x=>x.id===employeeId)?.pays_by_salary;
 useEffect(()=>{setMethod("CUSTOM")},[employeeId]);
 async function load(){
  try{
   const suffix=employeeId?"?employeeId="+encodeURIComponent(employeeId):"";
   const a=await api<{data:Advance[]}>("/api/advances"+suffix);setItems(a.data);
  }catch(e){setError(e instanceof Error?e.message:"تعذر تحميل السلف")}
 }
 useEffect(()=>{void load()},[employeeId]);
 useEffect(()=>{
  if(!permissions?.includes("advances.create")&&!permissions?.includes("advances.view"))return;
  let active=true;
  api<{data:Employee[]}>("/api/advances/eligible-employees")
   .then(r=>{if(active)setEmployees(r.data)})
   .catch(e=>{if(active)setError(e instanceof Error?e.message:"تعذر تحميل قائمة الموظفين")});
  return()=>{active=false};
 },[permissions]);
 async function submit(e:FormEvent){e.preventDefault();setSaving(true);setError("");try{
  await api("/api/advances",{method:"POST",body:JSON.stringify({
   employeeId,amount:Number(normalizeNumber(amount)),reason,repaymentMethod:method,
   installmentAmount:method==="FIXED_INSTALLMENT"?Number(normalizeNumber(installment)):undefined,
   salaryPercentage:method==="SALARY_PERCENTAGE"?Number(normalizeNumber(salaryPercentage)):undefined,
   productionPercentage:method==="PRODUCTION_PERCENTAGE"&&productionInstallmentAmount.trim()===""?Number(normalizeNumber(percentage)):undefined,
   productionPeriodDays:method==="PRODUCTION_PERCENTAGE"?Number(normalizeNumber(productionPeriodDays)):15,
   productionMinimumEarning:method==="PRODUCTION_PERCENTAGE"&&productionMinimumEarning.trim()!==""?Number(normalizeNumber(productionMinimumEarning)):undefined,
   productionInstallmentAmount:method==="PRODUCTION_PERCENTAGE"&&productionInstallmentAmount.trim()!==""?Number(normalizeNumber(productionInstallmentAmount)):undefined
  })});
  setAmount("");setReason("");setEmployeeId("");setMethod("CUSTOM");setInstallment("");setSalaryPercentage("");setPercentage("");setProductionPeriodDays("15");setProductionMinimumEarning("");setProductionInstallmentAmount("");await load();
 }catch(e){setError(e instanceof Error?e.message:"تعذر إنشاء السلفة")}finally{setSaving(false)}}
 async function action(id:string,a:"approve"|"reject"|"pay"){try{
  if(a==="reject"){const r=window.prompt("سبب الرفض؟");if(!r)return;await api("/api/advances/"+id+"/reject",{method:"POST",body:JSON.stringify({reason:r})})}
  else if(a==="approve"){
   const row=items.find(x=>x.id===id);
   const bySalary=employees.find(x=>x.id===row?.employee_id)?.pays_by_salary;
   let body:Record<string,unknown>|undefined;
   if(row&&row.repayment_method==="CUSTOM"&&bySalary!==undefined){
    const menu=bySalary?"طريقة السداد من الراتب:\n1 = يدوي حسب الاتفاق (الافتراضي)\n2 = قسط شهري ثابت\n3 = نسبة من الراتب":"طريقة السداد من الإنتاج:\n1 = يدوي حسب الاتفاق (الافتراضي)\n2 = قسط ثابت لكل دورة (15 يوم)\n3 = نسبة % من إنتاج الدورة";
    const choice=window.prompt(menu,"1");if(choice===null)return;
    if(choice.trim()==="2"||choice.trim()==="3"){
     const raw=window.prompt(choice.trim()==="2"?"قيمة القسط (ج.م)":"النسبة %");if(raw===null)return;
     const v=Number(normalizeNumber(raw));if(!Number.isFinite(v)||v<=0){setError("القيمة غير صحيحة");return}
     body=bySalary?(choice.trim()==="2"?{repaymentMethod:"FIXED_INSTALLMENT",installmentAmount:v}:{repaymentMethod:"SALARY_PERCENTAGE",salaryPercentage:v}):(choice.trim()==="2"?{repaymentMethod:"PRODUCTION_PERCENTAGE",productionInstallmentAmount:v,productionPeriodDays:15}:{repaymentMethod:"PRODUCTION_PERCENTAGE",productionPercentage:v,productionPeriodDays:15});
    }
   }
   await api("/api/advances/"+id+"/approve",{method:"POST",...(body?{body:JSON.stringify(body)}:{})})
  }else await api("/api/advances/"+id+"/"+a,{method:"POST"});
  await load()}catch(e){setError(e instanceof Error?e.message:"تعذر تنفيذ العملية")}}
 async function requestOwn(e:FormEvent){e.preventDefault();setSaving(true);setError("");try{await api("/api/advances/request",{method:"POST",body:JSON.stringify({amount:Number(normalizeNumber(amount)),reason})});setAmount("");setReason("");await load()}catch(e){setError(e instanceof Error?e.message:"تعذر إرسال طلب السلفة")}finally{setSaving(false)}}
 async function repay(id:string,remaining:number){
  const raw=window.prompt("مبلغ السداد — المتبقي "+remaining);if(raw===null)return;
  const amountValue=Number(normalizeNumber(raw));if(!Number.isFinite(amountValue)||amountValue<=0){setError("مبلغ السداد غير صحيح");return}
  const fingerprint=id+":"+amountValue;
  const storageKey="tezkar:advance-repayment:"+fingerprint;
  let idempotencyKey=repaymentKeys.current.get(fingerprint)??window.sessionStorage.getItem(storageKey)??undefined;
  if(!idempotencyKey){idempotencyKey=crypto.randomUUID();repaymentKeys.current.set(fingerprint,idempotencyKey);window.sessionStorage.setItem(storageKey,idempotencyKey);}
  try{
   await api("/api/advances/"+id+"/repayments",{method:"POST",body:JSON.stringify({amount:amountValue,repaymentType:"CUSTOM",idempotencyKey})});
   repaymentKeys.current.delete(fingerprint);
   window.sessionStorage.removeItem(storageKey);
   await load();
  }catch(e){setError(e instanceof Error?e.message:"تعذر تسجيل السداد")}
 }
 async function openRepaymentHistory(advance:Advance){
  setRepaymentHistoryTarget(advance);setRepaymentHistory([]);setRepaymentHistoryLoading(true);
  try{setRepaymentHistory((await api<{data:typeof repaymentHistory}>("/api/advances/"+advance.id+"/repayments")).data)}
  catch(e){setError(e instanceof Error?e.message:"تعذر تحميل سجل السداد")}
  finally{setRepaymentHistoryLoading(false)}
 }
 async function settleProduction(e:FormEvent){
  e.preventDefault();setSettling(true);setError("");setSettlementResult(null);
  try{
   const r=await api<{data:SettlementResult}>("/api/production/earnings/settlements",{method:"POST",body:JSON.stringify({
    employeeId:settleEmployeeId,grossAmount:Number(normalizeNumber(settleGrossAmount)),notes:settleNotes.trim()||undefined,repayments:[]
   })});
   setSettlementResult(r.data);setSettleGrossAmount("");setSettleNotes("");
   await load();
  }catch(e){setError(e instanceof Error?e.message:"تعذر صرف مستحقات العامل")}finally{setSettling(false)}
 }
 return <div className="app-shell"><Sidebar active="/advances"/><main className="main"><header className="topbar"><div><h1 className="page-title">السلف</h1></div></header><section className="content">
 {error&&<div className="alert error">{error}</div>}
 {permissions?.includes("advances.dues_repay.decide")&&<DuesRepaymentApprovals/>}
 {permissions?.includes("advances.dues_repay.request_own")&&<DuesRepaymentWorkerCard/>}
 {permissions?.includes("advances.request_own")&&!permissions?.includes("advances.create")&&<form className="card form-card" onSubmit={e=>void requestOwn(e)}><div className="card-header"><div><h2 className="card-title">طلب سلفة</h2></div></div><div className="form-grid"><label>المبلغ<input type="text" inputMode="decimal" value={amount} onChange={e=>setAmount(e.target.value)} placeholder="مثال: ٥٠٠" required/></label><label style={{gridColumn:"1/-1"}}>السبب<input value={reason} onChange={e=>setReason(e.target.value)} required/></label></div><div className="form-actions"><button className="primary-button" disabled={saving||!amount||reason.trim().length<2}>{saving?"جارٍ الإرسال...":"إرسال الطلب"}</button></div></form>}
 {has("advances.create")&&<form className="card form-card" onSubmit={submit}><div className="card-header"><div><h2 className="card-title">إضافة سلفة لموظف</h2></div></div>
  <div className="form-grid">
   <label>الموظف<SearchableSelect value={employeeId} onChange={setEmployeeId} options={employees.filter(x=>x.id).map(x=>({value:x.id,label:x.full_name,meta:x.code}))} placeholder="اختر الموظف"/></label>
   <label>المبلغ<input type="text" inputMode="decimal" value={amount} onChange={e=>setAmount(e.target.value)} placeholder="مثال: ٥٠٠ أو 500.50" required/></label>
   <label>طريقة السداد<select value={method} onChange={e=>setMethod(e.target.value)}><option value="CUSTOM">سداد يدوي حسب الاتفاق</option>{selectedBySalary===true&&<><option value="FIXED_INSTALLMENT">خصم من الراتب: قيمة ثابتة كل شهر</option><option value="SALARY_PERCENTAGE">خصم من الراتب: نسبة من الراتب</option></>}{selectedBySalary===false&&<option value="PRODUCTION_PERCENTAGE">خصم من الإنتاج (قسط ثابت أو نسبة)</option>}</select>{selectedBySalary!==undefined&&<span className="form-hint">{selectedBySalary?"موظف بمرتب: السداد من الراتب.":"عامل بالإنتاج: السداد من الإنتاج."}</span>}</label>
   {method==="FIXED_INSTALLMENT"&&<label>قيمة القسط الشهري (ج.م)<input type="text" inputMode="decimal" value={installment} onChange={e=>setInstallment(e.target.value)} required/></label>}
   {method==="SALARY_PERCENTAGE"&&<label>نسبة الخصم من الراتب %<input type="text" inputMode="decimal" value={salaryPercentage} onChange={e=>setSalaryPercentage(e.target.value)} required/><span className="form-hint">تُحسب على الراتب الأساسي الشهري، ولا تتجاوز المتاح بعد الخصومات الأخرى.</span></label>}
   {method==="PRODUCTION_PERCENTAGE"&&<>
    <label>دورة الاستحقاق (أيام)<input type="text" inputMode="numeric" value={productionPeriodDays} onChange={e=>setProductionPeriodDays(e.target.value)} required/><span className="form-hint">مثال: ١٠ أو ١٥ يومًا. لا يُسجل السداد قبل حلول الدورة وصرف مستحقات العامل.</span></label>
    <label>حد أدنى لإنتاج الدورة (اختياري)<input type="text" inputMode="decimal" value={productionMinimumEarning} onChange={e=>setProductionMinimumEarning(e.target.value)} placeholder="مثال: ٢٠٠٠"/></label>
    <label>قسط ثابت للدورة (اختياري)<input type="text" inputMode="decimal" value={productionInstallmentAmount} onChange={e=>setProductionInstallmentAmount(e.target.value)} placeholder="مثال: ٥٠٠" required={percentage.trim()===""}/></label>
    <label>أو نسبة من إنتاج الدورة %<input type="text" inputMode="decimal" value={percentage} onChange={e=>setPercentage(e.target.value)} placeholder="مثال: ٢٥" required={productionInstallmentAmount.trim()===""}/><span className="form-hint">اختار قسطًا ثابتًا أو نسبة فقط. الاستقطاع يُحسب عند صرف المستحقات، وليس عند اعتماد الإنتاج.</span></label>
   </>}
   <label style={{gridColumn:"1/-1"}}>السبب<input value={reason} onChange={e=>setReason(e.target.value)} required/></label>
  </div>
  <div className="form-actions"><button className="primary-button" disabled={saving||!employeeId}>{saving?"جارٍ الحفظ...":"حفظ السلفة"}</button></div>
 </form>}
 {has("production.adjustments.create")&&<form className="card form-card" onSubmit={settleProduction}>
  <div className="card-header"><div><h2 className="card-title">صرف مستحقات الإنتاج وتسوية السلف</h2></div></div>
  <div className="form-grid">
   <label>العامل<SearchableSelect value={settleEmployeeId} onChange={setSettleEmployeeId} options={employees.map(x=>({value:x.id,label:x.full_name,meta:x.code}))} placeholder="اختر العامل"/></label>
   {permissions?.includes("advances.dues_repay.decide")&&settleEmployeeId&&<AdvanceDirectDeduct employeeId={settleEmployeeId} onDone={()=>void load()}/>}
   <label>إجمالي مستحقات الإنتاج المراد تسويتها (ج.م)<input type="text" inputMode="decimal" value={settleGrossAmount} onChange={e=>setSettleGrossAmount(e.target.value)} required placeholder="مثال: ٢٠٠٠"/></label>
   <label style={{gridColumn:"1/-1"}}>ملاحظات (اختياري)<input value={settleNotes} onChange={e=>setSettleNotes(e.target.value)} placeholder="مثال: صرف إنتاج آخر ١٥ يومًا"/></label>
  </div>
  <div className="form-actions"><button className="primary-button" disabled={settling||!settleEmployeeId||!settleGrossAmount}>{settling?"جارٍ تسجيل التسوية...":"تأكيد الصرف والتسوية"}</button></div>
  {settlementResult&&<div className="alert success" style={{marginTop:12}}>
   <strong>تمت تسوية مستحقات {settlementResult.employee.full_name}</strong>
   <div>إجمالي المستحق: {formatMoney(settlementResult.grossAmount)} ج.م</div>
   <div>المخصوم للسلف: {formatMoney(settlementResult.advanceRepaymentAmount)} ج.م</div>
   <div>صافي المدفوع: {formatMoney(settlementResult.cashPaid)} ج.م</div>
   {settlementResult.repayments.map((x,i)=><div key={i}>{x.advanceCode}: سداد {formatMoney(x.amount)} ج.م — المتبقي {formatMoney(x.remaining)} ج.م</div>)}
  </div>}
 </form>}
 <section className="card"><div className="card-header"><div><h2 className="card-title">سجل السلف</h2><div className="form-hint">كل سلفة لها مبلغ أصلي، مدفوع، متبقي، وطريقة سداد.</div></div><span className="count-badge">{items.length}</span></div>
  <div className="table-wrap"><table><thead><tr><th>الكود</th><th>الموظف</th><th>المبلغ</th><th>المتبقي</th><th>طريقة السداد</th><th>الحالة</th><th>إجراء</th></tr></thead><tbody>
  {items.map(x=><tr key={x.id}><td className="mono">{x.code}</td><td className="strong">{x.employee_name}</td><td className="money">{formatMoney(x.amount)}</td><td className="money">{formatMoney(x.remaining_amount||0)}</td><td>{repaymentLabels[x.repayment_method]||x.repayment_method}{x.repayment_method==="FIXED_INSTALLMENT"&&x.installment_amount? <div className="form-hint">{formatMoney(x.installment_amount)} ج.م شهريًا</div>:null}{x.repayment_method==="SALARY_PERCENTAGE"&&x.salary_percentage? <div className="form-hint">{formatQuantity(x.salary_percentage,2)}% من الراتب الأساسي</div>:null}{x.repayment_method==="PRODUCTION_PERCENTAGE"? <div className="form-hint">{x.production_installment_amount?formatMoney(x.production_installment_amount)+" ج.م":formatQuantity(x.production_percentage??0,2)+"%"} كل {x.production_period_days??15} يومًا{x.production_minimum_earning? " عند بلوغ "+formatMoney(x.production_minimum_earning)+" ج.م إنتاج":""}</div>:null}{["FIXED_INSTALLMENT","SALARY_PERCENTAGE","PRODUCTION_PERCENTAGE"].includes(x.repayment_method)?<div className="form-hint">السداد يُسجل آليًا</div>:null}</td><td><span className={"status "+x.status.toLowerCase()}>{labels[x.status]||x.status}{x.repayment_status==="SETTLED"?" · مسددة":""}</span></td><td>
   {x.status==="PENDING"&&<div className="row-actions">{has("advances.approve")&&<button className="approve-button" onClick={()=>action(x.id,"approve")}>اعتماد</button>}{has("advances.reject")&&<button className="reject-button" onClick={()=>action(x.id,"reject")}>رفض</button>}</div>}
   {x.status==="APPROVED"&&has("advances.pay")&&<button className="approve-button" onClick={()=>action(x.id,"pay")}>صرف السلفة</button>}
   {x.status==="PAID"&&x.repayment_status==="OPEN"&&has("advances.repay")&&<button className="secondary-btn" onClick={()=>repay(x.id,Number(x.remaining_amount))}>تسجيل سداد</button>}
   {has("advances.view")&&x.status==="PAID"&&<button className="secondary-btn" onClick={()=>void openRepaymentHistory(x)}>سجل السداد</button>}
  </td></tr>)}
  {!items.length&&<tr><td colSpan={10}>لا توجد سلف.</td></tr>}</tbody></table></div>
  {repaymentHistoryTarget&&<div className="modal-backdrop" onClick={()=>setRepaymentHistoryTarget(null)}><div className="modal-card" onClick={e=>e.stopPropagation()}><div className="card-header"><div><h2 className="card-title">سجل سداد السلفة</h2><div className="form-hint">{repaymentHistoryTarget.code} · {repaymentHistoryTarget.employee_name}</div></div><button className="secondary-btn" onClick={()=>setRepaymentHistoryTarget(null)}>إغلاق</button></div>{repaymentHistoryLoading?<div className="empty">جارٍ تحميل السجل...</div>:!repaymentHistory.length?<div className="empty">لا توجد عمليات سداد.</div>:<div className="table-wrap"><table><thead><tr><th>المبلغ</th><th>معرّف السداد (للعكس)</th><th>نوع السداد</th><th>المسجل</th><th>ملاحظات</th></tr></thead><tbody>{repaymentHistory.map(x=><tr key={x.id}><td>{String(x.payment_date).slice(0,10)}</td><td>{formatMoney(Number(x.amount))} ج.م</td><td><code>{x.id}</code></td><td>{x.source_payroll_payment_id?"خصم من الراتب":x.source_payroll_item_id?"تسوية راتب":"سداد يدوي"}</td><td>{x.created_by_username}</td><td>{x.notes||"—"}</td></tr>)}</tbody></table></div>}</div></div>}

 </section>
 </section></main></div>
}
