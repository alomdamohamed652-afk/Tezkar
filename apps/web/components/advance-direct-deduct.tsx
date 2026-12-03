"use client";

import {useCallback,useEffect,useState} from "react";
import {api} from "../lib/api";
import {formatMoney} from "../lib/format";

const norm=(v:string)=>v.replace(/[٠-٩]/g,d=>String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/[٬،]/g,"").replace(/٫/g,".");
type Info={availableDues:number;advances:{id:string;code:string;amount:string;outstanding:string}[]};

// Management side: for a worker with an open advance, show its details and deduct an amount from the CURRENT unpaid production dues.
// Non-cash: the order cost stays the full production cost, the advance goes down, custody is untouched.
export function AdvanceDirectDeduct({employeeId,onDone}:{employeeId:string;onDone?:()=>void}){
 const [info,setInfo]=useState<Info|null>(null),[open,setOpen]=useState(false),[advanceId,setAdvanceId]=useState(""),[amount,setAmount]=useState(""),[busy,setBusy]=useState(false),[err,setErr]=useState(""),[ok,setOk]=useState("");
 const load=useCallback(async()=>{try{const r=await api<{data:Info}>("/api/advances/dues-info/"+employeeId);setInfo(r.data);setAdvanceId(x=>r.data.advances.some(a=>a.id===x)?x:r.data.advances[0]?.id||"")}catch{setInfo(null)}},[employeeId]);
 useEffect(()=>{setOpen(false);setOk("");setErr("");setAmount("");void load()},[load]);
 if(!info||info.advances.length===0)return null;
 const adv=info.advances.find(a=>a.id===advanceId)||info.advances[0];
 async function deduct(){
  const n=Number(norm(amount));
  if(!Number.isFinite(n)||n<=0){setErr("اكتب مبلغًا صحيحًا");return}
  if(!window.confirm("خصم "+formatMoney(n)+" ج.م من مستحقات الإنتاج الحالية لحساب السلفة "+adv.code+"؟ لا يتحرك نقد ولا عهدة.")) return;
  setBusy(true);setErr("");setOk("");
  try{const r=await api<{data:{remaining:number}}>("/api/advances/"+adv.id+"/repay-from-dues",{method:"POST",body:JSON.stringify({amount:n})});setOk("تم الخصم. المتبقي من السلفة "+formatMoney(r.data.remaining)+" ج.م");setAmount("");await load();onDone?.()}
  catch(e){setErr(e instanceof Error?e.message:"تعذر الخصم")}finally{setBusy(false)}
 }
 return <>
  <button type="button" className="secondary-btn" onClick={()=>setOpen(o=>!o)}>{open?"إخفاء تفاصيل السلفة":"تفاصيل السلفة ("+info.advances.length+" مفتوحة)"}</button>
  {open&&<div style={{flexBasis:"100%",marginTop:8,padding:"14px 16px",border:"1px solid var(--line, #e2e8f0)",borderRadius:12,background:"var(--surface-soft, #f8fafc)"}}>
   <h3 className="card-title" style={{fontSize:15,margin:"0 0 10px"}}>تفاصيل السلفة والخصم من المستحقات</h3>
   <div className="payment-grid">
    {info.advances.length>1&&<label>السلفة<select value={adv.id} onChange={e=>setAdvanceId(e.target.value)}>{info.advances.map(a=><option key={a.id} value={a.id}>{a.code} — متبقي {formatMoney(Number(a.outstanding))}</option>)}</select></label>}
    <label>السلفة المفتوحة<input readOnly value={adv.code+" — الأصلي "+formatMoney(Number(adv.amount))+" ج.م"}/></label>
    <label>المتبقي من السلفة (ج.م)<input readOnly value={formatMoney(Number(adv.outstanding))}/></label>
    <label>مستحقات الإنتاج المتاحة الآن (ج.م)<input readOnly value={formatMoney(info.availableDues)}/></label>
    <label>المبلغ المخصوم من المستحقات (ج.م)<input type="text" inputMode="decimal" value={amount} onChange={e=>setAmount(e.target.value)} placeholder="مثال: ٥٠٠"/></label>
   </div>
   <div className="form-hint" style={{margin:"8px 0"}}>الخصم يُسدد من مستحقات الإنتاج (الأقدم أولًا)، تكلفة الطلبية تفضل كاملة، السلفة تقل، والعهدة لا تتأثر.</div>
   <div className="form-actions"><button type="button" className="primary-button" disabled={busy||!amount||info.availableDues<=0} onClick={()=>void deduct()}>{busy?"جارٍ الخصم...":"خصم من المستحقات لحساب السلفة"}</button></div>
   {err&&<div className="alert error" style={{marginTop:8}}>{err}</div>}
   {ok&&<div className="alert success" style={{marginTop:8}}>{ok}</div>}
  </div>}
 </>
}
