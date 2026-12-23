import test from "node:test";
import assert from "node:assert/strict";
import {discover,afterExtraction,classifyPreview} from "../lib/booking-discovery.mjs";
const opts={since:10,before:100,known:new Set(["known"])};
const preview=async id=>({payload:{headers:[{name:"Subject",value:id}]},snippet:id,attachmentTypes:[]});
const deps={preview,exclude:()=>false,classify:async s=>s.subject!=="sale"};
test("unknown senders, multiple languages, no promotion filter or duplicate parse",async()=>{
  const state=await discover(opts,{...deps,search:async q=>{
    assert.doesNotMatch(q,/from:|subject:|category:/);
    return ["known","cancel","sale","billets"];
  }});
  assert.deepEqual(state.candidates,["billets","cancel"]);
  assert.deepEqual(afterExtraction(state,new Set(["billets"])).candidates,["cancel"]);
});
test("privacy, secondary token, bounded batches and retry after failure",async()=>{
  const state=await discover({...opts,tokenFile:"second",limit:2},{...deps,search:async()=>["later","private","error"],
    preview:async (id,o)=>{assert.equal(o.tokenFile,"second");return preview(id);},
    exclude:m=>m.subject==="private",classify:async()=>{throw Error("offline");}});
  assert.deepEqual(state.pending,["later","error"]);
  assert.deepEqual(state.seen,["private"]);
  const again=await discover({...opts,previous:state,before:200},{...deps,search:async()=>["private"]});
  assert.deepEqual(again.candidates,["later","error"]);
});
test("only a confident negative suppresses full parsing",async()=>{
  for (const [none,keep] of [[.95,false],[.68,true],[.05,true]]) {
    assert.equal(await classifyPreview({},async()=>({answers:{type:{probabilities:{none}}}})),keep);
  }
  await assert.rejects(classifyPreview({},async()=>({answers:{}})));
});
