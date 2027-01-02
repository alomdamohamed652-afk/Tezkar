"use client";
import {useEffect,useMemo,useState} from "react";
import Link from "next/link";
import {api,ApiError} from "../../lib/api";
import {Sidebar} from "../../components/sidebar";
import {formatMoney,formatQuantity} from "../../lib/format";
import {AnimatedNumber,FadeIn} from "../../components/motion-kit";

type Summary={production:{quantity:string;entries:number};stock:{lines:number;quantity:string;value:string};pendingProduction?:number;canViewMoney?:boolean};
type Sample={id:string;code:string;status:string;quantity:string|number;produced_quantity:string|number;ready_quantity:string|number;customer_name:string;product_name:string|null;item_name:string|null;due_date:string|null};
type Note={id:string;code:string;destination:string;status:string;created_at:string;released_at?:string|null;order_code?:string|null};
type ProductionRow={id:string;code:string;employee_name:string|null;employee_id?:string|null;product_name:string;quantity:string|number;work_date:string;status:string};
type PayrollEmployee={id:string;salary_profile_id:string|null};
type Order={id:string;code:string;order_name:string|null;customer_name:string|null;status:string;due_date?:string|null;ordered_quantity?:string|number;produced_quantity?:string|number;achieved_quantity?:string|number;completed_quantity?:string|number;delivered_quantity?:string|number;remaining_quantity?:string|number};

const orderStatus:Record<string,string>={DRAFT:"مسودة",PLANNED:"مخططة",IN_PROGRESS:"قيد التنفيذ",COMPLETED:"منتهية",CANCELLED:"ملغاة"};
const sampleStatus:Record<string,string>={PENDING_APPROVAL:"بانتظار موافقة",IN_PROGRESS:"قيد التجهيز",DELIVERED:"تم التسليم",CANCELLED:"ملغاة"};
const num=(value:unknown)=>Number(value??0);

export default function ManagementPage(){
 const [summary,setSummary]=useState<Summary|null>(null);
 const [samples,setSamples]=useState<Sample[]>([]);
 const [notes,setNotes]=useState<Note[]>([]);
 const [orders,setOrders]=useState<Order[]>([]);
 const [production,setProduction]=useState<ProductionRow[]>([]);
 const [payrollEmployees,setPayrollEmployees]=useState<PayrollEmployee[]>([]);
 const [error,setError]=useState("");

 useEffect(()=>{
  let alive=true;
  (async()=>{
   try{
    const soft=<T,>(promise:Promise<{data:T}>)=>promise.catch(()=>({data:[] as unknown as T}));
    const [summaryResult,sampleResult,noteResult,orderResult,productionResult,payrollResult]=await Promise.all([
     api<{data:Summary}>("/api/dashboard/summary"),
     api<{data:Sample[]}>("/api/samples"),
     api<{data:Note[]}>("/api/delivery-permissions"),
     api<{data:Order[]}>("/api/orders"),
     soft(api<{data:ProductionRow[]}>("/api/production?limit=20&status=APPROVED")),
     soft(api<{data:PayrollEmployee[]}>("/api/payroll/employees"))
    ]);
    if(!alive)return;
    setSummary(summaryResult.data);setSamples(sampleResult.data||[]);setNotes(noteResult.data||[]);setOrders(orderResult.data||[]);
    setProduction(productionResult.data||[]);setPayrollEmployees(payrollResult.data||[]);
   }catch(err){
    if(err instanceof ApiError&&err.status===401){window.location.replace("/login?next=/management");return}
    if(alive)setError(err instanceof Error?err.message:"تعذر تحميل بيانات الإدارة");
   }
  })();
  return ()=>{alive=false};
 },[]);

 const pendingSamples=useMemo(()=>samples.filter(sample=>sample.status!=="DELIVERED"&&sample.status!=="CANCELLED"),[samples]);
 const readyNotes=useMemo(()=>notes.filter(note=>note.status==="READY"),[notes]);
 // «تم تسليم» counts the notes that actually left the warehouse today, and «متأخر» counts the
 // orders whose due day passed while they are still open — the two numbers a manager asks for.
 const deliveredToday=useMemo(()=>{
  const today=new Date().toDateString();
  return notes.filter(note=>note.status==="RELEASED"&&note.released_at&&new Date(note.released_at).toDateString()===today).length;
 },[notes]);
 const lateDeliveries=useMemo(()=>{
  const today=new Date(new Date().toDateString()).getTime();
  return orders.filter(order=>["PLANNED","IN_PROGRESS"].includes(order.status)&&order.due_date&&new Date(order.due_date).getTime()<today).length;
 },[orders]);
 // Every order gets its own card, not a table row: the running ones first, then the planned
 // ones, then what is finished, so the board reads like the order itself.
 const orderCards=useMemo(()=>{
  const rank:Record<string,number>={IN_PROGRESS:0,PLANNED:1,DRAFT:2,COMPLETED:3,CANCELLED:4};
  return orders.filter(order=>order.status!=="CANCELLED").slice().sort((a,b)=>(rank[a.status]??5)-(rank[b.status]??5)).slice(0,24);
 },[orders]);
 // «قيد التنفيذ» is the work in hand: running and planned orders. Finished ones get their own
 // panel, so a manager never has to scroll past a wall of completed orders to find today's work.
 const runningOrders=useMemo(()=>orderCards.filter(order=>order.status==="IN_PROGRESS"||order.status==="PLANNED"||order.status==="DRAFT"),[orderCards]);
 const finishedOrders=useMemo(()=>orderCards.filter(order=>order.status==="COMPLETED"),[orderCards]);
 // The same production list, split by how the person is paid: a monthly employee has a salary
 // profile, a piece worker does not. Both sections are the latest records, newest first.
 const staffProduction=useMemo(()=>{
  const salaried=new Set(payrollEmployees.filter(employee=>employee.salary_profile_id).map(employee=>employee.id));
  return production.filter(entry=>entry.employee_id&&salaried.has(entry.employee_id)).slice(0,6);
 },[production,payrollEmployees]);
 const workerProduction=useMemo(()=>{
  const salaried=new Set(payrollEmployees.filter(employee=>employee.salary_profile_id).map(employee=>employee.id));
  return production.filter(entry=>!entry.employee_id||!salaried.has(entry.employee_id)).slice(0,6);
 },[production,payrollEmployees]);

 return <div className="app-shell"><Sidebar active="/management"/><main className="main"><div className="content mgmt">
  <header className="mgmt-head">
   <div>
    <h1 className="page-title">الإدارة العامة</h1>
    <p className="page-subtitle">التشغيل كله في شاشة واحدة: الإنتاج والتسليمات والعينات والمخزون، والأذونات المستنية قرارك</p>
   </div>
   <span className="mgmt-date">{new Date().toLocaleDateString("ar-EG",{weekday:"long",day:"numeric",month:"long",year:"numeric"})}</span>
  </header>

  {error&&<div className="alert error">{error}</div>}

  <FadeIn><div className="mgmt-strips">
   <section className="mgmt-strip" aria-label="شريط الإنتاج">
    <div className="mgmt-strip-head"><h2 className="mgmt-strip-title">شريط الإنتاج</h2><span className="mgmt-strip-hint">شغل النهاردة</span></div>
    <section className="stats mgmt-kpis">
     <article className="card stat mgmt-kpi kpi-primary"><div className="mgmt-kpi-top"><span className="stat-label">إنتاج اليوم</span></div><div className="stat-value">{summary?<AnimatedNumber value={num(summary.production.quantity)}/>:"—"}</div><span className="stat-note">كمية معتمدة</span></article>
     <article className="card stat mgmt-kpi kpi-accent"><div className="mgmt-kpi-top"><span className="stat-label">معتمد</span></div><div className="stat-value">{summary?<AnimatedNumber value={num(summary.production.entries)}/>:"—"}</div><span className="stat-note">سجل إنتاج</span></article>
     <article className="card stat mgmt-kpi kpi-warning"><div className="mgmt-kpi-top"><span className="stat-label">مستني مراجعة</span></div><div className="stat-value">{summary?<AnimatedNumber value={num(summary.pendingProduction)}/>:"—"}</div><span className="stat-note">سجل معلق</span></article>
    </section>
   </section>
   <section className="mgmt-strip" aria-label="شريط التسليم">
    <div className="mgmt-strip-head"><h2 className="mgmt-strip-title">شريط التسليم</h2><span className="mgmt-strip-hint">أذون ومواعيد</span></div>
    <section className="stats mgmt-kpis">
     <article className="card stat mgmt-kpi kpi-neutral"><div className="mgmt-kpi-top"><span className="stat-label">أذون جاهزة للخروج</span></div><div className="stat-value"><AnimatedNumber value={readyNotes.length}/></div><span className="stat-note">بانتظار الخروج</span></article>
     <article className="card stat mgmt-kpi kpi-primary"><div className="mgmt-kpi-top"><span className="stat-label">تم تسليم</span></div><div className="stat-value"><AnimatedNumber value={deliveredToday}/></div><span className="stat-note">إذن خرج النهاردة</span></article>
     <article className="card stat mgmt-kpi kpi-warning"><div className="mgmt-kpi-top"><span className="stat-label">متأخر</span></div><div className="stat-value"><AnimatedNumber value={lateDeliveries}/></div><span className="stat-note">طلبية عدّت ميعادها</span></article>
    </section>
   </section>
  </div></FadeIn>

  <div className="mgmt-board">
   <section className="card mgmt-panel mgmt-panel-orders">
    <div className="card-header mgmt-panel-head">
     <div className="mgmt-panel-title"><h2 className="card-title">الطلبيات قيد التنفيذ</h2><span className="mgmt-count">{formatQuantity(runningOrders.length)} طلبية</span></div>
     <Link href="/orders" className="mgmt-link">كل الطلبيات ←</Link>
    </div>
    <div className="card-body mgmt-orders">
     {runningOrders.map(order=>{
      const ordered=num(order.ordered_quantity);
      const produced=num(order.produced_quantity??order.achieved_quantity??order.completed_quantity);
      const delivered=num(order.delivered_quantity);
      // Two separate gaps: what is still missing from the plan, and what is still undelivered.
      const remainingProduction=Math.max(0,ordered-produced);
      const remainingDelivery=Math.max(0,ordered-delivered);
      const percent=ordered>0?Math.min(100,Math.round((produced/ordered)*100)):0;
      // due_date arrives either as a plain day or as a full timestamp, and an unparseable one used
      // to print "متبقي — يوم"; keep the day count honest instead.
      const dueAt=order.due_date?new Date(order.due_date.length>10?order.due_date:order.due_date+"T12:00:00").getTime():NaN;
      const daysLeft=Number.isNaN(dueAt)?null:Math.round((dueAt-Date.now())/86400000);
      const late=order.status!=="COMPLETED"&&daysLeft!==null&&daysLeft<0;
      const done=order.status==="COMPLETED"||percent>=100;
      const badge=late?"is-late":done?"is-ok":order.status==="IN_PROGRESS"?"is-info":"is-muted";
      return <Link key={order.id} href={"/orders/"+order.id} className={"mgmt-order"+(late?" is-late":"")+(done?" is-done":"")}>
       <div className="mgmt-order-top">
        <strong className="mgmt-order-name">{order.order_name||order.code}</strong>
        <span className={"mgmt-badge "+badge}>{late?"متأخرة":order.status==="COMPLETED"?"منتهية":percent>=100?"الإنتاج تم":orderStatus[order.status]||order.status}</span>
       </div>
       <div className="mgmt-order-meta"><span>{order.customer_name||"—"}</span><span className="mgmt-sep">·</span><bdi className="mgmt-code">{order.code}</bdi></div>
       <div className="mgmt-order-figures">
        <div><span>المطلوبة</span><b><AnimatedNumber value={ordered}/></b></div>
        <div><span>تم إنتاج</span><b><AnimatedNumber value={produced}/></b></div>
        <div><span>تم تسليم</span><b><AnimatedNumber value={delivered}/></b></div>
        <div className="is-gap"><span>متبقي إنتاج</span><b><AnimatedNumber value={remainingProduction}/></b></div>
        <div className="is-gap"><span>متبقي تسليم</span><b><AnimatedNumber value={remainingDelivery}/></b></div>
       </div>
       <div className="mgmt-progress-row">
        <div className="mgmt-progress" role="progressbar" aria-label={"نسبة إنجاز "+(order.order_name||order.code)} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}><i className={done?"is-ok":late?"is-late":"is-open"} style={{width:percent+"%"}}/></div>
        <span className="mgmt-percent" dir="ltr">{formatQuantity(percent)}٪</span>
       </div>
       <div className="mgmt-order-foot">
        <span className={"mgmt-order-days"+(late?" is-late":done?" is-ok":"")}>{order.status==="COMPLETED"?"خلصت":late?`متأخر ${formatQuantity(Math.abs(daysLeft!))} يوم`:percent>=100?"الإنتاج تم · باقي التسليم":daysLeft===null?"مفيش ميعاد محدد":`متبقي ${formatQuantity(daysLeft)} يوم`}</span>
        <span className="mgmt-open">التفاصيل ←</span>
       </div>
      </Link>;
     })}
     {!runningOrders.length&&<p className="mgmt-empty">مفيش طلبيات قيد التنفيذ دلوقتي.</p>}
    </div>
   </section>

   <section className="card mgmt-panel">
    <div className="card-header mgmt-panel-head">
     <div className="mgmt-panel-title"><h2 className="card-title">الطلبيات المنتهية</h2><span className="mgmt-count">{formatQuantity(finishedOrders.length)} طلبية</span></div>
     <Link href="/orders" className="mgmt-link">كل الطلبيات ←</Link>
    </div>
    <div className="card-body mgmt-list">
     {finishedOrders.map(order=>{
      const ordered=num(order.ordered_quantity);
      const produced=num(order.produced_quantity??order.achieved_quantity??order.completed_quantity);
      const delivered=num(order.delivered_quantity);
      return <Link key={order.id} href={"/orders/"+order.id} className="mgmt-row">
       <span className="mgmt-row-main"><strong>{order.order_name||order.code}</strong><span className="mgmt-row-sub">{order.customer_name||"—"} · <bdi>{order.code}</bdi></span></span>
       <span className="mgmt-row-side"><b>إنتاج <bdi>{formatQuantity(produced)}</bdi> من <bdi>{formatQuantity(ordered)}</bdi></b><span>تسليم <bdi>{formatQuantity(delivered)}</bdi></span></span>
      </Link>;
     })}
     {!finishedOrders.length&&<p className="mgmt-empty">مفيش طلبيات منتهية.</p>}
    </div>
   </section>

   <div className="mgmt-side">
    <section className="card mgmt-panel">
     <div className="card-header mgmt-panel-head"><div className="mgmt-panel-title"><h2 className="card-title">آخر إنتاج الموظفين</h2></div><Link href="/staff-production" className="mgmt-link">كل السجلات ←</Link></div>
     <div className="card-body mgmt-list">
      {staffProduction.map(entry=><Link key={entry.id} href="/staff-production" className="mgmt-row">
       <span className="mgmt-row-main"><strong>{entry.employee_name||"—"}</strong><span className="mgmt-row-sub">{entry.product_name}</span></span>
       <span className="mgmt-row-side"><b><bdi>{formatQuantity(num(entry.quantity))}</bdi></b><span>{entry.work_date}</span></span>
      </Link>)}
      {!staffProduction.length&&<p className="mgmt-empty">مفيش سجلات إنتاج لموظفين لسه.</p>}
     </div>
    </section>

    <section className="card mgmt-panel">
     <div className="card-header mgmt-panel-head"><div className="mgmt-panel-title"><h2 className="card-title">آخر إنتاج العمال</h2></div><Link href="/production" className="mgmt-link">كل السجلات ←</Link></div>
     <div className="card-body mgmt-list">
      {workerProduction.map(entry=><Link key={entry.id} href="/production" className="mgmt-row">
       <span className="mgmt-row-main"><strong>{entry.employee_name||"—"}</strong><span className="mgmt-row-sub">{entry.product_name}</span></span>
       <span className="mgmt-row-side"><b><bdi>{formatQuantity(num(entry.quantity))}</bdi></b><span>{entry.work_date}</span></span>
      </Link>)}
      {!workerProduction.length&&<p className="mgmt-empty">مفيش سجلات إنتاج لعمال لسه.</p>}
     </div>
    </section>

    <section className="card mgmt-panel">
     <div className="card-header mgmt-panel-head"><div className="mgmt-panel-title"><h2 className="card-title">العينات</h2><span className="mgmt-count">{formatQuantity(pendingSamples.length)} مفتوحة</span></div><Link href="/samples" className="mgmt-link">كل العينات ←</Link></div>
     <div className="card-body mgmt-list">
      {samples.slice(0,4).map(sample=><Link key={sample.id} href={"/samples?id="+sample.id} className="mgmt-row">
       <span className="mgmt-row-main"><strong>{sample.product_name||sample.item_name||"—"}</strong><span className="mgmt-row-sub">{sample.customer_name} · {formatQuantity(sample.quantity)} · منجز {formatQuantity(sample.produced_quantity)}</span></span>
       <span className="mgmt-row-side"><span className={"mgmt-badge "+(sample.status==="DELIVERED"?"is-ok":sample.status==="PENDING_APPROVAL"?"is-info":"is-warn")}>{sampleStatus[sample.status]||sample.status}</span></span>
      </Link>)}
      {!samples.length&&<p className="mgmt-empty">مفيش عينات لسه.</p>}
     </div>
    </section>

    <section className="card mgmt-panel">
     <div className="card-header mgmt-panel-head"><div className="mgmt-panel-title"><h2 className="card-title">أذون تسليم جاهزة</h2></div><Link href="/deliveries" className="mgmt-link">كل الأذونات ←</Link></div>
     <div className="card-body mgmt-list">
      {readyNotes.slice(0,4).map(note=><Link key={note.id} href={"/deliveries?id="+note.id} className="mgmt-row">
       <span className="mgmt-row-main"><strong className="mgmt-code"><bdi>{note.code}</bdi></strong><span className="mgmt-row-sub">{note.destination}</span></span>
       <span className="mgmt-row-side"><span className="mgmt-badge is-muted">للاطلاع</span></span>
      </Link>)}
      {!readyNotes.length&&<p className="mgmt-empty">مفيش أذون جاهزة.</p>}
     </div>
    </section>
   </div>
  </div>
 </div></main></div>;
}
