/** Order is a picker filter only. The saved rule still uses the catalog stage ID. */
export function stagesForBonusOrder(stages, orderStages, orderId) {
  if (!orderId) return stages.map(s => ({value:s.id,label:s.name}));
  const names=new Map(stages.map(s=>[s.id,s.name]));
  const seen=new Set();
  return orderStages.filter(s=>s.order_id===orderId).sort((a,b)=>a.sequence_no-b.sequence_no).flatMap(s=>{
    if(seen.has(s.stage_id))return [];
    seen.add(s.stage_id);
    return [{value:s.stage_id,label:s.stage_name||names.get(s.stage_id)||s.stage_id,meta:[s.sequence_no?`المرحلة ${s.sequence_no}`:'',s.output_product_name].filter(Boolean).join(' · ')}];
  });
}
