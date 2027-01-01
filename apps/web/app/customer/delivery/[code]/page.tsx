"use client";
import {use,useEffect,useState} from "react";
import {api,ApiError} from "../../../../lib/api";
import {DeliveryNoteDocument,type DeliveryNote} from "../../../../components/delivery-note";

type CustomerDeliveryLine={
  productCode:string;productName:string;unitName:string|null;quantity:number;
  cartonWeight:number|null;pieceCount:number|null;sampleQuantity:number|null;details:string|null;
};
type CustomerDelivery={
  code:string;orderCode:string|null;orderName:string|null;status:string;
  createdAt:string;releasedAt:string|null;officerName:string|null;receiverName:string|null;destination:string|null;
  details:string|null;notes:string|null;totalWeight:number|null;pieceCount:number|null;
  sampleQuantity:number|null;photos?:{id:string;filename:string|null;createdAt:string}[];lines:CustomerDeliveryLine[];
};

function toNote(document:CustomerDelivery):DeliveryNote{
  return {
    code:document.code,
    order_code:document.orderCode,
    order_name:document.orderName,
    created_at:document.createdAt,
    destination:document.destination,
    total_weight:document.totalWeight,
    piece_count:document.pieceCount,
    sample_quantity:document.sampleQuantity,
    status:document.status,
    notes:document.notes,
    details:document.details,
    officer_name:document.officerName,
    receiver_name:document.receiverName,
    lines:document.lines.map(line=>({
      product_name:line.productName,
      quantity:line.quantity,
      unit_name:line.unitName,
      carton_weight:line.cartonWeight,
      piece_count:line.pieceCount,
      sample_quantity:line.sampleQuantity,
      details:line.details
    }))
  };
}

// One delivery document, opened by the customer who owns the order. The API
// never selects a money column, and the note is rendered without its value.
export default function CustomerDeliveryPage({params}:{params:Promise<{code:string}>}){
 const {code}=use(params);
 const [document,setDocument]=useState<CustomerDelivery|null>(null);
 const [error,setError]=useState("");

 useEffect(()=>{let alive=true;
  api<{data:CustomerDelivery}>("/api/customer-portal/deliveries/"+encodeURIComponent(code))
   .then(result=>{if(alive)setDocument(result.data)})
   .catch(err=>{if(!alive)return;
    if(err instanceof ApiError&&err.status===401){window.location.replace("/login?next=/customer/delivery/"+encodeURIComponent(code));return}
    setError(err instanceof Error?err.message:"تعذر تحميل إذن التسليم")});
  return()=>{alive=false}},[code]);

 return <main className="main cp-note-page">
  <header className="topbar cp-no-print">
   <div><h1 className="page-title">إذن تسليم {document?document.code:""}</h1><p className="page-subtitle">تفاصيل الإذن كما صدرت من المصنع. تقدر تطبعه أو تحفظه PDF.</p></div>
   <div className="topbar-actions">
    <a className="secondary-btn" href={document&&document.orderCode?"/customer/"+encodeURIComponent(document.orderCode):"/customer"}>رجوع للطلبية</a>
    <button type="button" className="primary-button" onClick={()=>window.print()} disabled={!document}>طباعة / حفظ PDF</button>
   </div>
  </header>
  <section className="content">
   {error&&<div className="alert error">{error}</div>}
   {!document&&!error&&<div className="card cp-loading">جارٍ تحميل إذن التسليم…</div>}
   {document&&<div className="dn-preview-paper" id="customer-delivery-note"><DeliveryNoteDocument note={toNote(document)} showValue={false}/></div>}
   {document&&Boolean(document.photos?.length)&&<section className="card cp-no-print" style={{marginTop:16}}><div className="card-header"><div><h2 className="card-title">صور الشحنة</h2><div className="form-hint">صور الكراتين كما خرجت من المصنع مع هذا الإذن.</div></div></div><div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(180px,1fr))",gap:12}}>{document.photos!.map(photo=><a key={photo.id} href={"/api/customer-portal/deliveries/"+encodeURIComponent(document.code)+"/photos/"+photo.id+"/content"} target="_blank" rel="noreferrer"><img src={"/api/customer-portal/deliveries/"+encodeURIComponent(document.code)+"/photos/"+photo.id+"/content"} alt={photo.filename||"صورة الشحنة"} style={{width:"100%",borderRadius:10,border:"1px solid var(--border)"}}/><div className="form-hint">{new Date(photo.createdAt).toLocaleString("ar-EG")}</div></a>)}</div></section>}
  </section>
 </main>;
}
