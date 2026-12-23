"use client";

import {formatQuantity} from "../lib/format";

export type CustomerOrderLine={productCode:string;productName:string;ordered:number;delivered:number;remaining:number};
export type CustomerDeliveryLine={productCode:string;productName:string;quantity:number};
export type CustomerDeliveryDocument={code:string;status:string;createdAt:string|null;releasedAt:string|null;officerName:string|null;receiverName?:string|null;lines:CustomerDeliveryLine[]};
export type CustomerOrder={
  code:string;orderName:string;status:string;orderDate:string|null;dueDate:string|null;
  deliveryStartDate:string|null;lastDeliveryDate:string|null;
  progress:{required:number;delivered:number;percent:number};
  lines:CustomerOrderLine[];deliveryDocuments:CustomerDeliveryDocument[];
  sharedUntil?:string|null;
};

const orderStatus:Record<string,string>={DRAFT:"مسودة",PLANNED:"مخططة",IN_PROGRESS:"قيد التنفيذ",COMPLETED:"مكتملة",CANCELLED:"ملغاة"};
const documentStatus:Record<string,string>={READY:"جاهز للتسليم",RELEASED:"تم التسليم",DRAFT:"مسودة",CANCELLED:"ملغاة"};

export const orderStatusLabel=(code:string)=>orderStatus[code]??code;
export const documentStatusLabel=(code:string)=>documentStatus[code]??code;

// API returns DATE columns as ISO timestamps; the customer only needs the calendar day.
export const dayOnly=(value:string|null|undefined)=>value?String(value).slice(0,10):"غير محدد";
const stamp=(value:string|null|undefined)=>value?new Date(value).toLocaleString("ar-EG",{dateStyle:"medium",timeStyle:"short"}):"";

export function CustomerOrderView({order,shareNote,documentHref}:{order:CustomerOrder;shareNote?:string;documentHref?:(code:string)=>string}){
 const percent=Math.max(0,Math.min(100,Number(order.progress.percent)||0));
 return <div className="cp-printable">
  <section className="card cp-hero">
   <div className="cp-hero-head">
    <div>
     <div className="cp-kicker">طلبية رقم <span className="mono">{order.code}</span></div>
     <h2 className="cp-order-name">{order.orderName}</h2>
     <div className="cp-meta">
      <span className={"cp-chip cp-chip-"+order.status.toLowerCase()}>{orderStatusLabel(order.status)}</span>
      <span>تاريخ الطلب: {dayOnly(order.orderDate)}</span>
      <span>التسليم يبدأ: {dayOnly(order.deliveryStartDate)}</span>
      <span>آخر موعد: {dayOnly(order.dueDate)}</span>
     </div>
    </div>
    <div className="cp-percent" aria-label={"نسبة التنفيذ "+percent+" بالمئة"}>
     <b>{percent.toLocaleString("ar-EG",{maximumFractionDigits:1})}٪</b>
     <small>نسبة التنفيذ</small>
    </div>
   </div>
   <div className="cp-progress" role="img" aria-label={"تم تسليم "+order.progress.delivered+" من "+order.progress.required}>
    <div className="cp-progress-fill" style={{width:percent+"%"}}/>
   </div>
   <div className="cp-progress-legend">
    <span>المُسلَّم: <bdi>{formatQuantity(order.progress.delivered,0)}</bdi> / <bdi>{formatQuantity(order.progress.required,0)}</bdi></span>
    <span>المتبقي: <bdi>{formatQuantity(Math.max(0,order.progress.required-order.progress.delivered),0)}</bdi></span>
   </div>
   {shareNote&&<div className="cp-share-note">{shareNote}</div>}
  </section>

  <section className="card">
   <div className="card-header"><div><h2 className="card-title">الكميات لكل منتج</h2><div className="form-hint">المطلوب والمستلم والمتبقي لكل منتج في الطلبية.</div></div></div>
   {order.lines.length?<div className="cp-lines">
    {order.lines.map(line=><article className="cp-line" key={line.productCode}>
     <header><strong>{line.productName}</strong><span className="mono">{line.productCode}</span></header>
     <div className="cp-line-stats">
      <div><span>المطلوب</span><b>{formatQuantity(line.ordered,0)}</b></div>
      <div><span>تم تسليمه</span><b>{formatQuantity(line.delivered,0)}</b></div>
      <div><span>المتبقي</span><b className={line.remaining>0?"cp-remaining":"cp-remaining done"}>{formatQuantity(line.remaining,0)}</b></div>
     </div>
    </article>)}
   </div>:<div className="empty">لا توجد منتجات مسجلة على هذه الطلبية بعد.</div>}
  </section>

  <section className="card">
   <div className="card-header"><div><h2 className="card-title">أذون التسليم</h2><div className="form-hint">الأذون الجاهزة والتي تم تسليمها. تقدر تطبعها أو تحفظها PDF من زر الطباعة.</div></div><span className="count-badge">{order.deliveryDocuments.length}</span></div>
   {order.deliveryDocuments.length?<div className="cp-documents">
    {order.deliveryDocuments.map(document=><article className="cp-document" key={document.code}>
     <header>
      <div><strong className="mono">{document.code}</strong><span className={"cp-chip cp-chip-"+document.status.toLowerCase()}>{documentStatusLabel(document.status)}</span></div>
      <div className="cp-document-meta">
       <span>أُنشئ: {stamp(document.createdAt)}</span>
       {document.releasedAt&&<span>سُلّم: {stamp(document.releasedAt)}</span>}
       {document.officerName&&<span>المسؤول: {document.officerName}</span>}
       {document.receiverName&&<span>المستلم: {document.receiverName}</span>}
      </div>
     </header>
     {documentHref&&<a className="secondary-btn cp-document-open cp-no-print" href={documentHref(document.code)}>فتح الإذن وطباعته</a>}
     <ul>{document.lines.map(line=><li key={line.productCode}><span>{line.productName}</span><b>{formatQuantity(line.quantity,0)}</b></li>)}</ul>
    </article>)}
   </div>:<div className="empty">لا يوجد أذون تسليم صادرة على هذه الطلبية حتى الآن.</div>}
  </section>
 </div>;
}
