"use client";

import React,{useState} from "react";
import {api} from "../../lib/api";
import {GlassOtp,GLASS_OTP_CSS} from "../../components/glass-otp";

type Mode="change"|"reset";
const post=(url:string,body:object)=>api<{ok:boolean;availableAt?:string}>(url,{method:"POST",body:JSON.stringify(body)});

export function PinManageDialog({mode,onClose,onDone}:{mode:Mode;onClose:()=>void;onDone:(msg:string)=>void}){
 const [cur,setCur]=useState(""),[next,setNext]=useState(""),[token,setToken]=useState("");
 const [err,setErr]=useState(""),[busy,setBusy]=useState(false),[shake,setShake]=useState(false),[ok,setOk]=useState<string|null>(null),[info,setInfo]=useState("");
 function fail(e:unknown,fallback:string){setErr(e instanceof Error?e.message:fallback);setShake(true);setTimeout(()=>setShake(false),600)}
 async function change(){
  setBusy(true);setErr("");
  try{await post("/api/backup-system/pin",{pin:next,currentPin:cur});setOk("تم تغيير الرمز");onDone("تم تغيير الرمز. احفظه جيدًا.")}
  catch(e){fail(e,"تعذر تغيير الرمز");setCur("")}finally{setBusy(false)}
 }
 async function requestReset(){
  setBusy(true);setErr("");setInfo("");
  try{const r=await post("/api/backup-system/pin-reset/request",{token});setInfo(r.availableAt?"تم تسجيل الطلب. يمكنك إكمال إعادة التعيين بعد: "+new Date(r.availableAt).toLocaleString("ar-EG"):"تم تسجيل الطلب.")}
  catch(e){fail(e,"تعذر تسجيل طلب إعادة التعيين")}finally{setBusy(false)}
 }
 async function completeReset(){
  setBusy(true);setErr("");
  try{await post("/api/backup-system/pin-reset/complete",{token,newPin:next});setOk("تمت إعادة تعيين الرمز");onDone("تمت إعادة تعيين الرمز. احفظه جيدًا.")}
  catch(e){fail(e,"تعذر إكمال إعادة التعيين")}finally{setBusy(false)}
 }
 const field:React.CSSProperties={background:"rgba(255,255,255,.1)",border:"1px solid rgba(255,255,255,.25)",color:"#fff",borderRadius:12,padding:"10px 12px",fontFamily:"monospace",direction:"ltr",textAlign:"left"};
 return <div className="modal-backdrop" role="dialog" aria-modal="true" style={{zIndex:60}} onClick={()=>{if(!busy)onClose()}}><div className="modal-card gotp-card" style={{maxWidth:460,width:"100%"}} onClick={e=>e.stopPropagation()}>
  <style>{GLASS_OTP_CSS}</style>
  {ok?<div className="gotp-check" style={{position:"static",minHeight:240,padding:"40px 18px",gap:16,pointerEvents:"auto"}}><svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="#22c55e" strokeWidth="1.6"/><path d="M7 12.5l3.2 3.2L17 9" stroke="#22c55e" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg><div className="gotp-title" style={{color:"#bbf7d0",textAlign:"center"}}>{ok}</div><button type="button" className="secondary-btn" onClick={onClose}>إغلاق</button></div>:<>
   <div className="card-header" style={{background:"transparent",borderColor:"rgba(255,255,255,.12)"}}><div><h2 className="gotp-title">{mode==="change"?"تغيير رمز النسخ الاحتياطي":"نسيت الرمز؟ إعادة التعيين"}</h2>
    <div className="gotp-sub">{mode==="change"?"اكتب رمزك الحالي ثم الرمز الجديد (6 أرقام).":"أدخل رمز الإعادة الخاص بالسيرفر. بعد الطلب تنتظر المدة المحددة ثم تكمل بإدخال الرمز الجديد."}</div></div></div>
   <div style={{display:"grid",gap:14,padding:"12px 18px 6px"}}>
    {err&&<div className="alert error">{err}</div>}
    {info&&<div className="alert info">{info}</div>}
    {mode==="change"?<>
     <GlassOtp value={cur} onChange={setCur} autoFocus error={shake} label="الرمز الحالي"/>
     <GlassOtp value={next} onChange={setNext} label="الرمز الجديد"/>
     <div className="gotp-sub">تنبيه: رمز حالي خاطئ يُحسب ضمن محاولتي القفل.</div>
    </>:<>
     <label style={{display:"grid",gap:6,color:"#d7e3ff"}}>رمز الإعادة<input type="password" value={token} onChange={e=>setToken(e.target.value)} autoComplete="off" style={field}/></label>
     <GlassOtp value={next} onChange={setNext} error={shake} label="الرمز الجديد (للخطوة الثانية)"/>
    </>}
   </div>
   <div className="modal-actions" style={{display:"flex",gap:8,padding:18,flexWrap:"wrap"}}>
    {mode==="change"
     ?<button type="button" className="primary-button" disabled={busy||cur.length!==6||next.length!==6} onClick={()=>void change()}>{busy?"جارٍ التنفيذ…":"تغيير الرمز"}</button>
     :<><button type="button" className="secondary-btn" disabled={busy||token.length<4} onClick={()=>void requestReset()}>1) طلب إعادة التعيين</button><button type="button" className="primary-button" disabled={busy||token.length<4||next.length!==6} onClick={()=>void completeReset()}>2) إكمال التعيين</button></>}
    <button type="button" className="secondary-btn" onClick={onClose}>إلغاء</button>
   </div></>}
 </div></div>;
}
