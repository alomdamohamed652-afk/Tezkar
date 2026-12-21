"use client";

import { useMemo, useRef, useState } from "react";
import { filterEmployees, toggleEmployeeId } from "../lib/employee-selection.mjs";

type Employee={id:string;code:string;full_name:string};

// A task can be assigned to more than one employee. Every row is its own
// checkbox with a large touch target, the name reads first and the code sits
// under it in a smaller muted line, so the picker is usable on the factory tablet.
export function EmployeeMultiSelect({employees,value,onChange,disabled=false,searchPlaceholder="ابحث بالاسم أو الكود"}:{
 employees:Employee[]; value:string[]; onChange:(ids:string[])=>void; disabled?:boolean; searchPlaceholder?:string;
}){
 const [query,setQuery]=useState("");
 const listRef=useRef<HTMLDivElement>(null);
 const visible=useMemo(()=>filterEmployees(employees,query),[employees,query]);
 const selected=Array.isArray(value)?value:[];
 const toggle=(id:string)=>{if(!disabled)onChange(toggleEmployeeId(selected,id))};
 const focusRow=(current:HTMLElement,step:number)=>{
  const rows=Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-employee-row]")??[]);
  const index=rows.indexOf(current);
  rows[Math.min(Math.max(index+step,0),rows.length-1)]?.focus();
 };
 return <div className="emp-picker">
  <div className="emp-picker-bar">
   <input className="emp-picker-search" type="search" value={query} disabled={disabled} placeholder={searchPlaceholder} aria-label="بحث في الموظفين بالاسم أو الكود" onChange={event=>setQuery(event.target.value)} onKeyDown={event=>{
    if(event.key==="ArrowDown"||event.key==="Enter"){event.preventDefault();listRef.current?.querySelector<HTMLElement>("[data-employee-row]")?.focus()}
    else if(event.key==="Escape"){setQuery("")}
   }}/>
   <span className="emp-picker-count" aria-live="polite">مختار {selected.length}</span>
   {selected.length>0&&<button type="button" className="emp-picker-clear" disabled={disabled} onClick={()=>onChange([])}>مسح الكل</button>}
  </div>
  <div className="emp-picker-list" ref={listRef} role="group" aria-label="الموظفون المكلفون">
   {visible.map(employee=>{
    const checked=selected.includes(employee.id);
    return <div key={employee.id} data-employee-row className={"emp-picker-row"+(checked?" is-selected":"")} role="checkbox" aria-checked={checked} aria-label={employee.full_name+" "+employee.code} tabIndex={disabled?-1:0}
     onClick={event=>{event.preventDefault();toggle(employee.id)}}
     onKeyDown={event=>{
      if(event.key===" "||event.key==="Spacebar"||event.key==="Enter"){event.preventDefault();toggle(employee.id)}
      else if(event.key==="ArrowDown"){event.preventDefault();focusRow(event.currentTarget,1)}
      else if(event.key==="ArrowUp"){event.preventDefault();focusRow(event.currentTarget,-1)}
     }}>
     <span className="emp-picker-box" aria-hidden="true"/>
     <span className="emp-picker-text"><span className="emp-picker-name">{employee.full_name}</span><span className="emp-picker-code">{employee.code}</span></span>
    </div>;
   })}
   {!visible.length&&<div className="emp-picker-empty">لا يوجد موظف مطابق</div>}
  </div>
 </div>;
}
