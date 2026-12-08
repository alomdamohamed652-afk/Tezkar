"use client";

import React from "react";
import {useCallback,useEffect,useState} from "react";
import {api} from "../../lib/api";
import {Sidebar,usePermissions} from "../../components/sidebar";
import {formatMoney} from "../../lib/format";
import {SearchableSelect} from "../../components/searchable-select";
import {SettlementReceiptDialog,type SettlementReceipt} from "../payments/settlement-receipt";

type Row={settlementId?:string|null;settlementCode?:string|null;kind:string;kindLabel:string;id:string;code:string;employee:{id:string;code:string;name:string};at:string;amount:number;direction:"IN"|"OUT";method:string|null;methodLabel:string|null;cashAmount:number|null;advanceAmount:number|null;note:string|null;by:string|null};
type Emp={id:string;code:string;full_name:string};
const KINDS:Record<string,string>={"":"كل الأنواع",PAYMENT:"دفعة للعامل",EARNINGS_SETTLEMENT:"تسوية مستحقات",ADMIN_SETTLEMENT:"تسوية إدارية"};
const when=(s:string)=>new Date(s).toLocaleString("ar-EG",{dateStyle:"medium",timeStyle:"short"});

export default function SettlementsLedgerPage(){
 const {has}=usePermissions();
 const allowed=has("worker_payments.view");
 const [rows,setRows]=useState<Row[]>([]);
 const [total,setTotal]=useState(0);
 const [emps,setEmps]=useState<Emp[]>([]);
 const [employeeId,setEmployeeId]=useState("");
 const [kind,setKind]=useState("");
 const [from,setFrom]=useState("");
 const [to,setTo]=useState("");
 const [error,setError]=useState("");
 const [loading,setLoading]=useState(false);
 const [report,setReport]=useState<Row|null>(null);
 const [receipt,setReceipt]=useState<{data:SettlementReceipt;methodLabel:string}|null>(null);
 const canPay=has("worker_payments.pay");
 const workerOptions=[{value:"",label:"كل العمال"},...emps.map(x=>({value:x.id,label:x.full_name,meta:x.code}))];
 const filtered=Boolean(employeeId||kind||from||to);
 const clearFilters=()=>{setEmployeeId("");setKind("");setFrom("");setTo("");};
 const openRow=async(r:Row)=>{
  if(r.kind==="PAYMENT"&&canPay){
   try{const x=await api<{data:SettlementReceipt}>("/api/worker-payments/"+encodeURIComponent(r.id)+"/settlement-receipt");setReceipt({data:x.data,methodLabel:r.methodLabel??""});return}
   catch(e){setError(e instanceof Error?e.message:"تعذر تحميل الفاتورة");return}
  }
  setReport(r);
 };

 useEffect(()=>{if(!allowed)return;api<{data:Emp[]}>("/api/employees").then(r=>setEmps(r.data)).catch(()=>setEmps([]))},[allowed]);
 const load=useCallback(async()=>{
  setLoading(true);setError("");
  try{
   const qs=new URLSearchParams({limit:"200"});
   if(employeeId)qs.set("employeeId",employeeId);if(kind)qs.set("kind",kind);if(from)qs.set("from",from);if(to)qs.set("to",to);
   const r=await api<{data:Row[];total:number}>("/api/settlements-ledger?"+qs.toString());
   setRows(r.data);setTotal(r.total);
  }catch(e){setError(e instanceof Error?e.message:"تعذر تحميل الدفتر")}
  finally{setLoading(false)}
 },[employeeId,kind,from,to]);
 useEffect(()=>{if(allowed)void load()},[allowed,load]);

 if(!allowed)return <div className="app-shell"><Sidebar active="/settlements-ledger"/><main className="main"><section className="content"><div className="alert error">لا تملك صلاحية عرض دفتر التسويات.</div></section></main></div>;

 return <div className="app-shell"><Sidebar active="/settlements-ledger"/><main className="main">
  <style>{`@media print{.app-shell>aside,.sidebar,.topbar,.no-print{display:none!important}.print-only{display:block!important}.app-shell{display:block!important}body{background:#fff!important}}.print-only{display:none}`}</style>
  <header className="topbar no-print"><div><h1 className="page-title">دفتر التسويات</h1><p className="page-subtitle">كل دفعات العمال وتسويات المستحقات والتسويات الإدارية في مكان واحد. الدفعة والتسوية المرتبطة بها تظهران في صف واحد. للقراءة فقط، ولا يمكن حذف أي سطر منه.</p></div></header>
  <section className="content">
   {error&&<div className="alert error no-print">{error}</div>}
   <section className="card no-print ledger-filter-card">
    <div className="card-header"><div><h2 className="card-title">تصفية السجل</h2><div className="form-hint">اختار العامل بالبحث باسمه أو بكوده، أو صفّي حسب النوع والفترة.</div></div></div>
    <div className="ledger-filters">
    <label>العامل<SearchableSelect value={employeeId} onChange={setEmployeeId} options={workerOptions} placeholder="كل العمال" searchPlaceholder="ابحث بالاسم أو كود الموظف" matchValue={false} ariaLabel="اختيار العامل"/></label>
    <label>النوع<select value={kind} onChange={e=>setKind(e.target.value)}>{Object.entries(KINDS).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
    <label>من تاريخ<input type="date" value={from} onChange={e=>setFrom(e.target.value)}/></label>
    <label>إلى تاريخ<input type="date" value={to} onChange={e=>setTo(e.target.value)}/></label>
    <div className="ledger-filter-actions"><button type="button" className="secondary-btn" onClick={clearFilters} disabled={!filtered}>مسح التصفية</button></div>
    </div>
   </section>
   <section className="card no-print"><div className="card-header"><div><h2 className="card-title">السجل</h2><div className="form-hint">{loading?"جارٍ التحميل…":"عرض "+rows.length+" من "+total+" سطر، الأحدث أولًا."}</div></div></div>
    <div className="table-wrap"><table><thead><tr><th>التاريخ</th><th>الكود</th><th>العامل</th><th>النوع</th><th>الإجمالي</th><th>نقدي/تحويل</th><th>خصم سلفة</th><th>الطريقة</th><th>بواسطة</th><th></th></tr></thead><tbody>
     {rows.length===0&&!loading&&<tr><td colSpan={10}><div className="empty-state">لا توجد سجلات بهذه التصفية.</div></td></tr>}
     {rows.map(r=><tr key={r.kind+r.id}><td>{when(r.at)}</td><td style={{fontFamily:"monospace"}}>{r.code}{r.kind==="PAYMENT"&&r.settlementCode&&<div className="form-hint" style={{fontFamily:"monospace"}}>{r.settlementCode}</div>}</td><td><strong>{r.employee.name}</strong><div className="form-hint">{r.employee.code}</div></td><td>{r.kindLabel}</td>
      <td style={{fontWeight:700,color:r.direction==="IN"?"#067647":undefined}}>{r.direction==="IN"?"+":""}{formatMoney(r.amount)}</td><td>{r.cashAmount===null?"—":formatMoney(r.cashAmount)}</td><td>{r.advanceAmount===null?"—":formatMoney(r.advanceAmount)}</td><td>{r.methodLabel??"—"}</td><td>{r.by??"—"}</td>
      <td><div style={{display:"flex",gap:8,flexWrap:"nowrap"}}><button type="button" className="secondary-btn" style={{whiteSpace:"nowrap"}} onClick={()=>setReport(r)}>تقرير للطباعة</button>{r.kind==="PAYMENT"&&canPay&&<button type="button" className="secondary-btn" style={{whiteSpace:"nowrap"}} onClick={()=>void openRow(r)}>كشف التسوية والفاتورة</button>}</div></td></tr>)}
    </tbody></table></div>
   </section>
  </section>

  {receipt&&<SettlementReceiptDialog receipt={receipt.data} methodLabel={receipt.methodLabel} onClose={()=>setReceipt(null)}/>}
  {report&&<div className="modal-backdrop" role="dialog" aria-modal="true"><div className="modal-card" style={{maxWidth:560,width:"100%"}}>
   <div className="print-area" style={{padding:20}}>
    <h2 className="card-title" style={{textAlign:"center"}}>تقرير تسوية: {report.kindLabel}</h2>
    <table style={{width:"100%"}}><tbody>
     <tr><th style={{textAlign:"right"}}>الكود</th><td style={{fontFamily:"monospace"}}>{report.code}</td></tr>
     {report.kind==="PAYMENT"&&report.settlementCode&&<tr><th style={{textAlign:"right"}}>مرجع التسوية</th><td style={{fontFamily:"monospace"}}>{report.settlementCode}</td></tr>}
     <tr><th style={{textAlign:"right"}}>التاريخ</th><td>{when(report.at)}</td></tr>
     <tr><th style={{textAlign:"right"}}>العامل</th><td>{report.employee.name} ({report.employee.code})</td></tr>
     <tr><th style={{textAlign:"right"}}>الإجمالي</th><td>{report.direction==="IN"?"+":""}{formatMoney(report.amount)} ج.م</td></tr>
     {report.cashAmount!==null&&<tr><th style={{textAlign:"right"}}>المدفوع نقدًا/تحويلًا</th><td>{formatMoney(report.cashAmount)} ج.م</td></tr>}
     {report.advanceAmount!==null&&<tr><th style={{textAlign:"right"}}>خصم سلفة</th><td>{formatMoney(report.advanceAmount)} ج.م</td></tr>}
     {report.methodLabel&&<tr><th style={{textAlign:"right"}}>طريقة الدفع</th><td>{report.methodLabel}</td></tr>}
     {report.note&&<tr><th style={{textAlign:"right"}}>ملاحظات / السبب</th><td>{report.note}</td></tr>}
     <tr><th style={{textAlign:"right"}}>نفّذها</th><td>{report.by??"—"}</td></tr>
    </tbody></table>
    <div style={{display:"flex",justifyContent:"space-between",marginTop:48}}><span>توقيع العامل: ____________</span><span>توقيع المسؤول: ____________</span></div>
   </div>
   <div className="modal-actions no-print" style={{display:"flex",gap:8,padding:18}}><button type="button" className="primary-button" onClick={()=>window.print()}>طباعة</button><button type="button" className="secondary-btn" onClick={()=>setReport(null)}>إغلاق</button></div>
  </div></div>}
 </main></div>;
}
