export const origins = new Set(["https://www.threeacts.dev","https://threeacts.dev"]);
const fields = ["name","email","company","topics","message","source","page"];
function field(value, limit, required=false) {
 if (typeof value !== "string" || value.length > limit || value.includes("\0")) throw Error("invalid");
 const normalized=value.trim();
 if (required && !normalized) throw Error("invalid");
 return normalized;
}
export function emailAddress(raw) {
 if (typeof raw !== "string" || raw.length > 254 || !/^[a-z0-9!#$%&'*+\/=?^_`{|}~.-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z0-9]{2,63}$/i.test(raw) ||
    raw.includes("..") || raw.startsWith(".") || raw.includes(".@")) throw Error("invalid");
 return raw;
}
export function parse(value) {
 if (typeof value === "string") value=JSON.parse(value);
 if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some(key=>key!=="website" && !fields.includes(key)) || fields.some(key=>!Object.hasOwn(value,key))) throw Error("invalid");
 if (Object.hasOwn(value,"website") && value.website!=="") throw Error("invalid");
 const email=emailAddress(value.email);
 if (!Array.isArray(value.topics) || value.topics.length > 12) throw Error("invalid");
 const topics=[...new Set(value.topics.map(item=>field(item,80,true)))];
 const page=field(value.page,1024,true);
 const url=new URL(page,"https://www.threeacts.dev");
 if (!(page.startsWith("/") || origins.has(url.origin)) || !origins.has(url.origin) || url.username || url.password) throw Error("invalid");
 return {name:field(value.name,120,true),email,company:field(value.company,160),topics,
  message:field(value.message,5000,true),source:field(value.source,100,true),page:url.pathname};
}

