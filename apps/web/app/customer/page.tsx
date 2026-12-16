"use client";

import {FormEvent,useEffect,useMemo,useState} from "react";
import {api,ApiError,notifyApiSessionChanged} from "../../lib/api";
import {LineTrend} from "../../components/dashboard-charts";
import {dayOnly,orderStatusLabel} from "../../components/customer-order-view";
import {formatQuantity} from "../../lib/format";

type Stats={total:number;inProgress:number;delivered:number;late:number};
type OrderRow={code:string;orderName:string;status:string;orderDate:string|null;dueDate:string|null;progress:{required:number;delivered:number;percent:number};late:boolean};
type ProductRow={productName:string;ordered:number;delivered:number;remaining:number};
type WeekRow={week:string;quantity:number};
type ActivityRow={kind:string;detail:string;reference:string|null;happenedAt:string;orderCode:string|null;orderName:string|null};
type Dashboard={stats:Stats;orders:OrderRow[];products:ProductRow[];weekly:WeekRow[];activity:ActivityRow[]};
type Message={id:string;body:string;author_kind:"CUSTOMER"|"STAFF";created_at:string;order_code:string|null};

const percentText=(value:number)=>Math.max(0,Math.min(100,value)).toLocaleString("ar-EG",{maximumFractionDigits:1})+"٪";
const when=(value:string)=>new Date(value).toLocaleString("ar-EG",{dateStyle:"medium",timeStyle:"short"});
const activityText=(row:ActivityRow)=>{
 if(row.kind==="order")return `تم فتح طلبية ${row.orderName??row.reference??""}`;
 if(row.kind==="delivery")return row.detail==="RELEASED"?`تم تسليم شحنة على ${row.orderName??row.orderCode??"طلبيتك"}`:`إذن تسليم جاهز على ${row.orderName??row.orderCode??"طلبيتك"}`;
 if(row.kind==="message")return row.detail==="STAFF"?"رد جديد من فريق المصنع":"رسالة جديدة منك";
 return "تحديث";
};

export default function CustomerPortalPage(){
 const [data,setData]=useState<Dashboard|null>(null);
 const [messages,setMessages]=useState<Message[]>([]);
 const [error,setError]=useState("");
 const [linkRequired,setLinkRequired]=useState(false);
 const [draft,setDraft]=useState("");
 const [sending,setSending]=useState(false);
 const [sent,setSent]=useState("");

 useEffect(()=>{let alive=true;
  Promise.all([
   api<{data:Dashboard}>("/api/customer-portal/dashboard"),
   api<{data:Message[]}>("/api/customer-portal/messages")
  ]).then(([dashboard,messagesResult])=>{if(!alive)return;setData(dashboard.data);setMessages(messagesResult.data)})
   .catch(err=>{if(!alive)return;
    if(err instanceof ApiError&&err.status===401){window.location.replace("/login?next=/customer");return}
    if(err instanceof ApiError&&err.code==="CUSTOMER_LINK_REQUIRED"){setLinkRequired(true);return}
    setError(err instanceof Error?err.message:"تعذر تحميل بياناتك")});
  return()=>{alive=false}},[]);

 const trend=useMemo(()=>{
  const weeks=data?.weekly??[];
  const labels:string[]=[];
  const values:number[]=[];
  for(let i=7;i>=0;i-=1){
   const date=new Date();date.setDate(date.getDate()-i*7);
   const key=date.toISOString().slice(0,10);
   const hit=weeks.find(week=>week.week<=key&&key<new Date(new Date(week.week).getTime()+7*86400000).toISOString().slice(0,10));
   labels.push(date.toLocaleDateString("ar-EG",{day:"numeric",month:"short"}));
   values.push(hit?hit.quantity:0);
  }
  return labels.map((label,index)=>({label,value:values[index]}));
 },[data]);

 async function send(event:FormEvent){
  event.preventDefault();
  const body=draft.trim();
  if(!body)return;
  setSending(true);setError("");setSent("");
  try{
   const created=await api<{data:{id:string;body:string;created_at:string}}>("/api/customer-portal/messages",{method:"POST",body:JSON.stringify({body})});
   setMessages(current=>[{...created.data,author_kind:"CUSTOMER",order_code:null},...current]);
   setDraft("");setSent("تم إرسال رسالتك لفريق المصنع.");
  }catch(err){setError(err instanceof Error?err.message:"تعذر إرسال الرسالة")}
  finally{setSending(false)}
 }

 async function logout(){
  notifyApiSessionChanged("logout");
  await api("/api/auth/logout",{method:"POST"}).catch(()=>{});
  window.location.replace("/login");
 }

 const stats=data?.stats;

 return <main className="main cp-public cp-dashboard">
  <header className="cp-public-head cp-dash-head">
   <div className="cp-public-brand"><img src="/tezkar-logo.png" alt="تذكار"/><div><strong>تذكار</strong><span>بوابة العميل</span></div></div>
   <div className="cp-dash-actions">
    <button type="button" className="secondary-btn cp-no-print" onClick={()=>window.print()}>طباعة</button>
    <button type="button" className="secondary-btn cp-no-print" onClick={()=>void logout()}>تسجيل الخروج</button>
   </div>
  </header>

  <section className="content">
   {error&&<div className="alert error">{error}</div>}
   {linkRequired&&<div className="card cp-public-error"><h1>الحساب غير مرتبط بعميل</h1><p>اطلب من إدارة المصنع ربط حسابك باسمك، وبعدها هتلاقي طلبياتك ورسايلك هنا.</p></div>}
   {!data&&!linkRequired&&!error&&<div className="card cp-loading">جارٍ تحميل بياناتك…</div>}

   {data&&<>
    <div className="stats cp-stats">
     <article className="card stat"><div className="stat-label">إجمالي طلبياتي</div><div className="stat-value">{formatQuantity(stats?.total??0,0)}</div><div className="stat-note">مسجلة باسمك</div></article>
     <article className="card stat neutral"><div className="stat-label">قيد التنفيذ</div><div className="stat-value">{formatQuantity(stats?.inProgress??0,0)}</div><div className="stat-note">شغالة في المصنع</div></article>
     <article className="card stat accent"><div className="stat-label">تم التسليم</div><div className="stat-value">{formatQuantity(stats?.delivered??0,0)}</div><div className="stat-note">مكتملة بالكامل</div></article>
     <article className={"card stat"+(stats?.late?" warning":"")}><div className="stat-label">متأخر</div><div className="stat-value">{formatQuantity(stats?.late??0,0)}</div><div className="stat-note">تجاوزت موعد التسليم</div></article>
    </div>

    <div className="cp-dash-grid">
     <section className="card cp-dash-chart">
      <div className="card-header"><div><h2 className="card-title">التسليم على مدار الأسابيع</h2><div className="form-hint">الكميات اللي استلمتها آخر ٨ أسابيع.</div></div></div>
      <LineTrend data={trend} color="#1d4ed8"/>
     </section>

     <section className="card">
      <div className="card-header"><div><h2 className="card-title">المتبقي لكل منتج</h2><div className="form-hint">المستلم من إجمالي المطلوب في كل طلبياتك.</div></div></div>
      <div className="cp-bars">
       {data.products.length?data.products.map(product=>{
        const percent=Math.round((product.delivered/Math.max(1,product.ordered))*100);
        return <div className="cp-bar-row" key={product.productName}>
         <div className="cp-bar-head"><strong>{product.productName}</strong><span>{formatQuantity(product.delivered,0)} / {formatQuantity(product.ordered,0)}</span></div>
         <div className="cp-bar-track"><div className="cp-bar-fill" style={{width:Math.min(100,percent)+"%"}}/></div>
         <div className="cp-bar-foot"><span>متبقي {formatQuantity(product.remaining,0)}</span><span>{percentText(percent)}</span></div>
        </div>}) : <div className="empty">مفيش منتجات مسجلة على طلبياتك بعد.</div>}
      </div>
     </section>
    </div>

    <div className="cp-dash-grid">
     <section className="card">
      <div className="card-header"><div><h2 className="card-title">طلبياتي</h2><div className="form-hint">اضغط على الطلبية لمتابعة كل منتج وأذون التسليم.</div></div><span className="count-badge">{data.orders.length}</span></div>
      <div className="cp-order-grid cp-order-grid-inline">
       {data.orders.length?data.orders.map(order=>{
        const percent=Math.max(0,Math.min(100,order.progress.percent));
        return <a className={"cp-order-card"+(order.late?" cp-order-late":"")} href={"/customer/"+encodeURIComponent(order.code)} key={order.code}>
         <div className="cp-order-card-head">
          <div><span className="cp-kicker mono">{order.code}</span><h3>{order.orderName}</h3></div>
          <span className={"cp-chip cp-chip-"+order.status.toLowerCase()}>{orderStatusLabel(order.status)}</span>
         </div>
         <div className="cp-progress"><div className="cp-progress-fill" style={{width:percent+"%"}}/></div>
         <div className="cp-order-card-foot"><b>{percentText(percent)}</b><span>المُسلَّم: <bdi>{formatQuantity(order.progress.delivered,0)}</bdi> / <bdi>{formatQuantity(order.progress.required,0)}</bdi></span></div>
         <div className="cp-order-card-dates"><span>موعد التسليم: <bdi>{dayOnly(order.dueDate)}</bdi></span>{order.late?<span className="cp-late-flag">تجاوزت الموعد</span>:<span className="cp-open">عرض التفاصيل ‹</span>}</div>
        </a>}) : <div className="empty">لا توجد طلبيات مسجلة باسمك حتى الآن.</div>}
      </div>
     </section>

     <section className="card">
      <div className="card-header"><div><h2 className="card-title">آخر التحديثات</h2><div className="form-hint">حركة طلبياتك ورسايلك في مكان واحد.</div></div></div>
      <ul className="cp-activity">
       {data.activity.length?data.activity.map((row,index)=><li key={index} className={"cp-activity-"+row.kind}>
        <span className="cp-activity-dot"/>
        <div><strong>{activityText(row)}</strong><small>{when(row.happenedAt)}</small></div>
       </li>):<li className="empty">مفيش تحديثات بعد.</li>}
      </ul>
     </section>
    </div>

    <section className="card cp-messages">
     <div className="card-header"><div><h2 className="card-title">رسالة لفريق المصنع</h2><div className="form-hint">رسالتك بتوصل للمسؤولين اللي عندهم صلاحية متابعتها، والرد بيظهر هنا.</div></div></div>
     <form className="cp-composer" onSubmit={send}>
      <textarea value={draft} onChange={event=>setDraft(event.target.value)} placeholder="اكتب استفسارك عن الطلبية أو موعد التسليم" rows={3} maxLength={2000}/>
      <div className="cp-composer-actions">
       <span className="form-hint">{draft.trim().length}/٢٠٠٠</span>
       <button className="primary-button" disabled={sending||!draft.trim()}>{sending?"جارٍ الإرسال…":"إرسال"}</button>
      </div>
     </form>
     {sent&&<div className="alert success cp-messages-note">{sent}</div>}
     <ul className="cp-thread">
      {messages.length?messages.map(message=><li key={message.id} className={"cp-bubble cp-bubble-"+message.author_kind.toLowerCase()}>
       <div className="cp-bubble-head"><strong>{message.author_kind==="STAFF"?"فريق المصنع":"أنت"}</strong><span>{when(message.created_at)}</span></div>
       <p>{message.body}</p>
       {message.order_code&&<span className="cp-bubble-order mono">{message.order_code}</span>}
      </li>):<li className="empty">مفيش رسايل لسه. أول رسالة تبعتها هتوصل لفريق المصنع.</li>}
     </ul>
    </section>
   </>}
  </section>
 </main>;
}
