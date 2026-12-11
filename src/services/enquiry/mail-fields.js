import {emailAddress} from "./validation.js";
export const fail=code=>Object.assign(Error("email send not acknowledged"),{code});
export function mailFields({from,to,data}) {
 emailAddress(from);
 emailAddress(to);
 emailAddress(data.email);
 const unline=value=>value.replace(/[\r\n\t]/g," ");
  return {
   from,
   to:[to],
   reply_to:data.email,
   subject:"New Three Acts website enquiry",
   text:[
    "Name: "+unline(data.name),
    "Email: "+data.email,
    "Company: "+unline(data.company||"(not provided)"),
    "Topics: "+(data.topics.map(unline).join(", ")||"(not provided)"),
    "Source: "+unline(data.source),
    "Page: "+unline(data.page),
    "",
    "Message:",
    data.message
   ].join("\n")
  };

}

