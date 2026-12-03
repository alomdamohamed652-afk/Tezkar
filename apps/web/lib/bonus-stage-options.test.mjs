import {test} from 'node:test';
import assert from 'node:assert/strict';
import {stagesForBonusOrder} from './bonus-stage-options.mjs';
const catalog=[{id:'s1',name:'Cut'},{id:'s2',name:'Pack'}];
const rows=[{order_id:'o1',stage_id:'s2',stage_name:'Pack',sequence_no:2,output_product_name:'Box'},{order_id:'o2',stage_id:'s1',stage_name:'Cut',sequence_no:1},{order_id:'o1',stage_id:'s1',stage_name:'Cut',sequence_no:1},{order_id:'o1',stage_id:'s1',stage_name:'Cut',sequence_no:3}];
test('no order keeps the complete stage catalog',()=>assert.deepEqual(stagesForBonusOrder(catalog,rows,''),[{value:'s1',label:'Cut'},{value:'s2',label:'Pack'}]));
test('filter by order, sort by sequence, preserve catalog IDs, dedupe shared catalog stage',()=>{
 const result=stagesForBonusOrder(catalog,rows,'o1');assert.deepEqual(result.map(s=>s.value),['s1','s2']);assert.match(result[1].meta,/Box/);
 assert.deepEqual(rows.map(s=>s.sequence_no),[2,1,1,3],'does not mutate source');
});
test('missing order shows no unrelated stages',()=>assert.deepEqual(stagesForBonusOrder(catalog,rows,'missing'),[]));
