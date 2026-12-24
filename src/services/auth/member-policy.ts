import { z } from "zod";
import { ApiError } from "../http.js";
import { typedTextProblem } from "../typed-text.js";

const version = z.number().int().nonnegative();
const identity = z.uuid().toLowerCase();
const roleKey = z.string().max(64).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const memberKey = z.string().max(128).regex(/^[a-z][a-z0-9]*(?:[.:-][a-z0-9]+)*$/);
const planKey = z.string().max(128).regex(/^[a-zA-Z0-9_.:-]+$/).refine(key => !Object.hasOwn(Object.prototype, key));

const distinct = (values: string[]) => values.length === new Set(values).size;
const roles = z.array(roleKey).refine(distinct, "Duplicate role.");
const permissions = z.array(memberKey).refine(distinct, "Duplicate permission.");
const role = z.strictObject({
  id: roleKey, label: z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Cs}\u2028\u2029]+$/u),
  permissions: permissions.default([]),
  includes: roles.default([]),
  // Explicit opt-in. A subscription-only role has no manual grant by default.
  assignable: z.boolean().default(false)
});

// A recursive JSON validator can overflow before reporting an invalid request.
// Keep protected JSON round-trippable through PostgreSQL and browser clients.
function privateContent(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (typeof value === "number") return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  if (typeof value === "string") return !typedTextProblem(value);
  if (value === null || typeof value === "boolean") return true;
  return typeof value === "object" && Object.entries(value).every(([key, child]) =>
    !typedTextProblem(key) && privateContent(child, depth + 1));
}

const policy = z.strictObject({
  permissions, roles: z.array(role), signup: roles.default([]),
  resources: z.array(z.strictObject({
    key: memberKey, permission: memberKey, ownerId: identity.optional(), content: z.unknown().refine(value => privateContent(value))
  })).default([]),
  products: z.record(z.uuid().lowercase(), roleKey).default({}),
  plans: z.record(planKey, roleKey).default({})
});
const configuration = z.strictObject({ version, policy });
const assignment = z.strictObject({ id: identity, roles, suspended: z.boolean(), version, policyVersion: version });

function invalid(message: string): never {
  throw new ApiError(400, "invalid_membership", message);
}

export function memberAssignment(input: unknown) {
  const parsed = assignment.safeParse(input);
  if (!parsed.success) invalid("Select a current member and their assigned roles.");
  return parsed.data;
}

/** Configuration is accepted only from agency admins. Give them actionable
 * errors without quoting protected payloads or the submitted membership list. */
export function memberConfiguration(input: unknown) {
  const parsed = configuration.safeParse(input);
  if (!parsed.success) invalid("Check the policy version, roles, permissions, private resources and billing mappings.");
  const { roles, permissions, signup, resources, plans, products } = parsed.data.policy;
  const byId = new Map(roles.map(role => [role.id, role]));
  const actions = new Set(permissions);
  if (byId.size !== roles.length || !distinct(roles.map(r => r.label.toLowerCase()))) {
    invalid("Give each role a distinct ID and name.");
  }
  if (!distinct(resources.map(r => r.key))) invalid("Give each protected resource a distinct key.");
  if (resources.some(resource => !actions.has(resource.permission)) ||
      roles.some(role => role.permissions.some(action => !actions.has(action)))) {
    invalid("A role or resource refers to an unknown permission.");
  }
  if ([...signup, ...Object.values(plans), ...Object.values(products)].some(id => !byId.has(id))) {
    invalid("A signup or billing grant refers to an unknown role.");
  }

  // Topological check avoids a recursion limit on deep inheritance chains.
  const incoming = new Map(roles.map(r => [r.id, 0]));
  for (const role of roles) {
    for (const id of role.includes) {
      const child = byId.get(id);
      if (!child) invalid("A role includes an unknown role.");
      if (role.assignable && !child.assignable) invalid("A manually assignable role cannot include a locked role.");
      incoming.set(id, incoming.get(id)! + 1);
    }
  }
  const ready = roles.filter(r => !incoming.get(r.id));
  for (const role of ready) {
    for (const id of role.includes) {
      const count = incoming.get(id)! - 1;
      incoming.set(id, count);
      if (!count) ready.push(byId.get(id)!);
    }
  }
  if (ready.length !== roles.length) invalid("Role inheritance cannot contain a cycle.");
  return parsed.data;
}
