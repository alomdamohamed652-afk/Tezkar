"use client";

import {useCallback,useEffect,useState} from "react";
import {Sidebar,usePermissions} from "../../../components/sidebar";
import {SearchableSelect} from "../../../components/searchable-select";
import {stagesForBonusOrder} from "../../../lib/bonus-stage-options.mjs";
import {api} from "../../../lib/api";
import { confirmAction } from "../../../components/confirm-dialog";

type Rule={id:string;name:string;stage_id:string;stage_name:string;product_id:string|null;scope:string;min_quantity:string;bonus_amount:string;description:string;is_active:boolean};
type Stage={id:string;name:string};
type OrderStage={order_id:string;order_code:string;order_name:string;stage_id:string;stage_name:string;sequence_no:number;output_product_name:string|null};
const blank={name:"",stageId:"",minQuantity:"",bonusAmount:"",description:""};

export default function BonusRulesPage(){
 const {has}=usePermissions();
 const canManage=has("production.bonus_rules.manage");
 const [rules,setRules]=useState<Rule[]>([]);
 const [stages,setStages]=useState<Stage[]>([]);
 const [orderStages,setOrderStages]=useState<OrderStage[]>([]);
 const [orderId,setOrderId]=useState("");
 const [orderLoadError,setOrderLoadError]=useState("");
 const [form,setForm]=useState(blank);
 const [error,setError]=useState("");
 const [saving,setSaving]=useState(false);
 const [editing,setEditing]=useState<Rule|null>(null);
 const [editForm,setEditForm]=useState({name:"",minQuantity:"",bonusAmount:"",description:""});
 const [editError,setEditError]=useState("");
 const [editSaving,setEditSaving]=useState(false);
 const load=useCallback(async()=>{
  try{
   const [r,s]=await Promise.all([api<{data:Rule[]}>("/api/production/bonus-rules"),api<{data:Stage[]}>("/api/stages")]);
   setRules(r.data);setStages(s.data);
  }catch(e){setError(e instanceof Error?e.message:"تعذر التحميل")}
 },[]);
 useEffect(()=>{void load()},[load]);
 const canViewOrders=has("orders.view");
 useEffect(()=>{
  if(!canViewOrders)return;
  api<{data:OrderStage[]}>("/api/order-stages").then(r=>{setOrderStages(r.data);setOrderLoadError("")}).catch(()=>setOrderLoadError("تعذر تحميل مراحل الطلبيات. تقدر تختار من كل المراحل."));
 },[canViewOrders]);
 const orders=Array.from(new Map(orderStages.map(s=>[s.order_id,{value:s.order_id,label:s.order_name||s.order_code,meta:s.order_code}])).values());
 const stageOptions=stagesForBonusOrder(stages,orderStages,orderId);

 async function create(){
  setError("");setSaving(true);
  try{
   await api("/api/production/bonus-rules",{method:"POST",body:JSON.stringify({name:form.name,stageId:form.stageId,minQuantity:Number(form.minQuantity),bonusAmount:Number(form.bonusAmount),description:form.description})});
   setForm(blank);await load();
  }catch(e){setError(e instanceof Error?e.message:"تعذر الحفظ")}
  finally{setSaving(false)}
 }
 async function toggle(r:Rule){
  try{await api(`/api/production/bonus-rules/${r.id}`,{method:"PATCH",body:JSON.stringify({isActive:!r.is_active})});await load()}
  catch(e){setError(e instanceof Error?e.message:"تعذر التعديل")}
 }
 function startEdit(r:Rule){setEditing(r);setEditError("");setEditForm({name:r.name,minQuantity:String(Number(r.min_quantity)),bonusAmount:String(Number(r.bonus_amount)),description:r.description})}
 const editValid=editForm.name.trim().length>=2&&Number(editForm.minQuantity)>0&&Number(editForm.bonusAmount)>0&&editForm.description.trim().length>=2;
 async function saveEdit(){
  if(!editing||!editValid||editSaving)return;
  setEditSaving(true);setEditError("");
  try{
   await api(`/api/production/bonus-rules/${editing.id}`,{method:"PATCH",body:JSON.stringify({name:editForm.name.trim(),minQuantity:Number(editForm.minQuantity),bonusAmount:Number(editForm.bonusAmount),description:editForm.description.trim()})});
   setEditing(null);await load();
  }catch(e){setEditError(e instanceof Error?e.message:"تعذر التعديل")}
  finally{setEditSaving(false)}
 }
 async function remove(r:Rule){
  if(!await confirmAction(`حذف قاعدة "${r.name}"؟ البونص اللي اتضاف قبل كده مش هيتأثر.`))return;
  try{await api(`/api/production/bonus-rules/${r.id}`,{method:"DELETE"});await load()}
  catch(e){setError(e instanceof Error?e.message:"تعذر الحذف")}
 }
 const valid=form.name.trim().length>=2&&form.stageId&&Number(form.minQuantity)>0&&Number(form.bonusAmount)>0&&form.description.trim().length>=2;
 return <div className="app-shell"><Sidebar active="/production/bonus-rules"/><main className="main">
  <header className="topbar"><div><h1 className="page-title">قواعد البونص التلقائي</h1><p className="page-subtitle">لو سجل إنتاج واحد وصل للكمية في المرحلة، بيتضاف البونص فوراً كتسوية عادية يقدر الأدمن يعدلها أو يحذفها.</p></div></header>
  <section className="content">
   {error&&<div className="alert error">{error}</div>}
   {canManage&&<section className="card"><div className="card-header"><h2 className="card-title">قاعدة جديدة</h2></div>
    <div className="form-grid">
     <label>اسم القاعدة<input value={form.name} onChange={e=>setForm({...form,name:e.target.value})} placeholder="مثال: بونص ١٥٠٠ قطعة"/></label>
     <div style={{gridColumn:"1/-1",padding:16,border:"1px solid #dbe4f0",borderRadius:12,background:"#f8faff"}}>
      <div style={{fontWeight:700,marginBottom:12}}>اختيار المرحلة حسب الطلبية</div>
      <div className="form-grid" style={{padding:0}}>
       <div><div className="form-hint" style={{marginBottom:6}}>١. الطلبية (لتصفية المراحل فقط)</div><SearchableSelect ariaLabel="الطلبية لتصفية المراحل" value={orderId} onChange={v=>{setOrderId(v);setForm(f=>({...f,stageId:""}))}} options={[{value:"",label:"كل المراحل، بدون تصفية بطلبية"},...orders]} disabled={!canViewOrders} placeholder="كل المراحل، بدون تصفية بطلبية" searchPlaceholder="ابحث باسم الطلبية أو كودها"/></div>
       <div><div className="form-hint" style={{marginBottom:6}}>٢. {orderId?"مرحلة من الطلبية المختارة":"المرحلة"}</div><SearchableSelect ariaLabel="مرحلة قاعدة البونص" value={form.stageId} onChange={v=>setForm(f=>({...f,stageId:v}))} options={stageOptions} placeholder="اختر المرحلة" searchPlaceholder="ابحث عن مرحلة أو منتج"/></div>
      </div>
      <p className="form-hint" style={{marginBottom:0}}>الطلبية لتنظيم الاختيار فقط. القاعدة هتطبق على نفس المرحلة في كل الطلبيات، مش الطلبية المختارة بس.</p>
      {!canViewOrders&&<p className="form-hint">عرض الطلبيات يحتاج صلاحية عرض الطلبيات. كل المراحل متاحة للاختيار.</p>}
      {orderLoadError&&<p role="alert" className="form-hint">{orderLoadError}</p>}
      {orderId&&stageOptions.length===0&&<p className="form-hint">لا توجد مراحل متاحة لهذه الطلبية.</p>}
     </div>
     <label>الكمية في السجل الواحد (على الأقل)<input dir="ltr" inputMode="decimal" value={form.minQuantity} onChange={e=>setForm({...form,minQuantity:e.target.value})} placeholder="1500"/></label>
     <label>مبلغ البونص (جنيه)<input dir="ltr" inputMode="decimal" value={form.bonusAmount} onChange={e=>setForm({...form,bonusAmount:e.target.value})} placeholder="50"/></label>
     <label style={{gridColumn:"1/-1"}}>البيان (يظهر في تسويات العامل)<input value={form.description} onChange={e=>setForm({...form,description:e.target.value})} placeholder="مثال: بونص إنتاج ١٥٠٠ قطعة"/></label>
    </div>
    <button className="primary-button" onClick={create} disabled={!valid||saving}>{saving?"جارٍ الحفظ...":"حفظ القاعدة"}</button>
   </section>}
   <section className="card"><div className="table-wrap"><table><thead><tr><th>القاعدة</th><th>المرحلة</th><th>الكمية</th><th>البونص</th><th>البيان</th><th>الحالة</th>{canManage&&<th></th>}</tr></thead><tbody>
    {rules.map(r=><tr key={r.id}><td>{r.name}</td><td>{r.stage_name}</td><td className="mono" dir="ltr">≥ {Number(r.min_quantity)}</td><td className="mono" dir="ltr">{Number(r.bonus_amount)}</td><td>{r.description}</td><td>{r.is_active?"مفعّلة":"موقوفة"}</td>
     {canManage&&<td><button className="secondary-button" onClick={()=>startEdit(r)}>تعديل</button> <button className="secondary-button" onClick={()=>toggle(r)}>{r.is_active?"إيقاف":"تفعيل"}</button> <button className="secondary-button" onClick={()=>remove(r)}>حذف</button></td>}</tr>)}
    {!rules.length&&<tr><td colSpan={7}>لا توجد قواعد بعد</td></tr>}
   </tbody></table></div></section>
  </section>
  {editing&&<div className="modal-backdrop" onClick={()=>{if(!editSaving)setEditing(null)}}><div className="modal-card" style={{maxWidth:560}} onClick={e=>e.stopPropagation()} role="dialog" aria-label="تعديل قاعدة البونص">
   <div className="card-header"><h2 className="card-title">تعديل قاعدة البونص</h2></div>
   <div className="form-grid" style={{gridTemplateColumns:"minmax(0,1fr)"}}>
    <div className="form-hint">المرحلة: {editing.stage_name}. التعديل بيسري على التسجيلات الجديدة بس، والبونص اللي اتضاف قبل كده مش بيتغير.</div>
    <label>اسم القاعدة<input value={editForm.name} onChange={e=>setEditForm({...editForm,name:e.target.value})}/></label>
    <label>الكمية في السجل الواحد (على الأقل)<input dir="ltr" inputMode="decimal" value={editForm.minQuantity} onChange={e=>setEditForm({...editForm,minQuantity:e.target.value})}/></label>
    <label>مبلغ البونص (جنيه)<input dir="ltr" inputMode="decimal" value={editForm.bonusAmount} onChange={e=>setEditForm({...editForm,bonusAmount:e.target.value})}/></label>
    <label>البيان<input value={editForm.description} onChange={e=>setEditForm({...editForm,description:e.target.value})}/></label>
    {editError&&<div className="alert error">{editError}</div>}
   </div>
   <div className="form-actions"><button type="button" className="primary-button" disabled={!editValid||editSaving} onClick={()=>void saveEdit()}>{editSaving?"جارٍ الحفظ...":"حفظ التعديل"}</button><button type="button" className="secondary-btn" disabled={editSaving} onClick={()=>setEditing(null)}>إلغاء</button></div>
  </div></div>}
  </main></div>;
}
