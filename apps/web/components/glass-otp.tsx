"use client";

import React,{useRef,useState} from "react";

type Props={value:string;onChange:(v:string)=>void;length?:number;mask?:boolean;disabled?:boolean;error?:boolean;success?:boolean;autoFocus?:boolean;label?:string};

export const GLASS_OTP_CSS=`
.gotp-card{position:relative;overflow:hidden;border-radius:24px;padding:26px 22px 22px;color:#e8f0ff;
 background:linear-gradient(160deg,rgba(30,64,175,.55),rgba(8,20,56,.92));border:1px solid rgba(147,197,253,.28);
 box-shadow:0 24px 60px rgba(2,8,30,.55),inset 0 1px 0 rgba(255,255,255,.18);backdrop-filter:blur(18px)}
.gotp-card::before{content:"";position:absolute;inset:-40% -20% auto auto;width:260px;height:260px;border-radius:50%;background:radial-gradient(circle,rgba(59,130,246,.45),transparent 65%);pointer-events:none}
.gotp-row{display:flex;gap:10px;justify-content:center;direction:ltr;position:relative;perspective:600px}
.gotp-box{width:46px;height:58px;border-radius:14px;display:grid;place-items:center;font-size:26px;font-weight:800;color:#fff;
 background:linear-gradient(180deg,rgba(255,255,255,.16),rgba(255,255,255,.05));border:1px solid rgba(255,255,255,.22);
 box-shadow:inset 0 1px 0 rgba(255,255,255,.35),0 8px 18px rgba(2,8,30,.35);transition:border-color .18s,box-shadow .18s,transform .18s;
 opacity:0;animation:gotp-in .55s cubic-bezier(.34,1.56,.64,1) forwards}
.gotp-box.active{border-color:#60a5fa;box-shadow:0 0 0 3px rgba(96,165,250,.28),0 0 26px rgba(59,130,246,.75),inset 0 1px 0 rgba(255,255,255,.4);transform:translateY(-2px)}
.gotp-box.filled .gotp-digit{animation:gotp-pop .38s cubic-bezier(.34,1.7,.64,1)}
.gotp-box.err{border-color:#f87171;box-shadow:0 0 0 3px rgba(248,113,113,.25),0 0 22px rgba(239,68,68,.55);animation:gotp-in .1s forwards,gotp-shake .4s}
.gotp-box.ok{animation:gotp-in .1s forwards,gotp-scatter .8s cubic-bezier(.5,0,.2,1) .15s forwards}
.gotp-caret{width:2px;height:26px;background:#93c5fd;animation:gotp-blink 1s steps(2) infinite}
.gotp-check{position:absolute;inset:0;display:grid;place-items:center;align-content:center;gap:8px;opacity:0;animation:gotp-fade .5s .5s forwards;pointer-events:none}
.gotp-check svg{width:64px;height:64px;filter:drop-shadow(0 0 14px rgba(34,197,94,.7))}
.gotp-check path{stroke-dasharray:40;stroke-dashoffset:40;animation:gotp-draw .5s .75s forwards}
.gotp-title{font-size:18px;font-weight:800;color:#fff}.gotp-sub{font-size:12.5px;color:#b6c8ee;margin-top:4px}
@keyframes gotp-in{from{opacity:0;transform:translateY(18px) scale(.6) rotateX(40deg)}to{opacity:1;transform:none}}
@keyframes gotp-pop{0%{transform:scale(.3);opacity:0}60%{transform:scale(1.25)}100%{transform:scale(1);opacity:1}}
@keyframes gotp-blink{50%{opacity:0}}
@keyframes gotp-shake{20%{transform:translateX(-6px)}40%{transform:translateX(6px)}60%{transform:translateX(-4px)}80%{transform:translateX(4px)}}
@keyframes gotp-scatter{to{opacity:0;transform:translate(var(--dx),var(--dy)) rotate(var(--rot)) scale(.4)}}
@keyframes gotp-fade{to{opacity:1}}
@keyframes gotp-draw{to{stroke-dashoffset:0}}
@media (prefers-reduced-motion:reduce){.gotp-box,.gotp-box *{animation-duration:.01s!important}}
`;

export function GlassOtp({value,onChange,length=6,mask=true,disabled,error,success,autoFocus,label}:Props){
 const ref=useRef<HTMLInputElement>(null);
 const [focus,setFocus]=useState(false);
 const scatter=[[-70,-50,-40],[-30,-70,25],[-10,60,-30],[20,-60,35],[50,55,-25],[80,-40,45]];
 return <div style={{position:"relative"}}>
  <style>{GLASS_OTP_CSS}</style>
  {label&&!success&&<div style={{textAlign:"center",marginBottom:12,fontSize:13,color:"#b6c8ee"}}>{label}</div>}
  <div className="gotp-row" onClick={()=>ref.current?.focus()}>
   {Array.from({length}).map((_,i)=>{
    const ch=value[i];const active=focus&&!success&&i===Math.min(value.length,length-1);
    const sc=scatter[i%scatter.length]!;
    return <div key={i} className={"gotp-box"+(active?" active":"")+(ch?" filled":"")+(error?" err":"")+(success?" ok":"")}
     style={{animationDelay:success||error?undefined:i*70+"ms",["--dx" as string]:sc[0]+"px",["--dy" as string]:sc[1]+"px",["--rot" as string]:sc[2]+"deg"}}>
      {ch?<span className="gotp-digit" key={ch+i}>{mask?"•":ch}</span>:active?<span className="gotp-caret"/>:null}
    </div>;
   })}
   <input ref={ref} value={value} disabled={disabled||success} autoFocus={autoFocus} inputMode="numeric" autoComplete="one-time-code" maxLength={length}
    aria-label={label??"الرمز"} onFocus={()=>setFocus(true)} onBlur={()=>setFocus(false)}
    onChange={e=>onChange(e.target.value.replace(/\D/g,"").slice(0,length))}
    style={{position:"absolute",inset:0,opacity:0,cursor:"text",width:"100%"}}/>
  </div>
  {success&&<div className="gotp-check"><svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="#22c55e" strokeWidth="1.6"/><path d="M7 12.5l3.2 3.2L17 9" stroke="#22c55e" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg><div className="gotp-title" style={{color:"#bbf7d0"}}>تم التحقق بنجاح</div></div>}
 </div>;
}
