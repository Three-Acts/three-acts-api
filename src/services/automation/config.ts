import { createHash } from "node:crypto";
import { z } from "zod";
import { isAnswerKey } from "../forms/open-forms.js";
import { requestScope, sharedCms, siteEnv, type Scope } from "../workspaces.js";

// Only the agency's server configuration supplies a destination. The transaction
// gets the minimum routing plan. Neither credential nor endpoint goes to SQL.
const fields = {
  "form.submitted": ["form", "submittedBy", "email", "phone", "company", "message", "replyConsent", "marketingConsent", "submittedAt"],
  "account.created": ["name", "email", "marketingOptIn"],
  "order.paid": ["orderNumber", "customerName", "customerEmail", "total", "currency", "itemCount", "shippingName",
    "shippingAddress", "shippingCity", "shippingPostalCode", "shippingCountry"]
};
type Event = keyof typeof fields;

const id = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const line = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u);
const action = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("webhook"),
    url: z.string().refine(value => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password && !url.hash;
    }),
    secret: z.string().regex(/^[!-~]{32,512}$/)
  }),
  z.strictObject({ type: z.literal("email"), to: z.union([z.email(), z.literal("@customer")]), subject: line })
]);
const route = z.strictObject({
  id, label: line, event: z.enum(["form.submitted", "account.created", "order.paid"]),
  form: id.optional(), fields: z.array(z.string()), when: z.enum(["marketing", "reply", "shipping-address"]).optional(), action
}).refine(rule => {
  if ((rule.event === "form.submitted") !== Boolean(rule.form)) return false;
  if (rule.when === "shipping-address" && rule.event !== "order.paid") return false;
  if (rule.when === "reply" && rule.event !== "form.submitted") return false;
  if (rule.when === "marketing" && rule.event === "order.paid") return false;
  if (rule.action.type === "email" && rule.action.to === "@customer" &&
      (rule.event !== "order.paid" || !rule.fields.includes("customerEmail"))) return false;
  if (new Set(rule.fields).size !== rule.fields.length) return false;
  return rule.fields.every(key => fields[rule.event].includes(key) ||
    (rule.event === "form.submitted" && key.startsWith("answer.") && isAnswerKey(key.slice(7))));
});
export type Route = z.infer<typeof route>;

export function readRoutes(input: string): Route[] {
  const rules = z.array(route).parse(JSON.parse(input));
  if (new Set(rules.map(item => item.id)).size !== rules.length) throw new Error("Duplicate automation.");
  return rules;
}

/** Bind old work to its original recipient, event, filters and field selection,
 * even across deployments. A signing key can be rotated independently. */
export function binding(rule: Route): string {
  const { id, event, fields, form, when, action } = rule;
  return createHash("sha256").update(JSON.stringify([
    id, event, form, when, [...fields].sort(), action.type,
    ...(action.type === "webhook" ? [action.url] : [action.to, action.subject])
  ])).digest("hex");
}

export function configuredRoutes({ workspace, site }: Scope = requestScope()) {
  const raw = siteEnv(workspace.key, site, "SITE_AUTOMATIONS");
  if (!raw) return [];
  try {
    return readRoutes(raw);
  } catch {
    // Never write a validation error containing the agency configuration to logs.
    return null;
  }
}

export function automationsConfigured(): boolean {
  return sharedCms() && configuredRoutes()?.length !== 0;
}

export function capturePlan(scope: Scope, event: Event, form?: unknown) {
  const rules = configuredRoutes(scope);
  // Record a visible failure if configured incorrectly. Never reject an
  // otherwise valid signup, payment or form because an action is malformed.
  if (!rules) return [{ id: "!invalid", label: "Automation setup", fields: [] }];
  if (!rules.length) return;
  return rules.filter(rule => rule.event === event && rule.form === form)
    .map(rule => ({ id: rule.id, label: rule.label, fields: rule.fields, when: rule.when, binding: binding(rule) }));
}
