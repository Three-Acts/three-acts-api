import {createHmac,randomUUID} from "node:crypto";
import {isIP} from "node:net";
import {origins,parse} from "./validation.js";
export function buildHandler(store, {secret, now=Date.now, makeId=randomUUID}={}) {
 return async function handler(req,res) {
  const origin=req.headers.origin;
  res.setHeader("Cache-Control","no-store");
  res.setHeader("Vary","Origin");
  if (!origins.has(origin)) return res.status(403).json({ok:false,error:"origin_not_allowed"});
  res.setHeader("Access-Control-Allow-Origin",origin);
  res.setHeader("Access-Control-Allow-Methods","POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers","Content-Type, Idempotency-Key");
  if (req.method==="OPTIONS") return res.status(204).end();
  if (req.method!=="POST") {res.setHeader("Allow","POST, OPTIONS");return res.status(405).json({ok:false,error:"method_not_allowed"});}
  if (String(req.headers["content-type"]??"").split(";")[0].trim().toLowerCase()!=="application/json") return res.status(415).json({ok:false,error:"json_required"});
  let data;
  try {
   const raw=typeof req.body==="string"?req.body:JSON.stringify(req.body??null);
   if (Number(req.headers["content-length"])>24000 || Buffer.byteLength(raw)>24000) return res.status(413).json({ok:false,error:"too_large"});
   data=parse(raw);
  } catch {return res.status(400).json({ok:false,error:"invalid_enquiry"});}
  const supplied=req.headers["idempotency-key"];
  if (supplied!==undefined && (typeof supplied!=="string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(supplied))) return res.status(400).json({ok:false,error:"invalid_idempotency_key"});
  if (typeof secret!=="string" || secret.length<32) return res.status(503).json({ok:false,error:"unavailable"});
  const forwarded=String(req.headers["x-vercel-forwarded-for"]??"").trim();
  const ip=isIP(forwarded) ? forwarded : "unknown";
  const bucket=Math.floor(now()/900000);
  const digest=createHmac("sha256",secret).update(bucket+"\n"+ip).digest("hex");
  const id=supplied?.toLowerCase()??makeId();
  try {
   const result=await store({id,data,bucket,digest});
   if (result==="conflict") return res.status(409).json({ok:false,error:"idempotency_conflict"});
   if (result==="limited") {res.setHeader("Retry-After",String(Math.ceil(((bucket+1)*900000-now())/1000)));return res.status(429).json({ok:false,error:"rate_limited"});}
   if (result!=="new" && result!=="replay") throw Error("database receipt missing");
   return res.status(result==="new"?201:200).json({ok:true,id});
  } catch {return res.status(503).json({ok:false,error:"unavailable"});}
 };
}

