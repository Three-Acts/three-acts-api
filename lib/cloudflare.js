import {mailFields,fail} from "./mail-fields.js";
export function createCloudflareSender({accountId,apiToken,from,to,fetchFn=fetch}={}) {
 return async ({data})=>{
  if(typeof accountId!=="string" || !/^[a-f0-9]{32}$/i.test(accountId) ||
    typeof apiToken!=="string" || !/^[A-Za-z0-9_-]{20,}$/.test(apiToken)) throw fail("unavailable");
  const payload=mailFields({from,to,data});
  const response=await fetchFn("https://api.cloudflare.com/client/v4/accounts/"+accountId+"/email/sending/send",{
   method:"POST",redirect:"error",
   headers:{Authorization:"Bearer "+apiToken,"Content-Type":"application/json"},
   body:JSON.stringify({...payload,to}),
   signal:AbortSignal.timeout(8000)
  });
  if(response.status===429) throw fail("rate_limited");
  const envelope=await response.json();
  const result=envelope?.result;
  const matches=items=>Array.isArray(items) && items.some(item=>typeof item==="string" && item.toLowerCase()===to.toLowerCase());
  if(!response.ok || envelope?.success!==true || typeof result?.message_id!=="string" || !result.message_id ||
    matches(result.permanent_bounces)||matches(result.suppressed_recipients)||
    !(matches(result.delivered)||matches(result.queued))) throw fail("unavailable");
 };
}

