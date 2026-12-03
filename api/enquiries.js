import {neon} from "@neondatabase/serverless";
import {buildHandler} from "../lib/handler.js";
let client;
async function store({id,data,bucket,digest}) {
 const sql=client??=neon(process.env.DATABASE_URL);
 const {name,email,company,topics,message,source,page}=data;
 async function existing() {
  const [stored]=await sql`SELECT name,email,company,topics,message,source,page FROM enquiries WHERE id=${id}::uuid`;
  if (!stored) return null;
  return Object.entries(data).every(([key,value])=>JSON.stringify(value)===JSON.stringify(stored[key])) ? "replay":"conflict";
 }
 const prior=await existing();
 if (prior) return prior;
 const [,rate,inserted]=await sql.transaction([
  sql`DELETE FROM enquiry_rate_limits WHERE bucket < ${bucket-1}`,
  sql`INSERT INTO enquiry_rate_limits (bucket,ip_digest,hits) VALUES (${bucket},${digest},1)
    ON CONFLICT (bucket,ip_digest) DO UPDATE SET hits=LEAST(enquiry_rate_limits.hits+1,6) RETURNING hits`,
  sql`INSERT INTO enquiries (id,name,email,company,topics,message,source,page)
    SELECT ${id}::uuid,${name},${email},${company},${topics}::text[],${message},${source},${page}
    WHERE (SELECT hits FROM enquiry_rate_limits WHERE bucket=${bucket} AND ip_digest=${digest}) <= 5
    ON CONFLICT (id) DO NOTHING RETURNING id`
 ]);
 if (inserted.length) return "new";
 const match=await existing();
 if (match) return match;
 if (Number(rate[0]?.hits)>5) return "limited";
 throw Error("database receipt missing");
}
export default buildHandler(store,{secret:process.env.RATE_LIMIT_SECRET});

