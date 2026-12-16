"use client";

import {useEffect,useState} from "react";
import {API_BASE} from "../../../lib/api-base";
import {CustomerOrderView,type CustomerOrder} from "../../../components/customer-order-view";

// Public, no login: one order opened by its signed link. Nothing else is reachable from here.
export default function SharedOrderPage(){
 const [order,setOrder]=useState<CustomerOrder|null>(null);
 const [error,setError]=useState("");
 const [loading,setLoading]=useState(true);

 useEffect(()=>{
  const token=new URLSearchParams(window.location.search).get("token")??"";
  if(!token){setError("اللينك غير مكتمل. اطلب من المصنع لينك جديد.");setLoading(false);return}
  let alive=true;
  fetch(`${API_BASE}/api/public/order/${encodeURIComponent(token)}`,{credentials:"omit"})
   .then(async response=>{
    const body=await response.json().catch(()=>null);
    if(!alive)return;
    if(!response.ok){setError(body?.error?.message??"تعذر فتح اللينك");return}
    setOrder(body.data as CustomerOrder);
   })
   .catch(()=>{if(alive)setError("تعذر الاتصال بالخادم. جرّب تحديث الصفحة.")})
   .finally(()=>{if(alive)setLoading(false)});
  return()=>{alive=false};
 },[]);

 const shareNote=order?.sharedUntil?"لينك مشترك معك من المصنع، صالح حتى "+new Date(order.sharedUntil).toLocaleDateString("ar-EG",{dateStyle:"long"}):undefined;

 return <main className="main cp-public">
  <header className="cp-public-head">
   <div className="cp-public-brand"><img src="/tezkar-logo.png" alt="تذكار"/><div><strong>تذكار</strong><span>متابعة الطلبية</span></div></div>
   {order&&<button type="button" className="secondary-btn cp-no-print" onClick={()=>window.print()}>طباعة / حفظ PDF</button>}
  </header>
  <section className="content">
   {loading&&<div className="card cp-loading">جارٍ فتح الطلبية…</div>}
   {error&&<div className="card cp-public-error"><h1>اللينك مش متاح</h1><p>{error}</p><p className="form-hint">لو اللينك انتهت صلاحيته أو تم إلغاؤه، اطلب لينك جديد من إدارة المصنع.</p></div>}
   {order&&<CustomerOrderView order={order} shareNote={shareNote}/>}
  </section>
 </main>;
}
