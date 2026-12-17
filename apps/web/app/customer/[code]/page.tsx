"use client";

import {use,useEffect,useState} from "react";
import Link from "next/link";
import {api,ApiError} from "../../../lib/api";
import {Sidebar} from "../../../components/sidebar";
import {CustomerOrderView,type CustomerOrder} from "../../../components/customer-order-view";

export default function CustomerOrderPage({params}:{params:Promise<{code:string}>}){
 const {code}=use(params);
 const [order,setOrder]=useState<CustomerOrder|null>(null);
 const [error,setError]=useState("");

 useEffect(()=>{let alive=true;
  api<{data:CustomerOrder}>("/api/customer-portal/orders/"+encodeURIComponent(code))
   .then(result=>{if(alive)setOrder(result.data)})
   .catch(err=>{if(!alive)return;
    if(err instanceof ApiError&&err.status===401){window.location.replace("/login?next=/customer/"+encodeURIComponent(code));return}
    setError(err instanceof Error?err.message:"تعذر تحميل الطلبية")});
  return()=>{alive=false}},[code]);

 return <div className="app-shell"><Sidebar active="/customer"/><main className="main">
  <header className="topbar">
   <div><h1 className="page-title">{order?.orderName??"تفاصيل الطلبية"}</h1><p className="page-subtitle">تقدم التنفيذ والكميات وأذون التسليم.</p></div>
   <div className="topbar-actions">
    <Link className="secondary-btn cp-no-print" href="/customer">كل طلبياتي</Link>
    <button type="button" className="primary-button cp-no-print" onClick={()=>window.print()} disabled={!order}>طباعة / حفظ PDF</button>
   </div>
  </header>
  <section className="content">
   {error&&<div className="alert error">{error}</div>}
   {!order&&!error&&<div className="card cp-loading">جارٍ تحميل الطلبية…</div>}
   {order&&<CustomerOrderView order={order} documentHref={code=>"/customer/delivery/"+encodeURIComponent(code)}/>}
  </section>
 </main></div>;
}
