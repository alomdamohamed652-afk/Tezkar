"use client";

import { useEffect, useRef, useState } from "react";
import { toggleRoleCode } from "../lib/role-selection.mjs";

type Option={value:string;label:string};

// Multi-role picker: every role is an independent checkbox, so an account can
// hold more than one role and its permissions are the union of all of them.
export function RoleMultiSelect({value,onChange,options,disabled=false,ariaLabel,placeholder="اختيار الأدوار"}:{
 value:string[]; onChange:(codes:string[])=>void; options:Option[]; disabled?:boolean; ariaLabel?:string; placeholder?:string;
}){
 const [open,setOpen]=useState(false);
 const ref=useRef<HTMLDivElement>(null);
 const selected=options.filter(option=>value.includes(option.value));
 useEffect(()=>{
  const close=(event:MouseEvent)=>{if(!ref.current?.contains(event.target as Node))setOpen(false)};
  document.addEventListener("mousedown",close);
  return()=>document.removeEventListener("mousedown",close);
 },[]);
 return <div ref={ref} style={{position:"relative",display:"inline-block"}}>
  <button type="button" className="secondary-btn" aria-label={ariaLabel} aria-expanded={open} aria-haspopup="true" disabled={disabled} onClick={()=>setOpen(current=>!current)} style={{minWidth:190,textAlign:"right",display:"flex",alignItems:"center",justifyContent:"space-between",gap:8}}>
   <span>{selected.length?selected.map(option=>option.label).join("، "):placeholder}</span>
   <span aria-hidden="true">▾</span>
  </button>
  {open&&<div role="group" aria-label={ariaLabel} style={{position:"absolute",zIndex:80,top:"calc(100% + 6px)",right:0,minWidth:230,maxHeight:280,overflowY:"auto",background:"var(--surface,#fff)",border:"1px solid var(--border,#d6d6d6)",borderRadius:10,padding:8,boxShadow:"0 10px 30px rgba(0,0,0,.18)"}}>
   {options.map(option=><label key={option.value} style={{display:"flex",alignItems:"center",gap:8,padding:"6px 8px",borderRadius:8,fontSize:13,cursor:disabled?"not-allowed":"pointer"}}>
    <input type="checkbox" checked={value.includes(option.value)} disabled={disabled} onChange={()=>onChange(toggleRoleCode(value,option.value))}/>
    <span>{option.label}</span>
   </label>)}
  </div>}
 </div>;
}
