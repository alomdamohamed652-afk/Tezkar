"use client";
import {useEffect,useMemo,useState} from "react";
import {api} from "../../lib/api";
import {Sidebar,usePermissions} from "../../components/sidebar";
import {SearchableSelect} from "../../components/searchable-select";
import {Code128Barcode,code128ModuleMm,code128Modules} from "../../components/code128-barcode";

type Product={id:string;code:string;name:string;barcode:string|null;unit_name?:string};
type Template={id:string;name:string;width_mm:number;height_mm:number;orientation:string;config?:{companyName?:string;companyAddress?:string;logoUrl?:string|null;complaintsPhone?:string|null}};

const SYSTEM_LOGO="/tezkar-logo-trim.png";
function companyTitle(name:string){const trimmed=name.trim();return trimmed.startsWith("شركة")?trimmed:"شركة "+trimmed}
function realText(value?:string|null){const trimmed=(value||"").trim();return trimmed&&trimmed!=="عنوان الشركة"?trimmed:""}

// Label sizes, from a full shelf label down to the tiny pharmacy sticker. Each size has its own
// layout instead of shrinking the big one: below 30mm wide the name drops to one line, and at
// 25×15 / 20×10 the label carries the barcode and the code only, which is what a shelf scanner
// actually needs. The barcode is never stretched — its module width is worked out per size and
// the quiet zone (11 modules each side) is part of that calculation, so bars stay even and readable.
type Layout="full"|"compact"|"small"|"tiny"|"micro";
type LabelSize={key:string;w:number;h:number;layout:Layout;name:string;note:string};
const SIZES:LabelSize[]=[
  {key:"80x50",w:80,h:50,layout:"full",name:"80 × 50 مم",note:"ليبل رف كبير — كل البيانات"},
  {key:"70x40",w:70,h:40,layout:"full",name:"70 × 40 مم",note:"ليبل رف — كل البيانات"},
  {key:"50x25",w:50,h:25,layout:"compact",name:"50 × 25 مم",note:"متوسط — الاسم والباركود"},
  {key:"40x25",w:40,h:25,layout:"compact",name:"40 × 25 مم",note:"متوسط — الاسم والباركود"},
  {key:"30x20",w:30,h:20,layout:"small",name:"30 × 20 مم",note:"صغير — الاسم سطر واحد"},
  {key:"25x15",w:25,h:15,layout:"tiny",name:"25 × 15 مم",note:"صيدليات — باركود وكود"},
  {key:"20x10",w:20,h:10,layout:"micro",name:"20 × 10 مم",note:"أصغر مقاس — باركود فقط"},
];
const MIN_MODULE_MM=0.25;

// One label per product, printed from the same template settings the carton labels use,
// so the company name, address, logo and complaint number stay in one place. The barcode
// is the product's own barcode: a shelf label and the scanner in the warehouse agree.
export default function ProductLabelsPage(){
 const {has}=usePermissions();
 const [products,setProducts]=useState<Product[]>([]),[templates,setTemplates]=useState<Template[]>([]);
 const [productId,setProductId]=useState(""),[sizeKey,setSizeKey]=useState("70x40"),[copies,setCopies]=useState("1"),[error,setError]=useState("");
 const [printMode,setPrintMode]=useState<"label"|"sheet">("label");

 useEffect(()=>{
  let alive=true;
  Promise.all([api<{data:Product[]}>("/api/products"),api<{data:Template[]}>("/api/coding/templates").catch(()=>({data:[] as Template[]}))])
   .then(([p,t])=>{if(!alive)return;setProducts(p.data);setTemplates(t.data);const wanted=new URLSearchParams(window.location.search).get("product");if(wanted&&p.data.some(x=>x.id===wanted))setProductId(wanted)})
   .catch(e=>{if(alive)setError(e instanceof Error?e.message:"تعذر تحميل الأصناف وإعدادات الشركة")});
  return()=>{alive=false};
 },[]);

 const product=products.find(x=>x.id===productId)||null;
 const size=SIZES.find(x=>x.key===sizeKey)||SIZES[1];
 const cfg=templates[0]?.config,company=realText(cfg?.companyName)||"تذكار",address=realText(cfg?.companyAddress),complaints=realText(cfg?.complaintsPhone);
 const barcodeValue=product?(product.barcode||product.code):"";
 // Inner width available to the bars: the label minus its padding. The quiet zone is already
 // counted inside code128Modules, so the module size below keeps it intact.
 const paddingMm=size.layout==="micro"?0.8:size.layout==="tiny"?1.2:2;
 const innerWidth=size.w-paddingMm*2;
 const moduleMm=barcodeValue?code128ModuleMm(barcodeValue,innerWidth):0;
 const barcodeWidthMm=barcodeValue?code128Modules(barcodeValue)*moduleMm:0;
 const moduleFit=barcodeValue?innerWidth/code128Modules(barcodeValue):0;
 const tooThin=Boolean(barcodeValue)&&moduleFit<MIN_MODULE_MM;
 // What this barcode needs at a scannable module, so the answer is a size the label actually has.
 const modules=barcodeValue?code128Modules(barcodeValue):0;
 const neededWidthMm=modules?modules*MIN_MODULE_MM+paddingMm*2:0;
 const count=Math.max(1,Math.min(60,Number(copies)||1));
 const productOptions=useMemo(()=>products.map(x=>({value:x.id,label:x.name,meta:x.code})),[products]);
 const sizeOptions=useMemo(()=>SIZES.map(s=>({value:s.key,label:s.name,meta:s.note})),[]);
 const foot=[address,complaints?"شكاوى: "+complaints:""].filter(Boolean).join(" · ");

 function labelBody(){
  if(!product)return null;
  const nameStyle={fontSize:size.layout==="full"?"3.1mm":size.layout==="compact"?"2.6mm":"2.2mm"};
  const codeStyle={fontSize:size.layout==="full"?"2.4mm":size.layout==="compact"?"2.1mm":"1.8mm"};
  const barHeight=size.layout==="full"?Math.max(8,size.h*0.24):size.layout==="compact"?Math.max(7,size.h*0.32):Math.max(5,size.h*0.34);
  return <>
   {(size.layout==="full"||size.layout==="compact")&&<div className="pl-brand" style={{gap:size.layout==="full"?"1.6mm":"1mm"}}>
    <img src={cfg?.logoUrl||SYSTEM_LOGO} alt={companyTitle(company)} style={{height:size.layout==="full"?"6mm":"4.2mm"}}/>
    <strong style={{fontSize:size.layout==="full"?"3.4mm":"2.8mm"}}>{companyTitle(company)}</strong>
   </div>}
   {(size.layout==="full"||size.layout==="compact"||size.layout==="small")&&<div className="pl-name" style={{...nameStyle,WebkitLineClamp:size.layout==="full"?2:1}}>{product.name}</div>}
   <div className="pl-bc" style={{height:barHeight+"mm"}}>
    <Code128Barcode value={barcodeValue} moduleMm={moduleMm||0.2} heightMm={barHeight}/>
   </div>
   {size.layout!=="micro"&&<div className="pl-code" dir="ltr" style={codeStyle}>{barcodeValue}</div>}
   {size.layout==="full"&&<div className="pl-data">
    <span><i>الكود</i><b dir="ltr">{product.code}</b></span>
    {product.unit_name&&<span><i>الوحدة</i><b>{product.unit_name}</b></span>}
   </div>}
   {size.layout==="full"&&foot&&<div className="pl-foot">{foot}</div>}
  </>;
 }

 const pageRule=printMode==="label"?`@page{size:${size.w}mm ${size.h}mm;margin:0}`:`@page{size:A4;margin:8mm}`;
 const printCss=`@media print{
   .no-print{display:none!important}
   body{background:#fff!important}
   .pl-sheet{display:block!important;padding:0!important;margin:0!important;gap:0!important}
   .pl-label{break-inside:avoid;box-shadow:none!important;border:0!important;border-radius:0!important;margin:0!important}
   ${printMode==="label"?".pl-label{page-break-after:always;break-after:page}.pl-label:last-child{page-break-after:auto;break-after:auto}":".pl-label{border:1px dashed #cbd5e1!important;margin:0 3mm 3mm 0!important;display:inline-flex!important;vertical-align:top}"}
 }`;

 return <div className="app-shell"><Sidebar active="/product-labels"/><main className="main">
  <style>{pageRule+printCss+`
   .pl-sheet{display:flex;flex-wrap:wrap;gap:4mm;padding:6mm 0;align-items:flex-start}
   .pl-label{display:flex;flex-direction:column;background:#fff;border:1px solid var(--border);border-radius:2mm;overflow:hidden;color:#0f172a;font-family:inherit}
   .pl-brand{display:flex;align-items:center}
   .pl-brand img{width:auto;object-fit:contain}
   .pl-brand strong{line-height:1.1;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
   .pl-name{font-weight:700;line-height:1.15;display:-webkit-box;-webkit-box-orient:vertical;overflow:hidden;margin-top:1mm}
   .pl-label>.pl-data{margin-top:auto}
   .pl-bc{display:flex;align-items:center;justify-content:center;width:100%;margin-top:1.6mm;flex:0 0 auto}
   .pl-bc svg{width:100%;height:100%}
   .pl-code{text-align:center;letter-spacing:.02em;font-variant-numeric:tabular-nums;line-height:1;color:#0f172a}
   .pl-data{display:flex;gap:2mm;font-size:2.2mm;margin-top:.8mm}
   .pl-data span{display:flex;gap:1mm;align-items:baseline}
   .pl-data i{color:#64748b;font-style:normal}
   .pl-data b{font-weight:700}
   .pl-foot{font-size:1.9mm;color:#64748b;line-height:1.15;margin-top:.6mm;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
   .pl-warn{border:1px solid #f5c2a0;background:#fff7ed;color:#9a3412;border-radius:12px;padding:10px 12px;font-size:13px;font-weight:600;margin-top:10px}
   .pl-ok{border:1px solid #bbf7d0;background:#f0fdf4;color:#166534;border-radius:12px;padding:10px 12px;font-size:13px;font-weight:600;margin-top:10px}
  `}</style>
  <header className="topbar no-print"><div><h1 className="page-title">ليبلات الأصناف</h1><p className="page-subtitle">ليبل لكل صنف فيه اسم الشركة والعنوان وباركود الصنف، من ٨٠ × ٥٠ مم لحد ٢٠ × ١٠ مم — كل مقاس بتخطيطه اللي يناسبه.</p></div></header>
  <section className="content">
   {error&&<div className="alert error no-print">{error}</div>}
   <section className="card no-print"><div className="card-header"><div><h2 className="card-title">اختيار الليبل</h2><div className="form-hint">المقاسات الصغيرة بتشيل باركود وكود الصنف بس، عشان الباركود يفضل مقروء.</div></div></div>
    <div className="form-grid">
     <label>الصنف<SearchableSelect value={productId} onChange={setProductId} options={productOptions} placeholder="اختر الصنف" searchPlaceholder="ابحث باسم الصنف أو الكود"/></label>
     <label>المقاس<SearchableSelect value={sizeKey} onChange={setSizeKey} options={sizeOptions} placeholder="اختر المقاس" searchPlaceholder="ابحث في المقاسات"/></label>
     <label>عدد النسخ<input type="number" min="1" max="60" value={copies} onChange={e=>setCopies(e.target.value)}/></label>
     <label>طريقة الطباعة<SearchableSelect value={printMode} onChange={v=>setPrintMode(v as "label"|"sheet")} options={[{value:"label",label:"رول ليبل — كل ليبل في صفحة بمقاسه"},{value:"sheet",label:"ورقة — كذا ليبل في الصفحة"}]} placeholder="طريقة الطباعة"/></label>
    </div>
    {product&&barcodeValue&&(tooThin
      ? <div className="pl-warn">الكود ({barcodeValue.length} حرف) محتاج ليبل عرضه {neededWidthMm.toFixed(0)} مم عشان البارات تطلع {MIN_MODULE_MM} مم. على {size.name} عرض الوحدة بيطلع {moduleFit.toFixed(2)} مم — ينفع يتطبع لكن البارات أرفع من المعتاد، فجرّب مسحه قبل ما تعمّم الدفعة، أو استخدم مقاس أكبر / كود أقصر.</div>
      : <div className="pl-ok">الباركود بيتطبع بعرض وحدة {moduleMm.toFixed(2)} مم على عرض {barcodeWidthMm.toFixed(1)} مم من {innerWidth.toFixed(1)} مم — البارات والمسافة الهادية على المقاس الصح.</div>)}
    <div className="form-actions"><button type="button" className="primary-button" disabled={!product||!barcodeValue} onClick={()=>window.print()}>طباعة الليبل</button>{product&&!product.barcode&&<span className="form-hint">الصنف ده مفيهوش باركود — ولّد الباركود من البيانات الأساسية الأول.</span>}</div>
   </section>
   {product&&barcodeValue&&<div className="pl-sheet">
    {Array.from({length:count}).map((_,index)=><div key={index} className="pl-label" style={{width:size.w+"mm",height:size.h+"mm",padding:paddingMm+"mm"}}>
     {labelBody()}
    </div>)}
   </div>}
   {!product&&<p className="form-hint no-print">اختار صنفًا لعرض الليبل.</p>}
  </section>
 </main></div>;
}
