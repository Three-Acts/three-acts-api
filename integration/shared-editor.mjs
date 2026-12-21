import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { sampleAgency, SAMPLE_PEOPLE } from "../src/domains/agency/sample.ts";
import { signSessionToken } from "../src/domains/auth/server/index.ts";
import { requireCmsAuth } from "../src/services/auth/sessions.ts";
import { MemoryAgencyStore } from "../src/services/agency/store.ts";
import { setAgencyStoreForTests } from "../src/services/agency/service.ts";
import { createRecord, listCollections, listPublishedRecords, publishQueued, saveRecord, setPublishStatus } from "../src/services/cms/service.ts";
import { withWorkspace } from "../src/services/workspaces.ts";

// Supply the PostgREST transport only. The real CMS, Supabase client, database
// function, grants and triggers all run against the disposable SQL fixture.
const socket = process.argv[2];
assert.match(socket, /^\/tmp\/source-shared\.[a-zA-Z0-9]+$/);
function query(sql) {
  return execFileSync("psql", ["-X", "-qAt", "-h", socket, "-U", "fixture", "-v", "ON_ERROR_STOP=1", "postgres"],
    { input: sql, encoding: "utf8" }).trim();
}
const literal = value => value == null ? "null" : "'" + String(value).replaceAll("'", "''") + "'";
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://shared.invalid/rest/v1/rpc/source_cms");
  const { ws, website, actor_id, session_nonce, operation, input } = JSON.parse(init.body);
  const args = [ws, website, actor_id, session_nonce, operation, JSON.stringify(input)].map(literal);
  const result = query("set role service_role; select public.source_cms(" + args.join(",") + ");");
  return new Response(result, { headers: { "Content-Type": "application/json" } });
};

Object.assign(process.env, {
  SOURCE_SHARED_CMS: "1", AGENCY_SUPABASE_URL: "https://shared.invalid",
  AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture", AUTH_SECRET: "fixture-auth-secret"
});
const doc = sampleAgency();
const w = doc.workspaces.find(x => x.key === "cedar-house");
const target = w.sites.find(x => x.slug === "journal");
const collection = "custom-shows";
target.explicitCollections = true;
target.collections = [{ id: collection, label: "Shows", fields: [{ key: "tickets", label: "Tickets", type: "number" }] }];
const person = SAMPLE_PEOPLE.daniel;
w.members.find(m => m.personId === person.id).access = { projects: [], sites: ["journal"] };
query("update public.agency_documents set document=" + literal(JSON.stringify(doc)) + " where id='agency';");
setAgencyStoreForTests(new MemoryAgencyStore(doc));
const token = signSessionToken({ sub: person.id, email: person.email, name: person.name, scope: "cms", ttlSeconds: 600 }, process.env.AUTH_SECRET).token;
const run = (site, editor, work) => {
  const req = { headers: { "x-workspace": w.key, "x-site": site, authorization: editor ? "Bearer " + token : undefined } };
  return withWorkspace(req, true, async () => {
    if (editor) requireCmsAuth(req);
    return work();
  });
};
const edit = fn => run("journal", true, fn);
const live = () => run("journal", false, () => listPublishedRecords(collection, {}));
await assert.rejects(run("main", true, () => assert.fail("sibling access")), { status: 403 });
const available = await edit(() => listCollections());
assert.deepEqual(available.filter(c => !c.settingsView).map(c => [c.id, c.count]), [[collection, 0]]);
await assert.rejects(edit(() => createRecord("authors", { name: "Unexpected" })), { code: "not_found" });
assert.equal((await run("journal", false, () => listPublishedRecords("articles", {}))).total, 0);
const draft = await edit(() => createRecord(collection, { title: "Concert", slug: "concert", tickets: 42 }));
assert.equal((await live()).total, 0);
const [queued] = await edit(() => setPublishStatus(collection, [draft.id], "queued_to_publish"));
const release = await edit(() => publishQueued(undefined, [{ collectionId: collection, id: queued.id, modifiedAt: queued.modifiedAt }]));
assert.equal(release.published, 1);
assert.equal((await live()).records[0].values.tickets, 42);
await edit(() => saveRecord(collection, draft.id, { ...draft, publishStatus: "draft", values: { ...draft.values, tickets: 7 } }));
assert.equal((await live()).records[0].values.tickets, 42);
assert.equal(query("select records->0->'values'->>'tickets' from source_private.checkpoints where workspace='cedar-house' and site='journal'"), "42");
console.log("Passed authenticated create, queue, publish, private re-edit and checkpoint");
