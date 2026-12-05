"use client";

import {useEffect,useMemo,useRef,useState} from "react";
import {api} from "../../../lib/api";
import {Sidebar} from "../../../components/sidebar";
import {SearchableSelect} from "../../../components/searchable-select";

type Parsed={workDate:string|null;supervisorText:string|null;shiftId:string|null;shiftName:string|null;shiftLeaderEmployeeId:string|null;shiftLeaderName:string|null;rows:{line:number;raw:string;quantity:number|null;bonusAmount:number|null;bonusReason:string|null;deductionAmount:number|null;deductionReason:string|null;employeeId:string|null;orderId:string|null;orderStageId:string|null;stageId:string|null;outputProductId:string|null;problems:string[];workerText:string;stageText:string;orderText:string}[];problems:string[]};
type Stage={id:string;order_id:string;stage_id:string;stage_name:string;output_product_id?:string|null;production_type_id?:string|null;stage_rate_method?:string|null};
type Lookup={employees:{id:string;full_name:string;code?:string}[];orders:{id:string;order_name:string;code?:string}[];shifts:{id:string;name:string}[];shiftLeaders:{shift_id:string;employee_id:string;employee_name:string}[];orderStages:Stage[]};
type RowStatus="draft"|"saving"|"done"|"failed";
type Row={key:number;line:number;employeeId:string;orderId:string;orderStageId:string;quantity:string;bonusAmount:string;bonusReason:string;deductionAmount:string;deductionReason:string;problems:string[];status:RowStatus;error:string};
type AutoBonus={amount:number;description:string};

const SAMPLE="30/11/2026\nمسؤول الوردية: اسم المسؤول\nاسم العامل - طلبية أحمد عادل - تكبيس - 1950 - بونص 50 سبب البونص - خصم 30";
let nextKey=1;
const blankRow=():Row=>({key:nextKey++,line:0,employeeId:"",orderId:"",orderStageId:"",quantity:"",bonusAmount:"",bonusReason:"",deductionAmount:"",deductionReason:"",problems:[],status:"draft",error:""});

export default function BulkProductionPage(){
 const [mode,setMode]=useState<null|"manual"|"paste">(null);
 const [lookup,setLookup]=useState<Lookup|null>(null);
 const [types,setTypes]=useState<{id:string;name:string}[]>([]);
 const [error,setError]=useState("");

 // shared header (one date + one shift for the whole batch)
 const [workDate,setWorkDate]=useState(()=>new Date().toLocaleDateString("en-CA"));
 const [shiftId,setShiftId]=useState("");
 const [leaderId,setLeaderId]=useState("");

 // paste section
 const [text,setText]=useState("");
 const [parsedProblems,setParsedProblems]=useState<string[]>([]);
 const [preparing,setPreparing]=useState(false);

 // worker rows (both modes feed the same list and the one register button)
 const [rows,setRows]=useState<Row[]>([blankRow()]);
 const [confirmOpen,setConfirmOpen]=useState(false);
 const [busy,setBusy]=useState(false);

 // auto bonus preview per row (the published API applies it again on save; this is display only)
 const [autoBonus,setAutoBonus]=useState<Record<number,AutoBonus|null>>({});
 const bonusSig=useRef<Record<number,string>>({});

 useEffect(()=>{
  api<{data:Lookup}>("/api/production/lookup-data").then(r=>setLookup(r.data)).catch(e=>setError(e instanceof Error?e.message:"تعذر تحميل البيانات"));
  api<{data:{id:string;name:string}[]}>("/api/production-types").then(r=>setTypes(r.data)).catch(()=>{});
 },[]);

 const employeeOptions=useMemo(()=>(lookup?.employees??[]).map(x=>({value:x.id,label:x.full_name,meta:x.code})),[lookup]);
 const orderOptions=useMemo(()=>(lookup?.orders??[]).map(x=>({value:x.id,label:x.order_name,meta:x.code})),[lookup]);
 const shiftOptions=useMemo(()=>(lookup?.shifts??[]).map(x=>({value:x.id,label:x.name})),[lookup]);
 function stageOptionsFor(orderId:string){return (lookup?.orderStages??[]).filter(s=>s.order_id===orderId).map(s=>({value:s.id,label:s.stage_name}))}
 function stageOf(orderStageId:string){return lookup?.orderStages.find(s=>s.id===orderStageId)}
 // Stages priced by the shift (باليومية) are recorded as one shift: no quantity to type.
 function isShiftWageRow(r:Row){return stageOf(r.orderStageId)?.stage_rate_method==="PER_DAY"}
 function employeeName(id:string){return lookup?.employees.find(e=>e.id===id)?.full_name??""}
 function orderName(id:string){return lookup?.orders.find(o=>o.id===id)?.order_name??""}

 const lastDefaultLeader=useRef("");
 useEffect(()=>{
  // default the shift leader from the picked shift, but never overwrite a leader
  // the user or the pasted message already chose
  const first=lookup?.shiftLeaders.find(l=>l.shift_id===shiftId);
  setLeaderId(cur=>cur===""||cur===lastDefaultLeader.current?(first?.employee_id??""):cur);
  lastDefaultLeader.current=first?.employee_id??"";
 },[shiftId,lookup]);

 useEffect(()=>{
  const t=setTimeout(()=>{
   for(const r of rows){
    const os=stageOf(r.orderStageId);
    const shiftWage=os?.stage_rate_method==="PER_DAY";
    const qty=shiftWage?1:Number(r.quantity);
    const sig=os&&os.output_product_id&&qty>0?`${r.orderStageId}|${os.stage_id}|${os.output_product_id}|${qty}`:"";
    if(bonusSig.current[r.key]===sig)continue;
    bonusSig.current[r.key]=sig;
    if(!sig){setAutoBonus(m=>({...m,[r.key]:null}));continue}
    const key=r.key,stageId=os!.stage_id,productId=os!.output_product_id!;
    api<{data:{amount:number|string;description:string}|null}>(`/api/production/auto-bonus-preview?orderStageId=${encodeURIComponent(r.orderStageId)}&stageId=${encodeURIComponent(stageId)}&productId=${encodeURIComponent(productId)}&quantity=${qty}`)
     .then(x=>setAutoBonus(m=>({...m,[key]:x.data?{amount:Number(x.data.amount),description:x.data.description}:null})))
     .catch(()=>setAutoBonus(m=>({...m,[key]:null})));
   }
  },300);
  return()=>clearTimeout(t);
 },[rows,lookup]);

 function patch(key:number,p:Partial<Row>){setRows(rs=>rs.map(r=>r.key===key?{...r,...p}:r))}
 const money=(v:string)=>{const n=Number(v);return Number.isFinite(n)&&n>0?n:0};
 const invalid=(r:Row)=>!r.employeeId||!r.orderStageId||(!isShiftWageRow(r)&&!(Number(r.quantity)>0));
 const readyRows=rows.filter(r=>r.status!=="done");
 const hasInvalid=readyRows.some(invalid);
 const canReview=!!workDate&&!!shiftId&&readyRows.length>0&&!hasInvalid&&!busy;

 // paste mode: turn the message into editable rows (no header overwrite if already set)
 async function prepare(){
  setError("");setPreparing(true);
  try{
   const r=await api<{data:Parsed}>("/api/production/bulk-parse",{method:"POST",body:JSON.stringify({message:text})});
   const p=r.data;setParsedProblems(p.problems);
   if(p.workDate)setWorkDate(p.workDate);
   if(p.shiftId)setShiftId(p.shiftId);
   if(p.shiftLeaderEmployeeId)setLeaderId(p.shiftLeaderEmployeeId);
   setRows(p.rows.map(d=>({key:nextKey++,line:d.line,employeeId:d.employeeId||"",orderId:d.orderId||"",orderStageId:d.orderStageId||"",quantity:d.quantity?String(d.quantity):"",bonusAmount:d.bonusAmount?String(d.bonusAmount):"",bonusReason:d.bonusReason||"",deductionAmount:d.deductionAmount?String(d.deductionAmount):"",deductionReason:d.deductionReason||"",problems:d.problems,status:"draft",error:""})));
  }catch(e){setError(e instanceof Error?e.message:"تعذر تجهيز الرسالة")}finally{setPreparing(false)}
 }

 async function registerAll(){
  if(busy)return;
  setConfirmOpen(false);setBusy(true);setError("");
  // Sequential, and a row already "done" is never sent again, so pressing register
  // twice or retrying after a failure cannot duplicate a registered row.
  // The published API evaluates the auto bonus rule again inside its own transaction,
  // so we never send the auto bonus ourselves (it would double it).
  for(const r of rows){
   if(r.status==="done")continue;
   const os=stageOf(r.orderStageId);
   if(!os){patch(r.key,{status:"failed",error:"المرحلة مش موجودة"});continue}
   patch(r.key,{status:"saving",error:""});
   try{
    await api("/api/production",{method:"POST",body:JSON.stringify({
     employeeId:r.employeeId,
     shiftLeaderEmployeeId:leaderId||null,
     orderStageId:r.orderStageId,
     productionTypeId:os.production_type_id||types[0]?.id||undefined,
     productId:os.output_product_id||undefined,
     stageId:os.stage_id,
     shiftId,workDate,quantity:isShiftWageRow(r)?1:Number(r.quantity),
     bonusAmount:money(r.bonusAmount),bonusReason:r.bonusReason||null,
     deductionAmount:money(r.deductionAmount),deductionReason:r.deductionReason||null
    })});
    patch(r.key,{status:"done"});
   }catch(e){patch(r.key,{status:"failed",error:e instanceof Error?e.message:"فشل التسجيل"})}
  }
  setBusy(false);
 }

 const doneCount=rows.filter(r=>r.status==="done").length;
 const failedCount=rows.filter(r=>r.status==="failed").length;

 const choiceCard=(title:string,hint:string,onPick:()=>void)=><button type="button" onClick={onPick} style={{display:"flex",flexDirection:"column",gap:8,alignItems:"flex-start",textAlign:"start",padding:"22px 20px",border:"1px solid var(--border)",borderRadius:14,background:"var(--surface,#fff)",cursor:"pointer",fontFamily:"inherit"}}>
  <strong style={{fontSize:16,color:"var(--ink,#172033)"}}>{title}</strong>
  <span className="form-hint">{hint}</span>
 </button>;

 return <div className="app-shell"><Sidebar active="/production"/><main className="main">
  <header className="topbar"><div><h1 className="page-title">تسجيل إنتاج بالجملة</h1><p className="page-subtitle">نفس أعمدة نظام الإنتاج الحالي بالظبط، بس لأكثر من عامل في نفس الوقت. كل السجلات بتنزل معلّقة زي التسجيل العادي.</p></div><a className="secondary-btn" href="/production">رجوع لإنتاج العمال</a></header>
  <section className="content">
   {error&&<div className="alert error">{error}</div>}

   {mode===null&&<section className="card">
    <div className="card-header"><div><h2 className="card-title">اختار طريقة التسجيل</h2><div className="form-hint">طريقتين بس، وكل سجل بينزل بنفس بيانات التسجيل العادي</div></div></div>
    <div className="form-grid" style={{gridTemplateColumns:"repeat(2,minmax(0,1fr))",paddingBottom:18}}>
     {choiceCard("إرسال رسالة","الصق رسالة الإنتاج (التاريخ، مسؤول الوردية، وسطر لكل عامل) وهيتحول لسطور جاهزة تراجعها.",()=>setMode("paste"))}
     {choiceCard("تسجيل إنتاج العمال","سجّل عامل واحد، وبعدين أضف اللي بعده في نفس الصفحة، وفي الآخر زرار واحد «تسجيل الإنتاج» يحفظهم كلهم.",()=>setMode("manual"))}
    </div>
   </section>}

   {mode!==null&&<>
   <section className="card">
    <div className="card-header"><div><h2 className="card-title">تاريخ ووردية اليوم</h2><div className="form-hint">بتتختار مرة واحدة لكل الدفعة</div></div><button type="button" className="secondary-btn" onClick={()=>setMode(null)}>رجوع للاختيار</button></div>
    <div className="form-grid" style={{gridTemplateColumns:"repeat(3,minmax(0,1fr))"}}>
     <label>التاريخ<input type="date" value={workDate} onChange={e=>setWorkDate(e.target.value)}/></label>
     <label>الوردية<SearchableSelect value={shiftId} onChange={setShiftId} options={shiftOptions} placeholder="اختر الوردية"/></label>
     <label>مسؤول الوردية<SearchableSelect value={leaderId} onChange={setLeaderId} options={employeeOptions} placeholder="اختياري"/></label>
    </div>
   </section>

   {mode==="paste"&&<section className="card">
    <div className="card-header"><div><h2 className="card-title">رسالة الإنتاج</h2><div className="form-hint">أول سطر التاريخ، التاني مسؤول الوردية، وبعدها سطر لكل عامل بالترتيب ده: الاسم - طلبية اسم الطلبية - المرحلة - العدد، وبعدهم لو فيه بونص أو خصم: بونص 50 السبب - خصم 30. البونص والخصم اختياريين. الأسماء بتتطابق 80% على الأقل.</div></div></div>
    <div className="form-grid" style={{gridTemplateColumns:"minmax(0,1fr)",paddingBottom:8}}>
     <div className="form-hint" style={{border:"1px dashed var(--border,#d7dee8)",borderRadius:10,padding:"10px 12px",background:"var(--surface-2,#f8fafc)",lineHeight:1.9}}>
      <strong style={{color:"var(--ink,#172033)"}}>شكل سطر العامل:</strong>
      <div style={{fontWeight:700,color:"var(--ink,#172033)"}}>محمد أحمد - طلبية محمد صلاح - تكييس موبايل هولدر 1600 - بونص 100</div>
      العدد ممكن ييجي بعد المرحلة على طول بمسافة زي المثال، أو لوحده بين شرطتين. اسم الطلبية والمرحلة بيتطابقوا مع أقرب اسم مسجل، فالصياغة ممكن تختلف شوية. البونص والخصم اختياريين: لو مفيش متكتبهمش خالص، ولو فيه خصم اكتب «خصم 30» وتقدر تضيف السبب بعد المبلغ.
     </div>
     <textarea rows={9} value={text} onChange={e=>setText(e.target.value)} placeholder={SAMPLE} style={{minHeight:180,lineHeight:1.9}}/>
    </div>
    <div className="form-actions"><button type="button" className="primary-button" disabled={preparing||text.trim().length<5} onClick={()=>void prepare()}>{preparing?"جارٍ التجهيز...":"جهّز السطور"}</button></div>
    {parsedProblems.map((p,i)=><div className="alert error" key={i}>{p}</div>)}
   </section>}

   <section className="card">
    <div className="card-header"><div><h2 className="card-title">سطور العمال</h2><div className="form-hint">أضف كل العمال، وبعدين اضغط «تسجيل الإنتاج» مرة واحدة</div></div><span className="count-badge">{rows.length}</span></div>
    <div className="master-list">
     {rows.map((r,idx)=><div key={r.key} className="form-grid" style={{gridTemplateColumns:"minmax(0,1.2fr) minmax(0,1.2fr) minmax(0,1fr) 84px 96px 96px 92px",gap:10,alignItems:"center",padding:"12px 18px",borderBottom:"1px solid #edf1f5",opacity:r.status==="done"?0.6:1}}>
      <div><SearchableSelect value={r.employeeId} onChange={v=>patch(r.key,{employeeId:v})} options={employeeOptions} placeholder={"العامل "+(idx+1)}/></div>
      <div><SearchableSelect value={r.orderId} onChange={v=>patch(r.key,{orderId:v,orderStageId:""})} options={orderOptions} placeholder="الطلبية"/></div>
      <div><SearchableSelect value={r.orderStageId} onChange={v=>patch(r.key,{orderStageId:v})} options={stageOptionsFor(r.orderId)} placeholder="المرحلة"/></div>
      {isShiftWageRow(r)?<div className="form-hint" style={{display:"flex",alignItems:"center",justifyContent:"center",minHeight:42,border:"1px dashed var(--border,#d7dee8)",borderRadius:10,fontSize:11.5,lineHeight:1.4,textAlign:"center"}}>وردية<br/>بدون عدد</div>:<input inputMode="decimal" value={r.quantity} onChange={e=>patch(r.key,{quantity:e.target.value})} placeholder="العدد" aria-label="العدد"/>}
      <input inputMode="decimal" value={r.bonusAmount} onChange={e=>patch(r.key,{bonusAmount:e.target.value})} placeholder="بونص" aria-label="البونص"/>
      <input inputMode="decimal" value={r.deductionAmount} onChange={e=>patch(r.key,{deductionAmount:e.target.value})} placeholder="خصم" aria-label="الخصم"/>
      <div style={{display:"flex",gap:6,alignItems:"center"}}>
       <span className={"status "+(r.status==="done"?"success":r.status==="failed"?"danger":invalid(r)?"warning":"muted")}>{r.status==="done"?"اتسجل":r.status==="saving"?"جارٍ...":r.status==="failed"?"فشل":invalid(r)?"ناقص":"جاهز"}</span>
       {r.status==="draft"&&rows.length>1&&<button type="button" className="danger-button" style={{minHeight:42}} onClick={()=>setRows(rs=>rs.filter(x=>x.key!==r.key))}>حذف</button>}
      </div>
      {autoBonus[r.key]&&(()=>{const a=autoBonus[r.key]!;const removed=r.bonusAmount==="0";const edited=!removed&&money(r.bonusAmount)>0;return <div style={{gridColumn:"1 / -1",display:"flex",flexWrap:"wrap",gap:8,alignItems:"center"}}>
       <span className={"status "+(removed?"muted":"success")}>{removed?"البونص التلقائي اتشال":edited?"بونص تلقائي معدّل":"بونص تلقائي"}: {a.description}</span>
       {!removed&&<input inputMode="decimal" style={{maxWidth:120}} aria-label="تعديل البونص التلقائي" value={edited?r.bonusAmount:String(a.amount)} onChange={e=>{const v=e.target.value;patch(r.key,{bonusAmount:v,bonusReason:r.bonusReason||a.description})}}/>}
       {!removed&&<button type="button" className="secondary-btn" style={{minHeight:42}} onClick={()=>patch(r.key,{bonusAmount:"0",bonusReason:"بدون بونص تلقائي"})}>شيل البونص</button>}
       {(removed||edited)&&<button type="button" className="secondary-btn" style={{minHeight:42}} onClick={()=>patch(r.key,{bonusAmount:"",bonusReason:""})}>رجوع للتلقائي</button>}
      </div>})()}
      {(money(r.bonusAmount)>0||money(r.deductionAmount)>0)&&<div style={{gridColumn:"1 / -1",display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(220px,1fr))",gap:10}}>
       {money(r.bonusAmount)>0&&<input value={r.bonusReason} onChange={e=>patch(r.key,{bonusReason:e.target.value})} placeholder="سبب البونص" aria-label="سبب البونص"/>}
       {money(r.deductionAmount)>0&&<input value={r.deductionReason} onChange={e=>patch(r.key,{deductionReason:e.target.value})} placeholder="سبب الخصم" aria-label="سبب الخصم"/>}
      </div>}
      {r.status==="draft"&&invalid(r)&&r.problems.map((p,i)=><div className="form-hint" key={i} style={{gridColumn:"1 / -1"}}>{r.line?("سطر "+r.line+": "):""}{p}</div>)}
      {r.status==="failed"&&<div className="form-hint" style={{gridColumn:"1 / -1",color:"#b42318"}}>{r.line?("سطر "+r.line+": "):""}{r.error}</div>}
     </div>)}
    </div>
    <div className="form-actions">
     <button type="button" className="secondary-btn" disabled={busy} onClick={()=>setRows(rs=>[...rs,blankRow()])}>+ أضف عامل</button>
     <button type="button" className="primary-button" disabled={!canReview} onClick={()=>setConfirmOpen(true)}>تسجيل الإنتاج{readyRows.length>1?` (${readyRows.length} عمال)`:""}</button>
     {doneCount>0&&<span className="form-hint">اتسجل {doneCount} من {rows.length}{failedCount?` — ${failedCount} فشل، عدّلهم وسجّلهم تاني من غير ما المسجّل يتكرر`:""}.</span>}
    </div>
   </section>
   </>}
  </section>

  {confirmOpen&&<div className="modal-backdrop" onClick={()=>setConfirmOpen(false)} role="presentation">
   <div className="card" role="dialog" aria-modal="true" aria-label="مراجعة السجلات قبل الحفظ" onClick={e=>e.stopPropagation()} style={{width:"min(920px,96vw)",maxHeight:"86vh",overflow:"auto"}}>
    <div className="card-header"><div><h2 className="card-title">مراجعة أخيرة قبل الحفظ</h2><div className="form-hint">{readyRows.length} سجل — تاريخ {workDate}. البونص التلقائي بيتحسب من النظام عند الحفظ زي التسجيل العادي بالظبط. راجعهم كويس قبل التأكيد النهائي.</div></div></div>
    <div className="table-wrap"><table><thead><tr><th>العامل</th><th>الطلبية</th><th>المرحلة</th><th>العدد</th><th>بونص تلقائي</th><th>بونص</th><th>خصم</th></tr></thead><tbody>
     {readyRows.map(r=><tr key={r.key}>
      <td>{employeeName(r.employeeId)}</td>
      <td>{orderName(r.orderId)}</td>
      <td>{stageOf(r.orderStageId)?.stage_name??""}</td>
      <td>{r.quantity}</td>
      <td>{autoBonus[r.key]?(r.bonusAmount==="0"?"اتشال":money(r.bonusAmount)>0?"معدّل":`${autoBonus[r.key]!.amount.toLocaleString("ar-EG")} ج`):"—"}</td>
      <td>{money(r.bonusAmount)>0?(`${r.bonusAmount}${r.bonusReason?" — "+r.bonusReason:""}`):"—"}</td>
      <td>{money(r.deductionAmount)>0?(`${r.deductionAmount}${r.deductionReason?" — "+r.deductionReason:""}`):"—"}</td>
     </tr>)}
    </tbody></table></div>
    <div className="form-actions">
     <button type="button" className="primary-button" disabled={busy} onClick={()=>void registerAll()}>{busy?"جارٍ الحفظ...":"تأكيد نهائي وحفظ"}</button>
     <button type="button" className="secondary-btn" disabled={busy} onClick={()=>setConfirmOpen(false)}>رجوع للتعديل</button>
    </div>
   </div>
  </div>}
 </main></div>;
}
