"use client";

import {FormEvent,useEffect,useMemo,useState} from "react";
import {api,ApiError} from "../../lib/api";
import {Sidebar} from "../../components/sidebar";
import {dayOnly,orderStatusLabel} from "../../components/customer-order-view";
import {formatQuantity} from "../../lib/format";
import {SearchableSelect} from "../../components/searchable-select";

type Customer={id:string;code:string;name:string;phone:string|null;email:string|null;is_active:boolean;order_count:number;account_count:number};
type OrderRow={id:string;code:string;order_name:string|null;status:string;customer_name:string|null;customer_id:string|null;linked_customer_name:string|null};
type Account={id:string;username:string;is_active:boolean;last_login_at:string|null};
type LinkRow={id:string;name:string|null;order_id:string|null;order_code:string|null;order_name:string|null;scope:"ORDER"|"CUSTOMER";url:string|null;expires_at:string;revoked_at:string|null;created_at:string;last_used_at:string|null};

const stamp=(value:string|null)=>value?new Date(value).toLocaleString("ar-EG",{dateStyle:"medium",timeStyle:"short"}):"—";

export default function CustomersPage(){
 const [customers,setCustomers]=useState<Customer[]>([]);
 const [orders,setOrders]=useState<OrderRow[]>([]);
 const [error,setError]=useState("");
 const [notice,setNotice]=useState("");
 const [busy,setBusy]=useState(false);
 const [selectedId,setSelectedId]=useState<string>("");
 const [search,setSearch]=useState("");
 const [newName,setNewName]=useState(""),[newPhone,setNewPhone]=useState(""),[newEmail,setNewEmail]=useState("");
 const [accountUsername,setAccountUsername]=useState("");
 const [accounts,setAccounts]=useState<Account[]>([]);
 const [linkOrderId,setLinkOrderId]=useState("ALL"),[linkName,setLinkName]=useState("");
 const [links,setLinks]=useState<LinkRow[]>([]);
 const [ttlDays,setTtlDays]=useState("30");
 const [freshLink,setFreshLink]=useState("");

 const selected=useMemo(()=>customers.find(customer=>customer.id===selectedId)??null,[customers,selectedId]);
 const customerOrders=useMemo(()=>orders.filter(order=>order.customer_id===selectedId),[orders,selectedId]);
 const visibleOrders=useMemo(()=>{
  const term=search.trim();
  if(!term)return orders.slice(0,40);
  return orders.filter(order=>[order.code,order.order_name??"",order.customer_name??"",order.linked_customer_name??""].some(value=>value.includes(term))).slice(0,40);
 },[orders,search]);

 async function load(){
  try{
   const [customerList,orderList]=await Promise.all([
    api<{data:Customer[]}>("/api/customers"),
    api<{data:OrderRow[]}>("/api/customer-portal/orders-index")
   ]);
   setCustomers(customerList.data);setOrders(orderList.data);
   setError("");
  }catch(err){
   if(err instanceof ApiError&&err.status===401){window.location.replace("/login?next=/customers");return}
   setError(err instanceof Error?err.message:"تعذر تحميل بيانات العملاء");
  }
 }
 useEffect(()=>{void load()},[]);

 useEffect(()=>{
  if(!selectedId){setAccounts([]);setLinks([]);setLinkOrderId("");return}
  let alive=true;
  api<{data:Account[]}>("/api/customers/"+selectedId+"/accounts")
   .then(result=>{if(alive)setAccounts(result.data)})
   .catch(()=>{if(alive)setAccounts([])});
  return()=>{alive=false};
 },[selectedId]);

 // Every link of the selected customer — order links and the one that covers all his orders.
 useEffect(()=>{
  if(!selectedId){setLinks([]);return}
  let alive=true;
  api<{data:LinkRow[]}>("/api/customer-portal/customers/"+selectedId+"/all-links")
   .then(result=>{if(alive)setLinks(result.data)})
   .catch(()=>{if(alive)setLinks([])});
  return()=>{alive=false};
 },[selectedId,freshLink]);

 async function run(action:()=>Promise<void>,fallback:string){
  setBusy(true);setError("");setNotice("");
  try{await action()}
  catch(err){setError(err instanceof Error?err.message:fallback)}
  finally{setBusy(false)}
 }

 async function createCustomer(event:FormEvent){
  event.preventDefault();
  await run(async()=>{
   await api("/api/customers",{method:"POST",body:JSON.stringify({name:newName.trim(),phone:newPhone.trim()||null,email:newEmail.trim()||null})});
   setNewName("");setNewPhone("");setNewEmail("");
   setNotice("تم إنشاء العميل.");
   await load();
  },"تعذر إنشاء العميل");
 }

 async function setOrderOwner(order:OrderRow,attach:boolean){
  if(!selectedId)return;
  await run(async()=>{
   await api("/api/customers/"+selectedId+"/orders",{method:"POST",body:JSON.stringify({orderId:order.id,attach})});
   setNotice(attach?"تم ربط الطلبية "+order.code+" بالعميل.":"تم فصل الطلبية "+order.code+" عن العميل.");
   await load();
  },"تعذر تحديث ربط الطلبية");
 }

 async function linkAccount(event:FormEvent){
  event.preventDefault();
  if(!selectedId)return;
  await run(async()=>{
   await api("/api/customers/"+selectedId+"/accounts",{method:"POST",body:JSON.stringify({username:accountUsername.trim()})});
   setAccountUsername("");setNotice("تم ربط حساب الدخول بالعميل.");
   const refreshed=await api<{data:Account[]}>("/api/customers/"+selectedId+"/accounts");
   setAccounts(refreshed.data);
   await load();
  },"تعذر ربط الحساب");
 }

 async function unlinkAccount(account:Account){
  if(!selectedId)return;
  await run(async()=>{
   await api("/api/customers/"+selectedId+"/accounts/"+account.id,{method:"DELETE"});
   setNotice("تم فصل الحساب "+account.username+".");
   setAccounts(current=>current.filter(item=>item.id!==account.id));
   await load();
  },"تعذر فصل الحساب");
 }

 async function createLink(){
  if(!selectedId)return;
  if(linkName.trim().length<2){setError("اكتب اسم للينك (حرفين على الأقل) عشان تعرفه بعدين.");return}
  await run(async()=>{
   const body=JSON.stringify({ttlDays:Number(ttlDays),name:linkName.trim()});
   const target=linkOrderId==="ALL"
    ? "/api/customer-portal/customers/"+selectedId+"/link"
    : "/api/customer-portal/orders/"+linkOrderId+"/link";
   const result=await api<{data:{token:string;url:string;expiresAt:string}}>(target,{method:"POST",body});
   setFreshLink(window.location.origin+result.data.url);
   setLinkName("");
   setNotice("تم إنشاء «"+linkName.trim()+"» صالح حتى "+stamp(result.data.expiresAt)+".");
  },"تعذر إنشاء اللينك");
 }

 async function renameLink(link:LinkRow){
  const next=window.prompt("اسم اللينك",link.name??"");
  if(next===null)return;
  const name=next.trim();
  if(name.length<2){setError("اسم اللينك لازم يكون حرفين على الأقل.");return}
  await run(async()=>{
   await api("/api/customer-portal/links/"+link.id,{method:"PATCH",body:JSON.stringify({name})});
   setLinks(current=>current.map(item=>item.id===link.id?{...item,name}:item));
   setNotice("تم تعديل اسم اللينك.");
  },"تعذر تعديل اسم اللينك");
 }

 async function extendLink(link:LinkRow,days=30){
  await run(async()=>{
   await api("/api/customer-portal/links/"+link.id,{method:"PATCH",body:JSON.stringify({ttlDays:days})});
   setNotice("تم تجديد اللينك " + days + " يوم.");
   const refreshed=await api<{data:LinkRow[]}>("/api/customer-portal/customers/"+selectedId+"/all-links");
   setLinks(refreshed.data);
  },"تعذر تجديد اللينك");
 }

 async function revokeLink(link:LinkRow){
  await run(async()=>{
   await api("/api/customer-portal/links/"+link.id,{method:"DELETE"});
   setNotice("تم إلغاء اللينك.");
   setLinks(current=>current.map(item=>item.id===link.id?{...item,revoked_at:new Date().toISOString()}:item));
  },"تعذر إلغاء اللينك");
 }

 async function copyLink(value:string){
  try{await navigator.clipboard.writeText(value);setNotice("تم نسخ اللينك.")}
  catch{setNotice("انسخ اللينك يدويًا من الحقل.")}
 }

 return <div className="app-shell"><Sidebar active="/customers"/><main className="main">
  <header className="topbar"><div><h1 className="page-title">العملاء وبوابة العميل</h1><p className="page-subtitle">سجل العملاء، ربط الطلبيات، حساب دخول واحد لكل عميل، ولينك موقّع لكل طلبية.</p></div></header>
  <section className="content">
   {error&&<div className="alert error">{error}</div>}
   {notice&&<div className="alert success">{notice}</div>}

   <form className="card form-card" onSubmit={createCustomer}>
    <div className="card-header"><div><h2 className="card-title">عميل جديد</h2><div className="form-hint">العميل كيان مستقل. حسابه بيدخل من نفس شاشة الدخول ويشوف طلبياته بس.</div></div></div>
    <div className="form-grid">
     <label>اسم العميل<input value={newName} onChange={e=>setNewName(e.target.value)} placeholder="مثال: شركة الجوهري" required/></label>
     <label>الهاتف<input value={newPhone} onChange={e=>setNewPhone(e.target.value)} placeholder="اختياري" inputMode="tel"/></label>
     <label>البريد<input value={newEmail} onChange={e=>setNewEmail(e.target.value)} placeholder="اختياري" inputMode="email"/></label>
    </div>
    <div className="form-actions"><button className="primary-button" disabled={busy||newName.trim().length<2}>{busy?"جارٍ الحفظ…":"حفظ العميل"}</button></div>
   </form>

   <section className="card">
    <div className="card-header"><div><h2 className="card-title">سجل العملاء</h2><div className="form-hint">اضغط على العميل لإدارة طلبياته وحسابه ولينكاته.</div></div><span className="count-badge">{customers.length}</span></div>
    <div className="table-wrap"><table>
     <thead><tr><th>العميل</th><th>الكود</th><th>الهاتف</th><th>الطلبيات</th><th>حسابات الدخول</th><th>إجراء</th></tr></thead>
     <tbody>{customers.map(customer=><tr key={customer.id} className={customer.id===selectedId?"cp-row-selected":"cp-row-clickable"} onClick={()=>{setSelectedId(customer.id);setFreshLink("");setLinkOrderId("")}}>
      <td className="strong">{customer.name}</td>
      <td className="mono">{customer.code}</td>
      <td>{customer.phone||"—"}</td>
      <td>{formatQuantity(customer.order_count,0)}</td>
      <td>{formatQuantity(customer.account_count,0)}</td>
      <td onClick={event=>event.stopPropagation()}><button type="button" className="secondary-btn" onClick={()=>{setSelectedId(customer.id);setFreshLink("");setLinkOrderId("")}}>{customer.id===selectedId?"محدد":"إدارة"}</button></td>
     </tr>)}{!customers.length&&<tr><td colSpan={6}>لا يوجد عملاء بعد. أضف أول عميل من الفورم فوق.</td></tr>}</tbody>
    </table></div>
   </section>

   {selected&&<>
    <section className="card">
     <div className="card-header"><div><h2 className="card-title">طلبيات {selected.name}</h2><div className="form-hint">ربط أو فصل الطلبية يدويًا. الطلبية مرتبطة بعميل واحد فقط في نفس الوقت.</div></div><span className="count-badge">{customerOrders.length}</span></div>
     {customerOrders.length?<div className="table-wrap"><table>
      <thead><tr><th>الطلبية</th><th>الكود</th><th>الحالة</th><th>إجراء</th></tr></thead>
      <tbody>{customerOrders.map(order=><tr key={order.id}>
       <td className="strong">{order.order_name||"—"}</td>
       <td className="mono">{order.code}</td>
       <td><span className={"cp-chip cp-chip-"+order.status.toLowerCase()}>{orderStatusLabel(order.status)}</span></td>
       <td><button type="button" className="danger-button" disabled={busy} onClick={()=>void setOrderOwner(order,false)}>فصل</button></td>
      </tr>)}</tbody>
     </table></div>:<div className="empty">مفيش طلبيات مربوطة بالعميل ده.</div>}
    </section>

    <section className="card">
     <div className="card-header"><div><h2 className="card-title">ربط طلبية موجودة</h2><div className="form-hint">ابحث بكود الطلبية أو اسم العميل القديم. الطلبيات المربوطة بعميل آخر لازم تتفصل الأول.</div></div></div>
     <div className="cp-toolbar"><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="ابحث: كود الطلبية أو اسم العميل"/></div>
     <div className="table-wrap"><table>
      <thead><tr><th>الطلبية</th><th>الكود</th><th>اسم العميل في الطلبية</th><th>مرتبطة بـ</th><th>إجراء</th></tr></thead>
      <tbody>{visibleOrders.map(order=><tr key={order.id}>
       <td>{order.order_name||"—"}</td>
       <td className="mono">{order.code}</td>
       <td>{order.customer_name||"—"}</td>
       <td>{order.linked_customer_name||"—"}</td>
       <td>{order.customer_id===selectedId
        ?<span className="form-hint">مرتبطة بالعميل الحالي</span>
        :<button type="button" className="secondary-btn" disabled={busy} onClick={()=>void setOrderOwner(order,true)}>ربط</button>}</td>
      </tr>)}{!visibleOrders.length&&<tr><td colSpan={5}>لا توجد نتائج.</td></tr>}</tbody>
     </table></div>
    </section>

    <section className="card">
     <div className="card-header"><div><h2 className="card-title">حساب دخول العميل</h2><div className="form-hint">حساب واحد لكل عميل. الحساب بيدخل من نفس شاشة الدخول ويشوف طلبيات العميل بس، بدون أي أسعار.</div></div><span className="count-badge">{accounts.length}</span></div>
     <form className="inline-form" onSubmit={linkAccount}>
      <label>اسم مستخدم الحساب<input value={accountUsername} onChange={e=>setAccountUsername(e.target.value)} placeholder="مثال: customer.johary" required/></label>
      <button className="primary-button" disabled={busy||!accountUsername.trim()}>{busy?"جارٍ الربط…":"ربط الحساب"}</button>
     </form>
     {accounts.length?<div className="table-wrap" style={{margin:"0 16px 16px"}}><table>
      <thead><tr><th>اسم المستخدم</th><th>الحالة</th><th>آخر دخول</th><th>إجراء</th></tr></thead>
      <tbody>{accounts.map(account=><tr key={account.id}>
       <td className="mono">{account.username}</td>
       <td>{account.is_active?"نشط":"موقوف"}</td>
       <td>{stamp(account.last_login_at)}</td>
       <td><button type="button" className="danger-button" disabled={busy} onClick={()=>void unlinkAccount(account)}>فصل</button></td>
      </tr>)}</tbody>
     </table></div>:<div className="cp-empty">مفيش حساب مرتبط. اكتب اسم المستخدم فوق واضغط «ربط الحساب».</div>}
    </section>

    <section className="card">
     <div className="card-header"><div><h2 className="card-title">لينكات العميل</h2><div className="form-hint">كل لينك ليه اسم، وتقدر تعدّل اسمه أو تجدده أو تلغيه من نفس المكان. لينك «كل الطلبيات» يغطي كل طلبيات العميل بدل ما تعمل لينك لكل طلبية.</div></div><span className="count-badge">{links.filter(link=>!link.revoked_at).length}</span></div>
     <div className="cp-toolbar">
      <label>اسم اللينك<input value={linkName} onChange={e=>setLinkName(e.target.value)} placeholder="مثال: متابعة طلبيات يناير" maxLength={80}/></label>
      <label>يفتح<SearchableSelect value={linkOrderId} onChange={value=>{setLinkOrderId(value);setFreshLink("")}} options={[{value:"ALL",label:"كل طلبيات العميل"},...customerOrders.map(order=>({value:order.id,label:order.code,meta:order.order_name??""}))]} placeholder="كل طلبيات العميل" searchPlaceholder="ابحث في الطلبيات"/></label>
      <label>المدة<SearchableSelect value={ttlDays} onChange={setTtlDays} options={[{value:"7",label:"٧ أيام"},{value:"30",label:"٣٠ يوم"},{value:"90",label:"٩٠ يوم"},{value:"365",label:"سنة"}]} placeholder="المدة"/></label>
      <button type="button" className="primary-button" disabled={busy||!selectedId||!linkName.trim()} onClick={()=>void createLink()}>إنشاء لينك</button>
     </div>
     {freshLink&&<div className="cp-fresh-link"><input readOnly value={freshLink} onFocus={e=>e.currentTarget.select()}/><button type="button" className="secondary-btn" onClick={()=>void copyLink(freshLink)}>نسخ</button><a className="secondary-btn" href={freshLink} target="_blank" rel="noreferrer">فتح</a></div>}
     {links.length?<div className="table-wrap" style={{margin:"0 16px 16px"}}><table>
      <thead><tr><th>الاسم</th><th>يفتح</th><th>ينتهي</th><th>آخر استخدام</th><th>الحالة</th><th>إجراءات</th></tr></thead>
      <tbody>{links.map(link=>{
       const expired=new Date(link.expires_at).getTime()<Date.now();
       const state=link.revoked_at?"ملغي":expired?"منتهي":"ساري";
       return <tr key={link.id}>
        <td className="strong">{link.name||"—"}</td>
        <td>{link.scope==="CUSTOMER"?"كل طلبيات العميل":(link.order_code??"—")}</td>
        <td>{dayOnly(link.expires_at)}</td>
        <td>{stamp(link.last_used_at)}</td>
        <td><span className={"status "+(state==="ساري"?"success":state==="منتهي"?"warning":"muted")}>{state}</span></td>
        <td><div className="row-actions">
         {link.url&&!link.revoked_at&&<button type="button" className="secondary-btn" onClick={()=>void copyLink(window.location.origin+link.url)}>نسخ</button>}
         {!link.revoked_at&&<button type="button" className="secondary-btn" disabled={busy} onClick={()=>void renameLink(link)}>تعديل الاسم</button>}
         {!link.revoked_at&&<button type="button" className="secondary-btn" disabled={busy} onClick={()=>void extendLink(link,30)}>تجديد ٣٠ يوم</button>}
         {!link.revoked_at&&<button type="button" className="danger-button" disabled={busy} onClick={()=>void revokeLink(link)}>إلغاء</button>}
         {link.revoked_at&&<span className="form-hint">ملغي</span>}
        </div></td>
       </tr>})}</tbody>
     </table></div>:<div className="cp-empty">مفيش لينكات للعميل ده. اكتب اسم واختار الطلبية أو «كل الطلبيات» واضغط إنشاء.</div>}
    </section>
   </>}
  </section>
 </main></div>;
}
