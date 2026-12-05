"use client";

import React,{useEffect,useState} from "react";
import {api} from "../../lib/api";

type Preview={warehouse:{id:string;name:string;type:string};lineCount:number;lines:{productId:string;productName:string;locationName:string;quantity:number}[];warning:string};

export function ZeroWarehouseDialog({warehouse,onClose,onDone}:{warehouse:{id:string;name:string};onClose:()=>void;onDone:()=>void}){
 const [pv,setPv]=useState<Preview|null>(null),[err,setErr]=useState(""),[word,setWord]=useState(""),[busy,setBusy]=useState(false),[done,setDone]=useState<number|null>(null);
 useEffect(()=>{api<{data:Preview}>("/api/warehouses/"+warehouse.id+"/zero-preview").then(r=>setPv(r.data)).catch(e=>setErr(e instanceof Error?e.message:"تعذر تحميل المعاينة"))},[warehouse.id]);
 async function run(){
  setBusy(true);setErr("");
  try{const r=await api<{data:{movements:number}}>("/api/warehouses/"+warehouse.id+"/zero",{method:"POST",body:JSON.stringify({confirmName:word.trim()})});setDone(r.data.movements);onDone()}
  catch(e){setErr(e instanceof Error?e.message:"تعذر التصفير")}finally{setBusy(false)}
 }
 return <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={()=>{if(!busy)onClose()}}><div className="modal-card" style={{maxWidth:640,width:"100%"}} onClick={e=>e.stopPropagation()}>
  <div className="card-header"><div><h2 className="card-title">تصفير مخزن «{warehouse.name}»</h2><div className="form-hint">يُسجَّل صرف تسوية (ADJUSTMENT_OUT) لكل صنف بكامل رصيده، بدون ربط بطلبية وبدون أي أثر على الربحية.</div></div></div>
  <div style={{display:"grid",gap:12,padding:"12px 18px"}}>
   {err&&<div className="alert error">{err}</div>}
   {done!==null?<div className="success-box">تم التصفير: {done} حركة تسوية.</div>:<>
    {!pv&&!err&&<p className="muted">جارٍ تحميل المعاينة…</p>}
    {pv&&<>
     <div className="alert info">{pv.warning}</div>
     {pv.lineCount===0?<p className="muted">المخزن فارغ بالفعل، لا يوجد ما يُصفَّر.</p>:<div className="table-wrap" style={{maxHeight:260,overflow:"auto"}}><table><thead><tr><th>الصنف</th><th>المكان</th><th>الكمية التي ستُصرف</th></tr></thead><tbody>{pv.lines.map(l=><tr key={l.productId+l.locationName}><td>{l.productName}</td><td>{l.locationName}</td><td>{l.quantity}</td></tr>)}</tbody></table></div>}
     {pv.lineCount>0&&<div className="form-grid"><label style={{gridColumn:"1/-1"}}>للتأكيد اكتب اسم المخزن بالضبط: <strong>{warehouse.name}</strong><input value={word} onChange={e=>setWord(e.target.value)} autoComplete="off"/></label></div>}
    </>}
   </>}
  </div>
  <div className="modal-actions" style={{display:"flex",gap:8,padding:18}}>
   {done===null&&pv&&pv.lineCount>0&&<button type="button" className="danger-button" disabled={busy||word.trim()!==warehouse.name} onClick={()=>void run()}>{busy?"جارٍ التصفير…":"صفّر المخزن"}</button>}
   <button type="button" className="secondary-btn" onClick={onClose}>{done!==null?"إغلاق":"إلغاء"}</button>
  </div>
 </div></div>;
}
