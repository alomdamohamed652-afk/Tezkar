"use client";
import {useEffect,useMemo,useState} from "react";
import Link from "next/link";
import {api,ApiError} from "../../lib/api";
import {Sidebar} from "../../components/sidebar";
import {formatMoney,formatQuantity} from "../../lib/format";

type Summary={production:{quantity:string;entries:number};stock:{lines:number;quantity:string;value:string};canViewMoney?:boolean};
type Sample={id:string;code:string;status:string;quantity:string|number;produced_quantity:string|number;ready_quantity:string|number;customer_name:string;product_name:string|null;item_name:string|null;due_date:string|null};
type Note={id:string;code:string;destination:string;status:string;created_at:string;order_code?:string|null};
type ProductionRow={id:string;code:string;employee_name:string|null;employee_id?:string|null;product_name:string;quantity:string|number;work_date:string;status:string};
type PayrollEmployee={id:string;salary_profile_id:string|null};
type Order={id:string;code:string;order_name:string|null;customer_name:string|null;status:string;due_date?:string|null;ordered_quantity?:string|number;produced_quantity?:string|number;achieved_quantity?:string|number;completed_quantity?:string|number;remaining_quantity?:string|number};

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
 // Every order gets its own card, not a table row: the running ones first, then the planned
 // ones, then what is finished, so the board reads like the order itself.
 const finished=useMemo(()=>orders.filter(order=>order.status==="COMPLETED").slice(0,6),[orders]);
 const orderCards=useMemo(()=>{
  const rank:Record<string,number>={IN_PROGRESS:0,PLANNED:1,DRAFT:2,COMPLETED:3,CANCELLED:4};
  return orders.filter(order=>order.status!=="CANCELLED").slice().sort((a,b)=>(rank[a.status]??5)-(rank[b.status]??5)).slice(0,24);
 },[orders]);
 const running=useMemo(()=>orders.filter(order=>order.status==="IN_PROGRESS").length,[orders]);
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

 return <div className="app-shell"><Sidebar active="/management"/><main className="main"><div className="content">
  <div className="topbar"><div><h1 className="page-title">الإدارة العامة</h1><p className="page-subtitle">التشغيل كله في شاشة واحدة: الإنتاج والتسليمات والعينات والمخزون، والأذونات المستنية قرارك</p></div>
   <div className="pill muted">{new Date().toLocaleDateString("ar-EG",{weekday:"long",day:"numeric",month:"long",year:"numeric"})}</div></div>

  {error&&<div className="alert error">{error}</div>}

  <div className="stats">
   <article className="card stat"><div className="stat-label">إنتاج اليوم</div><div className="stat-value">{summary?formatQuantity(summary.production.quantity):"—"}</div><div className="stat-note">{summary?formatQuantity(summary.production.entries)+" سجل إنتاج":"جارٍ التحميل"}</div></article>
   <article className="card stat accent"><div className="stat-label">أذون جاهزة للخروج</div><div className="stat-value">{formatQuantity(readyNotes.length)}</div><div className="stat-note">للاطلاع والمعاينة</div></article>
   <article className="card stat warning"><div className="stat-label">عينات مفتوحة</div><div className="stat-value">{formatQuantity(pendingSamples.length)}</div><div className="stat-note">{formatQuantity(samples.length)} عينة إجمالًا</div></article>
   <article className="card stat"><div className="stat-label">المخزون</div><div className="stat-value">{summary?(summary.canViewMoney===false?"—":formatMoney(summary.stock.value)):"—"}</div><div className="stat-note">{summary?formatQuantity(summary.stock.lines)+" صنف":""}</div></article>
  </div>

  <div style={{display:"grid",gridTemplateColumns:"1.5fr 1fr",gap:16,marginBottom:16}}>
   <section className="card">
    <div className="card-header" style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}><h2 className="card-title">الطلبيات</h2><span className="pill muted">{formatQuantity(orderCards.length)} طلبية · {formatQuantity(running)} قيد التنفيذ</span></div>
    <div className="card-body" style={{display:"grid",gap:10}}>
     {orderCards.map(order=>{
      const ordered=num(order.ordered_quantity);
      const produced=num(order.produced_quantity??order.achieved_quantity??order.completed_quantity);
      const remaining=Math.max(0,ordered-produced);
      const percent=ordered>0?Math.min(100,Math.round((produced/ordered)*100)):0;
      const daysLeft=order.due_date?Math.round((new Date(order.due_date+"T12:00:00").getTime()-Date.now())/86400000):null;
      const late=order.status!=="COMPLETED"&&daysLeft!==null&&daysLeft<0;
      const done=order.status==="COMPLETED"||percent>=100;
      return <Link key={order.id} href={"/orders/"+order.id} className="card" style={{padding:"12px 14px",textDecoration:"none",color:"inherit",display:"flex",flexDirection:"column",gap:6,borderColor:late?"var(--danger)":undefined}}>
       <div style={{display:"flex",justifyContent:"space-between",gap:8,alignItems:"center"}}>
        <strong style={{fontSize:13.5}}>{order.order_name||order.code}</strong>
        <span style={{fontSize:11.5,padding:"2px 9px",borderRadius:999,fontWeight:700,whiteSpace:"nowrap",background:late?"#fee4e2":done?"#dcfae6":"#fef0c7",color:late?"#b42318":done?"#067647":"#b54708"}}>{late?"متأخرة":done?"منتهية":orderStatus[order.status]||order.status}</span>
       </div>
       <div className="form-hint">{order.customer_name||"—"} · <bdi>{order.code}</bdi></div>
       <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:6}}>
        <div><b>{formatQuantity(ordered)}</b><span className="form-hint">الكمية</span></div>
        <div><b>{formatQuantity(produced)}</b><span className="form-hint">المنتج</span></div>
        <div><b>{formatQuantity(remaining)}</b><span className="form-hint">المتبقي</span></div>
       </div>
       <div style={{height:6,background:"var(--surface-3)",borderRadius:999,overflow:"hidden"}}><i style={{display:"block",height:"100%",width:percent+"%",background:done?"var(--success)":late?"var(--danger)":"var(--warning)"}}/></div>
       <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8}}>
        <span className="form-hint">{daysLeft===null?"مفيش ميعاد محدد":done?"خلصت":late?`متأخر ${formatQuantity(Math.abs(daysLeft))} يوم`:`متبقي ${formatQuantity(daysLeft)} يوم`}</span>
        <span className="secondary-btn" style={{fontSize:12,padding:"4px 10px"}}>التفاصيل ←</span>
       </div>
      </Link>;
     })}
     {!orderCards.length&&<p className="form-hint">مفيش طلبيات مسجلة لسه.</p>}
    </div>
   </section>

   <div style={{display:"grid",gap:16}}>
    <section className="card">
     <div className="card-header" style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}><h2 className="card-title">آخر إنتاج الموظفين</h2><Link href="/staff-production" className="form-hint">كل السجلات ←</Link></div>
     <div className="card-body" style={{display:"grid",gap:8}}>
      {staffProduction.map(entry=><Link key={entry.id} href="/staff-production" style={{textDecoration:"none",color:"inherit",display:"flex",justifyContent:"space-between",gap:8,borderBottom:"1px solid var(--border)",paddingBottom:6}}>
       <span><strong style={{fontSize:12.5}}>{entry.employee_name||"—"}</strong><span className="form-hint"> · {entry.product_name}</span></span>
       <span className="form-hint"><bdi>{formatQuantity(num(entry.quantity))}</bdi> · {entry.work_date}</span>
      </Link>)}
      {!staffProduction.length&&<p className="form-hint">مفيش سجلات إنتاج لموظفين لسه.</p>}
     </div>
    </section>

    <section className="card">
     <div className="card-header" style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}><h2 className="card-title">آخر إنتاج العمال</h2><Link href="/production" className="form-hint">كل السجلات ←</Link></div>
     <div className="card-body" style={{display:"grid",gap:8}}>
      {workerProduction.map(entry=><Link key={entry.id} href="/production" style={{textDecoration:"none",color:"inherit",display:"flex",justifyContent:"space-between",gap:8,borderBottom:"1px solid var(--border)",paddingBottom:6}}>
       <span><strong style={{fontSize:12.5}}>{entry.employee_name||"—"}</strong><span className="form-hint"> · {entry.product_name}</span></span>
       <span className="form-hint"><bdi>{formatQuantity(num(entry.quantity))}</bdi> · {entry.work_date}</span>
      </Link>)}
      {!workerProduction.length&&<p className="form-hint">مفيش سجلات إنتاج لعمال لسه.</p>}
     </div>
    </section>

    <section className="card">
     <div className="card-header" style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}><h2 className="card-title">العينات</h2><span className="pill wait">{formatQuantity(pendingSamples.length)} مفتوحة</span></div>
     <div className="card-body" style={{display:"grid",gap:10}}>
      {samples.slice(0,4).map(sample=><Link key={sample.id} href={"/samples?id="+sample.id} style={{textDecoration:"none",color:"inherit"}}>
       <div style={{display:"flex",justifyContent:"space-between",gap:8}}><strong style={{fontSize:12.5}}>{sample.product_name||sample.item_name||"—"}</strong><span className={"pill "+(sample.status==="DELIVERED"?"ok":sample.status==="PENDING_APPROVAL"?"sign":"wait")}>{sampleStatus[sample.status]||sample.status}</span></div>
       <div className="form-hint">{sample.customer_name} · {formatQuantity(sample.quantity)} · منجز {formatQuantity(sample.produced_quantity)}</div>
      </Link>)}
      {!samples.length&&<p className="form-hint">مفيش عينات لسه.</p>}
      <Link href="/samples" className="form-hint">كل العينات ←</Link>
     </div>
    </section>

    <section className="card">
     <div className="card-header"><h2 className="card-title">أذون تسليم جاهزة</h2></div>
     <div className="card-body" style={{display:"grid",gap:10}}>
      {readyNotes.slice(0,4).map(note=><Link key={note.id} href={"/deliveries?id="+note.id} style={{textDecoration:"none",color:"inherit"}}>
       <div style={{display:"flex",justifyContent:"space-between",gap:8}}><strong style={{fontSize:12.5}}><bdi>{note.code}</bdi></strong><span className="pill muted">للاطلاع</span></div>
       <div className="form-hint">{note.destination}</div>
      </Link>)}
      {!readyNotes.length&&<p className="form-hint">مفيش أذون جاهزة.</p>}
      <Link href="/deliveries" className="form-hint">كل الأذونات ←</Link>
     </div>
    </section>
   </div>
  </div>
 </div></main></div>;
}
