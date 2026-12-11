import {randomUUID} from "node:crypto";
import {origins,parse} from "./validation.js";
export function buildHandler(sendMail, {makeId=randomUUID}={}) {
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
  const id=supplied?.toLowerCase()??makeId();
  try {
   await sendMail({id,data});
   return res.status(201).json({ok:true,id});
  } catch (error) {
   if(error?.code==="idempotency_conflict") return res.status(409).json({ok:false,error:"idempotency_conflict"});
   if(error?.code==="rate_limited") {res.setHeader("Retry-After","60");return res.status(429).json({ok:false,error:"rate_limited"});}
   return res.status(503).json({ok:false,error:"unavailable"});
  }
 };
}

