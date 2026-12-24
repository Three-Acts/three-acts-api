import { createHmac } from "node:crypto";
import { request as post } from "node:https";
import { z } from "zod";
import { isPrivateImageHost, publicLookup } from "../cms/service.js";
import { escapeHtml, sendSiteEmail } from "../email.js";
import { siteKey } from "../workspaces.js";
import { binding, type Route } from "./config.js";

export type Delivery = {
  id: string; lease: string; event: Route["event"]; destination: string;
  binding: string; payload: Record<string, unknown>; createdAt: string;
};

export function webhook(job: Delivery, secret: string, site: string) {
  // Retries have a fresh timestamp and signature but the same delivery ID.
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ id: job.id, site, event: job.event, createdAt: job.createdAt, data: job.payload });
  const signature = createHmac("sha256", secret).update(timestamp + "." + body).digest("hex");
  return {
    body,
    headers: {
      "content-type": "application/json", "content-length": Buffer.byteLength(body),
      "idempotency-key": job.id, "x-source-timestamp": timestamp, "x-source-signature": "v1=" + signature
    }
  };
}

type SendWebhook = (url: URL, request: ReturnType<typeof webhook>) => Promise<number>;

/** Check DNS at connect time. Redirects are never followed. The response body
 * and transport errors may contain secrets and stay out of activity and logs. */
const sendWebhook: SendWebhook = (url, { body, headers }) => new Promise((resolve, reject) => {
  const request = post(url, {
    headers, method: "POST", lookup: publicLookup, agent: false, signal: AbortSignal.timeout(6000)
  }, response => {
    resolve(response.statusCode ?? 0);
    response.destroy();
  });
  request.on("error", reject);
  request.end(body);
});

export async function deliver(job: Delivery, rules: Route[], send: SendWebhook = sendWebhook) {
  const rule = rules.find(item => item.id === job.destination);
  // A change of destination, field selection or event must never send
  // outstanding data to a new recipient or bypass a narrower field list.
  if (!rule || rule.event !== job.event || binding(rule) !== job.binding ||
      Object.keys(job.payload).some(field => !rule.fields.includes(field))) return "blocked";
  const { action } = rule;
  try {
    if (action.type === "webhook") {
      const url = new URL(action.url);
      if (isPrivateImageHost(url.hostname)) return "blocked";
      const status = await send(url, webhook(job, action.secret, siteKey()));
      return status >= 200 && status < 300 ? "delivered" : "retry";
    }
    const address = action.to === "@customer" ? job.payload.customerEmail : action.to;
    if (typeof address !== "string" || !z.email().safeParse(address).success) return "blocked";
    const lines = rule.fields.filter(key => Object.hasOwn(job.payload, key))
      .map(key => key + " — " + String(job.payload[key] ?? ""));
    const text = [action.subject, ...lines].join("\n");
    const result = await sendSiteEmail({
      to: address, subject: action.subject, text, html: "<pre>" + escapeHtml(text) + "</pre>",
      idempotencyKey: "source/" + job.id
    }, 6000);
    return result === "email" ? "delivered" : "retry";
  } catch {
    return "retry";
  }
}
