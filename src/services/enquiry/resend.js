import {mailFields,fail} from "./mail-fields.js";
export function createSender({apiKey,from,to,fetchFn=fetch}={}) {
 return async ({id,data})=>{
  if(typeof apiKey!=="string" || !/^re_[A-Za-z0-9_-]+$/.test(apiKey)) throw fail("unavailable");
  const payload=mailFields({from,to,data});
  const response=await fetchFn("https://api.resend.com/emails",{
   method:"POST",
   redirect:"error",
   headers:{Authorization:"Bearer "+apiKey,"Content-Type":"application/json","Idempotency-Key":"threeacts-enquiry/"+id},
   body:JSON.stringify(payload),
   signal:AbortSignal.timeout(8000)
  });
  if(response.status===429) throw fail("rate_limited");
  const result=await response.json();
  if(response.status===409 && result?.name==="invalid_idempotent_request") throw fail("idempotency_conflict");
  if(!response.ok || typeof result?.id!=="string" || !result.id) throw fail("unavailable");
 };
}

