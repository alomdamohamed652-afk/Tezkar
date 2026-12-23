"use client";
import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api";
import { Sidebar, usePermissions } from "../../components/sidebar";
import { SearchableSelect } from "../../components/searchable-select";
import { EmployeeMultiSelect } from "../../components/employee-multi-select";
import { dueDateKey, formatDueDate, isOverdue, localDateKey } from "../../lib/task-due-date.mjs";
import { TaskWorkspace } from "../../components/task-chat";
import { TaskStatusFilter } from "../../components/task-status-filter";
import { DraftStrip, PhotoPickerButton, VoiceRecorderButton, type DraftAttachment } from "../../components/task-media";
import Link from "next/link";

type Employee={id:string;code:string;full_name:string;is_active:boolean};
type Assignee={employee_id:string;employee_code:string;employee_name:string};
type Task={id:string;code:string;title:string;description:string|null;status:string;priority:string;due_date:string|null;created_at:string;creator_username:string;assignees:Assignee[];comment_count:number;media_count:number};
type TransferHistory={id:string;from_assignees:{employee_id:string;employee_name:string;employee_code:string}[];to_employee_name:string;to_employee_code:string;reason:string;created_at:string;transferred_by_username:string};
const statuses:Record<string,string>={OPEN:"جديدة",IN_PROGRESS:"جاري التنفيذ",BLOCKED:"متوقفة",COMPLETED:"مكتملة",CANCELLED:"ملغاة"};
const priorities:Record<string,string>={LOW:"منخفضة",NORMAL:"عادية",HIGH:"مهمة",URGENT:"عاجلة"};
const statusUpdateOptions=Object.entries(statuses).filter(([v])=>v!=="CANCELLED").map(([value,label])=>({value,label}));
export default function TasksPage(){
 const {has,session}=usePermissions();
 const [tasks,setTasks]=useState<Task[]>([]),[employees,setEmployees]=useState<Employee[]>([]);
 const [loading,setLoading]=useState(true),[saving,setSaving]=useState(false),[error,setError]=useState("");
 const canManageTasks=has("tasks.create")||has("tasks.edit");
 const [drafts,setDrafts]=useState<DraftAttachment[]>([]);
 const [showForm,setShowForm]=useState(false),[title,setTitle]=useState(""),[description,setDescription]=useState(""),[priority,setPriority]=useState("NORMAL"),[dueDate,setDueDate]=useState(""),[assignees,setAssignees]=useState<string[]>([]);
 const [search,setSearch]=useState(""),[statusFilter,setStatusFilter]=useState(""),[workspaceTask,setWorkspaceTask]=useState<Task|null>(null);
 const [transferTask,setTransferTask]=useState<Task|null>(null),[transferEmployee,setTransferEmployee]=useState(""),[transferReason,setTransferReason]=useState(""),[transferBusy,setTransferBusy]=useState(false);
 const [transferHistoryTask,setTransferHistoryTask]=useState<Task|null>(null),[transferHistory,setTransferHistory]=useState<TransferHistory[]>([]),[transferHistoryBusy,setTransferHistoryBusy]=useState(false);
 async function load(){setLoading(true);setError("");try{const t=await api<{data:Task[]}>("/api/tasks");setTasks(t.data);}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل المهام")}finally{setLoading(false)}}
 useEffect(()=>{void load()},[canManageTasks]);
 async function loadEmployees(){if(employees.length)return;try{const e=await api<{data:Employee[]}>("/api/employees");setEmployees(e.data.filter(x=>x.is_active));}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل قائمة الموظفين")}}
 const visible=useMemo(()=>tasks.filter(t=>(!statusFilter||t.status===statusFilter)&&(!search||[t.code,t.title,t.description||"",...t.assignees.map(a=>a.employee_name)].join(" ").toLowerCase().includes(search.toLowerCase()))),[tasks,statusFilter,search]);
 const statusOptions=useMemo(()=>Object.entries(statuses).map(([value,label])=>({value,label,tone:(value==="COMPLETED"?"success":value==="BLOCKED"?"danger":value==="IN_PROGRESS"?"warning":"muted") as "success"|"danger"|"warning"|"muted"})),[]);
 const statusCounts=useMemo(()=>tasks.reduce<Record<string,number>>((acc,t)=>{acc[t.status]=(acc[t.status]??0)+1;return acc;},{}),[tasks]);
 async function submit(e:FormEvent){e.preventDefault();setSaving(true);setError("");try{
  const created=await api<{data:{id:string}}>("/api/tasks",{method:"POST",body:JSON.stringify({title,description:description||null,priority,dueDate:dueDate||null,assigneeEmployeeIds:assignees})});
  const newId=created.data.id;
  let mediaNote="";
  if(drafts.length){
   try{
    await api("/api/tasks/"+newId+"/media",{method:"POST",body:JSON.stringify({attachments:drafts.map(d=>({kind:d.kind,mimeType:d.mimeType,dataBase64:d.dataBase64,durationSeconds:d.durationSeconds,width:d.width,height:d.height}))})});
   }catch(cause){mediaNote="اتعملت المهمة، لكن المرفقات مـترفعتش: "+(cause instanceof Error?cause.message:"خطأ غير متوقع")}
  }
  setTitle("");setDescription("");setPriority("NORMAL");setDueDate("");setAssignees([]);setDrafts([]);setShowForm(false);await load();
  if(mediaNote)setError(mediaNote);
 }catch(e){setError(e instanceof Error?e.message:"تعذر إنشاء المهمة")}finally{setSaving(false)}}
 async function updateStatus(t:Task,status:string){setError("");try{await api("/api/tasks/"+t.id,{method:"PATCH",body:JSON.stringify({status})});await load()}catch(e){setError(e instanceof Error?e.message:"تعذر تحديث حالة المهمة")}}
 async function openTransferHistory(t:Task){setTransferHistoryTask(t);setTransferHistory([]);setTransferHistoryBusy(true);setError("");try{const r=await api<{data:TransferHistory[]}>("/api/tasks/"+t.id+"/transfers");setTransferHistory(r.data)}catch(e){setError(e instanceof Error?e.message:"تعذر تحميل سجل النقل")}finally{setTransferHistoryBusy(false)}}
 async function transferTaskSubmit(e:FormEvent){e.preventDefault();if(!transferTask||!transferEmployee||transferReason.trim().length<3)return;setTransferBusy(true);setError("");try{await api("/api/tasks/"+transferTask.id+"/transfer",{method:"POST",body:JSON.stringify({toEmployeeId:transferEmployee,reason:transferReason.trim()})});setTransferTask(null);setTransferEmployee("");setTransferReason("");await load()}catch(e){setError(e instanceof Error?e.message:"تعذر نقل المهمة")}finally{setTransferBusy(false)}}
 const [editingDue,setEditingDue]=useState("");
 async function saveDueDate(t:Task,value:string){const next=value||null;if(dueDateKey(t.due_date)===(next??"")){setEditingDue("");return}setError("");try{await api("/api/tasks/"+t.id,{method:"PATCH",body:JSON.stringify({dueDate:next})});setEditingDue("");await load()}catch(e){setError(e instanceof Error?e.message:"تعذر تحديث تاريخ الاستحقاق")}}
 const canUpdate=has("tasks.edit")||has("tasks.update_own");
 // The table scrolls sideways on a phone; always open it on the first column (the task title)
 // instead of leaving the reader parked on the action buttons.
 const tableWrapRef=useRef<HTMLDivElement|null>(null);
 useEffect(()=>{const el=tableWrapRef.current;if(el)el.scrollLeft=0},[visible,loading]);
 return <div className="app-shell"><Sidebar active="/tasks"/><main className="main">
  <header className="topbar"><div><h1 className="page-title">إدارة المهام</h1><p className="page-subtitle">إنشاء المهام، توزيع المسؤوليات، متابعة المواعيد والتعليقات وحالة التنفيذ.</p></div><div className="tk-header-actions"><Link className="secondary-btn" href="/tasks/progress">تقدم المهام</Link>{has("tasks.create")&&<button className="primary-button" onClick={()=>{const next=!showForm;setShowForm(next);if(next)void loadEmployees()}}>{showForm?"إلغاء":"＋ مهمة جديدة"}</button>}</div></header>
  <section className="content">
   {error&&<div className="alert error">{error}</div>}
   <div className="stats"><article className="card stat"><div className="stat-label">كل المهام</div><div className="stat-value">{tasks.length}</div></article><article className="card stat warning"><div className="stat-label">جديدة</div><div className="stat-value">{tasks.filter(t=>t.status==="OPEN").length}</div></article><article className="card stat accent"><div className="stat-label">قيد التنفيذ</div><div className="stat-value">{tasks.filter(t=>t.status==="IN_PROGRESS").length}</div></article><article className="card stat"><div className="stat-label">مكتملة</div><div className="stat-value">{tasks.filter(t=>t.status==="COMPLETED").length}</div></article></div>
   {showForm&&has("tasks.create")&&<form className="card form-card" onSubmit={submit}><div className="card-header"><h2 className="card-title">إنشاء مهمة جديدة</h2></div><div className="form-grid">
    <label>عنوان المهمة<input value={title} onChange={e=>setTitle(e.target.value)} required minLength={3} maxLength={240} placeholder="مثال: مراجعة مخزون الخامات"/></label>
    <label>الأولوية<select value={priority} onChange={e=>setPriority(e.target.value)}>{Object.entries(priorities).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label>
    <label>تاريخ الاستحقاق<input type="date" min={localDateKey()} value={dueDate} onChange={e=>setDueDate(e.target.value)}/></label>
    <div className="form-field emp-picker-field"><span className="form-field-label">الموظفون المكلفون</span><EmployeeMultiSelect employees={employees} value={assignees} onChange={setAssignees}/></div>
    <label style={{gridColumn:"1 / -1"}}>التفاصيل<textarea value={description} onChange={e=>setDescription(e.target.value)} rows={3} maxLength={4000} placeholder="المطلوب، خطوات التنفيذ، وأي ملاحظات..."/></label>
    <div className="form-field" style={{gridColumn:"1 / -1"}}><span className="form-field-label">مرفقات المهمة <span className="optional">اختياري</span></span>
     <div className="tk-tools"><PhotoPickerButton disabled={saving} onPicked={list=>setDrafts(current=>[...current,...list].slice(0,6))}/><VoiceRecorderButton disabled={saving} onRecorded={item=>setDrafts(current=>[...current,item].slice(0,6))}/></div>
     <DraftStrip items={drafts} onRemove={key=>setDrafts(list=>list.filter(item=>item.key!==key))}/>
     <div className="form-hint">الصور والتسجيلات بتتحفظ مع المهمة وتظهر في تاب «صور وتسجيلات المهمة» جنب أي حاجة تتبعت بعد كده في المحادثة.</div>
    </div>
   </div><div className="form-actions"><button className="primary-button" disabled={saving||title.trim().length<3}>{saving?"جارٍ الحفظ...":"حفظ المهمة"}</button></div></form>}
   <section className="card"><div className="card-header"><h2 className="card-title">قائمة المهام</h2><span className="count-badge">{visible.length}</span></div>
    <div className="toolbar"><input placeholder="بحث بالكود أو العنوان أو الموظف..." value={search} onChange={e=>setSearch(e.target.value)}/><TaskStatusFilter value={statusFilter} onChange={setStatusFilter} options={statusOptions} counts={statusCounts} total={tasks.length}/></div>
    {loading?<div className="empty">جارٍ تحميل المهام...</div>:!visible.length?<div className="empty">لا توجد مهام مطابقة. أنشئ أول مهمة من الزر بالأعلى.</div>:<div className="table-wrap" ref={tableWrapRef}><table className="tasks-table"><colgroup><col style={{width:"22%"}}/><col style={{width:"14%"}}/><col style={{width:"7%"}}/><col style={{width:"13%"}}/><col style={{width:"8%"}}/><col style={{width:"36%"}}/></colgroup><thead><tr><th>المهمة</th><th>المكلفون</th><th>الأولوية</th><th>الاستحقاق</th><th>الحالة</th><th>الإجراءات</th></tr></thead><tbody>{visible.map(t=>{
     const due=formatDueDate(t.due_date);
     const canEditDue=has("tasks.edit")&&t.status!=="CANCELLED";
     return <tr key={t.id}>
      <td className="task-title-cell"><div className="strong" title={t.title}>{t.title}</div><div className="form-hint">{t.code} · أنشأها {t.creator_username}</div></td>
      <td><div className="task-assignees-cell" title={t.assignees.length?t.assignees.map(a=>a.employee_name).join("، "):"غير مسندة"}>{t.assignees.length?t.assignees.map(a=>a.employee_name).join("، "):"غير مسندة"}</div></td>
      <td><span className={"status task-priority-"+String(t.priority||"NORMAL").toLowerCase()}>{priorities[t.priority]||t.priority}</span></td>
      <td><div className="task-due-cell">
       {canEditDue&&editingDue===t.id
        ?<input className="task-due-input" type="date" autoFocus aria-label={"تاريخ استحقاق "+t.title} value={dueDateKey(t.due_date)} onChange={e=>void saveDueDate(t,e.target.value)} onBlur={e=>{if(dueDateKey(t.due_date)!==e.target.value)void saveDueDate(t,e.target.value);else setEditingDue("")}} onKeyDown={e=>{if(e.key==="Escape")setEditingDue("")}}/>
        :<span className={due?"task-due-value":"task-due-empty"}>{due||"بدون موعد"}</span>}
       {isOverdue(t.due_date,t.status)&&<span className="task-overdue">متأخرة</span>}
       {canEditDue&&editingDue!==t.id&&<button type="button" className="task-due-edit" onClick={()=>setEditingDue(t.id)}>تعديل الموعد</button>}
      </div></td>
      <td><span className={"status "+(t.status==="COMPLETED"?"success":t.status==="BLOCKED"?"danger":t.status==="IN_PROGRESS"?"warning":"muted")}>{statuses[t.status]||t.status}</span></td>
      <td><div className="task-actions">
       <button className="secondary-btn" onClick={()=>setWorkspaceTask(t)} title={(t.media_count||0)>0?t.media_count+" مرفق":undefined}>فتح ({t.comment_count}){(t.media_count||0)>0&&<span className="task-media-hint"> 📎{t.media_count}</span>}</button>
       <button className="secondary-btn" onClick={()=>openTransferHistory(t)}>عرض السجل</button>
       {has("tasks.transfer")&&t.status!=="CANCELLED"&&t.status!=="COMPLETED"?<button className="secondary-btn" onClick={()=>{setTransferTask(t);setTransferEmployee(t.assignees.length===1?t.assignees[0].employee_id:"");setTransferReason("");void loadEmployees()}}>نقل</button>:<span className="task-actions-dash">—</span>}
       {canUpdate&&t.status!=="CANCELLED"&&t.status!=="COMPLETED"?<div className="task-status-picker"><SearchableSelect ariaLabel={"تحديث حالة "+t.title} value={t.status} onChange={v=>{if(v&&v!==t.status)void updateStatus(t,v)}} options={statusUpdateOptions} placeholder="الحالة" searchPlaceholder="ابحث عن الحالة" matchValue={false}/></div>:<span className="task-actions-dash">{t.status==="COMPLETED"?"—":"قراءة"}</span>}
      </div></td>
     </tr>})}</tbody></table></div>}
   </section>
  </section>
  {transferTask&&<div className="modal-backdrop" onClick={()=>setTransferTask(null)}><div className="modal-card" onClick={e=>e.stopPropagation()}><div className="card-header"><div><h2 className="card-title">نقل المهمة لموظف آخر</h2><div className="form-hint">{transferTask.code} · {transferTask.title}</div></div><button type="button" className="secondary-btn" onClick={()=>setTransferTask(null)}>إغلاق</button></div><form onSubmit={transferTaskSubmit} className="task-comment-form"><label>الموظف الجديد<select required value={transferEmployee} onChange={e=>setTransferEmployee(e.target.value)}><option value="">اختر الموظف</option>{employees.filter(x=>x.is_active&&!transferTask.assignees.some(a=>a.employee_id===x.id)).map(x=><option key={x.id} value={x.id}>{x.full_name} · {x.code}</option>)}</select></label><label>سبب النقل<textarea required minLength={3} maxLength={1000} rows={3} value={transferReason} onChange={e=>setTransferReason(e.target.value)} placeholder="اكتب سبب نقل المسؤولية..." /></label><p className="form-hint">سيتم تسجيل الموظفين السابقين والجديد وسبب النقل في سجل تدقيق، وتصبح المهمة مسندة للموظف الجديد فقط.</p><button className="primary-button" disabled={transferBusy||!transferEmployee||transferReason.trim().length<3}>{transferBusy?"جارٍ النقل...":"تأكيد نقل المهمة"}</button></form></div></div>}
  {transferHistoryTask&&<div className="modal-backdrop" onClick={()=>setTransferHistoryTask(null)}><div className="modal-card" onClick={e=>e.stopPropagation()}><div className="card-header"><div><h2 className="card-title">سجل نقل المهمة</h2><div className="form-hint">{transferHistoryTask.code} · {transferHistoryTask.title}</div></div><button type="button" className="secondary-btn" onClick={()=>setTransferHistoryTask(null)}>إغلاق</button></div><div className="task-comments">{transferHistoryBusy?<div className="empty">جارٍ تحميل سجل النقل...</div>:!transferHistory.length?<div className="empty">لا توجد عمليات نقل مسجلة لهذه المهمة.</div>:transferHistory.map(h=><article className="task-comment" key={h.id}><div><strong>{h.from_assignees.length?h.from_assignees.map(a=>a.employee_name).join("، "):"غير مسندة"} ← {h.to_employee_name}</strong><span>{new Date(h.created_at).toLocaleString("ar-EG")}</span></div><p>السبب: {h.reason}</p><div className="form-hint">نفّذ النقل: {h.transferred_by_username} · كود الموظف الجديد: {h.to_employee_code}</div></article>)}</div></div></div>}
  {workspaceTask&&<TaskWorkspace taskId={workspaceTask.id} taskTitle={workspaceTask.code+" · "+workspaceTask.title} canPost={has("tasks.comment")||has("tasks.media.upload")} currentUsername={session?.username} onClose={()=>setWorkspaceTask(null)} onChanged={()=>void load()}/>}
 </main></div>;
}
