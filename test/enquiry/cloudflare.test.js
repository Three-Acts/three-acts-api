import test from "node:test";
import assert from "node:assert/strict";
import {createCloudflareSender} from "../../src/services/enquiry/cloudflare.js";
const settings={accountId:"0".repeat(32),apiToken:"_".repeat(24),from:"sender@example.test",to:"studio@example.test"};
const input={data:{name:"Example",email:"person@example.test",company:"",topics:[],message:"Synthetic",source:"contact_form",page:"/contact"}};
test("Cloudflare accepts queued/delivered recipients, with no claimed provider idempotency",async()=>{
 for(const state of ["queued","delivered"]){
  const send=createCloudflareSender({...settings,fetchFn:async(url,options)=>{
   assert.equal(url,"https://api.cloudflare.com/client/v4/accounts/"+settings.accountId+"/email/sending/send");
   assert.equal(options.headers["Idempotency-Key"],undefined);
   const payload=JSON.parse(options.body);
   assert.equal(payload.to,settings.to);
   assert.equal(payload.reply_to,input.data.email);
   return Response.json({success:true,result:{message_id:"provider-id",[state]:[settings.to]}});
  }});
  await send(input);
 }
});
test("Cloudflare bounces, suppression, or empty delivery lists never acknowledge",async()=>{
 for(const state of ["permanent_bounces","suppressed_recipients","empty"]){
  const send=createCloudflareSender({...settings,fetchFn:async()=>Response.json({success:true,result:{message_id:"provider-id",[state]:[settings.to]}})});
  await assert.rejects(send(input),{code:"unavailable"});
 }
});

