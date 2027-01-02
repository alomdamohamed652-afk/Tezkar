"use client";
import {FormEvent,useEffect,useMemo,useState} from "react";
import {api,ApiError} from "../../lib/api";
import {Sidebar} from "../../components/sidebar";
import {SearchableSelect} from "../../components/searchable-select";
import {formatQuantity} from "../../lib/format";

type Sample={
  id:string;code:string;status:string;quantity:string|number;produced_quantity:string|number;ready_quantity:string|number;
  requested_at:string;due_date:string|null;delivered_at:string|null;notes:string|null;item_name:string|null;
  customer_id:string;customer_name:string;customer_phone:string|null;
  product_id:string|null;product_name:string|null;unit_name:string|null;
  converted_order_id:string|null;order_code:string|null;photo_count:string|number;
};
type Customer={id:string;name:string;phone:string|null};
type Product={id:string;name:string;unit_name?:string|null};
type Photo={id:string;filename:string|null;mime_type:string;byte_size:number;created_at:string};

const statusLabels:Record<string,string>={PENDING_APPROVAL:"بانتظار موافقة",IN_PROGRESS:"قيد التجهيز",DELIVERED:"تم التسليم",CANCELLED:"ملغاة"};
const statusClass:Record<string,string>={PENDING_APPROVAL:"wait",IN_PROGRESS:"wait",DELIVERED:"ok",CANCELLED:"muted"};
const day=(value:string|null)=>value?new Date(value).toLocaleDateString("ar-EG",{day:"numeric",month:"long"}):"—";
const isLate=(sample:Sample)=>{
  if(!sample.due_date||sample.status==="DELIVERED"||sample.status==="CANCELLED")return false;
  return new Date(sample.due_date).getTime()<Date.now()-24*60*60*1000;
};

export default function SamplesPage(){
 const [samples,setSamples]=useState<Sample[]>([]);
 const [customers,setCustomers]=useState<Customer[]>([]);
 const [products,setProducts]=useState<Product[]>([]);
 const [q,setQ]=useState(""),[status,setStatus]=useState(""),[customerId,setCustomerId]=useState(""),[from,setFrom]=useState(""),[to,setTo]=useState("");
 const [error,setError]=useState(""),[notice,setNotice]=useState("");
 const [busy,setBusy]=useState(false);
 const [formOpen,setFormOpen]=useState(false);
 const [newCustomer,setNewCustomer]=useState(false);
 const [formCustomer,setFormCustomer]=useState(""),[formCustomerName,setFormCustomerName]=useState(""),[formCustomerPhone,setFormCustomerPhone]=useState("");
 const [formProduct,setFormProduct]=useState(""),[formItem,setFormItem]=useState(""),[formQty,setFormQty]=useState(""),[formDue,setFormDue]=useState(""),[formNotes,setFormNotes]=useState("");
 const [galleryFor,setGalleryFor]=useState<Sample|null>(null);
 const [photos,setPhotos]=useState<Photo[]>([]);
 const [editFor,setEditFor]=useState<Sample|null>(null);
 const [editProduced,setEditProduced]=useState(""),[editReady,setEditReady]=useState(""),[editStatus,setEditStatus]=useState("");

 const query=useMemo(()=>{
  const params=new URLSearchParams();
  if(q.trim())params.set("q",q.trim());
  if(status)params.set("status",status);
  if(customerId)params.set("customerId",customerId);
  if(from)params.set("from",from);
  if(to)params.set("to",to);
  return params.toString();
 },[q,status,customerId,from,to]);

 async function load(){
  try{
   const result=await api<{data:Sample[]}>("/api/samples"+(query?"?"+query:""));
   setSamples(result.data);setError("");
   // A link from the management dashboard opens that sample straight away.
   const wanted=typeof window==="undefined"?null:new URLSearchParams(window.location.search).get("id");
   if(wanted){const match=result.data.find(sample=>sample.id===wanted);if(match)setEditFor(match)}
  }catch(err){
   if(err instanceof ApiError&&err.status===401){window.location.replace("/login?next=/samples");return}
   setError(err instanceof Error?err.message:"تعذر تحميل العينات");
  }
 }
 useEffect(()=>{void load()},[query]);
 useEffect(()=>{
  void api<{data:Customer[]}>("/api/customers").then(result=>setCustomers(result.data)).catch(()=>setCustomers([]));
  void api<{data:Product[]}>("/api/products?limit=200").then(result=>setProducts(result.data)).catch(()=>setProducts([]));
 },[]);

 const stats=useMemo(()=>{
  const count=(value:string)=>samples.filter(sample=>sample.status===value).length;
  return {
   total:samples.length,
   pending:count("PENDING_APPROVAL"),
   inProgress:count("IN_PROGRESS"),
   delivered:count("DELIVERED"),
   late:samples.filter(isLate).length
  };
 },[samples]);

 async function createSample(event:FormEvent){
  event.preventDefault();
  if(busy)return;
  setBusy(true);setError("");setNotice("");
  try{
   await api("/api/samples",{method:"POST",body:JSON.stringify({
    customerId:newCustomer?undefined:(formCustomer||undefined),
    customer:newCustomer?{name:formCustomerName.trim(),phone:formCustomerPhone.trim()||undefined}:undefined,
    productId:formProduct||undefined,
    itemName:formProduct?undefined:(formItem.trim()||undefined),
    quantity:Number(formQty),
    dueDate:formDue||null,
    notes:formNotes.trim()||null
   })});
   setNotice("تم إنشاء العينة");
   setFormQty("");setFormItem("");setFormNotes("");setFormDue("");setFormOpen(false);
   await load();
  }catch(err){
   setError(err instanceof Error?err.message:"تعذر إنشاء العينة");
  }finally{setBusy(false)}
 }

 async function saveQuantities(event:FormEvent){
  event.preventDefault();
  if(!editFor||busy)return;
  setBusy(true);setError("");
  try{
   await api("/api/samples/"+editFor.id,{method:"PATCH",body:JSON.stringify({
    producedQuantity:Number(editProduced||0),
    readyQuantity:Number(editReady||0),
    status:editStatus||undefined
   })});
   setNotice("تم تحديث كميات العينة");setEditFor(null);await load();
  }catch(err){
   setError(err instanceof Error?err.message:"تعذر تحديث العينة");
  }finally{setBusy(false)}
 }

 async function openGallery(sample:Sample){
  setGalleryFor(sample);setPhotos([]);
  try{
   const result=await api<{data:Photo[]}>("/api/samples/"+sample.id+"/photos");
   setPhotos(result.data);
  }catch{setPhotos([])}
 }

 async function convert(sample:Sample,mode:"NEW"|"EXISTING"){
  setError("");setNotice("");
  try{
   const body=mode==="NEW"?{mode:"NEW"}:{mode:"EXISTING",orderId:window.prompt("كود أو رقم الطلبية (ID)؟")||undefined};
   if(mode==="EXISTING"&&!body.orderId)return;
   await api("/api/samples/"+sample.id+"/convert",{method:"POST",body:JSON.stringify(body)});
   setNotice(mode==="NEW"?"تم إنشاء طلبية من العينة":"تم ربط العينة بالطلبية");
   await load();
  }catch(err){
   setError(err instanceof Error?err.message:"تعذر تحويل العينة");
  }
 }

 return <div className="app-shell"><Sidebar active="/samples"/><main className="main"><div className="content">
  <div className="topbar"><div><h1 className="page-title">العينات</h1><p className="page-subtitle">عينات العملاء من الطلب للتجهيز للتسليم، ومتابعة اللي بانتظار موافقة أو متأخر</p></div>
   <button type="button" className="primary-button" onClick={()=>setFormOpen(value=>!value)}>{formOpen?"إغلاق":"+ عينة جديدة"}</button></div>

  {error&&<div className="alert error">{error}</div>}
  {notice&&<div className="alert success">{notice}</div>}

  <div className="stats">
   <article className="card stat"><div className="stat-label">عينات الشهر</div><div className="stat-value">{formatQuantity(stats.total)}</div><div className="stat-note">حسب البحث الحالي</div></article>
   <article className="card stat warning"><div className="stat-label">بانتظار موافقة</div><div className="stat-value">{formatQuantity(stats.pending)}</div><div className="stat-note">محتاجة قرار</div></article>
   <article className="card stat accent"><div className="stat-label">قيد التجهيز</div><div className="stat-value">{formatQuantity(stats.inProgress)}</div><div className="stat-note">في الإنتاج أو التغليف</div></article>
   <article className="card stat"><div className="stat-label">تم التسليم</div><div className="stat-value">{formatQuantity(stats.delivered)}</div><div className="stat-note">{formatQuantity(stats.late)} متأخرة</div></article>
  </div>

  {formOpen&&<section className="card" style={{marginBottom:16}}>
   <div className="card-header"><h2 className="card-title">عينة جديدة</h2></div>
   <form className="card-body form-grid" onSubmit={createSample}>
    <label>العميل
     <SearchableSelect value={newCustomer?"__new":formCustomer} onChange={value=>{setNewCustomer(value==="__new");setFormCustomer(value==="__new"?"":value)}} options={[{value:"",label:"اختر عميلًا"},...customers.map(customer=>({value:customer.id,label:customer.name,meta:customer.phone??""})),{value:"__new",label:"+ عميل جديد"}]} placeholder="اختر عميلًا" searchPlaceholder="ابحث باسم العميل أو التليفون"/>
    </label>
    {newCustomer&&<><label>اسم العميل الجديد<input value={formCustomerName} onChange={e=>setFormCustomerName(e.target.value)} required/></label>
     <label>تليفون العميل<input value={formCustomerPhone} onChange={e=>setFormCustomerPhone(e.target.value)}/></label></>}
    <label>الصنف
     <SearchableSelect value={formProduct} onChange={setFormProduct} options={[{value:"",label:"صنف مكتوب بالإيد"},...products.map(product=>({value:product.id,label:product.name}))]} placeholder="اختر الصنف" searchPlaceholder="ابحث في الأصناف"/>
    </label>
    {!formProduct&&<label>اسم الصنف المكتوب<input value={formItem} onChange={e=>setFormItem(e.target.value)} placeholder="مثال: كروت دعوة" required/></label>}
    <label>الكمية المطلوبة<input inputMode="decimal" value={formQty} onChange={e=>setFormQty(e.target.value)} required/></label>
    <label>تاريخ التسليم <span className="optional">اختياري</span><input type="date" value={formDue} onChange={e=>setFormDue(e.target.value)}/></label>
    <label style={{gridColumn:"1/-1"}}>ملاحظات <span className="optional">اختياري</span><textarea value={formNotes} onChange={e=>setFormNotes(e.target.value)} rows={2}/></label>
    <div className="form-actions" style={{gridColumn:"1/-1"}}><button type="submit" className="primary-button" disabled={busy}>{busy?"جارٍ الحفظ":"حفظ العينة"}</button></div>
   </form>
  </section>}

  <section className="card" style={{marginBottom:16}}>
   <div className="card-header"><h2 className="card-title">بحث وتصفية</h2></div>
   <div className="card-body form-grid">
    <label>بحث<input value={q} onChange={e=>setQ(e.target.value)} placeholder="كود العينة أو العميل أو الصنف"/></label>
    <label>الحالة<SearchableSelect value={status} onChange={setStatus} options={[{value:"",label:"كل الحالات"},...Object.entries(statusLabels).map(([value,label])=>({value,label}))]} placeholder="كل الحالات"/></label>
    <label>العميل<SearchableSelect value={customerId} onChange={setCustomerId} options={[{value:"",label:"كل العملاء"},...customers.map(customer=>({value:customer.id,label:customer.name,meta:customer.phone??""}))]} placeholder="كل العملاء" searchPlaceholder="ابحث باسم العميل"/></label>
    <label>من تاريخ<input type="date" value={from} onChange={e=>setFrom(e.target.value)}/></label>
    <label>إلى تاريخ<input type="date" value={to} onChange={e=>setTo(e.target.value)}/></label>
   </div>
  </section>

  <section className="card">
   <div className="card-header" style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}><h2 className="card-title">كل العينات</h2><span className="pill muted">{formatQuantity(samples.length)} عينة</span></div>
   <div className="card-body" style={{padding:0,overflowX:"auto"}}>
    <table className="data-table">
     <thead><tr><th>كود العينة</th><th>العميل</th><th>الصنف</th><th>الكمية</th><th>المنجز</th><th>الجاهز</th><th>الطلب</th><th>التسليم</th><th>الحالة</th><th>صور</th><th></th></tr></thead>
     <tbody>
      {samples.map(sample=><tr key={sample.id}>
       <td><bdi>{sample.code}</bdi></td>
       <td>{sample.customer_name}<span className="form-hint">{sample.customer_phone||""}</span></td>
       <td>{sample.product_name||sample.item_name||"—"}{sample.order_code&&<span className="form-hint">طلبية <bdi>{sample.order_code}</bdi></span>}</td>
       <td>{formatQuantity(sample.quantity)} {sample.unit_name||""}</td>
       <td>{formatQuantity(sample.produced_quantity)}</td>
       <td>{formatQuantity(sample.ready_quantity)}</td>
       <td>{day(sample.requested_at)}</td>
       <td>{day(sample.due_date)}</td>
       <td><span className={"pill "+(isLate(sample)?"due":statusClass[sample.status]||"muted")}>{isLate(sample)?"متأخرة":statusLabels[sample.status]||sample.status}</span></td>
       <td>{Number(sample.photo_count)>0?<button type="button" className="link-button" onClick={()=>void openGallery(sample)}>{formatQuantity(sample.photo_count)} صورة</button>:"—"}</td>
       <td><div style={{display:"flex",gap:6}}>
        <button type="button" className="secondary-btn" onClick={()=>{setEditFor(sample);setEditProduced(String(sample.produced_quantity));setEditReady(String(sample.ready_quantity));setEditStatus(sample.status)}}>كميات</button>
        {!sample.converted_order_id&&<><button type="button" className="secondary-btn" onClick={()=>void convert(sample,"NEW")}>طلبية جديدة</button>
        <button type="button" className="secondary-btn" onClick={()=>void convert(sample,"EXISTING")}>ربط بطلبية</button></>}
       </div></td>
      </tr>)}
      {!samples.length&&<tr><td colSpan={11} style={{textAlign:"center",color:"var(--muted)"}}>مفيش عينات مطابقة</td></tr>}
     </tbody>
    </table>
   </div>
  </section>

  {editFor&&<div className="modal-backdrop" onClick={()=>!busy&&setEditFor(null)}><div className="modal-card" onClick={e=>e.stopPropagation()}>
   <div className="card-header"><h2 className="card-title">كميات العينة <bdi>{editFor.code}</bdi></h2></div>
   <form className="card-body form-grid" onSubmit={saveQuantities}>
    <label>الكمية المطلوبة<input value={String(editFor.quantity)} readOnly disabled/></label>
    <label>المنجز<input inputMode="decimal" value={editProduced} onChange={e=>setEditProduced(e.target.value)}/></label>
    <label>الجاهز<input inputMode="decimal" value={editReady} onChange={e=>setEditReady(e.target.value)}/></label>
    <label>الحالة<SearchableSelect value={editStatus} onChange={setEditStatus} options={Object.entries(statusLabels).map(([value,label])=>({value,label}))} placeholder="اختر الحالة"/></label>
    <div className="form-actions" style={{gridColumn:"1/-1"}}><button type="submit" className="primary-button" disabled={busy}>حفظ</button><button type="button" className="secondary-btn" onClick={()=>setEditFor(null)}>إلغاء</button></div>
   </form>
  </div></div>}

  {galleryFor&&<div className="modal-backdrop" onClick={()=>setGalleryFor(null)}><div className="modal-card" onClick={e=>e.stopPropagation()}>
   <div className="card-header" style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}><h2 className="card-title">صور العينة <bdi>{galleryFor.code}</bdi></h2><button type="button" className="secondary-btn" onClick={()=>setGalleryFor(null)}>إغلاق</button></div>
   <div className="card-body" style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:10}}>
    {photos.map(photo=><a key={photo.id} href={"/api/samples/photos/"+photo.id+"/content"} target="_blank" rel="noreferrer">
     <img src={"/api/samples/photos/"+photo.id+"/content"} alt={photo.filename||"صورة العينة"} style={{width:"100%",borderRadius:10,border:"1px solid var(--border)"}}/>
    </a>)}
    {!photos.length&&<p className="form-hint">مفيش صور لهذه العينة لسه.</p>}
   </div>
  </div></div>}
 </div></main></div>;
}
