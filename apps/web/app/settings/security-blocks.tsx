"use client";
import {useEffect,useState} from "react";
import {api} from "../../lib/api";

type Block={id:string;kind:"account_device"|"account"|"device";username:string|null;device_id:string|null;ip_address:string|null;reason:string;source:"auto"|"manual";level:number;created_at:string;expires_at:string;released_at:string|null;created_by_username:string|null;released_by_username:string|null};
type Data={active:Block[];recent:Block[];yourIp:{address:string;usable:boolean}};

const kindLabel:Record<Block["kind"],string>={account_device:"الحساب + الجهاز",account:"الحساب (كل الأجهزة الجديدة)",device:"الجهاز"};
const fmt=(v:string)=>new Date(v).toLocaleString("ar-EG",{timeZone:"Africa/Cairo"});
const shortDevice=(d:string|null)=>d?(d.length>14?d.slice(0,8)+"…"+d.slice(-4):d):"—";
function left(until:string){const m=Math.max(1,Math.ceil((new Date(until).getTime()-Date.now())/60000));return m>=120?Math.ceil(m/60).toLocaleString("ar-EG")+" ساعة":m.toLocaleString("ar-EG")+" دقيقة";}
function state(b:Block){return b.released_at?"تم فكه":new Date(b.expires_at)<=new Date()?"انتهى":"ساري";}

export function SecurityBlocks(){
 const [data,setData]=useState<Data|null>(null),[error,setError]=useState(""),[busy,setBusy]=useState("");
 const [showForm,setShowForm]=useState(false),[kind,setKind]=useState<"device"|"account"|"account_device">("account_device"),[username,setUsername]=useState(""),[deviceId,setDeviceId]=useState(""),[minutes,setMinutes]=useState(1440),[reason,setReason]=useState("");
 async function load(){try{const r=await api<{data:Data}>("/api/admin/security/blocks");setData(r.data);setError("");}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل قائمة الحظر");}}
 useEffect(()=>{void load();const t=setInterval(()=>void load(),30000);return()=>clearInterval(t);},[]);
 async function release(b:Block){if(!window.confirm("فك الحظر عن "+(b.username??"هذا الجهاز")+"؟"))return;setBusy(b.id);try{await api("/api/admin/security/blocks/"+b.id+"/release",{method:"POST"});await load();}catch(e){setError(e instanceof Error?e.message:"تعذر فك الحظر");}finally{setBusy("");}}
 async function create(ev:React.FormEvent){ev.preventDefault();setBusy("new");try{await api("/api/admin/security/blocks",{method:"POST",body:JSON.stringify({kind,username:username.trim()||undefined,deviceId:deviceId.trim()||undefined,minutes,reason})});setShowForm(false);setUsername("");setDeviceId("");setReason("");await load();}catch(e){setError(e instanceof Error?e.message:"تعذر إضافة الحظر");}finally{setBusy("");}}
 const field={display:"grid",gap:6,fontSize:13,fontWeight:600} as const;
 return <section className="card">
  <div className="card-header"><h2 className="card-title">الحظر وفك الحظر</h2><button type="button" className="secondary-btn" onClick={()=>setShowForm(v=>!v)}>{showForm?"إغلاق":"حظر يدوي"}</button></div>
  <p className="page-subtitle" style={{marginTop:0}}>الحظر بيتعمل تلقائي على الحساب والجهاز بعد محاولات دخول فاشلة متكررة (15 دقيقة، ثم ساعة، ثم 24 ساعة لو اتكرر). الشخص بيشوف رسالة إنه يتواصل مع مسؤول النظام. عنوان الاتصال بيتسجل للمراقبة فقط ومفيش حظر بالعنوان.</p>
  {data&&!data.yourIp.usable&&<div className="alert error">عنوان الاتصال الظاهر للسيرفر ({data.yourIp.address}) عنوان داخلي، يعني الخادم لسه مش شايف عنوان الزائر الحقيقي. الحظر على الحساب والجهاز شغال عادي.</div>}
  {error&&<div className="alert error">{error}</div>}
  {showForm&&<form onSubmit={create} style={{display:"grid",gap:14,border:"1px solid #d5deee",borderRadius:14,padding:18,marginBottom:16,background:"#fff"}}>
   <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(200px,1fr))",gap:14}}>
    <label style={field}>نوع الحظر<select value={kind} onChange={e=>setKind(e.target.value as typeof kind)}><option value="account_device">الحساب + الجهاز</option><option value="account">الحساب فقط</option><option value="device">الجهاز فقط</option></select></label>
    {kind!=="device"&&<label style={field}>اسم المستخدم<input dir="ltr" value={username} onChange={e=>setUsername(e.target.value)} required/></label>}
    {kind!=="account"&&<label style={field}>رقم الجهاز (من قائمة الأجهزة)<input dir="ltr" value={deviceId} onChange={e=>setDeviceId(e.target.value)} required/></label>}
    <label style={field}>المدة<select value={minutes} onChange={e=>setMinutes(Number(e.target.value))}><option value={60}>ساعة</option><option value={1440}>24 ساعة</option><option value={10080}>7 أيام</option></select></label>
   </div>
   <label style={field}>السبب (إجباري)<textarea rows={2} value={reason} onChange={e=>setReason(e.target.value)} required minLength={3} placeholder="مثال: محاولات دخول مشبوهة على حساب المحاسب" style={{padding:"10px 12px",border:"1px solid #cbd5e1",borderRadius:10,fontFamily:"inherit"}}/></label>
   <div style={{display:"flex",gap:10}}><button type="submit" className="primary-button" disabled={busy==="new"}>تنفيذ الحظر</button><button type="button" className="secondary-btn" onClick={()=>setShowForm(false)}>إلغاء</button></div>
  </form>}
  {!data?<div className="empty">جارٍ التحميل...</div>:data.active.length===0?<div className="empty">لا يوجد أي حظر ساري الآن.</div>:
  <div className="table-wrap"><table><thead><tr><th>النوع</th><th>الحساب</th><th>الجهاز</th><th>السبب</th><th>بدأ</th><th>المتبقي</th><th></th></tr></thead><tbody>{data.active.map(b=><tr key={b.id}>
   <td>{kindLabel[b.kind]}<div className="muted" style={{fontSize:11}}>{b.source==="auto"?"تلقائي · المرحلة "+b.level.toLocaleString("ar-EG"):"يدوي"+(b.created_by_username?" · "+b.created_by_username:"")}</div></td>
   <td dir="ltr">{b.username??"—"}</td><td dir="ltr" title={b.device_id??""}>{shortDevice(b.device_id)}{b.ip_address&&<div className="muted" style={{fontSize:11}}>{b.ip_address}</div>}</td>
   <td>{b.reason}</td><td>{fmt(b.created_at)}</td><td>{left(b.expires_at)}</td>
   <td><button type="button" className="secondary-btn" disabled={busy===b.id} onClick={()=>void release(b)}>فك الحظر</button></td></tr>)}</tbody></table></div>}
  {data&&data.recent.length>0&&<details style={{marginTop:14}}><summary style={{cursor:"pointer",fontWeight:600}}>آخر حالات منتهية أو مفكوكة ({data.recent.length.toLocaleString("ar-EG")})</summary>
   <div className="table-wrap"><table><thead><tr><th>النوع</th><th>الحساب</th><th>السبب</th><th>بدأ</th><th>الحالة</th></tr></thead><tbody>{data.recent.map(b=><tr key={b.id}><td>{kindLabel[b.kind]}</td><td dir="ltr">{b.username??"—"}</td><td>{b.reason}</td><td>{fmt(b.created_at)}</td><td>{state(b)}{b.released_by_username?" · "+b.released_by_username:""}</td></tr>)}</tbody></table></div></details>}
 </section>;
}
