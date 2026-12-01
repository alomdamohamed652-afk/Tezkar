"use client";

import React,{useCallback,useEffect,useState} from "react";
import {api} from "../../lib/api";
import { confirmAction } from "../../components/confirm-dialog";

type Acc={id:string;method:string;beneficiaryName:string;accountRef:string;isDefault:boolean};
const METHODS:Record<string,string>={VODAFONE_CASH:"فودافون كاش",INSTAPAY:"إنستاباي",BANK:"حساب بنكي"};

export function PayoutAccountsCard(){
 const [list,setList]=useState<Acc[]>([]);const [max,setMax]=useState(3);
 const [editing,setEditing]=useState<string|"new"|null>(null);
 const [method,setMethod]=useState("INSTAPAY"),[name,setName]=useState(""),[ref,setRef]=useState("");
 const [err,setErr]=useState(""),[busy,setBusy]=useState(false);
 const load=useCallback(async()=>{try{const r=await api<{data:Acc[];max:number}>("/api/account/payout-accounts");setList(r.data);setMax(r.max)}catch{setList([])}},[]);
 useEffect(()=>{void load()},[load]);
 function startNew(){setEditing("new");setMethod("INSTAPAY");setName("");setRef("");setErr("")}
 function startEdit(a:Acc){setEditing(a.id);setMethod(a.method);setName(a.beneficiaryName);setRef(a.accountRef);setErr("")}
 async function save(){
  setBusy(true);setErr("");
  try{
   const body=JSON.stringify({method,beneficiaryName:name.trim(),accountRef:ref.trim()});
   if(editing==="new")await api("/api/account/payout-accounts",{method:"POST",body});
   else await api("/api/account/payout-accounts/"+editing,{method:"PATCH",body});
   setEditing(null);await load();
  }catch(e){setErr(e instanceof Error?e.message:"تعذر الحفظ")}finally{setBusy(false)}
 }
 async function remove(a:Acc){
  if(!await confirmAction("حذف الحساب "+a.beneficiaryName+"؟ طلبات القبض السابقة لن تتأثر."))return;
  try{await api("/api/account/payout-accounts/"+a.id,{method:"DELETE"});await load()}catch(e){setErr(e instanceof Error?e.message:"تعذر الحذف")}
 }
 async function makeDefault(a:Acc){try{await api("/api/account/payout-accounts/"+a.id+"/default",{method:"POST"});await load()}catch(e){setErr(e instanceof Error?e.message:"تعذر التغيير")}}
 return <section className="card"><div className="card-header"><h2 className="card-title">حسابات القبض</h2><span className="badge">{list.length} / {max}</span></div>
  <p className="muted" style={{padding:"0 18px"}}>احفظ حتى {max} حسابات (فودافون كاش، إنستاباي، بنك) لاستخدامها في طلبات القبض. حذف حساب أو تعديله لا يغيّر طلبات القبض السابقة.</p>
  {err&&<div className="alert error" style={{margin:"0 18px 10px"}}>{err}</div>}
  {list.length===0&&editing===null&&<p className="muted" style={{padding:"0 18px 10px"}}>لا توجد حسابات محفوظة.</p>}
  {list.length>0&&<div className="table-wrap"><table><thead><tr><th>الطريقة</th><th>اسم المستفيد</th><th>رقم الحساب</th><th></th></tr></thead><tbody>
   {list.map(a=><tr key={a.id}><td>{METHODS[a.method]??a.method}{a.isDefault&&<span className="badge" style={{marginInlineStart:6}}>افتراضي</span>}</td><td>{a.beneficiaryName}</td><td style={{fontFamily:"monospace",direction:"ltr",textAlign:"right"}}>{a.accountRef}</td>
    <td style={{display:"flex",gap:6,flexWrap:"wrap"}}>{!a.isDefault&&<button type="button" className="secondary-btn" onClick={()=>void makeDefault(a)}>اجعله افتراضيًا</button>}<button type="button" className="secondary-btn" onClick={()=>startEdit(a)}>تعديل</button><button type="button" className="danger-button" onClick={()=>void remove(a)}>حذف</button></td></tr>)}
  </tbody></table></div>}
  {editing!==null&&<div className="form-grid">
   <label>الطريقة<select value={method} onChange={e=>setMethod(e.target.value)}>{Object.entries(METHODS).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
   <label>اسم المستفيد<input value={name} onChange={e=>setName(e.target.value)} maxLength={120}/></label>
   <label>رقم الحساب / المحفظة<input value={ref} onChange={e=>setRef(e.target.value)} maxLength={120} style={{direction:"ltr",textAlign:"right"}}/></label>
   <div className="form-actions" style={{display:"flex",gap:8,alignItems:"end"}}><button type="button" className="primary-button" disabled={busy||name.trim().length<2||ref.trim().length<3} onClick={()=>void save()}>{busy?"جارٍ الحفظ…":"حفظ"}</button><button type="button" className="secondary-btn" onClick={()=>setEditing(null)}>إلغاء</button></div>
  </div>}
  {editing===null&&<div className="form-actions" style={{padding:"0 18px 18px"}}><button type="button" className="primary-button" disabled={list.length>=max} onClick={startNew}>إضافة حساب</button>{list.length>=max&&<span className="form-hint" style={{marginInlineStart:10}}>وصلت للحد الأقصى، احذف حسابًا لإضافة جديد.</span>}</div>}
 </section>;
}

export function PersonalDataCard(){
 const [date,setDate]=useState(""),[place,setPlace]=useState("");
 const [incomplete,setIncomplete]=useState(false),[msg,setMsg]=useState(""),[err,setErr]=useState(""),[busy,setBusy]=useState(false);
 useEffect(()=>{api<{data:{birthDate:string|null;birthPlace:string|null;incomplete:boolean}}>("/api/account/personal").then(r=>{setDate(r.data.birthDate??"");setPlace(r.data.birthPlace??"");setIncomplete(r.data.incomplete)}).catch(()=>undefined)},[]);
 async function save(){
  setBusy(true);setErr("");setMsg("");
  try{await api("/api/account/personal",{method:"PATCH",body:JSON.stringify({birthDate:date||null,birthPlace:place.trim()||null})});setIncomplete(!date||!place.trim());setMsg("تم حفظ بياناتك")}
  catch(e){setErr(e instanceof Error?e.message:"تعذر الحفظ")}finally{setBusy(false)}
 }
 return <section className="card"><div className="card-header"><h2 className="card-title">بياناتي الشخصية</h2></div>
  {incomplete&&<div className="alert info" style={{margin:"0 18px 10px"}}>أكمل بياناتك: تاريخ ومكان الميلاد (اختياري لكن مطلوب إكماله).</div>}
  {err&&<div className="alert error" style={{margin:"0 18px 10px"}}>{err}</div>}{msg&&<div className="success-box" style={{margin:"0 18px 10px"}}>{msg}</div>}
  <div className="form-grid"><label>تاريخ الميلاد<input type="date" value={date} onChange={e=>setDate(e.target.value)}/></label><label>مكان الميلاد<input value={place} onChange={e=>setPlace(e.target.value)} maxLength={120}/></label>
   <div className="form-actions"><button type="button" className="primary-button" disabled={busy} onClick={()=>void save()}>{busy?"جارٍ الحفظ…":"حفظ"}</button></div></div>
 </section>;
}
