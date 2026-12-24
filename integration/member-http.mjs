import assert from "node:assert/strict";

// Runs against the two sites and active shopper sessions in live-data.mjs.
// The first account has just been suspended, with one manually assigned role.
export async function checkMembership({ call, query, owner, admin, editor, a, b }) {
  const rosterPath = "/cms/members";
  const policyPath = "/cms/member-policy";
  const resource = "/auth/resources/notes";
  const access = "/auth/access";
  const discovery = "/cms/site-services";
  const journal = { site: "journal" };
  const get = (path, auth, status = 200, options) => call("GET", path, { auth, status, ...options });

  assert.equal((await get(discovery, admin)).members, true);
  assert.equal((await get(discovery, admin, 200, journal)).members, false);
  await get(discovery, editor, 403);
  await get(discovery, b.token, 401);
  await get(policyPath, admin, 403);
  await get(policyPath, editor, 403);
  await get(rosterPath, editor, 403);
  await get(rosterPath, a.token, 401);
  await get(access, admin, 401);
  await get(access, a.token, 401, journal);
  await get(resource, undefined, 401);
  await get(resource, admin, 401);
  assert.deepEqual(await get(access, a.token), { suspended: true, roles: [], permissions: [] });

  const first = await get(rosterPath, admin);
  const member = first.members.find(row => row.email === a.user.email);
  assert.ok(member.suspended);
  assert.equal(first.policyVersion, 1);
  const manual = { id: member.id, roles: member.roles, suspended: false, version: member.version, policyVersion: first.policyVersion };
  const configured = await get(policyPath, owner);
  const policy = {
    ...configured.policy,
    signup: ["reader"],
    permissions: [...configured.policy.permissions, "lesson.read", "notes.read"],
    roles: [
      ...configured.policy.roles,
      { id: "reader", label: "Reader", permissions: ["lesson.read"], assignable: true },
      { id: "advanced", label: "Advanced", permissions: ["notes.read"], includes: ["reader"], assignable: true },
      { id: "paid", label: "Subscribers", includes: ["advanced"] }
    ],
    resources: [{ key: "notes", permission: "notes.read", ownerId: member.id, content: { text: "Private worksheet" } }]
  };
  const body = { version: configured.version, policy };
  await call("PUT", policyPath, { auth: admin, body, status: 403 });
  await call("PUT", policyPath, { auth: owner, body });
  await call("PUT", policyPath, { auth: owner, body, status: 409 });
  await get(resource, a.token, 403);
  await get(resource, b.token, 403);
  const other = first.members.find(row => row.email === b.user.email);
  assert.deepEqual(await get(access + "?identityId=" + member.id, b.token), {
    identityId: other.id, suspended: false, roles: ["reader"], permissions: ["lesson.read"]
  });
  const roster = await get(rosterPath, admin);
  assert.doesNotMatch(JSON.stringify(roster), /Private worksheet|notes\.read/);
  assert.deepEqual(roster.roles.map(role => role.id), ["members", "reader", "advanced"]);
  const update = (changes, status = 200, options) => call("PATCH", rosterPath, {
    auth: admin, body: { ...manual, policyVersion: roster.policyVersion, ...changes }, status, ...options
  });
  await update({}, 403, { auth: editor });
  await update({ policyVersion: 1 }, 409);
  await update({ roles: ["paid"] }, 400);
  await update({ roles: ["unregistered"] }, 400);
  await update({ permissions: ["notes.read"] }, 400);
  await update({ roles: ["advanced"] });
  await update({}, 409);
  assert.deepEqual(await get(resource, a.token), { key: "notes", content: { text: "Private worksheet" } });
  assert.deepEqual((await get(access, a.token)).roles, ["advanced", "reader"]);
  await update({ id: other.id, version: other.version, roles: ["advanced"] });
  const ownAccess = await get(access, a.token);
  assert.equal(ownAccess.identityId, member.id);
  assert.deepEqual(await get(access, b.token), { ...ownAccess, identityId: other.id });
  await get(resource + "?ownerId=" + member.id, b.token, 403);
  await get(resource + "?key=other", b.token, 403);
  await update({ roles: ["advanced"], version: member.version + 1, suspended: true });
  await get(resource, a.token, 403);
  assert.deepEqual(await get(access, a.token), { suspended: true, roles: [], permissions: [] });
  const sibling = await get(rosterPath, admin, 200, journal);
  assert.deepEqual(sibling.members, []);
  await call("PUT", policyPath, { ...journal, auth: owner, body: { ...body, version: 0 } });
  await update({ policyVersion: 1, roles: ["advanced"], version: 0 }, 404, journal);
  await get(resource, b.token, 401, journal);
  await assert.rejects(query("set role anon; select public.source_members('cedar-house','shop',null,null,'access','{}');"), /permission denied/);
  console.log("Passed HTTP memberships, admin policy boundaries, inherited grants, ownership, suspension and sibling isolation");
}
