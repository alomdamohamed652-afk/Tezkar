"use client";

import React,{useCallback,useEffect,useState} from "react";
import {api} from "../../lib/api";
import {Sidebar,usePermissions} from "../../components/sidebar";
import {describeAudit,MODULE_LABELS} from "../../lib/audit-labels";

type Row={id:number;occurred_at:string;action:string;module:string;entity_type:string;details:Record<string,unknown>|null;username:string|null;employee_name:string|null;subject_employee_name:string|null};
type Resp={data:Row[];pagination:{total:number;limit:number;offset:number};filters:{users:Array<{id:string;username:string}>;modules:string[]}};
const PAGE=100;
const hint:React.CSSProperties={display:"block",fontSize:11,color:"#8a94a6",marginTop:2,fontWeight:400};

export default function AuditLogPage(){
 const {has}=usePermissions();
 const allowed=has("audit.view");
 const [rows,setRows]=useState<Row[]>([]);
 const [total,setTotal]=useState(0);
 const [filters,setFilters]=useState<Resp["filters"]>({users:[],modules:[]});
 const [technical,setTechnical]=useState(false);
 const [moduleF,setModuleF]=useState("");
 const [userF,setUserF]=useState("");
 const [from,setFrom]=useState("");
 const [to,setTo]=useState("");
 const [loading,setLoading]=useState(false);
 const [error,setError]=useState("");
 const load=useCallback(async(offset:number)=>{
  setLoading(true);setError("");
  try{
   const p=new URLSearchParams({limit:String(PAGE),offset:String(offset),technical:technical?"1":"0"});
   if(moduleF)p.set("module",moduleF);if(userF)p.set("userId",userF);if(from)p.set("from",from);if(to)p.set("to",to);
   const r=await api<Resp>("/api/audit-log?"+p.toString());
   setRows(prev=>offset?[...prev,...r.data]:r.data);setTotal(r.pagination.total);setFilters(r.filters);
  }catch(e){setError(e instanceof Error?e.message:"تعذر تحميل السجل")}
  finally{setLoading(false)}
 },[technical,moduleF,userF,from,to]);
 useEffect(()=>{if(allowed)void load(0)},[allowed,load]);
 if(!allowed)return <div className="app-shell"><Sidebar active="/audit-log"/><main className="main"><section className="content"><div className="alert error">سجل العمليات لمن لديه صلاحية مراجعة السجل فقط.</div></section></main></div>;
 return <div className="app-shell"><Sidebar active="/audit-log"/><main className="main">
  <header className="topbar"><div><h1 className="page-title">سجل العمليات</h1><p className="page-subtitle">كل عملية تمت في النظام بوصف عربي، من الأحدث للأقدم.</p></div></header>
  <section className="content">
   {error&&<div className="alert error">{error}</div>}
   <section className="card">
    <div className="card-header" style={{flexWrap:"wrap",gap:8}}>
     <select value={moduleF} onChange={e=>setModuleF(e.target.value)} aria-label="الوحدة"><option value="">كل الوحدات</option>{filters.modules.map(m=><option key={m} value={m}>{MODULE_LABELS[m]??m}</option>)}</select>
     <select value={userF} onChange={e=>setUserF(e.target.value)} aria-label="المستخدم"><option value="">كل المستخدمين</option>{filters.users.map(u=><option key={u.id} value={u.id}>{u.username}</option>)}</select>
     <label>من <input type="date" value={from} onChange={e=>setFrom(e.target.value)}/></label>
     <label>إلى <input type="date" value={to} onChange={e=>setTo(e.target.value)}/></label>
     <label style={{display:"flex",gap:6,alignItems:"center"}}><input type="checkbox" checked={technical} onChange={e=>setTechnical(e.target.checked)}/> إظهار الطلبات التقنية</label>
     <span className="form-hint">{loading?"جاري التحميل":`${total.toLocaleString("ar-EG")} عملية`}</span>
    </div>
    <div className="table-wrap"><table><thead><tr><th>الوقت</th><th>المستخدم</th><th>الموظف</th><th>الوحدة</th><th>العملية</th><th>الكيان</th><th>اللي حصل</th></tr></thead><tbody>
     {rows.map(x=>{const d=describeAudit(x);return <tr key={x.id} style={d.technical?{opacity:.65}:undefined}>
      <td>{new Date(x.occurred_at).toLocaleString("ar-EG")}</td>
      <td>{x.username||"—"}</td><td>{x.employee_name||"—"}</td>
      <td>{d.module}</td>
      <td>{d.action[0]}<small style={hint}>{d.action[1]}</small></td>
      <td>{d.entity[0]}<small style={hint}>{d.entity[1]}</small></td>
      <td>{d.summary}<small style={hint}>{d.summaryHint}</small></td>
     </tr>})}
     {!rows.length&&!loading&&<tr><td colSpan={7}>لا توجد عمليات مطابقة.</td></tr>}
    </tbody></table></div>
    {rows.length<total&&<div className="form-actions" style={{justifyContent:"center",padding:16}}><button type="button" className="secondary-btn" disabled={loading} onClick={()=>void load(rows.length)}>تحميل المزيد ({(total-rows.length).toLocaleString("ar-EG")} متبقي)</button></div>}
   </section>
  </section>
 </main></div>;
}
