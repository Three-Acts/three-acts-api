import test from "node:test";
import assert from "node:assert/strict";
import {buildHandler} from "../lib/handler.js";
const sample={name:"Example",email:"example@example.test",company:"",topics:["Design"],message:"Sample enquiry",source:"contact_form",page:"https://www.threeacts.dev/contact?utm_source=example"};
async function run(store, overrides={}) {
 let result={headers:{}};
 const res={setHeader:(k,v)=>result.headers[k]=v,status:(n)=>(result.status=n,res),json:(j)=>result.body=j,end:()=>{}};
 await buildHandler(store,{secret:"unit-test-fixture-only-not-a-credential",now:()=>60_000})({method:"POST",headers:{origin:"https://www.threeacts.dev","content-type":"application/json"},body:sample,...overrides},res);
 return result;
}
test("stores before success; strips query and carries unique topics",async()=>{
 const r=await run(async ({data})=>{assert.equal(data.page,"/contact");assert.deepEqual(data.topics,["Design"]);return "new";});
 assert.equal(r.status,201);assert.equal(r.body.ok,true);
});
test("database errors do not acknowledge receipt",async()=>assert.equal((await run(async()=>{throw Error("internal");})).status,503));
test("origin and malformed input never reach storage",async()=>{
 const unreachable=()=>assert.fail("storage invoked");
 assert.equal((await run(unreachable,{headers:{origin:"https://example.test"}})).status,403);
 assert.equal((await run(unreachable,{body:{...sample,unexpected:true}})).status,400);
 assert.equal((await run(unreachable,{body:{...sample,page:"//example.test/"}})).status,400);
});
test("replay ok, conflicting key rejected, throttling explicit",async()=>{
 for(const [state,status] of [["replay",200],["conflict",409],["limited",429]])assert.equal((await run(async()=>state)).status,status);
});
test("allowed preflight exposes limited headers and skips storage",async()=>{
 const r=await run(()=>assert.fail("storage invoked"),{method:"OPTIONS"});
 assert.equal(r.status,204);
 assert.equal(r.headers["Access-Control-Allow-Headers"],"Content-Type, Idempotency-Key");
});

