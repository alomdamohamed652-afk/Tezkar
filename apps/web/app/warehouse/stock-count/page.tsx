"use client";

import React from "react";
import {useCallback,useEffect,useMemo,useState} from "react";
import {api} from "../../../lib/api";
import {Sidebar,usePermissions} from "../../../components/sidebar";
import {formatMoney,formatQuantity} from "../../../lib/format";
import { confirmAction } from "../../../components/confirm-dialog";

type Warehouse={id:string;name:string;warehouse_type?:string};
type SheetRow={product_id:string;product_code:string;product_name:string;unit_name:string;location_id:string|null;location_code:string|null;system_qty:number;avg_unit_cost:number};
type Withdrawal={order_id:string;order_code:string;order_name:string|null;status:string;withdrawn_qty:number;reversed_qty:number;reversible_qty:number;original_price:number};
type Alloc={qty:string;price:string};
type PlanAllocation={orderId:string;orderCode:string;quantity:number;unitPrice:number;originalPrice:number|null;reversibleQty:number|null;lotCost:number;priceDifference:number};
type PlanLine={productId:string;productName:string;locationCode:string;systemQty:number;countedQty:number;diffQty:number;kind:"SHORTAGE"|"SURPLUS"|"NONE";stockAvgCost:number;allocations:PlanAllocation[];allocatedQty:number;problems:string[];warnings:string[]};
type Plan={warehouse:{id:string;name:string};lines:PlanLine[];summary:{shortageCost:number;reversalValue:number;priceDifference:number;problems:number;warnings:number}};
type HistoryRow={id:string;code:string;count_date:string;created_at:string;notes:string|null;warehouse_name:string;line_count:number|string};

const rowKey=(r:SheetRow)=>r.product_id+":"+(r.location_id??"default");
const num=(v:string)=>{const n=Number(String(v).replace(",","."));return Number.isFinite(n)?n:NaN};
const round6=(n:number)=>Math.round(n*1e6)/1e6;

export default function StockCountPage(){
 const {has,session}=usePermissions();
 const isShiftLeader=session?.roleCodes?.some(code=>code.toLowerCase()==="shift_leader")??false;
 const allowed=has("warehouse.move")&&has("warehouse.dashboard")&&!isShiftLeader;
 const [tab,setTab]=useState<"new"|"history">("new");
 const [warehouses,setWarehouses]=useState<Warehouse[]>([]);
 const [warehouseId,setWarehouseId]=useState("");
 const [search,setSearch]=useState("");
 const [rows,setRows]=useState<SheetRow[]>([]);
 const [counted,setCounted]=useState<Record<string,string>>({});
 const [allocs,setAllocs]=useState<Record<string,Record<string,Alloc>>>({});
 const [notes,setNotes]=useState("");
 const [loading,setLoading]=useState(false);
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState("");
 const [message,setMessage]=useState("");
 const [plan,setPlan]=useState<Plan|null>(null);
 const [history,setHistory]=useState<HistoryRow[]>([]);
 const [openDetail,setOpenDetail]=useState<string|null>(null);
 const [picker,setPicker]=useState<{row:SheetRow;list:Withdrawal[];loading:boolean;all:boolean}|null>(null);

 useEffect(()=>{if(!allowed)return;api<{data:Warehouse[]}>("/api/warehouses").then(r=>{setWarehouses(r.data);if(r.data[0])setWarehouseId(id=>id||r.data[0]!.id)}).catch(e=>setError(e instanceof Error?e.message:"تعذر تحميل المخازن"))},[allowed]);

 const loadSheet=useCallback(async()=>{
  if(!warehouseId)return;
  setLoading(true);setError("");
  try{
   const qs=new URLSearchParams({warehouseId});if(search.trim())qs.set("search",search.trim());
   const r=await api<{data:SheetRow[]}>("/api/warehouse/stock-counts/sheet?"+qs.toString());
   setRows(r.data);
  }catch(e){setError(e instanceof Error?e.message:"تعذر تحميل ورقة الجرد")}
  finally{setLoading(false)}
 },[warehouseId,search]);
 useEffect(()=>{if(allowed&&tab==="new")void loadSheet()},[allowed,tab,loadSheet]);
 useEffect(()=>{setCounted({});setAllocs({});setPlan(null)},[warehouseId]);

 async function loadHistory(){
  setError("");
  try{const r=await api<{data:HistoryRow[]}>("/api/warehouse/stock-counts");setHistory(r.data)}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل السجل")}
 }
 useEffect(()=>{if(allowed&&tab==="history")void loadHistory()},[allowed,tab]);

 const diffOf=(r:SheetRow)=>{const raw=counted[rowKey(r)];if(raw===undefined||raw==="")return null;const n=num(raw);if(Number.isNaN(n)||n<0)return NaN;return round6(n-r.system_qty)};
 const allocatedOf=(r:SheetRow)=>round6(Object.values(allocs[rowKey(r)]??{}).reduce((s,a)=>s+(Number.isNaN(num(a.qty))?0:num(a.qty)),0));
 const changedRows=useMemo(()=>rows.filter(r=>{const d=diffOf(r);return d!==null&&!Number.isNaN(d)&&d!==0}),[rows,counted]);
 const countedRows=useMemo(()=>rows.filter(r=>diffOf(r)!==null),[rows,counted]);

 async function openPicker(r:SheetRow,all=false){
  setPicker({row:r,list:[],loading:true,all});
  try{
   const res=await api<{data:Withdrawal[]}>("/api/warehouse/stock-counts/order-withdrawals?productId="+r.product_id+"&includeAll=1");
   setPicker({row:r,list:res.data,loading:false,all});
  }catch(e){setPicker(null);setError(e instanceof Error?e.message:"تعذر تحميل مسحوبات الطلبيات")}
 }
 function setAlloc(r:SheetRow,orderId:string,patch:Partial<Alloc>){
  setPlan(null);
  setAllocs(prev=>{const k=rowKey(r);const cur=prev[k]??{};const next={...cur,[orderId]:{qty:cur[orderId]?.qty??"",price:cur[orderId]?.price??"",...patch}};return {...prev,[k]:next}});
 }

 function buildBody(){
  return {
   warehouseId,notes:notes.trim()||null,
   lines:countedRows.map(r=>{
    const k=rowKey(r);const d=diffOf(r) as number;
    const list=Object.entries(allocs[k]??{}).filter(([,a])=>num(a.qty)>0).map(([orderId,a])=>({
     orderId,quantity:num(a.qty),
     ...(d>0&&a.price.trim()!==""&&!Number.isNaN(num(a.price))?{unitPrice:num(a.price)}:{})
    }));
    return {productId:r.product_id,locationId:r.location_id,systemQty:r.system_qty,countedQty:num(counted[k] as string),allocations:d===0?[]:list};
   })
  };
 }
 function localProblems(){
  const out:string[]=[];
  for(const r of countedRows){
   const d=diffOf(r);
   if(d===null)continue;
   if(Number.isNaN(d)){out.push(r.product_name+": الكمية الفعلية غير صحيحة");continue}
   if(d!==0){const a=allocatedOf(r);if(Math.abs(a-Math.abs(d))>1e-6)out.push(r.product_name+": وزّع "+formatQuantity(Math.abs(d),3)+" على طلبيات (الموزّع "+formatQuantity(a,3)+")")}
  }
  return out;
 }
 async function preview(){
  setError("");setMessage("");setPlan(null);
  if(!countedRows.length){setError("اكتب الكمية الفعلية لصنف واحد على الأقل");return}
  const probs=localProblems();if(probs.length){setError(probs.slice(0,4).join(" | "));return}
  setBusy(true);
  try{const r=await api<{data:Plan}>("/api/warehouse/stock-counts/preview",{method:"POST",body:JSON.stringify(buildBody())});setPlan(r.data)}
  catch(e){setError(e instanceof Error?e.message:"تعذرت المعاينة")}
  finally{setBusy(false)}
 }
 async function save(){
  if(!plan||plan.summary.problems>0)return;
  if(!await confirmAction("سيتم تسجيل الجرد وتحريك المخزن وتحميل/عكس التكلفة على الطلبيات. لا يمكن التراجع من هذه الصفحة. متابعة؟"))return;
  setBusy(true);setError("");
  try{
   const r=await api<{data:{count:{code:string}}}>("/api/warehouse/stock-counts",{method:"POST",body:JSON.stringify(buildBody())});
   setMessage("تم تسجيل الجرد "+r.data.count.code);setPlan(null);setCounted({});setAllocs({});setNotes("");await loadSheet();
  }catch(e){setError(e instanceof Error?e.message:"تعذر حفظ الجرد")}
  finally{setBusy(false)}
 }

 if(!allowed)return <div className="app-shell"><Sidebar active="/warehouse"/><main className="main"><section className="content">الجرد متاح لمن لديه صلاحية حركة المخزن وعرض التكاليف فقط.</section></main></div>;

 const pr=picker;
 const prRow=pr?.row;
 const prDiff=prRow?diffOf(prRow):null;
 const prKind=prDiff==null||Number.isNaN(prDiff)?null:prDiff<0?"SHORTAGE":prDiff>0?"SURPLUS":null;
 const prAllocated=prRow?allocatedOf(prRow):0;
 const prRemaining=prDiff==null||Number.isNaN(prDiff)?0:round6(Math.abs(prDiff)-prAllocated);

 return <div className="app-shell"><Sidebar active="/warehouse"/><main className="main"><style>{`.sc-in{min-height:40px;border:1px solid var(--border-strong,#cbd5e1);border-radius:10px;background:#fff;color:var(--ink,#0f172a);padding:8px 10px;font-size:14px;text-align:center;outline:0;transition:border-color .14s ease,box-shadow .14s ease}.sc-in:hover:not(:disabled){border-color:#94a3b8}.sc-in:focus{border-color:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,.15)}.sc-in:disabled{background:#f1f5f9;color:#94a3b8;cursor:not-allowed}.sc-in::placeholder{color:#a1adbd}`}</style>
  <header className="topbar"><div><h1 className="page-title">جرد المخزن</h1><p className="page-subtitle">اكتب الكمية الفعلية، وحدد الطلبية لكل نقص أو زيادة، وراجع المعاينة قبل الحفظ.</p></div></header>
  <section className="content">
   {error&&<div className="alert error">{error}</div>}
   {message&&<div className="alert success">{message}</div>}
   <div className="tabs" role="tablist" style={{display:"flex",gap:8,marginBottom:12}}>
    <button type="button" className={tab==="new"?"primary-button":"secondary-btn"} onClick={()=>setTab("new")}>جرد جديد</button>
    <button type="button" className={tab==="history"?"primary-button":"secondary-btn"} onClick={()=>setTab("history")}>سجل الجرد</button>
   </div>

   {tab==="history"&&<section className="card"><div className="card-header"><div><h2 className="card-title">سجل الجرد</h2><div className="form-hint">كل جرد مسجّل يظهر هنا بتاريخه والمخزن.</div></div></div>
    <div className="table-wrap"><table><thead><tr><th>الكود</th><th>التاريخ</th><th>المخزن</th><th>عدد الأصناف</th><th>ملاحظات</th></tr></thead><tbody>
     {history.length===0?<tr><td colSpan={5}><div className="empty-state">لا توجد عمليات جرد بعد.</div></td></tr>:history.map(h=><tr key={h.id}><td>{h.code}</td><td>{String(h.count_date).slice(0,10)}</td><td>{h.warehouse_name}</td><td>{h.line_count}</td><td>{h.notes??"—"}</td></tr>)}
    </tbody></table></div></section>}

   {tab==="new"&&<>
    <section className="card"><div className="card-header"><div><h2 className="card-title">ورقة الجرد</h2><div className="form-hint">اترك الكمية الفعلية فارغة للأصناف التي لم تجردها. الفرق يظهر فورًا.</div></div></div>
     <div className="form-grid">
      <label>المخزن<select value={warehouseId} onChange={e=>setWarehouseId(e.target.value)}>{warehouses.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
      <label>بحث عن صنف (لإضافة صنف رصيده صفر)<input value={search} onChange={e=>setSearch(e.target.value)} placeholder="اسم أو كود الصنف"/></label>
      <label>ملاحظات<input value={notes} onChange={e=>setNotes(e.target.value)} placeholder="اختياري"/></label>
     </div>
     {loading?<div className="empty-state">جارٍ التحميل…</div>:<div className="table-wrap"><table><thead><tr><th>الصنف</th><th>المكان</th><th>رصيد النظام</th><th>الكمية الفعلية</th><th>الفرق</th><th>الطلبيات</th></tr></thead><tbody>
      {rows.length===0?<tr><td colSpan={6}><div className="empty-state">لا توجد أرصدة في هذا المخزن. ابحث عن صنف لإضافته.</div></td></tr>:rows.map(r=>{
       const k=rowKey(r);const d=diffOf(r);const a=allocatedOf(r);
       const need=d!==null&&!Number.isNaN(d)&&d!==0;
       const ok=need&&Math.abs(a-Math.abs(d as number))<1e-6;
       return <tr key={k}>
        <td><strong>{r.product_name}</strong><div className="form-hint">{r.product_code} · {r.unit_name}</div></td>
        <td>{r.location_code??"الافتراضي"}</td>
        <td>{formatQuantity(r.system_qty,3)}</td>
        <td><input aria-label={"الكمية الفعلية "+r.product_name} className="sc-in" inputMode="decimal" style={{width:110}} value={counted[k]??""} onChange={e=>{setPlan(null);setCounted(prev=>({...prev,[k]:e.target.value}))}}/></td>
        <td>{d===null?"—":Number.isNaN(d)?"؟":<span style={{color:d<0?"#b42318":d>0?"#067647":undefined,fontWeight:600}}>{d>0?"+":""}{formatQuantity(d,3)} {d<0?"نقص":d>0?"زيادة":"مطابق"}</span>}</td>
        <td>{need?<div style={{display:"grid",gap:4}}><button type="button" className="secondary-btn" onClick={()=>void openPicker(r)}>مسحوبات الطلبيات</button><span className="form-hint" style={{color:ok?"#067647":"#b54708"}}>{ok?"تم التوزيع كاملًا":"موزّع "+formatQuantity(a,3)+" من "+formatQuantity(Math.abs(d as number),3)}</span></div>:"—"}</td>
       </tr>})}
     </tbody></table></div>}
     <div className="form-actions"><button type="button" className="primary-button" disabled={busy||!countedRows.length} onClick={()=>void preview()}>{busy?"جارٍ المعاينة…":"معاينة قبل الحفظ"}</button><span className="form-hint">{countedRows.length} صنف تم جرده، {changedRows.length} بفرق</span></div>
    </section>

    {plan&&<section className="card"><div className="card-header"><div><h2 className="card-title">معاينة الجرد: {plan.warehouse.name}</h2><div className="form-hint">لن يحدث أي تغيير قبل الضغط على «حفظ الجرد».</div></div></div>{plan.summary.warnings>0&&<div className="alert error" style={{background:"#fef2f2",color:"#b42318",border:"1px solid #dc2626",fontWeight:700,margin:"8px 0"}}>⚠ تحذير: {plan.summary.warnings} حالة هتخلّي تكلفة طلبية بالسالب. راجعها قبل الحفظ.</div>}
     <div className="stats finance-stats">
      <article className="card stat"><div className="stat-label">تكلفة النقص المحمّلة على الطلبيات (FIFO)</div><div className="stat-value">{formatMoney(plan.summary.shortageCost)}</div></article>
      <article className="card stat"><div className="stat-label">قيمة الزيادة المخصومة من الطلبيات</div><div className="stat-value">{formatMoney(plan.summary.reversalValue)}</div></article>
      <article className="card stat"><div className="stat-label">فرق السعر عن سعر السحب الأصلي</div><div className="stat-value">{formatMoney(plan.summary.priceDifference)}</div></article>
     </div>
     <div className="table-wrap"><table><thead><tr><th>الصنف</th><th>النظام</th><th>الفعلي</th><th>الفرق</th><th>الطلبية</th><th>الكمية</th><th>السعر</th><th>القيمة</th><th>فرق السعر</th></tr></thead><tbody>
      {plan.lines.map(l=>l.kind==="NONE"?<tr key={l.productId+l.locationCode}><td>{l.productName}</td><td>{formatQuantity(l.systemQty,3)}</td><td>{formatQuantity(l.countedQty,3)}</td><td colSpan={6}>مطابق، لا حركة</td></tr>:
       l.allocations.map((a,i)=><tr key={l.productId+l.locationCode+a.orderId+i}>
        {i===0&&<><td rowSpan={l.allocations.length}>{l.productName}{l.problems.length>0&&<div className="alert error">{l.problems.map(p=>p.split(":").slice(1).join(":")).join(" | ")}</div>}{l.warnings.length>0&&<div className="alert error" style={{background:"#fef2f2",color:"#b42318",border:"1px solid #dc2626",fontWeight:700}}>⚠ {l.warnings.map(p=>p.split(":").slice(1).join(":")).join(" | ")}</div>}</td><td rowSpan={l.allocations.length}>{formatQuantity(l.systemQty,3)}</td><td rowSpan={l.allocations.length}>{formatQuantity(l.countedQty,3)}</td><td rowSpan={l.allocations.length}>{l.diffQty>0?"+":""}{formatQuantity(l.diffQty,3)}</td></>}
        <td>{a.orderCode}<div className="form-hint">{l.kind==="SHORTAGE"?"يتحمّل نقص":"يُخصم منه"}</div></td><td>{formatQuantity(a.quantity,3)}</td><td>{formatMoney(a.unitPrice,4)}</td><td>{formatMoney(a.lotCost)}</td><td>{l.kind==="SURPLUS"?formatMoney(a.priceDifference):"—"}</td>
       </tr>))}
     </tbody></table></div>
     <div className="form-actions"><button type="button" className="primary-button" disabled={busy||plan.summary.problems>0} onClick={()=>void save()}>{busy?"جارٍ الحفظ…":"حفظ الجرد"}</button>{plan.summary.problems>0&&<span className="form-hint" style={{color:"#b42318"}}>صحّح الأخطاء الظاهرة أولًا</span>}</div>
    </section>}
   </>}
  </section>

  {pr&&prRow&&<div className="modal-backdrop" role="dialog" aria-modal="true"><div className="modal-card">
   <div className="card-header"><div><h2 className="card-title">مسحوبات الطلبيات: {prRow.product_name}</h2><div className="form-hint">{prKind==="SHORTAGE"?"نقص "+formatQuantity(Math.abs(prDiff as number),3)+": اختر الطلبية التي يُحمَّل عليها (بتكلفة FIFO الفعلية).":prKind==="SURPLUS"?"زيادة "+formatQuantity(prDiff as number,3)+": اختر الطلبية التي تُعكس عليها، وعدّل السعر لو احتجت (الافتراضي سعر سحبها الأصلي).":"اكتب الكمية الفعلية أولًا."}</div></div></div>
   {pr.loading?<div className="empty-state">جارٍ التحميل…</div>:<div className="table-wrap"><table><thead><tr><th>الطلبية</th><th>سحبت</th><th>اتعكس قبل كده</th><th>سعر السحب</th><th>الكمية</th>{prKind==="SURPLUS"&&<th>سعر العكس</th>}</tr></thead><tbody>
    {pr.list.length===0&&<tr><td colSpan={6}><div className="form-hint">لا توجد طلبيات.</div></td></tr>}
    {pr.list.map(w=>{const cur=allocs[rowKey(prRow)]?.[w.order_id]??{qty:"",price:""};return <React.Fragment key={w.order_id}><tr>
     <td><strong>{w.order_code}</strong><div className="form-hint">{w.order_name??""}</div><button type="button" className="secondary-btn" style={{marginTop:6,padding:"4px 10px",minHeight:30}} onClick={()=>setOpenDetail(openDetail===w.order_id?null:w.order_id)}>{openDetail===w.order_id?"إخفاء التفاصيل":"تفاصيل"}</button></td><td>{formatQuantity(w.withdrawn_qty,3)}</td><td>{formatQuantity(w.reversed_qty,3)}</td><td>{formatMoney(w.original_price,4)}</td>
     <td><input aria-label={"كمية الطلبية "+w.order_code} className="sc-in" inputMode="decimal" style={{width:90}} value={cur.qty} disabled={!prKind} onChange={e=>setAlloc(prRow,w.order_id,{qty:e.target.value})}/>{prKind==="SHORTAGE"&&<div className="form-hint">الحد الأقصى: كمية الجرد الناقصة (رصيد المخزن)</div>}{prKind==="SURPLUS"&&Number(cur.qty)>w.reversible_qty+1e-9&&<div className="form-hint" style={{color:"#dc2626",fontWeight:700}}>تحذير: أكبر من اللي سحبته الطلبية، تكلفتها هتبقى بالسالب</div>}</td>
     {prKind==="SURPLUS"&&<td><input aria-label={"سعر العكس "+w.order_code} className="sc-in" inputMode="decimal" style={{width:90}} placeholder={String(w.original_price)} value={cur.price} onChange={e=>setAlloc(prRow,w.order_id,{price:e.target.value})}/></td>}
    </tr>{openDetail===w.order_id&&<tr key={w.order_id+"-d"}><td colSpan={prKind==="SURPLUS"?6:5} style={{background:"var(--surface-2)"}}><div className="form-hint" style={{display:"flex",gap:18,flexWrap:"wrap",alignItems:"center"}}><span>حالة الطلبية: <strong>{w.status}</strong></span><span>إجمالي المسحوب: <strong>{formatQuantity(w.withdrawn_qty,3)}</strong></span><span>اتعكس سابقًا: <strong>{formatQuantity(w.reversed_qty,3)}</strong></span><span>المتاح للعكس: <strong>{formatQuantity(w.reversible_qty,3)}</strong></span><span>قيمة المسحوب بسعر السحب: <strong>{formatMoney(w.withdrawn_qty*w.original_price,2)}</strong></span><a href={"/orders/"+w.order_id} target="_blank" rel="noreferrer" style={{color:"#2563eb",fontWeight:700}}>فتح الطلبية كاملة</a></div></td></tr>}</React.Fragment>})}
   </tbody></table></div>}
   <div className="modal-actions" style={{gap:12,alignItems:"center"}}><button type="button" className="primary-button" onClick={()=>setPicker(null)}>تم</button><span className="form-hint" style={{color:prRemaining===0?"#067647":"#b54708"}}>{prRemaining===0?"تم توزيع الكمية كاملة":"المتبقي للتوزيع: "+formatQuantity(prRemaining,3)}</span></div>
  </div></div>}
 </main></div>;
}
