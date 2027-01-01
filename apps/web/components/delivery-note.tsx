"use client";
import {Code39Barcode} from "./code39-barcode";

export type DeliveryNoteLine={
  id?:string;
  product_name:string;
  quantity:number|string;
  unit_name?:string|null;
  carton_weight?:number|string|null;
  piece_count?:number|string|null;
  sample_quantity?:number|string|null;
  details?:string|null;
  /** A hand-written line has no product: it carries the typed item name instead. */
  manual_item_name?:string|null;
  /** The name printed on this note, when it differs from the product's own name. */
  display_name?:string|null;
  /** What was delivered above what the system knows; printed so the gap is visible. */
  shortfall_quantity?:number|string|null;
};

export type DeliveryNote={
  code:string;
  order_name?:string|null;
  order_code?:string|null;
  created_at:string;
  destination?:string|null;
  delivery_value?:number|string|null;
  total_weight?:number|string|null;
  piece_count?:number|string|null;
  sample_quantity?:number|string|null;
  status:string;
  notes?:string|null;
  details?:string|null;
  officer_name?:string|null;
  receiver_name?:string|null;
  lines?:DeliveryNoteLine[];
};

export const deliveryNoteStatusLabels:Record<string,string>={READY:"جاهز للخروج",RELEASED:"خرج",DRAFT:"مسودة",CANCELLED:"ملغى"};

/**
 * The printed delivery note. One component for the staff preview, the print
 * output and the customer's copy, so the three can never drift apart.
 * `showValue` is false everywhere a customer can see the document.
 */
export function DeliveryNoteDocument({note,showValue}:{note:DeliveryNote;showValue:boolean}){
 return <div className="print-sheet delivery-note"><div className="dn-header"><div className="dn-brand"><img src="/tezkar-logo.png" alt="شعار تذكار" /><div className="dn-brand-text"><strong>شركة تذكار</strong><span>إنتاج وتصنيع المنتجات</span></div></div><div className="dn-title"><h1>إذن تسليم</h1><div className="dn-code">{note.code}</div></div><div className="dn-barcode"><div className="dn-barcode-box print-barcode"><Code39Barcode value={note.code} height={30} moduleWidth={1.4}/></div></div></div><div className="print-grid"><div><b>الطلبية</b><span>{note.order_name||"—"}</span></div><div><b>رقم الطلب</b><span>{note.order_code||"—"}</span></div><div><b>تاريخ التسليم</b><span>{new Date(note.created_at).toLocaleString("ar-EG",{day:"numeric",month:"long",year:"numeric",hour:"numeric",minute:"2-digit"})}</span></div><div><b>جهة التسليم</b><span>{note.destination}</span></div>{showValue&&<div><b>قيمة التسليم</b><span>{note.delivery_value==null?"—":Number(note.delivery_value).toLocaleString("ar-EG",{maximumFractionDigits:2})+" ج.م"}</span></div>}<div><b>إجمالي الوزن</b><span>{note.total_weight==null?"—":Number(note.total_weight).toLocaleString("ar-EG",{maximumFractionDigits:3})+" كجم"}</span></div><div><b>إجمالي القطع</b><span>{note.piece_count==null?"—":Number(note.piece_count).toLocaleString("ar-EG",{maximumFractionDigits:3})}</span></div><div><b>العينات</b><span>{note.sample_quantity==null?"—":Number(note.sample_quantity).toLocaleString("ar-EG",{maximumFractionDigits:3})}</span></div><div><b>الحالة</b><span>{deliveryNoteStatusLabels[note.status]||note.status}</span></div>{note.notes&&<div className="dn-notes"><b>ملاحظات التسليم</b><span>{note.notes}</span></div>}</div><h2 className="print-section-title">تفاصيل المنتجات</h2><table className="print-delivery-lines"><colgroup><col style={{width:"26%"}}/><col style={{width:"13%"}}/><col style={{width:"13%"}}/><col style={{width:"10%"}}/><col style={{width:"10%"}}/><col style={{width:"28%"}}/></colgroup><thead><tr><th>الصنف</th><th>الكمية</th><th>وزن الكرتونة</th><th>القطع</th><th>العينات</th><th>تفاصيل</th></tr></thead><tbody>{(note.lines||[]).map(line=><tr key={line.id}><td>{line.manual_item_name||line.display_name||line.product_name||"—"}</td><td><bdi>{Number(line.quantity).toLocaleString("ar-EG",{maximumFractionDigits:3})} {line.unit_name||""}</bdi>{Number(line.shortfall_quantity||0)>0&&<span className="dn-shortfall"> عجز <bdi>{Number(line.shortfall_quantity).toLocaleString("ar-EG",{maximumFractionDigits:3})}</bdi></span>}</td><td>{line.carton_weight==null?"—":Number(line.carton_weight).toLocaleString("ar-EG",{maximumFractionDigits:3})+" كجم"}</td><td>{line.piece_count==null?"—":Number(line.piece_count).toLocaleString("ar-EG",{maximumFractionDigits:3})}</td><td>{line.sample_quantity==null?"—":Number(line.sample_quantity).toLocaleString("ar-EG",{maximumFractionDigits:3})}</td><td>{line.details||"—"}</td></tr>)}<tr className="dn-total-row"><td colSpan={2}>الإجمالي</td><td>{note.total_weight==null?"—":Number(note.total_weight).toLocaleString("ar-EG",{maximumFractionDigits:3})+" كجم"}</td><td>{note.piece_count==null?"—":Number(note.piece_count).toLocaleString("ar-EG",{maximumFractionDigits:3})}</td><td>{note.sample_quantity==null?"—":Number(note.sample_quantity).toLocaleString("ar-EG",{maximumFractionDigits:3})}</td><td></td></tr></tbody></table>{note.details&&<div className="print-extra"><b>تفاصيل إضافية:</b> {note.details}</div>}<div className="signature-row"><div className="signature-box"><b>مسؤول المخزن</b><div className="signature-lines"><span className="sig-line"><em>الاسم</em><i className={note.officer_name?"sig-filled":""}>{note.officer_name||""}</i></span><span className="sig-line"><em>التوقيع</em><i></i></span><span className="sig-line"><em>التاريخ</em><i></i></span></div></div><div className="signature-box"><b>المستلم</b><div className="signature-lines"><span className="sig-line"><em>الاسم</em><i className={note.receiver_name?"sig-filled":""}>{note.receiver_name||""}</i></span><span className="sig-line"><em>التوقيع</em><i></i></span><span className="sig-line"><em>التاريخ</em><i></i></span></div></div></div><p className="print-note">لا يتم خروج البضاعة إلا بعد مسح كود الإذن والتأكد من مطابقته.</p></div>;
}
