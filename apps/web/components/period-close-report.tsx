"use client";

import {useState} from "react";
import {api,API_URL} from "../lib/api";
import {formatMoney} from "../lib/format";

const LABELS:Record<string,string>={id:"المعرّف",code:"الكود",employee_id:"معرّف الموظف",employee_code:"كود الموظف",full_name:"الاسم",employee_name:"الاسم",amount:"المبلغ",balance:"الرصيد",total:"الإجمالي",status:"الحالة",reason:"السبب",notes:"ملاحظات",description:"البيان",direction:"الاتجاه",transaction_date:"التاريخ",settlement_date:"تاريخ التسوية",payment_date:"تاريخ الدفع",created_at:"تاريخ الإنشاء",gross_amount:"إجمالي المستحق",cash_paid_amount:"المدفوع نقدًا",advance_repayment_amount:"سداد سلف",remaining:"المتبقي",quantity:"الكمية",adjustment_type:"نوع التسوية",adjustment_date:"تاريخ التسوية",entry_type:"نوع القيد",credit_amount:"دائن",debit_amount:"مدين"};
const SECTIONS:[string,string][]=[["cashCustody","أرصدة العهدة النقدية"],["custodyMovements","حركات العهدة"],["workerDues","مستحقات العمال"],["earningsAdjustments","تسويات المستحقات"],["workerSettlements","تسويات العمال"],["payrollPayments","مدفوعات الرواتب"],["advances","السلف"],["inventory","المخزون"]];
type Report={period?:{name:string;start:string;end:string};generatedAt?:string;totals?:{revenue:number;expenses:number};[k:string]:unknown};
const cell=(v:unknown)=>v===null||v===undefined?"":typeof v==="object"?JSON.stringify(v):String(v);

// Saved close report: view, CSV download (server-built from the immutable snapshot) and print / save as PDF (browser print).
export function PeriodCloseReport({periodId}:{periodId:string}){
 const [report,setReport]=useState<Report|null>(null);
 const [err,setErr]=useState("");
 const [busy,setBusy]=useState(false);
 async function load(){
  setErr("");setBusy(true);
  try{const r=await api<{data:{report:Report|null;integrityVerified:boolean}}>("/api/accounting/periods/"+periodId+"/report");
   if(!r.data.integrityVerified||!r.data.report){setErr("تقرير الإقفال المحفوظ لم يجتز فحص السلامة");setReport(null)}else setReport(r.data.report)}
  catch(e){setErr(e instanceof Error?e.message:"تعذر تحميل تقرير الإقفال")}finally{setBusy(false)}
 }
 async function downloadCsv(){
  setErr("");
  try{
   const res=await fetch(`${API_URL}/api/accounting/periods/${periodId}/report.csv`,{credentials:"include"});
   if(!res.ok){const j=await res.json().catch(()=>null);throw new Error(j?.error?.message??"تعذر تنزيل الملف")}
   const url=URL.createObjectURL(await res.blob());
   const a=document.createElement("a");a.href=url;a.download="period-close-report.csv";document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(url);
  }catch(e){setErr(e instanceof Error?e.message:"تعذر تنزيل الملف")}
 }
 return <section className="card period-close-report">
  <style>{`@media print{body *{visibility:hidden}.period-close-report,.period-close-report *{visibility:visible}.period-close-report{position:absolute;inset:0;box-shadow:none}.period-close-report .no-print{display:none!important}}`}</style>
  <div className="card-header"><div><h2 className="card-title">تقرير الإقفال</h2><div className="form-hint">نسخة محفوظة لا تتغير. نزّلها CSV للإكسل أو اطبعها واحفظها PDF.</div></div>
   <div className="form-actions no-print">
    {!report&&<button type="button" className="secondary-button" disabled={busy} onClick={()=>void load()}>{busy?"جارٍ التحميل...":"عرض التقرير"}</button>}
    <button type="button" className="secondary-button" onClick={()=>void downloadCsv()}>تنزيل CSV</button>
    <button type="button" className="primary-button" disabled={!report} onClick={()=>window.print()}>طباعة / حفظ PDF</button>
   </div></div>
  {err&&<div className="alert error no-print">{err}</div>}
  {report&&<>
   <div className="detail-grid finance-detail"><div><b>الفترة</b><span>{report.period?.name} ({report.period?.start} إلى {report.period?.end})</span></div><div><b>إجمالي الإيرادات</b><span>{formatMoney(report.totals?.revenue??0)}</span></div><div><b>إجمالي المصروفات</b><span>{formatMoney(report.totals?.expenses??0)}</span></div></div>
   {SECTIONS.map(([key,title])=>{
    const rows=Array.isArray(report[key])?(report[key] as Record<string,unknown>[]):[];
    const keys:string[]=[];for(const r of rows)for(const k of Object.keys(r??{}))if(!keys.includes(k))keys.push(k);
    return <div key={key}><h3 className="card-title" style={{margin:"12px 0"}}>{title}</h3>
     {rows.length===0?<div className="empty small-empty">لا توجد بيانات</div>:<div className="table-wrap"><table><thead><tr>{keys.map(k=><th key={k}>{LABELS[k]??k}</th>)}</tr></thead><tbody>{rows.map((r,i)=><tr key={i}>{keys.map(k=><td key={k}>{cell(r[k])}</td>)}</tr>)}</tbody></table></div>}
    </div>})}
  </>}
 </section>;
}
