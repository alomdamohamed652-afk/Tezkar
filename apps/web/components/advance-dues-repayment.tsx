"use client";

import {useCallback,useEffect,useState} from "react";
import {api} from "../lib/api";
import {formatMoney} from "../lib/format";

const statusLabel:Record<string,string>={PENDING:"قيد الاعتماد",APPROVED:"تمت الموافقة",REJECTED:"مرفوض",CANCELLED:"ملغي"};
const norm=(v:string)=>v.replace(/[٠-٩]/g,d=>String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/[٬،]/g,"").replace(/٫/g,".");

type MyData={availableDues:number;advances:{id:string;code:string;amount:string;outstanding:string}[];requests:{id:string;amount:string;status:string;requested_at:string;decision_note:string|null;advance_code:string}[]};

// Worker side: ask to pay part of an open advance from unpaid production dues. Nothing changes until management approves.
export function DuesRepaymentWorkerCard(){
 const [data,setData]=useState<MyData|null>(null);
 const [advanceId,setAdvanceId]=useState("");
 const [amount,setAmount]=useState("");
 const [err,setErr]=useState("");
 const [msg,setMsg]=useState("");
 const [busy,setBusy]=useState(false);
 const load=useCallback(async()=>{try{const r=await api<{data:MyData}>("/api/advances/dues-repayment/my");setData(r.data);setAdvanceId(x=>x||r.data.advances[0]?.id||"")}catch{setData(null)}},[]);
 useEffect(()=>{void load()},[load]);
 if(!data||(!data.advances.length&&!data.requests.length))return null;
 const adv=data.advances.find(a=>a.id===advanceId);
 const max=adv?Math.min(Number(adv.outstanding),data.availableDues):0;
 async function send(){
  setErr("");setMsg("");
  const n=Number(norm(amount));
  if(!(n>0)){setErr("اكتب مبلغ صحيح");return}
  setBusy(true);
  try{
   await api("/api/advances/dues-repayment/requests",{method:"POST",body:JSON.stringify({advanceId,amount:n})});
   setAmount("");setMsg("اتبعت الطلب للإدارة. مفيش حاجة اتخصمت لحد ما يوافقوا.");await load();
  }catch(e){setErr(e instanceof Error?e.message:"تعذر إرسال الطلب")}finally{setBusy(false)}
 }
 async function cancel(id:string){try{await api("/api/advances/dues-repayment/requests/"+id+"/cancel",{method:"POST"});await load()}catch(e){setErr(e instanceof Error?e.message:"تعذر الإلغاء")}}
 return <section className="card">
  <div className="card-header"><div><h2 className="card-title">سداد السلفة من مستحقاتي</h2><div className="form-hint">مستحقاتك غير المسددة: {formatMoney(data.availableDues)} ج.م. الخصم من أقدم إنتاج، وبعد موافقة الإدارة بس.</div></div></div>
  {err&&<div className="alert error">{err}</div>}
  {msg&&<div className="alert success">{msg}</div>}
  {data.advances.length>0&&<div className="form-grid" style={{gridTemplateColumns:"minmax(0,1fr) minmax(0,1fr) auto",alignItems:"end",padding:"12px 18px"}}>
   <label>السلفة<select value={advanceId} onChange={e=>setAdvanceId(e.target.value)}>{data.advances.map(a=><option key={a.id} value={a.id}>{a.code} - المتبقي {formatMoney(Number(a.outstanding))} ج.م</option>)}</select></label>
   <label>المبلغ (حد أقصى {formatMoney(max)} ج.م)<input inputMode="decimal" placeholder="مثال 200" value={amount} onChange={e=>setAmount(e.target.value)}/></label>
   <button type="button" className="primary-button" disabled={busy||max<=0} onClick={()=>void send()}>{busy?"جارٍ الإرسال...":"إرسال الطلب"}</button>
  </div>}
  {data.requests.length>0&&<div className="table-wrap"><table><thead><tr><th>السلفة</th><th>المبلغ</th><th>الحالة</th><th>ملاحظة</th><th></th></tr></thead><tbody>
   {data.requests.map(r=><tr key={r.id}><td>{r.advance_code}</td><td>{formatMoney(Number(r.amount))}</td><td>{statusLabel[r.status]??r.status}</td><td>{r.decision_note??""}</td><td>{r.status==="PENDING"&&<button type="button" className="secondary-btn" onClick={()=>void cancel(r.id)}>إلغاء الطلب</button>}</td></tr>)}
  </tbody></table></div>}
 </section>;
}

type Row={id:string;status:string;amount:string;requested_at:string;decision_note:string|null;employee_name:string;advance_code:string;advance_outstanding:string};

// Management side: approve books a non-cash settlement against the oldest unpaid production; reject needs a reason.
export function DuesRepaymentApprovals(){
 const [rows,setRows]=useState<Row[]>([]);
 const [err,setErr]=useState("");
 const [busy,setBusy]=useState("");
 const load=useCallback(async()=>{try{const r=await api<{data:Row[]}>("/api/advances/dues-repayment/requests?status=PENDING");setRows(r.data)}catch(e){setErr(e instanceof Error?e.message:"تعذر تحميل الطلبات")}},[]);
 useEffect(()=>{void load()},[load]);
 async function act(id:string,a:"approve"|"reject"){
  setErr("");
  let body:string|undefined;
  if(a==="reject"){const reason=window.prompt("سبب الرفض؟");if(!reason)return;body=JSON.stringify({reason})}
  else if(!window.confirm("هتتخصم القيمة من أقدم إنتاج غير مسدد للعامل وتتسجل سداد للسلفة بدون صرف نقدي. تأكيد؟"))return;
  setBusy(id);
  try{await api("/api/advances/dues-repayment/requests/"+id+"/"+a,{method:"POST",body});await load()}
  catch(e){setErr(e instanceof Error?e.message:"تعذر تنفيذ الإجراء")}finally{setBusy("")}
 }
 if(!rows.length&&!err)return null;
 return <section className="card">
  <div className="card-header"><div><h2 className="card-title">طلبات سداد السلف من المستحقات</h2><div className="form-hint">الموافقة بتسدد من أقدم إنتاج غير مسدد بدون صرف نقدي ومن غير ما تتأثر تكلفة الطلبية.</div></div></div>
  {err&&<div className="alert error">{err}</div>}
  <div className="table-wrap"><table><thead><tr><th>العامل</th><th>السلفة</th><th>المتبقي من السلفة</th><th>المبلغ المطلوب</th><th>التاريخ</th><th></th></tr></thead><tbody>
   {rows.map(r=><tr key={r.id}><td>{r.employee_name}</td><td>{r.advance_code}</td><td>{formatMoney(Number(r.advance_outstanding))}</td><td>{formatMoney(Number(r.amount))}</td><td>{new Date(r.requested_at).toLocaleDateString("ar-EG")}</td>
    <td style={{display:"flex",gap:8}}><button type="button" className="primary-button" disabled={busy===r.id} onClick={()=>void act(r.id,"approve")}>موافقة</button><button type="button" className="danger-button" disabled={busy===r.id} onClick={()=>void act(r.id,"reject")}>رفض</button></td></tr>)}
  </tbody></table></div>
 </section>;
}
