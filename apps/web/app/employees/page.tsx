"use client";

import { FormEvent, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { Sidebar, usePermissions } from "../../components/sidebar";
import { SearchableSelect } from "../../components/searchable-select";
import { confirmAction } from "../../components/confirm-dialog";
import { RoleMultiSelect } from "../../components/role-multi-select";
import { InlineMultiChoices } from "../../components/inline-multi-choices";
import { normalizedRoleCodes, roleSelectionSummary } from "../../lib/role-selection.mjs";

type EmployeeTag={id:string;code:string;name:string};
type Employee={id:string;code:string;full_name:string;phone:string|null;department_name:string|null;job_title_name:string|null;role_code:string|null;role_codes?:string[];tags?:EmployeeTag[];is_active:boolean;hired_at:string|null};
type Department={id:string;code:string;name:string};
type JobTitle={id:string;code:string;name:string;department_id:string|null};
type Role={id:string;code:string;name:string};
type Shift={id:string;code:string;name:string};
type ShiftAssignment={id:string;shift_id:string;shift_code:string;shift_name:string;starts_on:string|null;ends_on:string|null};

export default function EmployeesPage(){
  const {has,session}=usePermissions();
  const [employees,setEmployees]=useState<Employee[]>([]);
  const [tags,setTags]=useState<(EmployeeTag&{is_active:boolean;employee_count:number})[]>([]);
  const [newTagName,setNewTagName]=useState(""),[tagBusy,setTagBusy]=useState(false);
  const [tagTarget,setTagTarget]=useState<Employee|null>(null),[tagSelection,setTagSelection]=useState<string[]>([]),[tagSaving,setTagSaving]=useState(false);
  const [search,setSearch]=useState("");
  // A worker is the production hand: the account carries the worker role. Everyone else is staff.
  // The list opens on staff, because this screen is the staff register; workers keep their own tab.
  const [typeFilter,setTypeFilter]=useState<"EMPLOYEE"|"WORKER"|"ALL">("EMPLOYEE");
  const [resetPasswordBusy,setResetPasswordBusy]=useState(false);
  const [temporaryPasswordResult,setTemporaryPasswordResult]=useState<{username:string;temporaryPassword:string;employeeName:string}|null>(null);
  const [departments,setDepartments]=useState<Department[]>([]);
  const [jobs,setJobs]=useState<JobTitle[]>([]);
  const [roles,setRoles]=useState<Role[]>([]);
  const [loading,setLoading]=useState(true),[saving,setSaving]=useState(false),[showForm,setShowForm]=useState(false),[error,setError]=useState("");
  const [fullName,setFullName]=useState(""),[phone,setPhone]=useState(""),[departmentId,setDepartmentId]=useState(""),[jobTitleId,setJobTitleId]=useState(""),[hiredAt,setHiredAt]=useState(""),[newRoleCodes,setNewRoleCodes]=useState<string[]>(["worker"]);
  const [credentials,setCredentials]=useState<{username:string;password:string;roleCode:string;roleCodes?:string[]}|null>(null);
  const [shiftList,setShiftList]=useState<Shift[]>([]),[shiftTarget,setShiftTarget]=useState<Employee|null>(null),[assignedShifts,setAssignedShifts]=useState<ShiftAssignment[]>([]),[assignShiftId,setAssignShiftId]=useState(""),[shiftSaving,setShiftSaving]=useState(false),[deactivateTarget,setDeactivateTarget]=useState<Employee|null>(null);
  const [editTarget,setEditTarget]=useState<Employee|null>(null),[editName,setEditName]=useState(""),[editPhone,setEditPhone]=useState(""),[editDepartment,setEditDepartment]=useState(""),[editJob,setEditJob]=useState(""),[editRoles,setEditRoles]=useState<string[]>([]),[editSaving,setEditSaving]=useState(false);

  async function load(){
    setLoading(true);setError("");
    try{
      const [e,d,j,r]=await Promise.all([
        api<{data:Employee[]}>("/api/employees"),api<{data:Department[]}>("/api/departments"),
        api<{data:JobTitle[]}>("/api/job-titles"),api<{data:Role[]}>("/api/roles")
      ]);
      setEmployees(e.data);setDepartments(d.data);setJobs(j.data);setRoles(r.data);
      void loadTags();
      setNewRoleCodes(current=>{
        const known=current.filter(code=>r.data.some(role=>role.code===code));
        return known.length?known:(r.data.some(role=>role.code==="worker")?["worker"]:(r.data[0]?[r.data[0].code]:[]));
      });
    }catch(e){setError(e instanceof Error?e.message:"تعذر تحميل البيانات");}
    finally{setLoading(false);}
  }
  useEffect(()=>{void load()},[]);

  async function resetEmployeePassword(employee:Employee){
    if(!await confirmAction("سيتم إنشاء كلمة مرور مؤقتة لحساب الموظف وإلغاء كل جلسات دخوله الحالية. هل تريد المتابعة؟"))return;
    setResetPasswordBusy(true);setTemporaryPasswordResult(null);setError("");
    try{
      const result=await api<{data:{username:string;temporaryPassword:string}}>("/api/employees/"+employee.id+"/reset-password",{method:"POST"});
      setTemporaryPasswordResult({...result.data,employeeName:employee.full_name});
    }catch(e){setError(e instanceof Error?e.message:"تعذرت إعادة تعيين كلمة المرور")}
    finally{setResetPasswordBusy(false)}
  }

  async function deactivate(){if(!deactivateTarget)return;try{await api("/api/employees/"+deactivateTarget.id,{method:"DELETE"});setDeactivateTarget(null);await load()}catch(e){setError(e instanceof Error?e.message:"تعذر تعطيل الموظف")}}
  async function restoreEmployee(employee:Employee){setError("");try{await api("/api/employees/"+employee.id+"/activate",{method:"POST"});await load()}catch(e){setError(e instanceof Error?e.message:"تعذر تفعيل الموظف")}}

  async function submit(event:FormEvent){
    event.preventDefault();setSaving(true);setError("");setCredentials(null);
    try{
      if(!newRoleCodes.length) return setError("اختر دورًا واحدًا على الأقل.");
      const result=await api<{data:{employee:Employee;credentials:{username:string;password:string;roleCode:string;roleCodes?:string[]}}}>("/api/employees",{
        method:"POST",body:JSON.stringify({fullName,phone:phone||undefined,departmentId:departmentId||null,jobTitleId:jobTitleId||null,hiredAt:hiredAt||null,roleCodes:normalizedRoleCodes(newRoleCodes)})
      });
      setCredentials(result.data.credentials);
      setFullName("");setPhone("");setDepartmentId("");setJobTitleId("");setHiredAt("");setShowForm(false);await load();
    }catch(e){setError(e instanceof Error?e.message:"تعذر حفظ الموظف");}
    finally{setSaving(false);}
  }

  function openEdit(employee:Employee){
    setEditTarget(employee);setEditName(employee.full_name);setEditPhone(employee.phone??"");
    setEditDepartment(departments.find(x=>x.name===employee.department_name)?.id??"");
    setEditJob(jobs.find(x=>x.name===employee.job_title_name)?.id??"");
    setEditRoles(employee.role_codes?.length?employee.role_codes:(employee.role_code?[employee.role_code]:[]));
  }
  async function saveEdit(){
    if(!editTarget)return;setEditSaving(true);setError("");
    try{
      // Roles are sent only when they actually changed, so editing other fields
      // never rewrites the account's role set.
      const nextRoles=normalizedRoleCodes(editRoles);
      const currentRoles=normalizedRoleCodes(editTarget.role_codes?.length?editTarget.role_codes:(editTarget.role_code?[editTarget.role_code]:[]));
      if(!nextRoles.length) return setError("اختر دورًا واحدًا على الأقل.");
      const body:Record<string,unknown>={fullName:editName.trim(),phone:editPhone.trim()||null,departmentId:editDepartment||null,jobTitleId:editJob||null};
      if(nextRoles.join("|")!==currentRoles.join("|")) body.roleCodes=nextRoles;
      await api("/api/employees/"+editTarget.id,{method:"PATCH",body:JSON.stringify(body)});setEditTarget(null);await load();
    }
    catch(e){setError(e instanceof Error?e.message:"تعذر تعديل الموظف")}finally{setEditSaving(false)}
  }
  async function loadTags(){
    try{const result=await api<{data:(EmployeeTag&{is_active:boolean;employee_count:number})[]}>("/api/employee-tags");setTags(result.data)}
    catch(e){setError(e instanceof Error?e.message:"تعذر تحميل التاجات")}
  }

  async function createTag(){
    const name=newTagName.trim();
    if(name.length<2){setError("اسم التاج لازم يكون من حرفين على الأقل");return}
    setTagBusy(true);setError("");
    try{await api("/api/employee-tags",{method:"POST",body:JSON.stringify({name})});setNewTagName("");await loadTags()}
    catch(e){setError(e instanceof Error?e.message:"تعذر إضافة التاج")}
    finally{setTagBusy(false)}
  }
  async function deactivateTag(tag:EmployeeTag){
    if(!await confirmAction("هيتشال التاج «"+tag.name+"» من كل الموظفين المسجلين عليه. هل تريد المتابعة؟"))return;
    setTagBusy(true);setError("");
    try{await api("/api/employee-tags/"+tag.id,{method:"DELETE"});await loadTags();await load()}
    catch(e){setError(e instanceof Error?e.message:"تعذر تعطيل التاج")}
    finally{setTagBusy(false)}
  }
  function openTags(employee:Employee){
    setTagTarget(employee);
    setTagSelection((employee.tags??[]).map(tag=>tag.id));
  }
  async function saveTags(){
    if(!tagTarget)return;
    setTagSaving(true);setError("");
    try{
      await api("/api/employees/"+tagTarget.id+"/tags",{method:"PUT",body:JSON.stringify({tagIds:tagSelection})});
      setTagTarget(null);await load();await loadTags();
    }catch(e){setError(e instanceof Error?e.message:"تعذر حفظ تاجات الموظف")}
    finally{setTagSaving(false)}
  }

  async function openShifts(employee:Employee){
    setShiftTarget(employee);setAssignShiftId("");
    try{const [x,s]=await Promise.all([api<{data:ShiftAssignment[]}>("/api/employees/"+employee.id+"/shifts"),api<{data:Shift[]}>("/api/shifts")]);setAssignedShifts(x.data);setShiftList(s.data)}
    catch(e){setError(e instanceof Error?e.message:"تعذر تحميل ورديات الموظف")}
  }
  async function assignShift(){
    if(!shiftTarget||!assignShiftId)return;setShiftSaving(true);setError("");
    try{await api("/api/shifts/"+assignShiftId+"/employees",{method:"POST",body:JSON.stringify({employeeId:shiftTarget.id})});await openShifts(shiftTarget)}
    catch(e){setError(e instanceof Error?e.message:"تعذر ربط الموظف بالوردية")}finally{setShiftSaving(false)}
  }
  async function removeShift(a:ShiftAssignment){
    if(!shiftTarget)return;
    try{await api("/api/shifts/"+a.shift_id+"/employees/"+shiftTarget.id,{method:"DELETE"});await openShifts(shiftTarget)}
    catch(e){setError(e instanceof Error?e.message:"تعذر إلغاء ربط الموظف بالوردية")}
  }

  const filteredJobs=jobs.filter(x=>!departmentId||x.department_id===departmentId);
  const isWorker=(x:Employee)=>{const codes=[...(x.role_codes??[]),...(x.role_code?[x.role_code]:[])];return codes.includes("worker")};
  const workerCount=employees.filter(isWorker).length;
  const staffCount=employees.length-workerCount;
  const typeFiltered=employees.filter(x=>typeFilter==="ALL"||(typeFilter==="WORKER"?isWorker(x):!isWorker(x)));
  const filteredEmployees=typeFiltered.filter(x=>(x.full_name+" "+x.code+" "+(x.phone??"")+" "+(x.department_name??"")+" "+(x.job_title_name??"")).toLocaleLowerCase("ar").includes(search.trim().toLocaleLowerCase("ar")));

  return <div className="app-shell"><Sidebar active="/employees"/><main className="main">
    <header className="topbar"><div><h1 className="page-title">الموظفون</h1><p className="page-subtitle">إضافة الموظف تنشئ له حساب دخول تلقائيًا بالدور المحدد</p></div>
      {has("employees.create")&&<button className="primary-button" onClick={()=>setShowForm(v=>!v)}>{showForm?"إلغاء":"+ إضافة موظف"}</button>}</header>
    <section className="content">
      {error&&<div className="alert error">{error}</div>}
      {temporaryPasswordResult&&<div className="card" style={{border:"1px solid #d9a441",background:"#fffaf0"}}><div className="card-header"><h2 className="card-title">كلمة المرور المؤقتة — تظهر مرة واحدة</h2><button className="secondary-btn" onClick={()=>setTemporaryPasswordResult(null)}>إغلاق</button></div><p>الموظف: <strong>{temporaryPasswordResult.employeeName}</strong> · الحساب: <strong>{temporaryPasswordResult.username}</strong></p><label>كلمة المرور المؤقتة<input readOnly dir="ltr" value={temporaryPasswordResult.temporaryPassword}/></label><p className="form-hint">انسخها وسلمها لصاحب الحساب بشكل آمن. تم إلغاء جلساته القديمة، وسيُطلب منه تغييرها عند أول تسجيل دخول.</p><button className="secondary-btn" onClick={()=>{void navigator.clipboard?.writeText(temporaryPasswordResult.temporaryPassword)}}>نسخ كلمة المرور</button></div>}{credentials&&<div className="card" style={{border:"1px solid #d9a441",background:"#fffaf0"}}><div className="card-header"><h2 className="card-title">بيانات الدخول الجديدة</h2></div><p>احفظ البيانات وسلمها للموظف. كلمة المرور لن تظهر مرة أخرى.</p><div className="form-grid"><label>اسم المستخدم<input readOnly value={credentials.username}/></label><label>كلمة المرور<input readOnly value={credentials.password}/></label><label>الأدوار<input readOnly value={roleSelectionSummary(credentials.roleCodes?.length?credentials.roleCodes:[credentials.roleCode],roles)}/></label></div></div>}
      {showForm&&has("employees.create")&&<form className="card form-card" onSubmit={submit}><div className="card-header"><h2 className="card-title">موظف جديد + حساب دخول</h2></div>
        <div className="form-grid">
          <label>اسم الموظف<input value={fullName} onChange={e=>setFullName(e.target.value)} required/></label>
          <label>رقم الهاتف<input value={phone} onChange={e=>setPhone(e.target.value)}/></label>
          <label>القسم<SearchableSelect value={departmentId} onChange={v=>{setDepartmentId(v);setJobTitleId("")}} placeholder="بدون قسم" options={[{value:"",label:"بدون قسم"},...departments.map(x=>({value:x.id,label:x.name}))]}/></label>
          <label>الوظيفة<SearchableSelect value={jobTitleId} onChange={setJobTitleId} placeholder="بدون وظيفة" options={[{value:"",label:"بدون وظيفة"},...filteredJobs.map(x=>({value:x.id,label:x.name}))]}/></label>
          <div style={{display:"flex",flexDirection:"column",gap:6}}><span>أدوار النظام</span><RoleMultiSelect value={newRoleCodes} onChange={setNewRoleCodes} options={roles.map(x=>({value:x.code,label:x.name}))} ariaLabel="أدوار حساب الموظف"/></div>
          <label>تاريخ التعيين<input type="date" value={hiredAt} onChange={e=>setHiredAt(e.target.value)}/></label>
        </div><div className="form-actions"><button className="primary-button" disabled={saving}>{saving?"جارٍ إنشاء الموظف والحساب...":"حفظ الموظف وإنشاء الحساب"}</button></div>
      </form>}
      {has("employees.tags.manage")&&<section className="card"><div className="card-header"><div><h2 className="card-title">تاجات المسؤوليات</h2><div className="form-hint">تاج زي «الجودة» أو «الحسابات» أو «المخزن» بيظهر جنب اسم الموظف، وممكن تستخدمه كجمهور إشعار.</div></div><span className="count-badge">{tags.filter(tag=>tag.is_active).length}</span></div>
        <div className="tag-manager"><label style={{flex:"1 1 220px"}}>تاج جديد<input value={newTagName} onChange={e=>setNewTagName(e.target.value)} placeholder="مثال: الجودة" maxLength={60}/></label><button type="button" className="primary-button" disabled={tagBusy} onClick={()=>void createTag()}>{tagBusy?"جارٍ الحفظ":"إضافة تاج"}</button></div>
        <div className="tag-manager-list">{tags.filter(tag=>tag.is_active).map(tag=><span key={tag.id} className="employee-tag">{tag.name}<span style={{opacity:.7}}> · {tag.employee_count}</span> <button type="button" className="link-button" aria-label={"تعطيل "+tag.name} disabled={tagBusy} onClick={()=>void deactivateTag(tag)}>×</button></span>)}{!tags.some(tag=>tag.is_active)&&<div className="form-hint">مفيش تاجات لسه.</div>}</div>
      </section>}
      <section className="card"><div className="card-header"><div><h2 className="card-title">{typeFilter==="WORKER"?"قائمة العمال":"قائمة الموظفين"}</h2><div className="form-hint">الموظفين والعمال في قايمتين منفصلتين: العامل هو اللي حسابُه عليه دور «عامل».</div></div><span className="count-badge">{filteredEmployees.length} / {typeFiltered.length}</span></div>
        <div className="form-actions" style={{padding:"0 18px"}}>
         <button type="button" className={"tab"+(typeFilter==="EMPLOYEE"?" active":"")} onClick={()=>setTypeFilter("EMPLOYEE")}>الموظفين ({staffCount.toLocaleString("ar-EG")})</button>
         <button type="button" className={"tab"+(typeFilter==="WORKER"?" active":"")} onClick={()=>setTypeFilter("WORKER")}>العمال ({workerCount.toLocaleString("ar-EG")})</button>
         <button type="button" className={"tab"+(typeFilter==="ALL"?" active":"")} onClick={()=>setTypeFilter("ALL")}>الكل ({employees.length.toLocaleString("ar-EG")})</button>
        </div>
        <div className="settings-toolbar"><input aria-label="بحث في الموظفين" placeholder="ابحث بالاسم أو كود الموظف أو الهاتف أو القسم أو الوظيفة" value={search} onChange={e=>setSearch(e.target.value)}/></div>
        {loading?<div className="empty">جارٍ تحميل البيانات...</div>:!filteredEmployees.length?<div className="empty">{search.trim()?"لا توجد نتائج مطابقة للبحث.":"لا يوجد موظفون مسجلون."}</div>:<div className="table-wrap"><table><thead><tr><th>الاسم</th><th>النوع</th><th>الكود</th><th>الأدوار</th><th>القسم</th><th>الوظيفة</th><th>الهاتف</th><th>الحالة</th><th>إجراءات</th></tr></thead><tbody>{filteredEmployees.map(x=><tr key={x.id}><td className="strong">{x.full_name}{(x.tags??[]).length?<div className="employee-tags">{(x.tags??[]).map(tag=><span key={tag.id} className="employee-tag">{tag.name}</span>)}</div>:null}</td><td><span className={"status "+(isWorker(x)?"warning":"info")}>{isWorker(x)?"عامل":"موظف"}</span></td><td className="mono">{x.code}</td><td>{roleSelectionSummary(x.role_codes?.length?x.role_codes:(x.role_code?[x.role_code]:[]),roles)||"—"}</td><td>{x.department_name??"—"}</td><td>{x.job_title_name??"—"}</td><td>{x.phone??"—"}</td><td><span className={"status "+(x.is_active?"success":"muted")}>{x.is_active?"نشط":"غير نشط"}</span></td><td><div className="row-actions">{has("employees.edit")&&x.is_active&&<button className="secondary-btn" onClick={()=>openEdit(x)}>تعديل</button>}{has("users.edit")&&session?.roleCodes?.includes("manager")&&x.is_active&&<button className="secondary-btn" disabled={resetPasswordBusy} onClick={()=>void resetEmployeePassword(x)}>إعادة تعيين كلمة المرور</button>}{has("shifts.assign_employee")&&x.is_active&&<button className="secondary-btn" onClick={()=>openShifts(x)}>الورديات</button>}{has("employees.tags.manage")&&<button className="secondary-btn" onClick={()=>openTags(x)}>التاجات</button>}{has("employees.delete")&&x.is_active&&<button className="danger-button" onClick={()=>setDeactivateTarget(x)}>تعطيل</button>}{has("employees.edit")&&!x.is_active&&<button className="secondary-btn" onClick={()=>restoreEmployee(x)}>تفعيل</button>}</div></td></tr>)}</tbody></table></div>}
      </section>
    </section>
    {editTarget&&<div className="modal-backdrop" onClick={()=>setEditTarget(null)}><div className="modal-card" onClick={e=>e.stopPropagation()}><div className="card-header"><h2 className="card-title">تعديل الموظف</h2><button className="secondary-btn" onClick={()=>setEditTarget(null)}>إغلاق</button></div><div className="form-grid"><label>اسم الموظف<input value={editName} onChange={e=>setEditName(e.target.value)}/></label><label>الهاتف<input value={editPhone} onChange={e=>setEditPhone(e.target.value)}/></label><label>القسم<SearchableSelect value={editDepartment} onChange={v=>{setEditDepartment(v);setEditJob("")}} placeholder="بدون قسم" options={[{value:"",label:"بدون قسم"},...departments.map(x=>({value:x.id,label:x.name}))]}/></label><label>الوظيفة<SearchableSelect value={editJob} onChange={setEditJob} placeholder="بدون وظيفة" options={[{value:"",label:"بدون وظيفة"},...jobs.filter(x=>!editDepartment||x.department_id===editDepartment).map(x=>({value:x.id,label:x.name}))]}/></label><div style={{display:"flex",flexDirection:"column",gap:6}}><span>أدوار النظام</span><RoleMultiSelect value={editRoles} onChange={setEditRoles} options={roles.map(x=>({value:x.code,label:x.name}))} ariaLabel="أدوار حساب الموظف"/></div></div><div className="form-actions"><button className="primary-button" disabled={editSaving||!editName.trim()} onClick={saveEdit}>{editSaving?"جارٍ الحفظ...":"حفظ التعديل"}</button></div></div></div>}
    {tagTarget&&<div className="modal-backdrop" onClick={()=>setTagTarget(null)}><div className="modal-card" onClick={e=>e.stopPropagation()}><div className="card-header"><div><h2 className="card-title">تاجات الموظف</h2><div className="form-hint">{tagTarget.full_name}</div></div><button className="secondary-btn" onClick={()=>setTagTarget(null)}>إغلاق</button></div>
      {tags.filter(tag=>tag.is_active).length?<InlineMultiChoices values={tagSelection} onChange={setTagSelection} options={tags.filter(tag=>tag.is_active).map(tag=>({value:tag.id,label:tag.name,meta:tag.employee_count+" موظف"}))} searchPlaceholder="ابحث في التاجات" ariaLabel="تاجات الموظف" maxHeight={240}/>:<div className="form-hint">مفيش تاجات مضافة. ضيفها من بطاقة «تاجات المسؤوليات».</div>}
      <div className="form-actions"><button type="button" className="primary-button" disabled={tagSaving} onClick={()=>void saveTags()}>{tagSaving?"جارٍ الحفظ":"حفظ التاجات"}</button></div>
    </div></div>}
    {shiftTarget&&<div className="modal-backdrop" onClick={()=>setShiftTarget(null)}><div className="modal-card" onClick={e=>e.stopPropagation()}><div className="card-header"><div><h2 className="card-title">ورديات الموظف</h2><div className="form-hint">{shiftTarget.full_name}</div></div><button className="secondary-btn" onClick={()=>setShiftTarget(null)}>إغلاق</button></div><div className="form-actions"><SearchableSelect value={assignShiftId} onChange={setAssignShiftId} options={shiftList.map(x=>({value:x.id,label:x.name,meta:x.code}))} placeholder="اختر وردية"/><button className="primary-button" disabled={shiftSaving||!assignShiftId} onClick={assignShift}>{shiftSaving?"جارٍ الربط...":"ربط بالوردية"}</button></div><div className="master-list">{assignedShifts.map(a=><div className="master-row" key={a.id}><strong>{a.shift_name}</strong><span>{a.shift_code}</span><button className="danger-button" onClick={()=>removeShift(a)}>إلغاء الربط</button></div>)}{!assignedShifts.length&&<div className="empty">الموظف غير مربوط بأي وردية.</div>}</div></div></div>}
    {deactivateTarget&&<div className="modal-backdrop" onClick={()=>setDeactivateTarget(null)}><div className="modal-card" onClick={e=>e.stopPropagation()}><div className="card-header"><h2 className="card-title">تعطيل الموظف</h2><button className="secondary-btn" onClick={()=>setDeactivateTarget(null)}>إغلاق</button></div><p>سيتم تعطيل الموظف وحساب الدخول المرتبط به، ولن تُحذف سجلاته التاريخية.</p><div className="form-actions"><button className="secondary-btn" onClick={()=>setDeactivateTarget(null)}>إلغاء</button><button className="danger-button" onClick={deactivate}>تأكيد التعطيل</button></div></div></div>}
  </main></div>;
}