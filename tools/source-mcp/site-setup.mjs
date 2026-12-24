import { z } from "zod";
import { cms, confirm, site, SourceError } from "./client.mjs";

const version = z.int().nonnegative();
const expectedVersion = version.describe("Latest version of this policy or item. Use zero only for initial setup.");
const role = z.string().max(64).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
const permission = z.string().max(128).regex(/^[a-z][a-z0-9]*(?:[.:-][a-z0-9]+)*$/);
const plan = z.string().max(128).regex(/^[a-zA-Z0-9_.:-]+$/).refine(key => !Object.hasOwn(Object.prototype, key));
const policy = z.strictObject({
  permissions: z.array(permission),
  roles: z.array(z.strictObject({
    id: role, label: z.string().trim().min(1).max(80), permissions: z.array(permission),
    includes: z.array(role).describe("Roles whose permissions this role inherits."),
    assignable: z.boolean().describe("Allow workspace operators to assign this role manually.")
  })),
  signup: z.array(role),
  products: z.record(z.uuid().refine(id => id === id.toLowerCase()), role).describe("Lowercase product UUID to role ID."),
  plans: z.record(plan, role).describe("Billing plan ID to role ID.")
});
const storedPolicy = z.union([
  z.object({ version: z.literal(0), policy: z.null() }),
  z.object({ version: version.positive(), policy: policy.extend({
    resources: z.array(z.strictObject({
      key: permission, permission, ownerId: z.uuid().optional(), content: z.unknown()
    }))
  }) })
]);

const liveFields = {
  key: z.string().max(80).regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/),
  label: z.string().trim().min(1).max(120),
  capacity: z.int().min(0).max(2147483647).nullable().describe("Total reservable units, or null for no reservations."),
  editable: z.boolean().describe("Allow workspace operators to edit supported values and capacity."),
  permission: permission.nullable().describe("Required member permission. Null makes the value public.")
};
// Parse only the definition fields. Never relay live values or a raw API response.
const definitions = z.object({
  configured: z.boolean(), items: z.array(z.object({ ...liveFields, version: version.positive() }))
});

// API diagnostics may contain private content. Keep the status useful without
// copying arbitrary response text, error codes or details into a conversation.
async function setupRequest(request, ...args) {
  try {
    return await request(...args);
  } catch (error) {
    if (!(error instanceof SourceError)) throw error;
    const { status } = error.result;
    const [code, message] = {
      400: ["invalid_setup", "Check the definition, permissions and role references."],
      401: ["unauthorized", "Sign in again."],
      403: ["forbidden", "An agency administrator with access to this site is required."],
      404: ["unavailable", "Setup is unavailable on this site."],
      409: ["conflict", "Check the latest configuration and resolve conflicts before saving."],
      429: ["rate_limited", "Try again later."]
    }[status] ?? ["setup_failed", "Setup request failed. Read the current version before retrying."];
    throw new SourceError(code, message, status);
  }
}

export function siteSetup({ read, change, request }) {
  const members = cms + "/member-policy";
  const live = cms + "/live";
  const current = async a => storedPolicy.parse(await setupRequest(request, a, members));

  read("read_member_policy", "Agency admins only. Read website member rules and protected resource requirements without content or owner IDs.", site,
    async a => {
      const state = await current(a);
      if (!state.policy) return { ...state, resources: [] };
      const { resources, ...rules } = state.policy;
      return { version: state.version, policy: rules,
        resources: resources.map(({ key, permission, ownerId }) => ({ key, permission, owned: !!ownerId })) };
    });

  change("set_member_policy", "Agency admins only. Replace website member roles, permissions, signup defaults and billing mappings immediately. Removing a role retires its ID. Preserve protected resources. Review read_member_policy before confirming.",
    { ...site, expectedVersion, policy, ...confirm }, async a => {
      const state = await current(a);
      if (state.version !== a.expectedVersion) {
        throw new SourceError("conflict", "Membership changed. Read the current policy and review changes.", 409);
      }
      // The API replaces the policy atomically at the supplied version. Forward
      // the existing resources from that version without exposing them to MCP.
      const saved = await setupRequest(request, a, members, "PUT", {
        version: a.expectedVersion, policy: { ...a.policy, resources: state.policy?.resources ?? [] }
      });
      return { version: version.positive().parse(saved.version) };
    });

  read("list_live_definitions", "Agency admins only. List live data settings and versions without values.", site,
    async a => definitions.parse(await setupRequest(request, a, live, "GET", undefined, { definitions: 1 })));

  change("set_live_definition", "Agency admins only. Create or fully replace a live item, including its value and access, immediately. Review list_live_definitions before confirming. Never send secrets.",
    { ...site, ...liveFields, value: z.unknown().refine(value => value !== undefined).describe("Complete JSON value to publish."),
      expectedVersion, ...confirm }, async a => {
      const { key, label, value, capacity, editable, permission } = a;
      const saved = await setupRequest(request, a, live, "PUT", {
        key, label, value, capacity, editable, permission, version: a.expectedVersion
      });
      return { key, version: version.positive().parse(saved.version) };
    });
}
