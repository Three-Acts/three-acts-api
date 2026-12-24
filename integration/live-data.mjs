import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { sampleAgency, SAMPLE_PEOPLE } from "../src/domains/agency/sample.ts";
import { signSessionToken } from "../src/domains/auth/server/index.ts";
import { checkMembership } from "./member-http.mjs";
import { dispatch } from "../src/http/dispatch.ts";

// One local PostgreSQL connection per request, so concurrent submissions
// actually contend on a row in the disposable database.
const [, , socket, database] = process.argv;
assert.match(socket, /^\/tmp\/source-shared\.[a-zA-Z0-9]+$/);
assert.equal(database, "live");
const literal = value => value == null ? "null" : "'" + String(value).replaceAll("'", "''") + "'";
function query(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn("psql", ["-X", "-qAt", "-h", socket, "-U", "fixture", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", database]);
    let output = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", part => { output += part; });
    child.stderr.setEncoding("utf8").on("data", part => { stderr += part; });
    child.on("error", reject);
    child.on("close", code => code ? reject(new Error(stderr)) : resolve(output.trim()));
    child.stdin.end(sql);
  });
}

// Only the PostgREST transport is replaced. Exercise the HTTP dispatcher,
// real site and member sessions, member policy, and database permissions.
const http = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const target = new URL(url);
  assert.equal(target.origin, "https://shared.invalid");
  if (target.pathname === "/rest/v1/agency_documents") {
    assert.equal(init.method, "GET");
    return Response.json(JSON.parse(await query("select jsonb_agg(jsonb_build_object('version',version,'document',document)) from public.agency_documents where id='agency';")));
  }
  const name = target.pathname.split("/").at(-1);
  assert.ok(["source_shop","source_live","source_members","source_cms","source_site_services"].includes(name), target.pathname);
  const args = Object.entries(JSON.parse(init.body)).map(([key, value]) => {
    assert.match(key, /^[a-z_]+$/);
    return key + "=>" + literal(value && typeof value === "object" ? JSON.stringify(value) : value);
  });
  try {
    const json = await query(`set role service_role; select to_json(public.${name}(${args.join(",")}));`);
    return Response.json(JSON.parse(json));
  } catch (error) {
    const [, code, message] = /ERROR:\s+(PT\d{3}): (.*)/.exec(error.message) ?? [];
    if (!code) {
      console.error(error.message);
      throw error;
    }
    return Response.json({ code, message }, { status: Number(code.slice(2)) });
  }
};
Object.assign(process.env, {
  SOURCE_SHARED_CMS: "1", AGENCY_SUPABASE_URL: "https://shared.invalid",
  AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture", AUTH_SECRET: "fixture-auth-secret"
});
const doc = sampleAgency();
for (const site of doc.workspaces.find(w => w.key === "cedar-house").sites) {
  if (["shop", "journal"].includes(site.slug)) {
    site.features = ["auth"];
    site.shop = true;
  }
}
await query(`update public.agency_documents set document=${literal(JSON.stringify(doc))},version=version+1 where id='agency';
  select public.source_shop_install('cedar-house','journal','person-cameron',null);
  select public.source_shop_install('cedar-house','shop','person-cameron',null);`);
const token = person => signSessionToken({ sub: person.id, email: person.email, name: person.name, scope: "cms", ttlSeconds: 600 }, process.env.AUTH_SECRET).token;
const owner = token(SAMPLE_PEOPLE.cameron);
const admin = token(SAMPLE_PEOPLE.hannah);
const editor = token(SAMPLE_PEOPLE.daniel);

const server = createServer(dispatch).listen(0, "127.0.0.1");
await once(server, "listening");
async function call(method, path, { auth, body, status = 200, site = "shop" } = {}) {
  const response = await http(`http://127.0.0.1:${server.address().port}/api${path}`, {
    method, body: body && JSON.stringify(body), headers: {
      "content-type": "application/json", "x-workspace": "cedar-house", "x-site": site,
      ...(auth && { authorization: "Bearer " + auth })
    }
  });
  assert.match(response.headers.get("cache-control"), /no-store/);
  const value = await response.json();
  if (status === "race") return { status: response.status, ...value };
  assert.equal(response.status, status, `${method} ${path} ${JSON.stringify(value)}`);
  return value.ok ? value.data : value.error;
}

try {
  const cms = "/cms/live";
  const path = "/site/live/studio";
  const item = { key: "studio", label: "Studio", value: 40, capacity: 1, editable: true, version: 0 };
  const signUp = name => call("POST", "/auth/sign-up", { body: { name, email: name + "@example.test", password: "fixture password" } });
  const a = await signUp("aimee");
  const b = await signUp("ben");
  await call("GET", cms, { status: 401 });
  await call("GET", cms, { auth: editor, status: 403 });
  await call("GET", cms, { auth: a.token, status: 401 });
  assert.deepEqual(await call("GET", cms, { auth: admin }), { configured: false, items: [] });
  await call("PUT", cms, { auth: admin, body: item, status: 403 });
  await call("PUT", cms, { auth: owner, body: { ...item, value: "\0" }, status: 400 });
  assert.deepEqual(await call("PUT", cms, { auth: owner, body: item }), { ...item, available: 1, version: 1, permission: null });
  await call("GET", path, { site: "journal", status: 404 });
  const first = await call("GET", path);
  assert.deepEqual(first, { key: "studio", value: 40, available: 1, version: 1 });
  const update = { key: "studio", value: 41, version: 1 };
  await call("PATCH", cms, { auth: admin, body: { ...update, permission: "read" }, status: 400 });
  await call("PATCH", cms, { auth: admin, body: { ...update, value: "41" }, status: 403 });
  assert.equal((await call("PATCH", cms, { auth: admin, body: update })).value, 41);
  await call("PATCH", cms, { auth: admin, body: update, status: 409 });
  assert.deepEqual(await call("GET", path), { ...first, value: 41, version: 2 });

  const reserve = { requestId: randomUUID(), action: "reserve", quantity: 1 };
  await call("POST", path, { auth: owner, body: reserve, status: 401 });
  await call("POST", path, { auth: a.token, body: { ...reserve, quantity: -1 }, status: 400 });
  await call("POST", path, { auth: a.token, body: { ...reserve, customer: b.user.customerId }, status: 400 });

  // Two valid, unrelated accounts compete for the final place.
  const contenders = [a, b].map(account => ({ auth: account.token, body: { ...reserve, requestId: randomUUID() } }));
  const results = await Promise.all(contenders.map(input => call("POST", path, { ...input, status: "race" })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const winner = results.findIndex(r => r.status === 200);
  assert.equal(results[1 - winner].error.code, "unavailable_quantity");
  const claim = contenders[winner];
  const held = { ...first, available: 0, value: 41, version: 3 };
  assert.deepEqual(results[winner].data, held);
  assert.deepEqual(await call("POST", path, claim), held);
  await call("PATCH", cms, { auth: admin, body: { key: item.key, version: 3, capacity: 0 }, status: 409 });
  const release = { ...claim.body, action: "release" };
  await call("POST", path, { auth: contenders[1 - winner].auth, body: release, status: 409 });
  await call("POST", path, { auth: claim.auth, body: { ...release, quantity: 2 }, status: 409 });
  assert.deepEqual(await call("GET", path), held);
  const releases = await Promise.all([1,2].map(() => call("POST", path, { auth: claim.auth, body: release })));
  assert.deepEqual(releases, [1,2].map(() => ({ ...held, available: 1, version: 4 })));
  await call("POST", path, { ...claim, status: 409 });

  const restricted = { ...item, version: 4, value: { privateRate: 35 }, permission: "prices.read" };
  assert.deepEqual((await call("PUT", cms, { auth: owner, body: restricted })).value, restricted.value);
  await call("GET", path, { status: 401 });
  await call("GET", path, { auth: admin, status: 401 });
  await call("GET", path, { auth: a.token, status: 403 });
  await call("POST", path, { auth: a.token, body: reserve, status: 403 });
  await call("GET", cms + "?definitions=1", { auth: admin, status: 403 });
  const definitions = await call("GET", cms + "?definitions=1", { auth: owner });
  assert.equal("value" in definitions.items[0], false);
  assert.equal(definitions.items[0].permission, restricted.permission);
  const dashboard = await call("GET", cms, { auth: admin });
  assert.equal(dashboard.configured, true);
  assert.equal("permission" in dashboard.items[0], false);
  assert.equal(dashboard.items[0].value, null);
  assert.equal(dashboard.items[0].redacted, true);
  await call("PATCH", cms, { auth: admin, body: { ...update, version: 5 }, status: 403 });
  const changed = await call("PATCH", cms, { auth: admin, body: { key: item.key, version: 5, capacity: 2 } });
  assert.deepEqual(changed, { ...dashboard.items[0], capacity: 2, available: 2, version: 6 });
  await call("PUT", cms, { auth: owner, body: { ...item, key: "rate", capacity: null, editable: false } });
  const rate = (await call("GET", cms, { auth: admin })).items.find(v => v.key === "rate");
  assert.equal(rate.value, null);
  assert.equal(rate.redacted, true);
  await call("PATCH", cms, { auth: admin, body: { key: "rate", value: 1, version: 1 }, status: 403 });
  assert.equal((await call("GET", "/site/live/rate")).value, 40);
  await call("POST", "/site/live/rate", { auth: a.token, body: reserve, status: 409 });
  await call("PUT", "/cms/member-policy", { auth: owner, body: { version: 0, policy: {
    permissions: ["prices.read"], roles: [{ id: "members", label: "Members", permissions: ["prices.read"], assignable: true }]
  } } });
  const roster = await call("GET", "/cms/members", { auth: admin });
  const member = roster.members.find(entry => entry.email === a.user.email);
  const assignment = { id: member.id, roles: ["members"], version: 0, policyVersion: 1, suspended: false };
  await call("PATCH", "/cms/members", { auth: admin, body: assignment });
  assert.deepEqual(await call("GET", path, { auth: a.token }), { key: item.key, value: restricted.value, available: 2, version: 6 });
  await call("GET", path, { auth: b.token, status: 403 });
  assert.equal((await call("POST", path, { auth: a.token, body: reserve })).available, 1);
  await call("PATCH", "/cms/members", { auth: admin, body: { ...assignment, version: 1, suspended: true } });
  await call("GET", path, { auth: a.token, status: 403 });
  await call("POST", path, { auth: a.token, body: reserve, status: 403 });
  await call("POST", path, { auth: a.token, body: { ...reserve, action: "release" }, status: 403 });

  const receipts = cms + "?reservations=studio";
  const recover = { ...reserve, action: "release", key: item.key, version: 7 };
  await call("GET", receipts, { auth: admin, status: 403 });
  await call("POST", cms, { auth: admin, body: recover, status: 403 });
  await call("GET", receipts + "&after=no", { auth: owner, status: 400 });
  const outstanding = await call("GET", receipts, { auth: owner });
  assert.deepEqual(outstanding, {
    key: item.key, version: 7, next: null,
    reservations: [{ requestId: reserve.requestId, quantity: 1, reservedAt: outstanding.reservations[0].reservedAt }]
  });
  assert.ok(Date.parse(outstanding.reservations[0].reservedAt));
  await call("POST", cms, { auth: owner, body: { ...recover, version: 6 }, status: 409 });
  await call("POST", cms, { auth: owner, body: { ...recover, requestId: randomUUID() }, status: 409 });
  await call("POST", cms, { auth: owner, body: { ...recover, quantity: 2 }, status: 409 });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await call("POST", cms, { auth: owner, body: recover }),
      { key: item.key, requestId: reserve.requestId, released: true, version: 8 });
  }
  assert.deepEqual(await call("GET", receipts, { auth: owner }), { key: item.key, version: 8, next: null, reservations: [] });
  assert.equal(await query(`select released_by from source_private.live_reservations where request_id='${reserve.requestId}'`), "person-cameron");

  // A long list must expose one page of outstanding receipts and a stable
  // continuation cursor. No customer or value fields are needed.
  await call("PUT", cms, { auth: owner, body: { ...item, key: "classes", capacity: 101 } });
  await query(`insert into source_private.live_reservations(workspace,site,key,request_id,identity_id,quantity)
    select 'cedar-house','shop','classes',gen_random_uuid(),gen_random_uuid(),1 from generate_series(1,101);
    update source_private.live_values set reserved=101 where workspace='cedar-house' and site='shop' and key='classes';`);
  const classes = cms + "?reservations=classes";
  const firstPage = await call("GET", classes, { auth: owner });
  assert.equal(firstPage.reservations.length, 100);
  assert.equal(firstPage.next, firstPage.reservations.at(-1).requestId);
  const lastPage = await call("GET", classes + "&after=" + firstPage.next, { auth: owner });
  assert.equal(lastPage.reservations.length, 1);
  assert.equal(lastPage.next, null);
  assert.ok(lastPage.reservations[0].requestId > firstPage.next);

  await checkMembership({ call, query, owner, admin, editor, a, b });

  // SQL must independently deny clients, site-bound roles and archived sites.
  const sql = "select public.source_live('cedar-house','shop','person-hannah',null,null,'define','{}');";
  await assert.rejects(query("set role service_role; " + sql), /PT403/);
  await assert.rejects(query("set role service_role; " + sql.replace("'define'", "'recover'")), /PT403/);
  await assert.rejects(query("set role authenticated; " + sql), /permission denied/);
  await assert.rejects(query("set role service_role; select * from source_private.live_reservations"), /permission denied/);
  await query("update source_private.sites set active=false where workspace='cedar-house' and slug='shop';");
  await call("GET", path, { status: 404 });
  await call("POST", cms, { auth: owner, body: recover, status: 404 });
  console.log("Passed HTTP to PostgreSQL live updates, scoped access, suspension, concurrent last-place claims, idempotent release, agency recovery and archived-site refusals");
} finally {
  server.close();
  globalThis.fetch = http;
}
