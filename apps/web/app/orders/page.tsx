"use client";

import {FormEvent,useEffect,useRef,useState} from "react";
import {api} from "../../lib/api";
import {Sidebar,usePermissions} from "../../components/sidebar";
import {SearchableSelect} from "../../components/searchable-select";
import {formatQuantity} from "../../lib/format";
import {canChangeStatus,statusOptionsFor} from "../../lib/order-status.mjs";

// API returns DATE columns as ISO timestamps; show the calendar day only.
const dayOnly=(v:string|null|undefined)=>v?String(v).slice(0,10):"—";
type Order={id:string;code:string;contract_value?:string|number;order_name:string;customer_name:string|null;order_date:string;delivery_start_date:string|null;due_date:string|null;last_delivery_date:string|null;status:string;line_count:number;ordered_quantity:string;completed_quantity:string};
type ProductionType={id:string;code:string;name:string;calculation_method:string};
type StageRow={stageName:string;outputProductName:string;plannedQuantity:string;notes:string;stageRate:string;stageRateMethod:string;productionTypeId:string;isFinalProduct:boolean};
const normalizeNumber=(v:string)=>v.replace(/[٠-٩]/g,d=>String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/[٬،]/g,"").replace(/٫/g,".");
const labels:Record<string,string>={DRAFT:"مسودة",PLANNED:"مخططة",IN_PROGRESS:"قيد التنفيذ",COMPLETED:"مكتملة",CANCELLED:"ملغاة"};
const statusOptions=[{value:"DRAFT",label:"مسودة"},{value:"PLANNED",label:"مخططة"},{value:"IN_PROGRESS",label:"قيد التنفيذ"},{value:"COMPLETED",label:"مكتملة"},{value:"CANCELLED",label:"ملغاة"}];

export default function OrdersPage(){
 const {has,session}=usePermissions();
 const isShiftLeader=session?.roleCodes?.some(code=>code.toLowerCase()==="shift_leader")??false;
 const canViewOrderFinancials=has("finance.profitability.view")||has("worker_payments.pay");
 const canOpenOrderDetails=has("orders.dashboard")&&!isShiftLeader;
 const [orders,setOrders]=useState<Order[]>([]);
 const [productionTypes,setProductionTypes]=useState<ProductionType[]>([]);
 const [orderName,setOrderName]=useState(""),[customer,setCustomer]=useState(""),[contractValue,setContractValue]=useState("0"),[date,setDate]=useState(new Date().toISOString().slice(0,10)),[deliveryStart,setDeliveryStart]=useState(""),[lastDelivery,setLastDelivery]=useState(""),[notes,setNotes]=useState("");
 const [stageRows,setStageRows]=useState<StageRow[]>([]);
 const [error,setError]=useState(""),[saving,setSaving]=useState(false);
 const errorRef=useRef<HTMLDivElement>(null);
 // The status picker sits far down a long table, so a rejected change used to leave its message
 // off-screen above the viewport and the row looking unchanged. Bring the reason into view.
 useEffect(()=>{if(error)errorRef.current?.scrollIntoView({block:"center",behavior:"smooth"})},[error]);
 const [deleteTarget,setDeleteTarget]=useState<Order|null>(null),[deletePassword,setDeletePassword]=useState(""),[deleting,setDeleting]=useState(false);
 // Completing by hand is a one-way change for the office, so it asks first and says what stays untouched.
 const [completeTarget,setCompleteTarget]=useState<Order|null>(null),[completing,setCompleting]=useState(false);

 async function load(){try{const [o,t]=await Promise.all([api<{data:Order[]}>("/api/orders"),api<{data:ProductionType[]}>("/api/production-types")]);setOrders(o.data);setProductionTypes(t.data)}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل الطلبات أو أنواع الإنتاج")}}
 useEffect(()=>{void load()},[]);

 function addStage(){setStageRows(v=>[...v,{stageName:"",outputProductName:"",plannedQuantity:"",notes:"",stageRate:"",stageRateMethod:"PER_PIECE",productionTypeId:"",isFinalProduct:false}])}
 function updateStage(i:number,key:keyof StageRow,value:string|boolean){setStageRows(v=>v.map((r,n)=>n===i?({...r,[key]:value} as StageRow):r))}
 function removeStage(i:number){setStageRows(v=>v.filter((_,n)=>n!==i))}

 async function changeOrderStatus(order:Order,status:string){
  if(!status||status===order.status)return;
  setError("");
  try{await api("/api/orders/"+order.id,{method:"PATCH",body:JSON.stringify({status})});await load()}
  catch(e){setError(e instanceof Error?e.message:"تعذر تغيير حالة الطلبية");await load()}
 }

 async function confirmCompleteOrder(){
  const target=completeTarget; if(!target||completing) return;
  setCompleting(true);setError("");
  try{await api("/api/orders/"+target.id+"/complete",{method:"POST",body:JSON.stringify({})});setCompleteTarget(null);await load()}
  catch(e){setError(e instanceof Error?e.message:"تعذر إكمال الطلبية")}
  finally{setCompleting(false)}
 }

 async function confirmDeleteOrder(){
  if(!deleteTarget||!deletePassword)return;
  setDeleting(true);setError("");
  try{await api("/api/orders/"+deleteTarget.id,{method:"DELETE",body:JSON.stringify({password:deletePassword})});setDeleteTarget(null);setDeletePassword("");await load()}
  catch(e){setError(e instanceof Error?e.message:"تعذر حذف الطلبية")}
  finally{setDeleting(false)}
 }

 async function submit(e:FormEvent){
  e.preventDefault();setSaving(true);setError("");
  try{
   await api("/api/orders",{method:"POST",body:JSON.stringify({
    orderName,customerName:customer||undefined,...(canViewOrderFinancials?{contractValue:Number(normalizeNumber(contractValue||"0"))}:{}),orderDate:date,deliveryStartDate:deliveryStart||undefined,lastDeliveryDate:lastDelivery||undefined,notes:notes||undefined,
    lines:[],
    stages:stageRows.filter(x=>x.stageName.trim()).map((x,i)=>({stageName:x.stageName.trim(),outputProductName:x.outputProductName.trim()||undefined,sequenceNo:i+1,plannedQuantity:x.plannedQuantity?Number(normalizeNumber(x.plannedQuantity)):undefined,notes:x.notes||undefined,...(canViewOrderFinancials&&x.stageRate.trim()?{stageRate:Number(normalizeNumber(x.stageRate)),stageRateMethod:x.stageRateMethod}:{}),productionTypeId:x.productionTypeId||undefined,isFinalProduct:x.isFinalProduct}))
   })});
   setOrderName("");setCustomer("");setContractValue("0");setDeliveryStart("");setLastDelivery("");setNotes("");setStageRows([]);await load();
  }catch(e){setError(e instanceof Error?e.message:"تعذر إنشاء الطلبية")}finally{setSaving(false)}
 }

 return <div className="app-shell"><Sidebar active="/orders"/><main className="main">
  <header className="topbar"><div><h1 className="page-title">الطلبات</h1><p className="page-subtitle">حدد المنتج النهائي وكمية التسليم، ثم اربط كل مرحلة بالمنتج الناتج عنها.</p></div></header>
  <section className="content">{error&&<div className="alert error" ref={errorRef}>{error}</div>}
   {has("orders.create")&&<form className="card form-card" onSubmit={submit}>
    <div className="card-header"><div><h2 className="card-title">تسجيل طلبية جديدة</h2><div className="form-hint">لو كتبت منتجًا أو مرحلة غير موجودة، تذكار ينشئها تلقائيًا في البيانات الأساسية.</div></div></div>
    <div className="form-grid">
     <label>اسم الطلبية<input value={orderName} onChange={e=>setOrderName(e.target.value)} placeholder="مثال: طلبية الجوهري أكتوبر" required/></label>
     <label>اسم العميل / الجهة<input value={customer} onChange={e=>setCustomer(e.target.value)} placeholder="اختياري"/></label>
     {canViewOrderFinancials&&<label>قيمة البيع المتفق عليها / الإيراد المستحق<input inputMode="decimal" value={contractValue} onChange={e=>setContractValue(e.target.value)} placeholder="0.00" required/></label>}
     <label>تاريخ الطلب<input type="date" value={date} onChange={e=>setDate(e.target.value)} required/></label>
     <label>بداية التسليم<input type="date" value={deliveryStart} onChange={e=>setDeliveryStart(e.target.value)}/></label>
     <label>آخر دفعة تسليم<input type="date" value={lastDelivery} onChange={e=>setLastDelivery(e.target.value)}/></label>
     <div className="form-hint" style={{gridColumn:"1/-1"}}>حدد المنتج النهائي وكمية التسليم من داخل كل مرحلة. تقدر تحدد أكتر من مرحلة نهائية في نفس الطلبية، وكل منتج هيتحسب بكمية مستقلة.</div>
     <label style={{gridColumn:"1/-1"}}>ملاحظات<textarea value={notes} onChange={e=>setNotes(e.target.value)} placeholder="ملاحظات التشغيل أو التسليم"/></label>
    </div>
    <div className="card-body order-stages-editor">
     <div className="section-title"><div><strong>مراحل الطلب</strong><div className="form-hint">كل مرحلة لها منتج ناتج وكمية مخططة. بيانات الأسعار وطريقة التسعير تظهر للمخولين ماليًا فقط.</div></div><button type="button" className="secondary-btn" onClick={addStage}>+ إضافة مرحلة</button></div>
     {!stageRows.length?<div className="empty small-empty">أضف مراحل الطلب واحدة واحدة.</div>:
      <div className="stage-editor-list">{stageRows.map((row,i)=><div className="stage-editor-row" key={i}><div className="stage-number">{i+1}</div>
       <div><span className="field-caption">اسم المرحلة</span><input value={row.stageName} onChange={e=>updateStage(i,"stageName",e.target.value)} placeholder="مثال: طباعة المقلمة"/></div>
       <div><span className="field-caption">المنتج الناتج</span><input value={row.outputProductName} onChange={e=>updateStage(i,"outputProductName",e.target.value)} placeholder="مثال: مقلمة مطبوعة"/></div>
       <div><span className="field-caption">الكمية المخططة</span><input inputMode="decimal" value={row.plannedQuantity} onChange={e=>updateStage(i,"plannedQuantity",e.target.value)} required /></div>
       <label className="stage-final-checkbox"><input type="checkbox" checked={row.isFinalProduct} onChange={e=>updateStage(i,"isFinalProduct",e.target.checked)}/> منتج نهائي للتسليم</label>
       <div><span className="field-caption">نوع الإنتاج (تحليلي)</span><SearchableSelect value={row.productionTypeId} onChange={v=>updateStage(i,"productionTypeId",v)} placeholder="بدون تصنيف" options={[{value:"",label:"بدون تصنيف"},...productionTypes.map(t=>({value:t.id,label:t.name}))]}/></div>
       {canViewOrderFinancials&&<><div><span className="field-caption">طريقة الحساب</span><SearchableSelect value={row.stageRateMethod} onChange={v=>updateStage(i,"stageRateMethod",v)} options={[{value:"PER_PIECE",label:"بالقطعة (الكمية × السعر)"},{value:"PER_1000",label:"لكل ألف (الكمية ÷ ١٠٠٠ × السعر)"},{value:"PER_HOUR",label:"بالساعة"},{value:"PER_DAY",label:"باليومية"},{value:"PERCENTAGE",label:"نسبة"}]}/></div>
       <div><span className="field-caption">سعر المرحلة</span><input inputMode="decimal" value={row.stageRate} onChange={e=>updateStage(i,"stageRate",e.target.value)} placeholder="مثال: 300" required /></div></>}
       <button type="button" className="danger-button" onClick={()=>removeStage(i)}>حذف</button>
      </div>)}</div>}
    </div>
    <div className="form-actions"><button className="primary-button" disabled={saving||!stageRows.length||!stageRows.every(x=>x.stageName.trim()&&x.outputProductName.trim()&&Number(normalizeNumber(x.plannedQuantity))>0&&(!canViewOrderFinancials||x.stageRate.trim()))||!stageRows.some(x=>x.isFinalProduct)}>{saving?"جارٍ الحفظ...":"حفظ الطلبية"}</button></div>
   </form>}

   <section className="card"><div className="card-header"><div><h2 className="card-title">لوحة الطلبات</h2><div className="form-hint">كل طلبية لها ملف مستقل للتشغيل والتكلفة والمسحوبات والتسليم.</div></div><span className="count-badge">{orders.length}</span></div>
    <div className="table-wrap"><table className="stack-mobile"><thead><tr><th>اسم الطلبية</th><th>رقم الطلب</th><th>تاريخ الطلب</th><th>بداية التسليم</th><th>آخر دفعة</th>{canViewOrderFinancials&&<th>قيمة البيع / الإيراد المستحق</th>}<th>الكمية</th><th>المنجز</th><th>الحالة</th><th>إجراءات</th></tr></thead>
    <tbody>{orders.map(x=><tr key={x.id} onClick={canOpenOrderDetails?()=>window.location.href="/orders/"+x.id:undefined} style={{cursor:canOpenOrderDetails?"pointer":"default"}}><td className="strong" data-label="اسم الطلبية">{x.order_name}</td><td className="mono" data-label="رقم الطلب">{x.code}</td><td data-label="تاريخ الطلب">{dayOnly(x.order_date)}</td><td data-label="بداية التسليم">{dayOnly(x.delivery_start_date)}</td><td data-label="آخر دفعة">{dayOnly(x.last_delivery_date??x.due_date)}</td>{canViewOrderFinancials&&<td data-label="قيمة البيع">{Number(x.contract_value||0).toLocaleString("ar-EG",{style:"currency",currency:"EGP",maximumFractionDigits:2})}</td>}<td data-label="الكمية">{formatQuantity(x.ordered_quantity,0)}</td><td data-label="المنجز">{formatQuantity(x.completed_quantity,0)}</td><td data-label="الحالة" onClick={e=>e.stopPropagation()}>{has("orders.edit")&&x.status!=="CANCELLED"&&canChangeStatus(x.status)?<SearchableSelect ariaLabel={"حالة "+x.order_name} value={x.status} onChange={v=>void changeOrderStatus(x,v)} options={statusOptionsFor(x.status)}/>:<span className="status">{labels[x.status]??x.status}</span>}</td><td data-label="إجراءات" onClick={e=>e.stopPropagation()}>{has("orders.edit")&&x.status!=="COMPLETED"&&x.status!=="CANCELLED"&&<button type="button" className="secondary-btn" onClick={e=>{e.stopPropagation();setCompleteTarget(x)}}>إكمال</button>}{has("orders.delete")&&x.status!=="COMPLETED"&&x.status!=="CANCELLED"&&<button type="button" className="danger-button" onClick={e=>{e.stopPropagation();setDeleteTarget(x);setDeletePassword("")}}>حذف</button>}</td></tr>)}{!orders.length&&<tr><td colSpan={canViewOrderFinancials?10:9}>لا توجد طلبات حتى الآن.</td></tr>}</tbody></table></div>
   </section>
  </section>
  {deleteTarget&&<div className="modal-backdrop" onClick={()=>{if(!deleting)setDeleteTarget(null)}}><section className="modal-card" role="dialog" aria-modal="true" aria-labelledby="delete-order-title" onClick={e=>e.stopPropagation()}><div className="card-header"><div><h2 id="delete-order-title" className="card-title">تأكيد حذف الطلبية</h2><div className="form-hint">سيتم إلغاء الطلبية وإخفاؤها من التشغيل، مع الاحتفاظ بسجل المراجعة. أدخل كلمة مرور حسابك للتأكيد.</div></div><button type="button" className="secondary-btn" onClick={()=>setDeleteTarget(null)} disabled={deleting}>إغلاق</button></div><p className="strong">{deleteTarget.order_name} · {deleteTarget.code}</p><label>كلمة المرور<input type="password" autoComplete="current-password" value={deletePassword} onChange={e=>setDeletePassword(e.target.value)} required/></label><div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>setDeleteTarget(null)} disabled={deleting}>إلغاء</button><button type="button" className="danger-button" disabled={deleting||!deletePassword} onClick={()=>void confirmDeleteOrder()}>{deleting?"جارٍ الحذف...":"تأكيد الحذف"}</button></div></section></div>}
  {completeTarget&&<div className="modal-backdrop" onClick={()=>{if(!completing)setCompleteTarget(null)}}><section className="modal-card" role="dialog" aria-modal="true" aria-labelledby="complete-order-title" onClick={e=>e.stopPropagation()}><div className="card-header"><div><h2 id="complete-order-title" className="card-title">تحويل الطلبية إلى مكتملة</h2><div className="form-hint">الطلبية هتتحول إلى «مكتملة» فورًا وتختفي من شاشات تسجيل الإنتاج، والمراحل والكميات المسجلة هتفضل زي ما هي. تقدر ترجّع حالتها من قائمة الحالة لو حصل خطأ.</div></div><button type="button" className="secondary-btn" onClick={()=>setCompleteTarget(null)} disabled={completing}>إغلاق</button></div><p className="strong">{completeTarget.order_name} · {completeTarget.code}</p><div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>setCompleteTarget(null)} disabled={completing}>إلغاء</button><button type="button" className="primary-button" disabled={completing} onClick={()=>void confirmCompleteOrder()}>{completing?"جارٍ الإكمال...":"تأكيد الإكمال"}</button></div></section></div>}
 </main></div>;
}
