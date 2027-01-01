"use client";
import {FormEvent,useCallback,useEffect,useMemo,useState} from "react";
import Link from "next/link";
import {api,ApiError} from "../../lib/api";
import {Sidebar,usePermissions} from "../../components/sidebar";
import {InlineChoices} from "../../components/inline-choices";

type Notification={id:string;type:string;title:string;message:string;entity_type:string|null;entity_id:string|null;link?:string|null;created_at:string;read_at:string|null};
type TypeRow={code:string;label:string;description:string|null;enabled:boolean};
type RoleRow={code:string;name:string};
type UserRow={id:string;username:string;name:string};

const stamp=(value:string)=>new Date(value).toLocaleString("ar-EG",{dateStyle:"medium",timeStyle:"short"});
const targetOf=(item:Notification)=>{
  if(item.link)return item.link;
  const map:Record<string,string>={order:"/orders/",sample:"/samples",delivery:"/deliveries",advance:"/advances",payment_request:"/payments",custody:"/custody",receipt:"/receipts",settlement:"/settlements-ledger"};
  const base=item.entity_type?map[item.entity_type]:null;
  if(!base)return "/notifications";
  return item.entity_id&&base.endsWith("/")?base+item.entity_id:base;
};

export default function NotificationsPage(){
 const {has}=usePermissions();
 const [tab,setTab]=useState<"list"|"prefs"|"send">(()=>{
  if(typeof window==="undefined")return "list";
  const value=new URLSearchParams(window.location.search).get("tab");
  return value==="prefs"||value==="send"?value:"list";
 });
 // Push to this device. The notification always lands in the centre; the device
 // subscription is what makes a phone buzz, so it is a visible button, not a silent default.
 const [pushState,setPushState]=useState<"unsupported"|"off"|"on"|"denied"|"unavailable">("off");
 const [pushBusy,setPushBusy]=useState(false),[pushMessage,setPushMessage]=useState("");
 const publicKeyFromEnv=process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY??"";
 function keyToBytes(base64:string){
  const padded=(base64+"=".repeat((4-base64.length%4)%4)).replace(/-/g,"+").replace(/_/g,"/");
  const raw=window.atob(padded);const bytes=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i+=1)bytes[i]=raw.charCodeAt(i);
  return bytes;
 }
 useEffect(()=>{
  if(typeof window==="undefined")return;
  if(!("serviceWorker" in navigator)||!("PushManager" in window)){setPushState("unsupported");return}
  void (async()=>{
   try{
    const registration=await navigator.serviceWorker.register("/sw.js");
    const existing=await registration.pushManager.getSubscription();
    if(existing)setPushState("on");
    const status=await api<{data:{configured:boolean;publicKey:string|null}}>("/api/push/status").catch(()=>null);
    if(!existing&&status&&!status.data.configured&&!publicKeyFromEnv)setPushState("unavailable");
   }catch{setPushState("unavailable")}
  })();
 },[]);
 async function enablePush(){
  setPushBusy(true);setPushMessage("");
  try{
   window.localStorage.removeItem("tezkar.pushOff");
   const permission=await Notification.requestPermission();
   if(permission!=="granted"){setPushState("denied");setPushMessage("المتصفح رفض الإشعارات. تقدر تسمح بيها من إعدادات الموقع.");return}
   const status=await api<{data:{configured:boolean;publicKey:string|null}}>("/api/push/status").catch(()=>null);
   const key=publicKeyFromEnv||status?.data.publicKey||"";
   if(!key){setPushState("unavailable");setPushMessage("مفاتيح VAPID مش متظبطة على السيرفر، فالإشعارات بتتسجل في المركز بس.");return}
   const registration=await navigator.serviceWorker.register("/sw.js");
   const subscription=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:keyToBytes(key)});
   const json=subscription.toJSON() as {endpoint:string;keys:{p256dh:string;auth:string}};
   await api("/api/push/subscribe",{method:"POST",body:JSON.stringify({endpoint:json.endpoint,keys:json.keys})});
   setPushState("on");setPushMessage("الإشعارات اتفعّلت على الجهاز ده.");
  }catch(e){setPushMessage(e instanceof Error?e.message:"تعذر تفعيل الإشعارات على الجهاز")}
  finally{setPushBusy(false)}
 }
 async function disablePush(){
  setPushBusy(true);setPushMessage("");
  try{
   // The switch is the one deliberate "off": it also stops the automatic question on load.
   window.localStorage.setItem("tezkar.pushOff","1");
   const registration=await navigator.serviceWorker.getRegistration("/sw.js");
   const subscription=await registration?.pushManager.getSubscription();
   if(subscription){await api("/api/push/unsubscribe",{method:"POST",body:JSON.stringify({endpoint:subscription.endpoint})}).catch(()=>null);await subscription.unsubscribe()}
   setPushState("off");setPushMessage("الإشعارات اتوقفت على الجهاز ده.");
  }catch(e){setPushMessage(e instanceof Error?e.message:"تعذر إيقاف الإشعارات")}
  finally{setPushBusy(false)}
 }
 const [items,setItems]=useState<Notification[]>([]);
 const [types,setTypes]=useState<TypeRow[]>([]);
 const [unread,setUnread]=useState(0);
 const [type,setType]=useState("");
 const [read,setRead]=useState<"all"|"unread"|"read">("all");
 const [error,setError]=useState(""),[notice,setNotice]=useState("");
 const [busy,setBusy]=useState(false);
 const [roles,setRoles]=useState<RoleRow[]>([]);
 const [userQuery,setUserQuery]=useState(""),[userResults,setUserResults]=useState<UserRow[]>([]);
 const [audience,setAudience]=useState<"ALL"|"ROLE"|"USER">("ALL");
 const [roleCode,setRoleCode]=useState(""),[userId,setUserId]=useState("");
 const [count,setCount]=useState<number|null>(null);
 const [title,setTitle]=useState(""),[message,setMessage]=useState(""),[link,setLink]=useState("");
 const canBroadcast=has("notifications.broadcast");

 const loadTypes=useCallback(async()=>{
  try{const result=await api<{data:TypeRow[]}>("/api/notifications/types");setTypes(result.data)}catch{setTypes([])}
 },[]);

 const load=useCallback(async()=>{
  try{
   const params=new URLSearchParams();
   if(type)params.set("type",type);
   if(read!=="all")params.set("read",read);
   const result=await api<{data:Notification[];unreadCount:number}>("/api/notifications"+(params.toString()?"?"+params:""));
   setItems(result.data);setUnread(Number(result.unreadCount??0));setError("");
  }catch(err){
   if(err instanceof ApiError&&err.status===401){window.location.replace("/login?next=/notifications");return}
   setError(err instanceof Error?err.message:"تعذر تحميل الإشعارات");
  }
 },[type,read]);

 // Opening the centre marks everything read, so the bell is quiet when the user leaves.
 const markAllRead=useCallback(async()=>{
  try{await api("/api/notifications/read-all",{method:"POST",body:JSON.stringify({})});setUnread(0);setItems(list=>list.map(item=>({...item,read_at:item.read_at??new Date().toISOString()})))}catch{ /* a failed read-mark leaves the item unread; the next load corrects it */ }
 },[]);

 useEffect(()=>{void loadTypes()},[loadTypes]);
 useEffect(()=>{
  void (async()=>{await load();await markAllRead()})();
 },[load,markAllRead]);
 useEffect(()=>{
  if(!canBroadcast)return;
  void api<{data:{roles:RoleRow[]}}>("/api/notifications/audiences").then(result=>setRoles(result.data.roles)).catch(()=>setRoles([]));
 },[canBroadcast]);
 useEffect(()=>{
  if(audience!=="USER"){setUserResults([]);return}
  const timer=setTimeout(()=>{void api<{data:UserRow[]}>("/api/notifications/users?q="+encodeURIComponent(userQuery)).then(result=>setUserResults(result.data)).catch(()=>setUserResults([]))},250);
  return ()=>clearTimeout(timer);
 },[audience,userQuery]);
 useEffect(()=>{
  if(!canBroadcast)return;
  const params=new URLSearchParams({kind:audience});
  if(audience==="ROLE"&&roleCode)params.set("roleCode",roleCode);
  if(audience==="USER"&&userId)params.set("userId",userId);
  void api<{data:{count:number}}>("/api/notifications/recipients?"+params.toString()).then(result=>setCount(Number(result.data.count))).catch(()=>setCount(null));
 },[audience,roleCode,userId,canBroadcast]);

 async function toggleType(row:TypeRow){
  const next=!row.enabled;
  setTypes(list=>list.map(item=>item.code===row.code?{...item,enabled:next}:item));
  try{
   await api("/api/notifications/preferences",{method:"PUT",body:JSON.stringify({preferences:[{type:row.code,enabled:next}]})});
   setNotice("تم حفظ التفضيلات");
  }catch(err){
   setTypes(list=>list.map(item=>item.code===row.code?{...item,enabled:!next}:item));
   setError(err instanceof Error?err.message:"تعذر حفظ التفضيلات");
  }
 }

 async function sendBroadcast(event:FormEvent){
  event.preventDefault();
  if(busy)return;
  setBusy(true);setError("");setNotice("");
  try{
   const result=await api<{data:{recipients:number;created:number;pushed:number}}>("/api/notifications/broadcast",{method:"POST",body:JSON.stringify({
    title:title.trim(),message:message.trim(),link:link.trim()||undefined,
    audience:{kind:audience,roleCode:audience==="ROLE"?roleCode:undefined,userId:audience==="USER"?userId:undefined}
   })});
   setNotice("اتبعث لـ"+result.data.recipients+" مستخدم (اتسجل "+result.data.created+" إشعار، push "+result.data.pushed+")");
   setTitle("");setMessage("");setLink("");
   await load();
  }catch(err){
   setError(err instanceof Error?err.message:"تعذر إرسال الإشعار");
  }finally{setBusy(false)}
 }

 const typeOptions=useMemo(()=>types.map(row=>({code:row.code,label:row.label})),[types]);

 return <div className="app-shell"><Sidebar active="/notifications"/><main className="main"><div className="content">
  <div className="topbar"><div><h1 className="page-title">الإشعارات</h1><p className="page-subtitle">كل إشعاراتك في مكان واحد، وكل نوع تقدر توقفه أو تشغله</p></div>
   <div className="pill muted">{unread>0?unread+" غير مقروء":"كله مقروء"}</div></div>

  {error&&<div className="alert error">{error}</div>}
  {notice&&<div className="alert success">{notice}</div>}

  <div className="tabs" style={{display:"flex",gap:8,marginBottom:16}}>
   <button type="button" className={tab==="list"?"primary-button":"secondary-btn"} onClick={()=>setTab("list")}>الإشعارات</button>
   <button type="button" className={tab==="prefs"?"primary-button":"secondary-btn"} onClick={()=>setTab("prefs")}>التفضيلات</button>
   {canBroadcast&&<button type="button" className={tab==="send"?"primary-button":"secondary-btn"} onClick={()=>setTab("send")}>إرسال إشعار</button>}
  </div>

  {tab==="list"&&<>
   <section className="card" style={{marginBottom:16}}>
    <div className="card-body form-grid">
     <div className="choice-field"><span className="choice-field-title">النوع</span><InlineChoices value={type} onChange={setType} options={[{value:"",label:"كل الأنواع"},...typeOptions.map(option=>({value:option.code,label:option.label}))]} searchPlaceholder="ابحث في أنواع الإشعارات" maxHeight={200}/></div>
     <div className="choice-field"><span className="choice-field-title">الحالة</span><InlineChoices value={read} onChange={value=>setRead(value as "all"|"unread"|"read")} options={[{value:"all",label:"الكل"},{value:"unread",label:"غير مقروء"},{value:"read",label:"مقروء"}]} searchPlaceholder="ابحث في الحالة" maxHeight={160}/></div>
     <div style={{display:"flex",alignItems:"flex-end",gap:8}}><button type="button" className="secondary-btn" onClick={()=>void markAllRead()}>تحديد الكل كمقروء</button></div>
    </div>
   </section>
   <section className="card">
    <div className="card-header" style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}><h2 className="card-title">كل الإشعارات</h2><span className="pill muted">{items.length} إشعار</span></div>
    <div className="card-body" style={{display:"grid",gap:8}}>
     {items.map(item=><Link key={item.id} href={targetOf(item)} style={{display:"block",textDecoration:"none",color:"inherit",border:"1px solid var(--border)",borderRadius:12,padding:"11px 13px",background:item.read_at?"var(--surface)":"var(--primary-soft)"}}>
      <div style={{display:"flex",justifyContent:"space-between",gap:10}}>
       <strong style={{fontSize:13}}>{item.title}</strong>
       <span className="form-hint">{stamp(item.created_at)}</span>
      </div>
      <div style={{fontSize:12.5,color:"var(--ink-2)",marginTop:4}}>{item.message}</div>
      <div className="form-hint" style={{marginTop:6}}>{types.find(row=>row.code===item.type)?.label||item.type}</div>
     </Link>)}
     {!items.length&&<p className="form-hint">مفيش إشعارات مطابقة.</p>}
    </div>
   </section>
  </>}

  {tab==="prefs"&&<section className="card" style={{marginBottom:16}}>
   <div className="card-header"><div><h2 className="card-title">الإشعارات على الجهاز</h2><div className="form-hint">الإشعار دايمًا بيتسجل في المركز. التفعيل هنا بيخلي الموبايل أو الكمبيوتر ده ينبهك كمان.</div></div>
    <div className="pill muted">{pushState==="on"?"مفعّلة على الجهاز":pushState==="denied"?"المتصفح رافض":pushState==="unsupported"?"المتصفح مش بيدعمها":pushState==="unavailable"?"محتاجة مفاتيح VAPID":"متوقفة"}</div></div>
   <div className="card-body">
    {pushMessage&&<div className="alert success" style={{marginBottom:12}}>{pushMessage}</div>}
    {pushState!=="unsupported"&&pushState!=="unavailable"&&<div className="form-actions">{pushState==="on"?<button type="button" className="secondary-btn" disabled={pushBusy} onClick={()=>void disablePush()}>{pushBusy?"جارٍ الإيقاف...":"إيقاف الإشعارات على الجهاز"}</button>:<button type="button" className="primary-button" disabled={pushBusy} onClick={()=>void enablePush()}>{pushBusy?"جارٍ التفعيل...":"تفعيل الإشعارات على الجهاز"}</button>}</div>}
    {(pushState==="unsupported"||pushState==="unavailable")&&<p className="form-hint">{pushState==="unsupported"?"المتصفح ده مش بيدعم إشعارات الويب. جرّب Chrome أو Safari على الموبايل.":"السيرفر لسه مظبطش مفاتيح VAPID، فالإشعارات بتتسجل في المركز بس."}</p>}
   </div>
  </section>}
  {tab==="prefs"&&<section className="card">
   <div className="card-header"><h2 className="card-title">تفضيلات الإشعارات</h2></div>
   <div className="card-body" style={{padding:0}}>
    <table className="data-table">
     <thead><tr><th>النوع</th><th>الوصف</th><th>مفعّل</th></tr></thead>
     <tbody>{types.map(row=><tr key={row.code}>
      <td>{row.label}</td>
      <td className="form-hint">{row.description||"—"}</td>
      <td><button type="button" className={row.enabled?"primary-button":"secondary-btn"} style={{minWidth:90}} onClick={()=>void toggleType(row)}>{row.enabled?"مفعّل":"موقوف"}</button></td>
     </tr>)}</tbody>
    </table>
   </div>
  </section>}

  {tab==="send"&&canBroadcast&&<section className="card">
   <div className="card-header"><h2 className="card-title">إرسال إشعار</h2></div>
   <form className="card-body form-grid" onSubmit={sendBroadcast}>
    <label style={{gridColumn:"1/-1"}}>العنوان<input value={title} onChange={e=>setTitle(e.target.value)} maxLength={160} required/></label>
    <label style={{gridColumn:"1/-1"}}>النص<textarea value={message} onChange={e=>setMessage(e.target.value)} rows={3} maxLength={2000} required/></label>
    <label style={{gridColumn:"1/-1"}}>الصفحة اللي تفتح لما يدوس <span className="optional">اختياري</span><input value={link} onChange={e=>setLink(e.target.value)} placeholder="/orders/… أو /samples"/></label>
    <div className="choice-field"><span className="choice-field-title">الجمهور</span><InlineChoices value={audience} onChange={value=>setAudience(value as "ALL"|"ROLE"|"USER")} options={[{value:"ALL",label:"الكل"},{value:"ROLE",label:"دور معين"},{value:"USER",label:"مستخدم بعينه"}]} searchPlaceholder="ابحث في الجمهور" maxHeight={160}/></div>
    {audience==="ROLE"&&<div className="choice-field"><span className="choice-field-title">الدور</span><InlineChoices value={roleCode} onChange={setRoleCode} options={[{value:"",label:"اختر الدور"},...roles.map(role=>({value:role.code,label:role.name}))]} searchPlaceholder="ابحث في الأدوار" maxHeight={200}/></div>}
    {audience==="USER"&&<><label>بحث بالاسم أو الكود<input value={userQuery} onChange={e=>setUserQuery(e.target.value)} placeholder="اسم الموظف أو اسم المستخدم"/></label>
     <div className="choice-field"><span className="choice-field-title">المستخدم</span><InlineChoices value={userId} onChange={setUserId} options={[{value:"",label:"اختر المستخدم"},...userResults.map(user=>({value:user.id,label:user.name,meta:user.username}))]} searchPlaceholder="ابحث باسم المستخدم" maxHeight={200}/></div></>}
    <div style={{display:"flex",alignItems:"flex-end",gap:10}}>
     <div className="pill muted">هيوصل لـ{count===null?"—":count} مستخدم</div>
     <button type="submit" className="primary-button" disabled={busy||!count}>{busy?"جارٍ الإرسال":"إرسال"}</button>
    </div>
   </form>
  </section>}
 </div></main></div>;
}
