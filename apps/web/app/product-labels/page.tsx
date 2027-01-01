"use client";
import {useEffect,useMemo,useState} from "react";
import {api} from "../../lib/api";
import {Sidebar,usePermissions} from "../../components/sidebar";
import {SearchableSelect} from "../../components/searchable-select";
import {Code128Barcode,code128ModuleMm} from "../../components/code128-barcode";

type Product={id:string;code:string;name:string;barcode:string|null;unit_name?:string};
type Template={id:string;name:string;width_mm:number;height_mm:number;orientation:string;config?:{companyName?:string;companyAddress?:string;logoUrl?:string|null;complaintsPhone?:string|null}};

const SYSTEM_LOGO="/tezkar-logo-trim.png";
function companyTitle(name:string){const trimmed=name.trim();return trimmed.startsWith("شركة")?trimmed:"شركة "+trimmed}
function realText(value?:string|null){const trimmed=(value||"").trim();return trimmed&&trimmed!=="عنوان الشركة"?trimmed:""}

// One label per product, printed from the same template settings the carton labels use,
// so the company name, address, logo and complaint number stay in one place. The barcode
// is the product's own barcode: a shelf label and the scanner in the warehouse agree.
export default function ProductLabelsPage(){
 const {has}=usePermissions();
 const [products,setProducts]=useState<Product[]>([]),[templates,setTemplates]=useState<Template[]>([]);
 const [productId,setProductId]=useState(""),[templateId,setTemplateId]=useState(""),[copies,setCopies]=useState("1"),[error,setError]=useState("");

 useEffect(()=>{
  let alive=true;
  Promise.all([api<{data:Product[]}>("/api/products"),api<{data:Template[]}>("/api/coding/templates").catch(()=>({data:[] as Template[]}))])
   .then(([p,t])=>{if(!alive)return;setProducts(p.data);setTemplates(t.data);if(t.data[0])setTemplateId(t.data[0].id);const wanted=new URLSearchParams(window.location.search).get("product");if(wanted&&p.data.some(x=>x.id===wanted))setProductId(wanted)})
   .catch(e=>{if(alive)setError(e instanceof Error?e.message:"تعذر تحميل الأصناف والقوالب")});
  return()=>{alive=false};
 },[]);

 const product=products.find(x=>x.id===productId)||null;
 const template=templates.find(x=>x.id===templateId)||templates[0];
 const width=template?.width_mm??70,height=template?.height_mm??40;
 const cfg=template?.config,company=realText(cfg?.companyName)||"تذكار",address=realText(cfg?.companyAddress),complaints=realText(cfg?.complaintsPhone);
 const barcodeValue=product?(product.barcode||product.code):"";
 const modMm=barcodeValue?code128ModuleMm(barcodeValue,width-8):0.2;
 const count=Math.max(1,Math.min(60,Number(copies)||1));
 const productOptions=useMemo(()=>products.map(x=>({value:x.id,label:x.name,meta:x.code})),[products]);
 const foot=[address,complaints?"شكاوى: "+complaints:""].filter(Boolean).join(" · ");

 return <div className="app-shell"><Sidebar active="/product-labels"/><main className="main">
  <style>{`@media print{.no-print{display:none!important}.pl-sheet{gap:3mm!important;padding:0!important}.pl-label{break-inside:avoid;box-shadow:none!important;border-color:#9ca3af!important}body{background:#fff!important}}`}</style>
  <header className="topbar no-print"><div><h1 className="page-title">ليبلات الأصناف</h1><p className="page-subtitle">ليبل لكل صنف فيه اسم الشركة والعنوان وباركود الصنف، بمقاس من قوالب التكويد الموجودة.</p></div></header>
  <section className="content">
   {error&&<div className="alert error no-print">{error}</div>}
   <section className="card no-print"><div className="card-header"><h2 className="card-title">اختيار الليبل</h2></div>
    <div className="form-grid">
     <label>الصنف<SearchableSelect value={productId} onChange={setProductId} options={productOptions} placeholder="اختر الصنف" searchPlaceholder="ابحث باسم الصنف أو الكود"/></label>
     <label>المقاس<select value={templateId} onChange={e=>setTemplateId(e.target.value)}>{templates.map(t=><option key={t.id} value={t.id}>{t.name} — {t.width_mm} × {t.height_mm} مم</option>)}{!templates.length&&<option value="">مقاس افتراضي 70 × 40</option>}</select></label>
     <label>عدد النسخ<input type="number" min="1" max="60" value={copies} onChange={e=>setCopies(e.target.value)}/></label>
    </div>
    <div className="form-actions"><button type="button" className="primary-button" disabled={!product||!barcodeValue} onClick={()=>window.print()}>طباعة الليبل</button>{product&&!product.barcode&&<span className="form-hint">الصنف ده مفيهوش باركود — ولّد الباركود من البيانات الأساسية الأول.</span>}</div>
   </section>
   {product&&barcodeValue&&<div className="pl-sheet" style={{display:"flex",flexWrap:"wrap",gap:"4mm",padding:"6mm 0"}}>
    {Array.from({length:count}).map((_,index)=><div key={index} className="cd pl-label" style={{width:width+"mm",height:height+"mm",padding:"2.5mm",border:"1px dashed #d1d5db",borderRadius:"2mm",background:"#fff",overflow:"hidden"}}>
     <div className="cd-brand"><img src={cfg?.logoUrl||SYSTEM_LOGO} alt={companyTitle(company)}/><strong>{companyTitle(company)}</strong></div>
     <div className="cd-product">{product.name}</div>
     <div className="cd-bc"><Code128Barcode value={barcodeValue} moduleMm={modMm} heightMm={Math.max(7,height*0.22)}/><div className="cd-code" dir="ltr">{barcodeValue}</div></div>
     <div className="cd-data"><span className="cd-cell"><i>الكود</i><b dir="ltr">{product.code}</b></span>{product.unit_name&&<span className="cd-cell"><i>الوحدة</i><b>{product.unit_name}</b></span>}</div>
     {foot&&<div className="cd-foot">{foot}</div>}
    </div>)}
   </div>}
   {!product&&<p className="form-hint no-print">اختار صنفًا لعرض الليبل.</p>}
  </section>
 </main></div>;
}
