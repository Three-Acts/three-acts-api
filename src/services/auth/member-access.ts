import { z } from "zod";

// Permission keys come from the website's server-side handlers. A client
// can mix them in any number of groups without changing editorial roles.
const key = z.string().min(1).refine(value => value.trim() === value && !Object.hasOwn(Object.prototype, value));
const rules = z.strictObject({
  groups: z.record(key, z.array(key)),
  members: z.record(key, z.strictObject({
    groups: z.array(key).optional(),
    allow: z.array(key).optional(),
    deny: z.array(key).optional()
  }))
});

export type MemberRules = z.infer<typeof rules>;

/** Reject unknown groups and misspelled denials before evaluating any grant. */
export function memberRules(permissions: readonly string[]) {
  const known = new Set(permissions);
  return rules.refine(({ groups, members }) =>
    Object.values(groups).every(grants => grants.every(permission => known.has(permission))) &&
    Object.values(members).every(member =>
      (member.groups ?? []).every(group => Object.hasOwn(groups, group)) &&
      (member.allow ?? []).every(permission => known.has(permission)) &&
      (member.deny ?? []).every(permission => known.has(permission))
    )
  );
}

/** Use the requested site and a verified active identity. An explicit denial
 * wins over every group and personal grant. A missing membership grants nothing. */
export function memberPermissions(policy: { site: string; access: MemberRules }, site: string, customerId: string | undefined) {
  const permissions = new Set<string>();
  const { groups, members } = policy.access;
  if (policy.site !== site || !customerId || !Object.hasOwn(members, customerId)) return permissions;
  const member = members[customerId];
  for (const group of member.groups ?? []) {
    for (const permission of groups[group]) permissions.add(permission);
  }
  for (const permission of member.allow ?? []) permissions.add(permission);
  for (const permission of member.deny ?? []) permissions.delete(permission);
  return permissions;
}
