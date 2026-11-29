"use client";

import {PinManageDialog} from "./pin-manage";
import {GlassOtp,GLASS_OTP_CSS} from "../../components/glass-otp";
import React from "react";
import {useCallback,useEffect,useState} from "react";
import {api} from "../../lib/api";
import {Sidebar,usePermissions} from "../../components/sidebar";

type Point={id:string;schema_name:string;row_count:string|number;table_count:number;created_at:string};
type Status={configured:boolean;problem:string|null;target:string|null;hasPin:boolean;locked:boolean;points:Point[];scheduler:{enabled:boolean}};
type LogRow={id:string;operation:string;mode:string|null;status:string;summary:Record<string,unknown>;error:string|null;created_at:string;username:string|null};
type Cmp={schemaName:string;identicalCount:number;differentCount:number;tables:{table:string;mainRows:number|null;snapshotRows:number|null;identical:boolean}[]};
type Rep={mode:string;dryRun:boolean;totals:{inserted:number;updated:number;deleted:number};tables:{table:string;snapshotRows:number;toInsert:number;toUpdate:number;toDelete:number;skipped?:string}[]};
type Mode="ADD"|"UPDATE"|"FULL";

const OPS:Record<string,string>={SNAPSHOT_CREATE:"إنشاء نسخة",SNAPSHOT_COMPARE:"مقارنة نسخة بالبيانات الحالية",SNAPSHOT_DROP:"حذف نسخة",RESTORE_PREVIEW:"معاينة استرجاع",RESTORE_APPLY:"تنفيذ استرجاع",PIN_SET:"تعيين الرمز",PIN_CHANGED:"تغيير الرمز",PIN_CHANGE:"تغيير الرمز",PIN_LOCKED:"قفل الرمز بعد محاولتين خاطئتين",PIN_RESET_REQUESTED:"طلب إعادة تعيين الرمز",PIN_RESET_COMPLETED:"إعادة تعيين الرمز",SCHEDULER_SET:"تغيير الجدولة التلقائية",AUTO_SNAPSHOT:"نسخة تلقائية",AUTO_DROP:"حذف تلقائي لنسخة قديمة",AUTO_BLOCKED:"إيقاف النسخ التلقائي"};
const STATUS:Record<string,string>={STARTED:"بدأت",SUCCEEDED:"نجحت",FAILED:"فشلت",DENIED:"مرفوضة"};
const MODES:Record<Mode,string>={ADD:"إضافة الصفوف الناقصة فقط",UPDATE:"إضافة + تصحيح الصفوف المتغيّرة (مع إبقاء الجديد)",FULL:"مطابقة كاملة مع حذف ما ليس في النسخة (خطِر)"};
const fmt=(s:string)=>new Date(s).toLocaleString("ar-EG",{dateStyle:"medium",timeStyle:"short"});

type Gate={title:string;word:string;note?:string;needName?:string;run:(pin:string,confirm:string,name:string)=>Promise<void>};

export default function SystemBackupPage(){
 const {has}=usePermissions();
 const allowed=has("system.backup.restore");
 const [tab,setTab]=useState<"snaps"|"logs">("snaps");
 const [st,setSt]=useState<Status|null>(null);
 const [logs,setLogs]=useState<LogRow[]>([]);
 const [userFilter,setUserFilter]=useState("");
 const [error,setError]=useState("");
 const [message,setMessage]=useState("");
 const [gate,setGate]=useState<Gate|null>(null);
 const [pin,setPin]=useState("");
 const [ok,setOk]=useState(false);
 const [shake,setShake]=useState(false);
 const [confirm,setConfirm]=useState("");
 const [name,setName]=useState("");
 const [busy,setBusy]=useState(false);
 const [cmp,setCmp]=useState<Cmp|null>(null);
 const [rep,setRep]=useState<Rep|null>(null);
 const [restore,setRestore]=useState<{point:Point;mode:Mode}|null>(null);
 const [newPin,setNewPin]=useState("");
 const [pinMode,setPinMode]=useState<"change"|"reset"|null>(null);

 const load=useCallback(async()=>{try{setSt(await api<Status>("/api/backup-system/status"))}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل الحالة")}},[]);
 const loadLogs=useCallback(async()=>{try{const qs=userFilter.trim()?"?userId="+encodeURIComponent(userFilter.trim()):"";const r=await api<{logs:LogRow[]}>("/api/backup-system/logs"+qs);setLogs(r.logs)}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل السجل")}},[userFilter]);
 useEffect(()=>{if(allowed)void load()},[allowed,load]);
 useEffect(()=>{if(allowed&&tab==="logs")void loadLogs()},[allowed,tab,loadLogs]);

 function ask(g:Gate){setPin("");setConfirm("");setName("");setError("");setGate(g)}
 async function submit(){
  if(!gate)return;setBusy(true);setError("");
  try{await gate.run(pin,confirm,name);setOk(true);await new Promise(r=>setTimeout(r,1500));setOk(false);setGate(null);setPin("");void load()}
  catch(e){setError(e instanceof Error?e.message:"فشلت العملية");setShake(true);setTimeout(()=>setShake(false),600);setPin("");void load()}
  finally{setBusy(false)}
 }
 const post=(url:string,body:object,method="POST")=>api<unknown>(url,{method,body:JSON.stringify(body)});

 if(!allowed)return <div className="app-shell"><Sidebar active="/system-backup"/><main className="main"><section className="content"><div className="alert error">لا تملك صلاحية الوصول لنظام النسخ الاحتياطي.</div></section></main></div>;

 const mono:React.CSSProperties={fontFamily:"monospace",direction:"ltr",textAlign:"left"};
 return <div className="app-shell"><Sidebar active="/system-backup"/><main className="main">
  <header className="topbar"><div><h1 className="page-title">النسخ الاحتياطي</h1><p className="page-subtitle">كل زر هنا يحتاج رمزك الخاص (6 أرقام) وكتابة كلمة التأكيد. النسخ تُحفظ في قاعدة بيانات منفصلة، ولا يُكتب شيء في قاعدة الإنتاج إلا عند الاسترجاع.</p></div></header>
  <section className="content">
   {error&&!gate&&<div className="alert error">{error}</div>}
   {message&&<div className="alert info" style={{background:"#ecfdf3",color:"#067647",border:"1px solid #12b76a",fontWeight:700}}>{message}</div>}
   <div className="tabs" role="tablist" style={{display:"flex",gap:8,marginBottom:12}}>
    <button type="button" className={tab==="snaps"?"primary-button":"secondary-btn"} onClick={()=>setTab("snaps")}>النسخ</button>
    <button type="button" className={tab==="logs"?"primary-button":"secondary-btn"} onClick={()=>setTab("logs")}>سجل العمليات</button>
   </div>

   {tab==="snaps"&&st&&<>
    <section className="card"><div className="card-header"><div><h2 className="card-title">الحالة</h2></div></div>
     <div className="stats finance-stats" style={{padding:"0 18px 18px"}}>
      <article className="card stat"><div className="stat-label">قاعدة الباكاب</div><div className="stat-value" style={{fontSize:15,...mono}}>{st.configured?st.target:"غير مُعدّة"}</div>{st.problem&&<div className="form-hint" style={{color:"#b42318"}}>{st.problem}</div>}</article>
      <article className="card stat"><div className="stat-label">رمزك</div><div className="stat-value" style={{fontSize:16}}>{!st.hasPin?"لم يُعيَّن بعد":st.locked?"مقفول":"مفعّل"}</div></article>
      <article className="card stat"><div className="stat-label">النسخ التلقائي (كل 48 ساعة)</div><div className="stat-value" style={{fontSize:16}}>{st.scheduler.enabled?"مفعّل":"مقفول"}</div></article>
     </div>
     {!st.hasPin&&<div style={{padding:"0 18px 18px",display:"flex",gap:8,flexWrap:"wrap",alignItems:"end"}}>
      <div className="form-grid" style={{gridTemplateColumns:"minmax(0,220px)",padding:0}}><label>اختر رمزًا من 6 أرقام<input inputMode="numeric" maxLength={6} value={newPin} onChange={e=>setNewPin(e.target.value.replace(/\D/g,""))} style={{...mono,width:140}}/></label></div>
      <button type="button" className="primary-button" disabled={newPin.length!==6} onClick={()=>void post("/api/backup-system/pin",{pin:newPin}).then(()=>{setNewPin("");setMessage("تم تعيين الرمز. احفظه جيدًا: بعد محاولتين خاطئتين يُقفل ولا توجد إعادة تعيين عادية.");return load()}).catch(e=>setError(e instanceof Error?e.message:"تعذر التعيين"))}>تعيين الرمز</button>
     </div>}
     {st.hasPin&&<div className="form-actions" style={{padding:"0 18px 18px",display:"flex",gap:8,flexWrap:"wrap"}}>
      <button type="button" className="secondary-btn" onClick={()=>setPinMode("change")}>تغيير الرمز</button>
      <button type="button" className="secondary-btn" onClick={()=>setPinMode("reset")}>نسيت الرمز؟</button>
      <button type="button" className="primary-button" disabled={!st.configured||st.locked} onClick={()=>ask({title:"إنشاء نسخة جديدة الآن",word:"نسخ",note:"تُقرأ البيانات للقراءة فقط وتُنسخ لقاعدة الباكاب. لا يتغير شيء في الإنتاج.",run:async(p,c)=>{const r=await api<{schemaName:string;rows:number}>("/api/backup-system/snapshots",{method:"POST",body:JSON.stringify({pin:p,confirm:c})});setMessage("تم إنشاء النسخة "+r.schemaName+" ("+r.rows+" صف)")}})}>إنشاء نسخة الآن</button>
      <button type="button" className="secondary-btn" disabled={!st.configured||st.locked} onClick={()=>ask({title:st.scheduler.enabled?"إيقاف النسخ التلقائي":"تفعيل النسخ التلقائي",word:st.scheduler.enabled?"إيقاف":"تفعيل",note:"نسخة جديدة كل 48 ساعة، وتُحذف الأقدم بعد 24 ساعة من الأحدث وبشرط أن تكون الأحدث سليمة.",run:async(p,c)=>{await post("/api/backup-system/scheduler",{pin:p,confirm:c,enabled:!st.scheduler.enabled});setMessage("تم تعديل الجدولة")}})}>{st.scheduler.enabled?"إيقاف النسخ التلقائي":"تفعيل النسخ التلقائي"}</button>
     </div>}
    </section>

    <section className="card"><div className="card-header"><div><h2 className="card-title">النسخ المحفوظة</h2><div className="form-hint">بحد أقصى نسختان في نفس الوقت.</div></div></div>
     <div className="table-wrap"><table><thead><tr><th>النسخة</th><th>التاريخ</th><th>الجداول</th><th>الصفوف</th><th>إجراءات</th></tr></thead><tbody>
      {st.points.length===0&&<tr><td colSpan={5}><div className="empty-state">لا توجد نسخ بعد.</div></td></tr>}
      {st.points.map(p=><tr key={p.id}><td style={mono}>{p.schema_name}</td><td>{fmt(p.created_at)}</td><td>{p.table_count}</td><td>{Number(p.row_count).toLocaleString("ar-EG")}</td>
       <td style={{display:"flex",gap:6,flexWrap:"wrap"}}>
        <button type="button" className="secondary-btn" disabled={st.locked} onClick={()=>ask({title:"مقارنة النسخة بالبيانات الحالية",word:"مقارنة",run:async(pn,c)=>{setCmp(await api<Cmp>("/api/backup-system/snapshots/"+p.id+"/compare",{method:"POST",body:JSON.stringify({pin:pn,confirm:c})}))}})}>مقارنة</button>
        <button type="button" className="secondary-btn" disabled={st.locked} onClick={()=>{setRep(null);setRestore({point:p,mode:"ADD"})}}>استرجاع…</button>
        <button type="button" className="secondary-btn" disabled={st.locked||st.points.length<2} onClick={()=>ask({title:"حذف النسخة "+p.schema_name,word:"حذف",run:async(pn,c)=>{await post("/api/backup-system/snapshots/"+p.id,{pin:pn,confirm:c},"DELETE");setMessage("تم حذف النسخة")}})}>حذف</button>
       </td></tr>)}
     </tbody></table></div>
    </section>

    {cmp&&<section className="card"><div className="card-header"><div><h2 className="card-title">نتيجة المقارنة</h2><div className="form-hint">{cmp.identicalCount} جدول متطابق، {cmp.differentCount} جدول مختلف. الاختلاف طبيعي لو تغيّرت البيانات بعد أخذ النسخة.</div></div><button type="button" className="secondary-btn" onClick={()=>setCmp(null)}>إغلاق</button></div>
     <div className="table-wrap"><table><thead><tr><th>الجدول</th><th>الحالي</th><th>النسخة</th><th>النتيجة</th></tr></thead><tbody>
      {cmp.tables.filter(t=>!t.identical).map(t=><tr key={t.table}><td style={mono}>{t.table}</td><td>{t.mainRows??"—"}</td><td>{t.snapshotRows??"—"}</td><td style={{color:"#b42318"}}>مختلف</td></tr>)}
      {cmp.differentCount===0&&<tr><td colSpan={4}>كل الجداول متطابقة.</td></tr>}
     </tbody></table></div></section>}
   </>}

   {tab==="logs"&&<section className="card"><div className="card-header"><div><h2 className="card-title">سجل العمليات</h2><div className="form-hint">كل عملية على النسخ الاحتياطي بالعربي: من نفّذها ومتى ونتيجتها. لا يُحذف هذا السجل.</div></div></div>
    <div style={{padding:"0 18px 12px"}}><div className="form-grid" style={{gridTemplateColumns:"minmax(0,220px)",padding:0}}><label>تصفية بمعرّف المستخدم<input value={userFilter} onChange={e=>setUserFilter(e.target.value)} placeholder="اختياري" style={mono}/></label></div></div>
    <div className="table-wrap"><table><thead><tr><th>الوقت</th><th>المستخدم</th><th>العملية</th><th>الوضع</th><th>النتيجة</th><th>تفاصيل</th></tr></thead><tbody>
     {logs.length===0&&<tr><td colSpan={6}><div className="empty-state">لا توجد عمليات.</div></td></tr>}
     {logs.map(l=><tr key={l.id}><td>{fmt(l.created_at)}</td><td>{l.username??"النظام (تلقائي)"}</td><td>{OPS[l.operation]??l.operation}</td><td>{l.mode?(MODES[l.mode as Mode]??l.mode):"—"}</td>
      <td style={{color:l.status==="SUCCEEDED"?"#067647":l.status==="STARTED"?undefined:"#b42318",fontWeight:600}}>{STATUS[l.status]??l.status}</td>
      <td className="form-hint">{l.error?"خطأ: "+l.error:Object.entries(l.summary??{}).map(([k,v])=>k+": "+(typeof v==="object"?JSON.stringify(v):String(v))).join(" · ")}</td></tr>)}
    </tbody></table></div></section>}
  </section>

  {restore&&<div className="modal-backdrop" role="dialog" aria-modal="true"><div className="modal-card" style={{maxWidth:760,width:"100%"}}>
   <div className="card-header"><div><h2 className="card-title">استرجاع من {restore.point.schema_name}</h2><div className="form-hint">اختر الوضع، ثم عاين الأعداد، ثم نفّذ. التنفيذ كله أو لا شيء.</div></div></div>
   <div style={{display:"grid",gap:8,padding:"0 18px"}}>
    {(Object.keys(MODES) as Mode[]).map(m=><label key={m} style={{display:"flex",gap:8,alignItems:"center"}}><input type="radio" name="mode" checked={restore.mode===m} onChange={()=>{setRep(null);setRestore({...restore,mode:m})}}/><span style={m==="FULL"?{color:"#b42318",fontWeight:700}:undefined}>{MODES[m]}</span></label>)}
   </div>
   {rep&&<div style={{padding:"12px 18px"}}><div className="alert info" style={{background:"#ecfdf3",color:"#067647",border:"1px solid #12b76a",fontWeight:700}}>{rep.dryRun?"معاينة فقط (لم يتغير شيء)":"تم التنفيذ"}: إضافة {rep.dryRun?rep.tables.reduce((a,t)=>a+t.toInsert,0):rep.totals.inserted} · تعديل {rep.dryRun?rep.tables.reduce((a,t)=>a+t.toUpdate,0):rep.totals.updated} · حذف {rep.dryRun?(rep.mode==="FULL"?rep.tables.reduce((a,t)=>a+t.toDelete,0):0):rep.totals.deleted}</div>
    <div className="table-wrap" style={{maxHeight:240,overflow:"auto"}}><table><thead><tr><th>الجدول</th><th>إضافة</th><th>تعديل</th><th>حذف</th></tr></thead><tbody>
     {rep.tables.filter(t=>t.toInsert||t.toUpdate||(rep.mode==="FULL"&&t.toDelete)||t.skipped).map(t=><tr key={t.table}><td style={mono}>{t.table}</td><td>{t.toInsert}</td><td>{t.toUpdate}</td><td>{rep.mode==="FULL"?t.toDelete:"—"}</td></tr>)}
    </tbody></table></div></div>}
   <div className="modal-actions" style={{gap:8,display:"flex",padding:18}}>
    <button type="button" className="secondary-btn" onClick={()=>ask({title:"معاينة الاسترجاع",word:"استرجاع",run:async(p,c)=>{setRep(await api<Rep>("/api/backup-system/snapshots/"+restore.point.id+"/restore",{method:"POST",body:JSON.stringify({pin:p,confirm:c,mode:restore.mode,apply:false})}))}})}>معاينة</button>
    <button type="button" className="primary-button" disabled={!rep||!rep.dryRun} onClick={()=>ask({title:"تنفيذ الاسترجاع ("+restore.mode+")",word:restore.mode==="FULL"?"مطابقة كاملة وحذف":"استرجاع",needName:restore.mode==="FULL"?restore.point.schema_name:undefined,note:"سيُعدَّل جدول الإنتاج الفعلي. لا يمكن التراجع بعد التنفيذ إلا بنسخة أخرى.",run:async(p,c,n)=>{setRep(await api<Rep>("/api/backup-system/snapshots/"+restore.point.id+"/restore",{method:"POST",body:JSON.stringify({pin:p,confirm:c,mode:restore.mode,apply:true,snapshotName:n})}));setMessage("تم الاسترجاع")}})}>تنفيذ</button>
    <button type="button" className="secondary-btn" onClick={()=>{setRestore(null);setRep(null)}}>إغلاق</button>
   </div>
  </div></div>}

  {pinMode&&<PinManageDialog mode={pinMode} onClose={()=>setPinMode(null)} onDone={m=>{setMessage(m);void load()}}/>}
  {gate&&<div className="modal-backdrop" role="dialog" aria-modal="true" style={{zIndex:60}}><div className="modal-card gotp-card" style={{maxWidth:460,width:"100%",background:undefined}}>
   <style>{GLASS_OTP_CSS}</style>
   {ok?<div className="gotp-check" style={{position:"static",minHeight:260,padding:"40px 18px",gap:16}}><svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="#22c55e" strokeWidth="1.6"/><path d="M7 12.5l3.2 3.2L17 9" stroke="#22c55e" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg><div className="gotp-title" style={{color:"#bbf7d0",textAlign:"center"}}>تم التحقق بنجاح</div><div className="gotp-sub" style={{textAlign:"center"}}>{gate.title}</div></div>:<>
   <div className="card-header" style={{background:"transparent",borderColor:"rgba(255,255,255,.12)"}}><div><h2 className="gotp-title">{gate.title}</h2>{gate.note&&<div className="gotp-sub">{gate.note}</div>}</div></div>
   <div style={{display:"grid",gap:14,padding:"12px 18px 6px"}}>
    {error&&<div className="alert error">{error}</div>}
    <GlassOtp value={pin} onChange={setPin} autoFocus error={shake} label="رمزك (6 أرقام)"/>
    <label style={{display:"grid",gap:6,color:"#d7e3ff"}}>اكتب كلمة «{gate.word}» للتأكيد<input value={confirm} onChange={e=>setConfirm(e.target.value)} style={{background:"rgba(255,255,255,.1)",border:"1px solid rgba(255,255,255,.25)",color:"#fff",borderRadius:12,padding:"10px 12px"}}/></label>
    {gate.needName&&<label style={{display:"grid",gap:6,color:"#d7e3ff"}}>اكتب اسم النسخة بالكامل<input value={name} onChange={e=>setName(e.target.value)} style={{background:"rgba(255,255,255,.1)",border:"1px solid rgba(255,255,255,.25)",color:"#fff",borderRadius:12,padding:"10px 12px",...mono}} placeholder={gate.needName}/></label>}
    <div className="gotp-sub">تنبيه: محاولتان خاطئتان للرمز تقفلان الحساب ويُبلَّغ كل المديرين.</div>
   </div>
   <div className="modal-actions" style={{display:"flex",gap:8,padding:18}}>
    <button type="button" className="primary-button" disabled={busy||pin.length!==6||confirm.trim()!==gate.word} onClick={()=>void submit()}>{busy?"جارٍ التنفيذ…":"تنفيذ"}</button>
    <button type="button" className="secondary-btn" onClick={()=>setGate(null)}>إلغاء</button>
   </div>
   </>}
  </div></div>}
 </main></div>;
}
