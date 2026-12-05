"use client";
/* eslint-disable no-control-regex -- Code 128 input sanitization intentionally strips ASCII control bytes. */

import { useMemo } from "react";

const PATTERNS = [
  "212222","222122","222221","121223","121322","131222","122213","122312","132212","221213",
  "221312","231212","112232","122132","122231","113222","123122","123221","223211","221132",
  "221231","213212","223112","312131","311222","321122","321221","312212","322112","322211",
  "212123","212321","232121","111323","131123","131321","112313","132113","132311","211313",
  "231113","231311","112133","112331","132131","113123","113321","133121","313121","211331",
  "231131","213113","213311","213131","311123","311321","331121","312113","312311","332111",
  "314111","221411","431111","111224","111422","121124","121421","141122","141221","112214",
  "112412","122114","122411","142112","142211","241211","221114","413111","241112","134111",
  "111242","121142","121241","114212","124112","124211","411212","421112","421211","212141",
  "214121","412121","111143","111341","131141","114113","114311","411113","411311","113141",
  "114131","311141","411131","211412","211214","211232","2331112"
];

/* eslint-disable no-control-regex -- barcode normalization strips ASCII control bytes by design. */
function encodeCode128B(value:string){
  const clean=value.replace(/[\u0000-\u001F]/g," ").slice(0,80);
  const codes=[104,...Array.from(clean).map(ch=>{
    const n=ch.charCodeAt(0)-32;
    return n>=0&&n<=95?n:0;
  })];
  let checksum=104;
  for(let i=1;i<codes.length;i++) checksum+=codes[i]*i;
  codes.push(checksum%103,106);
  return codes.map(c=>PATTERNS[c]);
}

// Bars only: the human-readable caption is rendered by callers as HTML, because SVG text
// anchoring misplaces the caption in RTL pages. Quiet zones are 11 modules each side (spec >= 10).
// The SVG is drawn in whole modules and never stretched (xMidYMid meet), so bars keep exact ratios.
export const CODE128_QUIET=11;
export function code128Modules(value:string){
  return encodeCode128B(value).reduce((n,p)=>n+Array.from(p).reduce((a,d)=>a+Number(d),0),0)+CODE128_QUIET*2;
}
// Largest module width in mm that fits widthMm, snapped down to 1/8 mm (one dot at 203 dpi)
// so printers never round bars unevenly. Falls back to the exact fit when even 0.25 mm is too wide.
export function code128ModuleMm(value:string,widthMm:number){
  const fit=widthMm/code128Modules(value);
  const snapped=Math.floor(fit/0.125)*0.125;
  return snapped>=0.25?snapped:fit;
}
export function Code128Barcode({value,height=54,moduleMm,heightMm}:{value:string;height?:number;moduleMm?:number;heightMm?:number}){
  const patterns=useMemo(()=>encodeCode128B(value),[value]);
  let x=CODE128_QUIET;
  const bars:{x:number;width:number}[]=[];
  for(const pattern of patterns){
    for(let i=0;i<pattern.length;i++){
      const width=Number(pattern[i]);
      if(i%2===0) bars.push({x,width});
      x+=width;
    }
  }
  const total=x+CODE128_QUIET;
  // viewBox height is expressed in modules so the aspect ratio is fixed.
  const modH=moduleMm&&heightMm?heightMm/moduleMm:height/2;
  const sizeProps=moduleMm?{width:total*moduleMm+"mm",height:(heightMm??height*moduleMm)+"mm"}:{width:"100%",height};
  return <svg role="img" aria-label={"Code 128 "+value} viewBox={`0 0 ${total} ${modH}`} shapeRendering="crispEdges" preserveAspectRatio={moduleMm?"xMidYMid meet":"none"} style={{display:"block",margin:"0 auto"}} {...sizeProps}>
    <rect width={total} height={modH} fill="#fff"/>
    {bars.map((bar,i)=><rect key={i} x={bar.x} y="0" width={bar.width} height={modH} fill="#000"/>)}
  </svg>;
}
