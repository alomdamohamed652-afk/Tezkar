"use client";
import {useEffect,useRef,useState} from "react";

export type StatusOption={value:string;label:string;tone:"muted"|"warning"|"danger"|"success"};

/**
 * The task status filter.
 *
 * It only chooses the value the list is filtered by: the same `value`/`onChange` the plain
 * select used before, so the filtering itself is unchanged. The colours are the ones the status
 * badge already uses on the same screen, so a status looks the same in both places.
 */
export function TaskStatusFilter({value,onChange,options,counts,total}:{
  value:string;
  onChange:(next:string)=>void;
  options:StatusOption[];
  counts:Record<string,number>;
  total:number;
}){
  const [open,setOpen]=useState(false);
  const wrap=useRef<HTMLDivElement|null>(null);
  const selected=options.find(option=>option.value===value);
  const triggerLabel=selected?selected.label:"كل الحالات";

  useEffect(()=>{
    if(!open) return;
    function onKey(event:KeyboardEvent){ if(event.key==="Escape") setOpen(false); }
    function onPointer(event:MouseEvent){
      if(wrap.current&&!wrap.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("keydown",onKey);
    document.addEventListener("mousedown",onPointer);
    return ()=>{ document.removeEventListener("keydown",onKey); document.removeEventListener("mousedown",onPointer); };
  },[open]);

  function choose(next:string){ onChange(next); setOpen(false); }

  const rows=[{value:"",label:"كل الحالات",tone:"muted" as const,count:total},...options.map(option=>({...option,count:counts[option.value]??0}))];

  return <div className="tsf" ref={wrap}>
    <button type="button" className="tsf-trigger" aria-haspopup="listbox" aria-expanded={open} onClick={()=>setOpen(current=>!current)}>
      <span className={"tsf-dot tsf-dot-"+((selected&&selected.tone)||"muted")} aria-hidden="true"/>
      <span className="tsf-trigger-label">{triggerLabel}</span>
      <span className="tsf-caret" aria-hidden="true">⌄</span>
    </button>

    {open&&<>
      <div className="tsf-backdrop" onClick={()=>setOpen(false)}/>
      <div className="tsf-panel" role="listbox" aria-label="تصفية المهام بالحالة">
        <div className="tsf-sheet-head">
          <strong>تصفية بالحالة</strong>
          <button type="button" className="tsf-close" onClick={()=>setOpen(false)} aria-label="إغلاق">×</button>
        </div>
        <div className="tsf-rows">
          {rows.map(row=><button
            key={row.value||"ALL"}
            type="button"
            role="option"
            aria-selected={row.value===value}
            className={"tsf-row"+(row.value===value?" tsf-row-on":"")}
            onClick={()=>choose(row.value)}
          >
            <span className={"tsf-dot tsf-dot-"+row.tone} aria-hidden="true"/>
            <span className="tsf-row-label">{row.label}</span>
            <span className="tsf-row-count">{row.count}</span>
            <span className="tsf-row-check" aria-hidden="true">{row.value===value?"✓":""}</span>
          </button>)}
        </div>
        <div className="tsf-foot">
          <button type="button" className="tsf-clear" onClick={()=>choose("")} disabled={!value}>مسح الفلتر</button>
        </div>
      </div>
    </>}
  </div>;
}
