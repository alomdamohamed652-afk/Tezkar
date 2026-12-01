"use client";
// Lightweight SVG charts for the home dashboard product-analytics section.
// No chart library: pure SVG + CSS entry animations defined in globals.css
// (dashboard-chart-* classes), all motion disabled under prefers-reduced-motion.

export type TrendPoint={label:string;value:number};

const W=560,H=180,PAD={top:14,right:10,bottom:24,left:10};

function points(values:number[],max:number){
 const innerW=W-PAD.left-PAD.right,innerH=H-PAD.top-PAD.bottom;
 const n=Math.max(1,values.length-1);
 return values.map((v,i)=>[PAD.left+innerW*i/n,PAD.top+innerH*(1-(max>0?v/max:0))] as const);
}
function pathFrom(pts:readonly (readonly [number,number])[]){return pts.map((p,i)=>(i===0?"M":"L")+p[0].toFixed(1)+","+p[1].toFixed(1)).join(" ")}

export function LineTrend({data,color}:{data:TrendPoint[];color:string}){
 if(!data.length)return <div className="empty">لا توجد بيانات.</div>;
 const max=Math.max(1,...data.map(x=>x.value));
 const pts=points(data.map(x=>x.value),max);
 const line=pathFrom(pts);
 const area=line+` L${(W-PAD.right).toFixed(1)},${(H-PAD.bottom).toFixed(1)} L${PAD.left.toFixed(1)},${(H-PAD.bottom).toFixed(1)} Z`;
 return <svg viewBox={`0 0 ${W} ${H}`} className="dashboard-svg" role="img">
  <path d={area} fill={color} opacity={0.12} className="dashboard-chart-fade"/>
  <path d={line} fill="none" stroke={color} strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" className="dashboard-chart-line"/>
  {pts.map((p,i)=><circle key={i} cx={p[0]} cy={p[1]} r={3.2} fill="#fff" stroke={color} strokeWidth={2} className="dashboard-chart-fade"/>)}
  {pts.map((p,i)=><text key={"v"+i} x={p[0]} y={Math.max(10,p[1]-7)} textAnchor="middle" className="dashboard-svg-value">{data[i].value.toLocaleString("ar-EG")}</text>)}
  {data.map((x,i)=><text key={i} x={pts[i][0]} y={H-8} textAnchor="middle" className="dashboard-svg-label">{x.label}</text>)}
 </svg>;
}

export function MultiLineTrend({labels,series,colors}:{labels:string[];series:{name:string;values:number[]}[];colors:string[]}){
 if(!labels.length||!series.length)return <div className="empty">لا توجد بيانات.</div>;
 const max=Math.max(1,...series.flatMap(x=>x.values));
 return <div>
  <svg viewBox={`0 0 ${W} ${H}`} className="dashboard-svg" role="img">
   {series.map((sr,si)=>{
    const pts=points(sr.values,max);const color=colors[si%colors.length];
    return <g key={sr.name}>
     <path d={pathFrom(pts)} fill="none" stroke={color} strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" className="dashboard-chart-line"/>
     {pts.map((p,i)=><circle key={i} cx={p[0]} cy={p[1]} r={3} fill="#fff" stroke={color} strokeWidth={2} className="dashboard-chart-fade"/>)}
    </g>;
   })}
   {labels.map((l,i)=><text key={i} x={points(labels.map(()=>0),1)[i][0]} y={H-8} textAnchor="middle" className="dashboard-svg-label">{l}</text>)}
  </svg>
  <div className="dashboard-legend">{series.map((sr,si)=><span key={sr.name}><i style={{background:colors[si%colors.length]}}/>{sr.name}</span>)}</div>
 </div>;
}
