"use client";

import {useEffect,useState} from "react";
import Link from "next/link";
import {api,ApiError} from "../../lib/api";
import {Sidebar} from "../../components/sidebar";
import {dayOnly,orderStatusLabel} from "../../components/customer-order-view";
import {formatQuantity} from "../../lib/format";

type CustomerOrderRow={code:string;orderName:string;status:string;orderDate:string|null;dueDate:string|null;progress:{required:number;delivered:number;percent:number}};

export default function CustomerPortalPage(){
 const [orders,setOrders]=useState<CustomerOrderRow[]|null>(null);
 const [error,setError]=useState("");
 const [linkRequired,setLinkRequired]=useState(false);

 useEffect(()=>{let alive=true;
  api<{data:CustomerOrderRow[]}>("/api/customer-portal/orders")
   .then(result=>{if(alive)setOrders(result.data)})
   .catch(err=>{if(!alive)return;
    if(err instanceof ApiError&&err.status===401){window.location.replace("/login?next=/customer");return}
    if(err instanceof ApiError&&err.code==="CUSTOMER_LINK_REQUIRED"){setLinkRequired(true);setOrders([]);return}
    setError(err instanceof Error?err.message:"تعذر تحميل طلبياتك")});
  return()=>{alive=false}},[]);

 const total=orders?.length??0;
 const finished=orders?.filter(order=>order.progress.percent>=100).length??0;

 return <div className="app-shell"><Sidebar active="/customer"/><main className="main">
  <header className="topbar">
   <div><h1 className="page-title">بوابة العميل</h1><p className="page-subtitle">طلبياتك وتقدم التنفيذ وأذون التسليم، محدثة من تشغيل المصنع.</p></div>
   <div className="topbar-actions"><button type="button" className="secondary-btn cp-no-print" onClick={()=>window.print()}>طباعة</button></div>
  </header>
  <section className="content">
   {error&&<div className="alert error">{error}</div>}
   {linkRequired&&<div className="alert error">الحساب غير مرتبط بأي عميل حتى الآن. اطلب من إدارة المصنع ربط الحساب باسمك من شاشة العملاء، وبعدها هتظهر طلبياتك هنا.</div>}
   {orders===null&&<div className="card cp-loading">جارٍ تحميل طلبياتك…</div>}
   {orders&&!linkRequired&&<>
    <div className="stats cp-stats">
     <article className="card stat"><div className="stat-label">إجمالي الطلبيات</div><div className="stat-value">{formatQuantity(total,0)}</div><div className="stat-note">مسجلة باسمك</div></article>
     <article className="card stat accent"><div className="stat-label">طلبيات مكتملة</div><div className="stat-value">{formatQuantity(finished,0)}</div><div className="stat-note">تم تسليمها بالكامل</div></article>
     <article className="card stat neutral"><div className="stat-label">قيد التنفيذ</div><div className="stat-value">{formatQuantity(total-finished,0)}</div><div className="stat-note">شغالة في المصنع</div></article>
    </div>
    {!total?<div className="card empty">لا توجد طلبيات مسجلة باسمك حتى الآن.</div>:
     <div className="cp-order-grid">{orders.map(order=>{
      const percent=Math.max(0,Math.min(100,Number(order.progress.percent)||0));
      return <Link className="card cp-order-card" href={"/customer/"+encodeURIComponent(order.code)} key={order.code}>
       <div className="cp-order-card-head">
        <div><span className="cp-kicker mono">{order.code}</span><h3>{order.orderName}</h3></div>
        <span className={"cp-chip cp-chip-"+order.status.toLowerCase()}>{orderStatusLabel(order.status)}</span>
       </div>
       <div className="cp-progress"><div className="cp-progress-fill" style={{width:percent+"%"}}/></div>
       <div className="cp-order-card-foot">
        <b>{percent.toLocaleString("ar-EG",{maximumFractionDigits:1})}٪</b>
        <span>سُلّم {formatQuantity(order.progress.delivered,0)} من {formatQuantity(order.progress.required,0)}</span>
       </div>
       <div className="cp-order-card-dates"><span>التسليم: {dayOnly(order.dueDate)}</span><span className="cp-open">عرض التفاصيل ‹</span></div>
      </Link>})}</div>}
   </>}
  </section>
 </main></div>;
}
