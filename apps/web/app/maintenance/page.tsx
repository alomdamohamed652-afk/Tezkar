"use client";

import React,{useEffect,useState} from "react";
import {API_URL} from "../../lib/api";

export default function MaintenancePage(){
 const [message,setMessage]=useState("النظام في وضع الصيانة حاليًا. حاول مرة أخرى بعد قليل.");
 useEffect(()=>{
  let stop=false;
  const check=async()=>{
   try{
    const r=await fetch(`${API_URL}/api/maintenance/status`,{cache:"no-store"});const s=await r.json();
    if(stop)return;
    if(s.enabled){if(s.message)setMessage(s.message)}else window.location.assign("/");
   }catch{/* keep waiting */}
  };
  void check();const t=setInterval(check,15000);
  return()=>{stop=true;clearInterval(t)};
 },[]);
 return <main style={{minHeight:"100vh",display:"grid",placeItems:"center",padding:24}}>
  <section className="card" style={{maxWidth:460,textAlign:"center",padding:32}}>
   <div style={{fontSize:44}}>🛠️</div>
   <h1 className="page-title">النظام في وضع الصيانة</h1>
   <p className="page-subtitle" style={{marginTop:12}}>{message}</p>
   <p className="form-hint" style={{marginTop:16}}>هتتحدث الصفحة تلقائيًا أول ما يرجع النظام للعمل.</p>
  </section>
 </main>;
}
