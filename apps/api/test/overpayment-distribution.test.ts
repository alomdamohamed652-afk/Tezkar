import {test} from "node:test";
import assert from "node:assert/strict";
import {distributeProportionally} from "../src/modules/payments/overpayment-distribution.js";

const sum=(parts:{amount:number}[])=>Math.round(parts.reduce((total,part)=>total+part.amount,0)*100)/100;

test("the user's example closes exactly on the excess and the largest order takes the biggest share",()=>{
  const parts=distributeProportionally(50,[
    {key:"order-1000",value:1000},
    {key:"order-200",value:200},
    {key:"order-150",value:150}
  ]);
  assert.equal(sum(parts),50);
  const byKey=new Map(parts.map(part=>[part.key,part.amount]));
  assert.equal(byKey.get("order-1000"),37.04);
  assert.equal(byKey.get("order-200"),7.41);
  assert.equal(byKey.get("order-150"),5.55);
  assert.ok(byKey.get("order-1000")!>byKey.get("order-200")!);
  assert.ok(byKey.get("order-200")!>byKey.get("order-150")!);
});

test("weights that do not divide evenly still close on the requested total",()=>{
  for(const total of [0.01,1,7.77,99.99,1234.56]){
    const parts=distributeProportionally(total,[
      {key:"a",value:333.33},
      {key:"b",value:333.33},
      {key:"c",value:333.34}
    ]);
    assert.equal(sum(parts),Math.round(total*100)/100,`total ${total}`);
  }
});

test("a zero or negative total, or no positive weight, distributes nothing",()=>{
  assert.deepEqual(distributeProportionally(0,[{key:"a",value:10}]),[]);
  assert.deepEqual(distributeProportionally(-5,[{key:"a",value:10}]),[]);
  assert.deepEqual(distributeProportionally(10,[{key:"a",value:0},{key:"b",value:-3}]),[]);
});

test("zero weights are skipped without shifting the split onto them",()=>{
  const parts=distributeProportionally(30,[
    {key:"a",value:100},
    {key:"empty",value:0},
    {key:"b",value:50}
  ]);
  assert.deepEqual(parts,[{key:"a",amount:20},{key:"b",amount:10}]);
});

test("one order carries the whole excess",()=>{
  assert.deepEqual(distributeProportionally(12.5,[{key:"only",value:900}]),[{key:"only",amount:12.5}]);
});
