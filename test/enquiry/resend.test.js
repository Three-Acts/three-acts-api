import test from "node:test";
import assert from "node:assert/strict";
import {createSender} from "../../src/services/enquiry/resend.js";
const fixture={id:"example-key",data:{name:"Example\nField",email:"example@example.test",company:"",topics:[],message:"Line 1\nLine 2",source:"contact_form",page:"/contact"}};
const setup={apiKey:"re_synthetic_test_only",from:"sender@example.test",to:"recipient@example.test"};
test("uses an owner-only recipient, static subject, validated reply address, text and idempotency",async()=>{
 const send=createSender({...setup,fetchFn:async(url,options)=>{
  assert.equal(url,"https://api.resend.com/emails");
  assert.equal(options.headers["Idempotency-Key"],"threeacts-enquiry/example-key");
  const body=JSON.parse(options.body);
  assert.deepEqual(body.to,[setup.to]);
  assert.equal(body.reply_to,fixture.data.email);
  assert.equal(body.subject,"New Three Acts website enquiry");
  assert.match(body.text,/Name: Example Field/);
  assert.match(body.text,/Line 1\nLine 2/);
  assert.ok(!("html" in body));
  return Response.json({id:"provider-accepted"});
 }});
 await send(fixture);
});
test("rejects missing acceptance IDs, retries concurrent requests, handles idempotency conflicts",async()=>{
 for(const [status,body,code] of [[200,{},"unavailable"],[409,{name:"concurrent_idempotent_requests"},"unavailable"],[409,{name:"invalid_idempotent_request"},"idempotency_conflict"]]){
  const send=createSender({...setup,fetchFn:async()=>Response.json(body,{status})});
  await assert.rejects(send(fixture),{code});
 }
});

