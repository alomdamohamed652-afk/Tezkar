"use client";

import React,{useEffect,useState} from "react";
import {api} from "../../lib/api";
import {Sidebar,usePermissions} from "../../components/sidebar";

type State={enabled:boolean;message:string|null;enabledAt:string|null};

export default function SystemMaintenancePage(){
 const {has}=usePermissions();
 const allowed=has("system.maintenance.manage");
 const [state,setState]=useState<State|null>(null);
 const [message,setMessage]=useState("");
 const [error,setError]=useState("");
 const [busy,setBusy]=useState(false);
 const [confirming,setConfirming]=useState(false);
 useEffect(()=>{api<State>("/api/maintenance/status").then(s=>{setState(s);setMessage(s.message??"")}).catch(e=>setError(e instanceof Error?e.message:"تعذر التحميل"))},[]);
 const set=async(enabled:boolean)=>{
  setBusy(true);setError("");
  try{setState(await api<State>("/api/maintenance",{method:"PUT",body:JSON.stringify({enabled,message:message.trim()||undefined})}));setConfirming(false)}
  catch(e){setError(e instanceof Error?e.message:"تعذر التنفيذ")}
  finally{setBusy(false)}
 };
 if(!allowed)return <div className="app-shell"><Sidebar active="/system-maintenance"/><main className="main"><section className="content"><div className="alert error">وضع الصيانة لمدير النظام فقط.</div></section></main></div>;
 return <div className="app-shell"><Sidebar active="/system-maintenance"/><main className="main">
  <header className="topbar"><div><h1 className="page-title">وضع الصيانة</h1><p className="page-subtitle">لما يشتغل، محدش يقدر يستخدم النظام غير مدير النظام. مطفي افتراضيًا وتتحكم فيه يدويًا.</p></div></header>
  <section className="content">
   {error&&<div className="alert error">{error}</div>}
   <section className="card"><div className="form-grid" style={{gridTemplateColumns:"minmax(0,1fr)",maxWidth:560,padding:20}}>
    <div>الحالة الحالية: <strong style={{color:state?.enabled?"#b42318":"#067647"}}>{state===null?"…":state.enabled?"الصيانة شغالة":"النظام شغال عادي"}</strong></div>
    <label>رسالة تظهر للمستخدمين (اختياري)<input value={message} maxLength={300} onChange={e=>setMessage(e.target.value)} placeholder="مثال: تحديث سريع، نرجع خلال 10 دقائق"/></label>
    {state&&!state.enabled&&!confirming&&<button type="button" className="primary-button" onClick={()=>setConfirming(true)}>تشغيل وضع الصيانة</button>}
    {state&&!state.enabled&&confirming&&<div className="alert error">هيتقفل النظام على كل المستخدمين ما عدا مدير النظام. متأكد؟
     <div style={{display:"flex",gap:8,marginTop:10}}><button type="button" className="primary-button" disabled={busy} onClick={()=>void set(true)}>أيوه، قفل النظام</button><button type="button" className="secondary-btn" onClick={()=>setConfirming(false)}>إلغاء</button></div></div>}
    {state?.enabled&&<button type="button" className="primary-button" disabled={busy} onClick={()=>void set(false)}>إيقاف وضع الصيانة</button>}
   </div></section>
  </section>
 </main></div>;
}
