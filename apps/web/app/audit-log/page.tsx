"use client";

import React,{useCallback,useEffect,useState} from "react";
import {api} from "../../lib/api";
import {Sidebar,usePermissions} from "../../components/sidebar";
import {describeAudit,MODULE_LABELS} from "../../lib/audit-labels";

type Row={id:number;occurred_at:string;action:string;module:string;entity_type:string;details:Record<string,unknown>|null;username:string|null;employee_name:string|null;subject_employee_name:string|null};
type Resp={data:Row[];pagination:{total:number;limit:number;offset:number};filters:{users:Array<{id:string;username:string}>;modules:string[]}};
const PAGE=100;
const fld:React.CSSProperties={display:"grid",gap:6,fontSize:13,color:"#475467",minWidth:170};
function DateField({label,value,onChange}:{label:string;value:string;onChange:(v:string)=>void}){
 // Native date inputs print mm/dd/yyyy in English browsers, so the Arabic text is shown and the real input sits invisibly on top.
 const text=value?new Date(value+"T00:00:00").toLocaleDateString("ar-EG",{day:"numeric",month:"long",year:"numeric"}):"اختر التاريخ";
 return <div style={fld}>{label}<span style={{position:"relative",display:"flex",alignItems:"center",justifyContent:"space-between",gap:8,minHeight:40,padding:"0 12px",border:"1px solid #d0d5dd",borderRadius:10,background:"var(--surface)",color:value?"#101828":"#98a2b3"}}>
  <span>{text}</span>{value?<button type="button" aria-label="مسح التاريخ" onClick={()=>onChange("")} style={{position:"relative",zIndex:2,border:0,background:"transparent",cursor:"pointer",color:"#667085"}}>✕</button>:<span aria-hidden>▾</span>}
  <input type="date" value={value} onChange={e=>onChange(e.target.value)} aria-label={label} onClick={e=>{try{e.currentTarget.showPicker()}catch{/* picker unsupported: native control still works */}}} style={{position:"absolute",inset:0,opacity:0,cursor:"pointer",width:"100%"}}/>
 </span></div>;
}
const sel:React.CSSProperties={minHeight:40,padding:"0 10px",border:"1px solid #d0d5dd",borderRadius:10,background:"var(--surface)",fontSize:14};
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
    <div style={{display:"flex",flexWrap:"wrap",gap:14,alignItems:"flex-end",padding:"16px 20px",borderBottom:"1px solid #e6ebf5"}}>
     <label style={fld}>الوحدة<select style={sel} value={moduleF} onChange={e=>setModuleF(e.target.value)}><option value="">كل الوحدات</option>{filters.modules.map(m=><option key={m} value={m}>{MODULE_LABELS[m]??m}</option>)}</select></label>
     <label style={fld}>المستخدم<select style={sel} value={userF} onChange={e=>setUserF(e.target.value)}><option value="">كل المستخدمين</option>{filters.users.map(u=><option key={u.id} value={u.id}>{u.username}</option>)}</select></label>
     <DateField label="من تاريخ" value={from} onChange={setFrom}/>
     <DateField label="إلى تاريخ" value={to} onChange={setTo}/>
     <label style={{display:"flex",gap:8,alignItems:"center",height:40}}><input type="checkbox" checked={technical} onChange={e=>setTechnical(e.target.checked)}/> إظهار الطلبات التقنية</label>
     <span className="form-hint" style={{marginInlineStart:"auto",height:40,display:"flex",alignItems:"center",fontSize:13}}>{loading?"جاري التحميل":`${total.toLocaleString("ar-EG")} عملية`}</span>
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
