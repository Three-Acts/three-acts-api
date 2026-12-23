import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { sampleAgency, SAMPLE_PEOPLE } from "../src/domains/agency/sample.ts";
import { signSessionToken } from "../src/domains/auth/server/index.ts";
import { requireCmsAuth } from "../src/services/auth/sessions.ts";
import { once } from "node:events";
import { createServer } from "node:http";
import { dispatch } from "../src/http/dispatch.ts";
import { connect } from "../tools/source-mcp/test-client.mjs";
import { MemoryBlobStore } from "../src/services/cms/memory-store.ts";
import { siteFileKey, siteBucket } from "../src/services/cms/site-buckets.ts";
import { setBlobStoreForTests } from "../src/services/cms/resolve-store.ts";
import { writeInitialSiteSettings } from "../src/services/cms/initial-settings.ts";
import { listRecordVersions, restoreRecordVersion } from "../src/services/cms/history.ts";
import { createRecord, listCollections, listPublishedRecords, publishQueued, saveRecord, setPublishStatus } from "../src/services/cms/service.ts";
import { withWorkspace } from "../src/services/workspaces.ts";

// Supply the PostgREST transport only. The real CMS, Supabase client, database
// function, grants and triggers all run against the disposable SQL fixture.
const socket = process.argv[2];
assert.match(socket, /^\/tmp\/source-shared\.[a-zA-Z0-9]+$/);
function query(sql) {
  return execFileSync("psql", ["-X", "-qAt", "-h", socket, "-U", "fixture", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "postgres"],
    { input: sql, encoding: "utf8", stdio: "pipe" }).trim();
}
/** Answers like PostgREST, which passes on what a function raised. Anything else is a broken test. */
function answer(sql) {
  try {
    return new Response(query(sql), { headers: { "Content-Type": "application/json" } });
  } catch (error) {
    const [, code, message] = /ERROR: +(PT\d{3}): (.*)/.exec(error.stderr) ?? [];
    if (!code) throw error;
    return Response.json({ code, message, details: /^DETAIL: +(.*)$/m.exec(error.stderr)?.[1] ?? null }, { status: Number(code.slice(2)) });
  }
}
const literal = value => value == null ? "null" : "'" + String(value).replaceAll("'", "''") + "'";
let rebuilds = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const target = new URL(url);
  if (target.origin === "https://api.vercel.com") {
    if (target.pathname === "/v1/integrations/deploy/prj_fixture/rebuild") {
      assert.equal(init.method, "POST");
      rebuilds++;
      return Response.json({ job: { id: "build-1" } });
    }
    assert.equal(init.headers.Authorization, "Bearer fixture-hosting");
    if (target.pathname === "/v9/projects/prj_stage") return Response.json({ id: "prj_stage", name: "journal-stage" });
    if (target.pathname === "/v9/projects/prj_fixture") return Response.json({ id: "prj_fixture", name: "journal" });
    if (target.pathname === "/v9/projects/prj_stage/domains") return Response.json({ domains: [{ name: "journal-stage.vercel.app", verified: true }] });
    if (target.pathname === "/v9/projects/prj_fixture/domains") return Response.json({ domains: [{ name: "journal.example.org", verified: true }] });
    if (target.pathname === "/v6/domains/journal.example.org/config") return Response.json({ misconfigured: false });
    if (target.pathname === "/v6/deployments") return Response.json({ deployments: [] });
    if (target.pathname === "/v13/deployments/dpl_fixture") return Response.json({ readyState: "BUILDING", projectId: "prj_fixture" });
    assert.fail(target.pathname);
  }
  assert.equal(target.origin, "https://shared.invalid");
  if (target.pathname === "/rest/v1/agency_documents") {
    if (init.method === "GET") {
      return answer("select jsonb_agg(jsonb_build_object('version',version,'document',document)) from public.agency_documents where id='agency';");
    }
    assert.equal(init.method, "PATCH");
    const { version, document } = JSON.parse(init.body);
    assert.equal(target.searchParams.get("version"), "eq." + (version - 1));
    return answer("update public.agency_documents set document=" + literal(JSON.stringify(document)) +
      ",version=" + literal(version) + " where id='agency' and version=" + literal(version - 1) +
      " returning jsonb_build_array(jsonb_build_object('version',version));");
  }
  if (target.pathname === "/rest/v1/rpc/source_schema_guard") {
    return answer("set role service_role; select to_jsonb(public.source_schema_guard());");
  }
  const method = target.pathname.split("/").at(-1);
  assert.ok(["source_cms", "source_history", "source_staging"].includes(method));
  const { ws, website, actor_id, session_nonce, operation, input } = JSON.parse(init.body);
  const args = [ws, website, actor_id, session_nonce, operation, JSON.stringify(input)].map(literal);
  return answer("set role service_role; select public." + method + "(" + args.join(",") + ");");
};

Object.assign(process.env, {
  SOURCE_SHARED_CMS: "1", AGENCY_SUPABASE_URL: "https://shared.invalid",
  AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture", AUTH_SECRET: "fixture-auth-secret"
});
const doc = sampleAgency();
const w = doc.workspaces.find(x => x.key === "cedar-house");
const target = w.sites.find(x => x.slug === "journal");
const collection = "custom-shows";
target.collections = [{ id: collection, label: "Shows", fields: [{ key: "tickets", label: "Tickets", type: "number" }] }];
const person = SAMPLE_PEOPLE.daniel;
w.members.find(m => m.personId === person.id).access = { projects: [], sites: ["journal"] };
query("update public.agency_documents set document=" + literal(JSON.stringify(doc)) + " where id='agency';");
setBlobStoreForTests(new MemoryBlobStore());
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
assert.equal(available.find(c => c.id === "redirect-rules").versionHistory, false);
assert.deepEqual(available.filter(c => !c.settingsView).map(c => [c.id, c.count]), [[collection, 0]]);
await assert.rejects(edit(() => createRecord("authors", { name: "Unexpected" })), { code: "not_found" });
await assert.rejects(run("journal", false, () => listPublishedRecords("articles", {})), { code: "not_found" });
const draft = await edit(() => createRecord(collection, { title: "Concert", slug: "concert", tickets: 42 }));
assert.equal((await live()).total, 0);
const [queued] = await edit(() => setPublishStatus(collection, [draft.id], "queued_to_publish"));
const release = await edit(() => publishQueued(undefined, [{ collectionId: collection, id: queued.id, modifiedAt: queued.modifiedAt }]));
assert.equal(release.published, 1);
assert.equal((await live()).records[0].values.tickets, 42);
const edited = await edit(() => saveRecord(collection, draft.id, { ...draft, publishStatus: "draft", values: { ...draft.values, tickets: 7 } }));
const prior = await edit(() => listRecordVersions(collection, draft.id));
assert.equal(prior.versions[0].values.tickets, 42);
const recovered = await edit(() => restoreRecordVersion(collection, draft.id, prior.versions[0].id, edited.modifiedAt));
assert.equal(recovered.values.tickets, 42);
await assert.rejects(edit(() => restoreRecordVersion(collection, draft.id, prior.versions[0].id, edited.modifiedAt)), { code: "conflict" });
await edit(() => saveRecord(collection, draft.id, { ...recovered, publishStatus: "draft", values: edited.values }, recovered.modifiedAt));
assert.equal(JSON.stringify(await live()).includes("editHistory"), false);
await assert.rejects(run("journal", false, () => listRecordVersions(collection, draft.id)), { status: 403 });
assert.equal((await live()).records[0].values.tickets, 42);
assert.equal(query("select records->0->'values'->>'tickets' from source_private.checkpoints where workspace='cedar-house' and site='journal'"), "42");
console.log("Passed authenticated create, queue, publish, private re-edit and checkpoint");

// Drive the actual stdio server and API with real signed sessions. No live
// provider, email delivery, deployment, or real website is involved.
const api = createServer(dispatch);
api.listen(0, "127.0.0.1");
await once(api, "listening");
const owner = SAMPLE_PEOPLE.ama;
const adminToken = signSessionToken({ sub: owner.id, email: owner.email, name: owner.name, scope: "cms", ttlSeconds: 600 }, process.env.AUTH_SECRET).token;
const editor = await connect(api, token);
const admin = await connect(api, adminToken);
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
const endpoint = new URL("http://127.0.0.1:" + api.address().port + "/api/mcp");
const remote = new Client({ name: "remote", version: "1" });
try {
  const scope = { workspace: w.key, site: "journal" };
  const selection = { collectionId: collection, recordId: draft.id };
  const call = client => async (name, args = {}, failure) => {
    const result = await client.callTool({ name, arguments: { ...scope, ...args } });
    const text = result.content[0].text;
    assert.equal(result.isError, Boolean(failure), name + " " + text.slice(0, 300));
    if (failure) assert.equal(JSON.parse(text).status, failure, name + " " + text.slice(0, 300));
    return JSON.parse(text);
  };
  const init = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };
  assert.equal((await originalFetch(endpoint, init)).status, 401);
  assert.equal((await originalFetch(endpoint, { ...init, headers: { ...init.headers, Authorization: "Bearer expired" } })).status, 401);
  assert.equal((await originalFetch(endpoint, { ...init, headers: { ...init.headers, Authorization: "Bearer " + token, Origin: "https://unknown.invalid" } })).status, 403);
  await remote.connect(new StreamableHTTPClientTransport(endpoint, { fetch: originalFetch, requestInit: { headers: { Authorization: "Bearer " + token } } }));
  const catalog = (await remote.listTools()).tools;
  assert.deepEqual(catalog.map(t => t.name), (await editor.listTools()).tools.map(t => t.name));
  console.log("Hosted and stdio catalogs match:", catalog.length, "tools");
  const asRemote = call(remote);
  await asRemote("list_versions", {}, 403);
  await asRemote("get_item", { ...selection, site: "main" }, 403);
  assert.equal((await asRemote("get_item", selection)).values.tickets, 7);
  const asEditor = call(editor);
  const asAdmin = call(admin);
  await asEditor("list_items", { collectionId: collection, site: "main" }, 403);
  await asEditor("list_versions", {}, 403);
  const before = await asEditor("get_item", selection);
  const patch = { ...selection, expectedModifiedAt: before.modifiedAt, values: { tickets: 10 } };
  await asEditor("update_item", { ...patch, values: { ticketTypo: 10 } }, 400);
  const changed = await asRemote("update_item", patch);
  assert.equal(changed.values.title, "Concert");
  assert.equal(changed.values.tickets, 10);
  await asEditor("update_item", patch, 409);
  await asEditor("delete_item", { ...selection, expectedModifiedAt: before.modifiedAt, confirm: true }, 409);
  assert.equal((await live()).records[0].values.tickets, 42);
  await asEditor("set_item_status", { collectionId: collection, recordIds: [draft.id], publishStatus: "queued_to_publish", confirm: true });
  const { reviewed } = await asEditor("review_queue");
  assert.equal(reviewed.length, 1);
  await asAdmin("publish_site", { reviewed, target: "production", confirm: true }, 409);
  assert.equal(rebuilds, 0);
  Object.assign(process.env, {
    WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_VERCEL_PROJECT_ID: "prj_fixture",
    WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_VERCEL_TOKEN: "fixture-hosting",
    WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_VERCEL_DEPLOY_HOOK_URL: "https://api.vercel.com/v1/integrations/deploy/prj_fixture/rebuild"
  });
  const buildKey = "stage-secret-for-this-site-only-123456";
  Object.assign(process.env, {
    WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_VERCEL_STAGING_PROJECT_ID: "prj_stage",
    WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_VERCEL_STAGING_DEPLOY_HOOK_URL: "https://api.vercel.com/v1/integrations/deploy/prj_stage/rebuild",
    WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_STAGING_CONTENT_SECRET: buildKey
  });
  const staging = (key, site = "journal") => originalFetch(new URL("/api/site/staging", endpoint), {
    headers: { "x-workspace": w.key, "x-site": site, "x-staging-secret": key }
  });
  assert.equal((await staging("wrong")).status, 401);
  assert.equal((await staging(buildKey, "main")).status, 401);
  const readStage = async () => {
    const res = await staging(buildKey);
    assert.equal(res.status, 200);
    return (await res.json()).data;
  };
  assert.equal((await readStage()).collections[collection][0].values.tickets, 42);
  const gen = query("select generation from source_private.sites where workspace='cedar-house' and slug='journal'");
  const staged = await asAdmin("publish_site", { target: "staging", reviewed, confirm: true });
  const preview = await readStage();
  assert.equal(preview.revision, staged.revision);
  assert.equal(preview.collections[collection][0].values.tickets, 10);
  assert.deepEqual((await asEditor("review_queue")).reviewed, reviewed);
  assert.equal((await live()).records[0].values.tickets, 42);
  const stageArgs = literal(JSON.stringify({ generation: Number(gen), snapshot: preview, collections: target.collections }));
  const stageSql = "select public.source_staging('cedar-house','journal'," + literal(person.id) + ",null,'stage'," + stageArgs + ")";
  assert.throws(() => query("set role authenticated; " + stageSql), /permission denied/);
  assert.throws(() => query("set role service_role; " + stageSql), /Site changed/);
  assert.throws(() => query("set role service_role; " + stageSql.replace("'journal'", "'main'")), /access|denied|revoked/i);
  console.log("Staging build isolation, queue preservation and stale snapshots passed");
  const production = { target: "production", confirm: true };
  await asAdmin("publish_site", { ...production, reviewed: [{ ...reviewed[0], modifiedAt: before.modifiedAt }] }, 409);
  const second = await asAdmin("publish_site", { ...production, reviewed });
  assert.equal(second.published, 1);
  assert.equal(rebuilds, 0);
  assert.equal((await asAdmin("deploy_site", { ...production, revision: second.revision })).triggered, true);
  assert.equal(rebuilds, 1);
  assert.equal((await asAdmin("get_deployment_status", { target: "production", id: "dpl_fixture" })).state, "BUILDING");
  assert.equal((await live()).records[0].values.tickets, 10);
  const { versions } = await asAdmin("list_versions");
  assert.deepEqual(versions.map(({ revision, event, itemCount, restoredFrom }) => [revision, event, itemCount, restoredFrom]), [
    [second.revision, "production", 1, null], [staged.revision, "staging", 1, null], [release.revision, "production", 1, null]
  ]);
  assert.equal(versions[0].actor, owner.id);
  assert.deepEqual((await asAdmin("list_versions", { limit: 1, offset: 2 })).versions, [versions[2]]);
  assert.equal((await asAdmin("get_version", { revision: second.revision, ...selection })).records[0].values.tickets, 10);
  const restore = { ...selection, revision: release.revision, confirm: true };
  await asAdmin("restore_item_version", { ...restore, expectedModifiedAt: before.modifiedAt }, 409);
  const current = await asAdmin("get_item", selection);
  const restored = await asAdmin("restore_item_version", { ...restore, expectedModifiedAt: current.modifiedAt });
  assert.equal(restored.values.tickets, 42);
  assert.equal(restored.publishStatus, "draft");
  assert.equal((await live()).records[0].values.tickets, 10);
  const batch = { collectionId: collection, rows: [{ title: "Another", slug: "another", tickets: 0 }], confirm: true };
  const [created] = await asEditor("import_items", batch);
  assert.equal((await asEditor("export_items", { collectionId: collection, limit: 1 })).nextOffset, 1);
  await asEditor("delete_item", { collectionId: collection, recordId: created.id, expectedModifiedAt: created.modifiedAt, confirm: true });
  const settings = await asEditor("create_site_settings", { values: { siteName: "Example" } });
  assert.equal((await asEditor("get_site_settings")).id, settings.id);
  const asset = await asAdmin("upload_asset", { fileName: "a.csv", assetName: "A", contentType: "text/csv", data: "YQ==", confirm: true });
  assert.equal(asset.values.fileSize, 1);
  assert.equal((await asAdmin("list_assets")).records[0].id, asset.id);
  await asAdmin("delete_asset", { recordId: asset.id, expectedModifiedAt: asset.modifiedAt, confirm: true });

  const blocked = { collectionId: collection, expectedVersion: 0, confirm: true };
  await asEditor("delete_collection", blocked, 403);
  await asAdmin("delete_collection", blocked, 409);
  await asAdmin("delete_field", { ...blocked, fieldKey: "tickets" }, 409);
  const schema = await asAdmin("read_site_schema");
  assert.equal(schema.version, 0);
  const extra = { id: "custom-empty", label: "Empty", fields: [{ key: "note", label: "Note", type: "text" }] };
  await asAdmin("update_site_schema", { confirm: true, expectedVersion: 0, collections: [...schema.collections, extra] });
  await asAdmin("delete_field", { ...blocked, fieldKey: "note", collectionId: extra.id }, 409);
  const removed = await asAdmin("delete_field", { ...blocked, fieldKey: "note", collectionId: extra.id, expectedVersion: 1 });
  assert.deepEqual(removed.collections[1].fields, []);
  const final = await asAdmin("delete_collection", { ...blocked, collectionId: extra.id, expectedVersion: 2 });
  assert.deepEqual(final.collections, schema.collections);
  assert.equal(final.version, 3);
  const referencing = { ...extra, fields: [{ key: "show", label: "Show", type: "reference", collectionId: collection }] };
  await asAdmin("update_site_schema", { confirm: true, expectedVersion: 3, collections: [...schema.collections, referencing] });
  await asAdmin("delete_collection", { ...blocked, expectedVersion: 4 }, 409);
  await asAdmin("delete_field", { ...blocked, fieldKey: "title", expectedVersion: 4 }, 404);
  await asAdmin("delete_item", { ...selection, expectedModifiedAt: restored.modifiedAt, confirm: true });
  const recreated = await asAdmin("restore_item_version", { ...restore, expectedModifiedAt: null });
  assert.notEqual(recreated.id, draft.id);
  assert.equal(recreated.values.tickets, 42);
  assert.equal((await live()).total, 0);
  // Match Source's public R2 layout without ever talking to a real bucket.
  const origin = "https://images.example.org";
  process.env.R2_PUBLIC_ORIGIN = origin;
  process.env.R2_SITE_DOMAIN = "images.example.org";
  const prefix = siteBucket("cedar-house/journal").origin + "/";
  setBlobStoreForTests({
    name: "memory",
    async upload({ path, contentType }) { const key = siteFileKey(path, contentType); return { path: key, url: prefix + key }; },
    locate(url) { return url.startsWith(prefix) ? { bucket: "fixture", path: url.slice(prefix.length) } : null; },
    async exists() { return true; }
  });
  const image = { fileName: "a.webp", assetName: "Cover", contentType: "image/webp", data: "YQ==", confirm: true };
  const cover = await asAdmin("upload_asset", image);
  const key = record => new URL(record.values.file).pathname;
  const original = key(cover);
  assert.equal(original, "/media/a_" + cover.id + ".webp");
  const lookup = async (paths, site = "journal") => {
    const res = await originalFetch(new URL("/api/site/media", endpoint), {
      method: "POST", headers: { "content-type": "application/json", "x-workspace": w.key, "x-site": site },
      body: JSON.stringify({ paths })
    });
    assert.equal(res.status, 200);
    return (await res.json()).data.files;
  };
  async function replace(previous, fileName) {
    const { contentType, data, confirm } = image;
    return asAdmin("replace_asset", { recordId: cover.id, expectedModifiedAt: previous.modifiedAt, contentType, fileName, data, confirm });
  }
  assert.deepEqual((await asAdmin("review_queue")).reviewed, []);
  const first = await replace(cover, "new.webp");
  const stale = (await asAdmin("review_queue")).reviewed;
  assert.deepEqual(stale, [{ collectionId: "media-library", id: cover.id, modifiedAt: first.modifiedAt }]);
  assert.deepEqual(await lookup([original]), {});
  await asAdmin("publish_site", { target: "staging", reviewed: stale, confirm: true });
  assert.deepEqual((await readStage()).media, { [original]: key(first) });
  assert.equal((await readStage()).collections["media-library"], undefined);
  assert.deepEqual(await lookup([original]), {});
  const next = await replace(first, "third.webp");
  await asAdmin("publish_site", { ...production, reviewed: stale }, 409);
  assert.deepEqual((await readStage()).media, { [original]: key(first) });
  const exact = (await asAdmin("review_queue")).reviewed;
  assert.equal((await asAdmin("publish_site", { ...production, reviewed: exact })).published, 1);
  assert.deepEqual((await asAdmin("review_queue")).reviewed, []);
  assert.deepEqual(await lookup([original]), { [original]: key(next) });
  assert.deepEqual(await lookup([key(first)]), { [key(first)]: key(next) });
  assert.deepEqual(await lookup([original], "main"), {});
  const latest = (await asAdmin("list_assets")).records.find(row => row.id === cover.id);
  const edited = await asAdmin("update_asset", { recordId: cover.id, expectedModifiedAt: latest.modifiedAt, values: { altText: "Private metadata" } });
  assert.deepEqual((await asAdmin("review_queue")).reviewed, []);
  assert.deepEqual(await lookup([original]), { [original]: key(next) });
  await replace(edited, "fourth.webp");
  assert.deepEqual(await lookup([original]), { [original]: key(next) });
  console.log("Verified image-only publication, review conflicts, history, staging and site isolation");

  // Documents follow the same path, and must stay documents.
  const pdf = await asAdmin("upload_asset", { ...image, fileName: "menu.pdf", assetName: "Menu", contentType: "application/pdf" });
  const swap = { recordId: pdf.id, expectedModifiedAt: pdf.modifiedAt, data: image.data, confirm: true };
  await asAdmin("replace_asset", { ...swap, fileName: "menu.webp", contentType: "image/webp" }, 400);
  const menu = await asAdmin("replace_asset", { ...swap, fileName: "menu-2.pdf", contentType: "application/pdf" });
  assert.deepEqual(await lookup([key(pdf)]), {});
  await asAdmin("publish_site", { ...production, reviewed: (await asAdmin("review_queue")).reviewed });
  assert.deepEqual(await lookup([key(pdf)]), { [key(pdf)]: key(menu) });
  console.log("Passed document replacement on the next publish");

  // A client's own workspace administrator edits content, never collections.
  const client = SAMPLE_PEOPLE.hannah;
  const clientToken = signSessionToken({ sub: client.id, email: client.email, name: client.name, scope: "cms", ttlSeconds: 600 }, process.env.AUTH_SECRET).token;
  const hosted = new Client({ name: "client-admin", version: "1" });
  const local = await connect(api, clientToken);
  await hosted.connect(new StreamableHTTPClientTransport(endpoint, { fetch: originalFetch, requestInit: { headers: { Authorization: "Bearer " + clientToken } } }));
  const definitions = await asAdmin("read_site_schema");
  try {
    for (const asClient of [call(local), call(hosted)]) {
      assert.ok((await asClient("list_items", { collectionId: collection })).records);
      await asClient("read_site_schema", {}, 403);
      await asClient("update_site_schema", { confirm: true, expectedVersion: definitions.version, collections: [] }, 403);
      await asClient("delete_collection", { collectionId: extra.id, expectedVersion: definitions.version, confirm: true }, 403);
      await asClient("delete_field", { collectionId: extra.id, fieldKey: "show", expectedVersion: definitions.version, confirm: true }, 403);
    }
  } finally {
    await Promise.all([local.close(), hosted.close()]);
  }
  assert.deepEqual(await asAdmin("read_site_schema"), definitions);

  const rooms = { id: "custom-rooms", label: "Rooms", fields: [
    { key: "photo", label: "Photo", type: "image" }, { key: "brochure", label: "Brochure", type: "file" },
    { key: "tour", label: "Tour", type: "video" }, { key: "booking", label: "Booking", type: "link", required: true },
    { key: "size", label: "Size", type: "select", options: [{ value: "small", label: "Small" }, { value: "large", label: "Large" }] }
  ] };
  await asAdmin("update_site_schema", { confirm: true, expectedVersion: definitions.version, collections: [...definitions.collections, rooms] });
  const values = { title: "Garden", slug: "garden", booking: "/book", size: "large" };
  for (const bad of [{ booking: "javascript:alert(1)" }, { booking: " JaVaScRiPt:alert(1)" }, { booking: "data:text/html,x" }, { size: "huge" }]) {
    await asEditor("create_item", { collectionId: rooms.id, values: { ...values, ...bad } }, 400);
  }
  const room = await asEditor("create_item", { collectionId: rooms.id, values });
  const waiting = await asEditor("create_item", { collectionId: rooms.id, values: { ...values, title: "Queued", slug: "queued" } });
  await asEditor("create_item", { collectionId: rooms.id, values: { ...values, title: "Other draft", slug: "other" } });
  await asEditor("set_item_status", { collectionId: rooms.id, recordIds: [waiting.id], publishStatus: "queued_to_publish", confirm: true });

  // Preview: live content, the queue and one chosen record.
  const session = async (path, bearer, body, site = "journal") => {
    const res = await originalFetch(new URL(path, endpoint), { method: body ? "POST" : "GET", ...(body && { body: JSON.stringify(body) }), headers: {
      "content-type": "application/json", authorization: "Bearer " + bearer, "x-workspace": w.key, "x-site": site
    } });
    return { status: res.status, ...await res.json() };
  };
  const { version } = (await session("/api/cms/publishing", token)).data.environments.staging;
  const previewed = (reviewed, extraBody = {}) => session("/api/cms/publish", token, { target: "staging", preview: true, version, reviewed, ...extraBody });
  const chosen = ({ id, modifiedAt }) => ({ collectionId: rooms.id, id, modifiedAt });
  const titles = async () => (await readStage()).collections[rooms.id].map(row => row.values.title).sort();
  const queueBefore = (await asEditor("review_queue")).reviewed;
  const shown = await previewed([chosen(room)]);
  assert.equal(shown.status, 200, JSON.stringify(shown));
  assert.deepEqual(shown.data, { published: 2, revision: (await readStage()).revision, preview: true });
  assert.deepEqual(await titles(), ["Garden", "Queued"]);
  assert.equal((await readStage()).preview, true);
  assert.equal((await previewed([])).status, 200);
  assert.deepEqual(await titles(), ["Queued"]);
  for (const extraBody of [{ target: "production" }, { scope: "selected" }, { collectionId: rooms.id }, { version: undefined }, { preview: "yes" }]) {
    assert.equal((await previewed([chosen(room)], extraBody)).status, 400);
  }
  assert.equal((await previewed([chosen(room)], { version: "changed" })).status, 409);
  assert.equal((await previewed([{ ...chosen(room), modifiedAt: waiting.createdAt }])).status, 409);
  assert.deepEqual((await asEditor("review_queue")).reviewed, queueBefore);
  assert.equal((await asEditor("get_item", { collectionId: rooms.id, recordId: room.id })).publishStatus, room.publishStatus);
  assert.equal((await run("journal", false, () => listPublishedRecords(rooms.id, {}))).total, 0);
  await asAdmin("publish_site", { target: "staging", reviewed: queueBefore, confirm: true });
  assert.equal("preview" in await readStage(), false);
  console.log("Passed new field types, client administrator refusal and single-record staging preview");

  // A new site has its settings live before anyone opens Source.
  const createdSite = await session("/api/cms/agency/workspaces/cedar-house/sites", adminToken, { name: "Harbour Café", slug: "harbour" });
  assert.equal(createdSite.status, 200, JSON.stringify(createdSite));
  await writeInitialSiteSettings(w.key, "harbour", owner.id);
  const initial = JSON.parse(query("select jsonb_agg(payload) from source_private.records where workspace='cedar-house' and site='harbour'"));
  assert.equal(initial.length, 1);
  assert.equal(initial[0].publishStatus, "published");
  assert.deepEqual(initial[0].liveValues, initial[0].values);
  assert.equal(initial[0].values.siteName, "Harbour Café");
  assert.equal(initial[0].values.allowStagingIndexing, false);
  assert.equal(query("select count(*) from source_private.checkpoints where workspace='cedar-house' and site='harbour'"), "1");
  assert.equal((await run("harbour", false, () => listPublishedRecords("site-settings", {}))).total, 1);
  console.log("Passed initial published settings for a new site");

  // The same site, restored as a whole.
  const site = "harbour";
  for (const [name, value] of Object.entries(process.env)) {
    if (name.includes("__SITE_JOURNAL_")) process.env[name.replace("__SITE_JOURNAL_", "__SITE_HARBOUR_")] = value;
  }
  const harbour = (name, args, failure) => asAdmin(name, { site, ...args }, failure);
  const bio = { key: "bio", label: "Bio", type: "textarea" };
  const photo = { key: "photo", label: "Photo", type: "image" };
  const people = "custom-people";
  const past = { id: "custom-past", label: "Past", fields: [] };
  const define = (expectedVersion, fields, others = [], failure) =>
    harbour("update_site_schema", { confirm: true, expectedVersion, collections: [{ id: people, label: "People", fields }, ...others] }, failure);
  const add = (collectionId, fields) => harbour("create_item", { collectionId, values: fields });
  const item = (recordId, collectionId = people) => harbour("get_item", { collectionId, recordId });
  const change = async (id, fields) => harbour("update_item", { collectionId: people, recordId: id, expectedModifiedAt: (await item(id)).modifiedAt, values: fields });
  const remove = async (collectionId, id) => harbour("delete_item", { collectionId, recordId: id, expectedModifiedAt: (await item(id, collectionId)).modifiedAt, confirm: true });
  const publishAll = async (...queues) => {
    for (const [collectionId, ...recordIds] of queues) await harbour("set_item_status", { collectionId, recordIds, publishStatus: "queued_to_publish", confirm: true });
    return harbour("publish_site", { ...production, reviewed: (await harbour("review_queue")).reviewed });
  };
  await define(0, [bio, photo], [past]);
  const portrait = await harbour("upload_asset", { ...image, fileName: "portrait.webp", assetName: "Portrait" });
  const face = { photo: portrait.values.file };
  const [ada, ben, gone] = [
    await add(people, { title: "Ada", slug: "ada", bio: "One\nTwo", ...face }), await add(people, { title: "Ben", slug: "ben", bio: "Short", ...face }),
    await add(past.id, { title: "Gone", slug: "gone" })
  ];
  const rules = "/api/cms/collections/redirect-rules/records";
  const rule = await session(rules, adminToken, { values: { sourcePath: "/old", targetUrl: "/first", statusCode: "301" } }, site);
  assert.equal(rule.status, 200, JSON.stringify(rule));
  const good = await publishAll([people, ada.id, ben.id], [past.id, gone.id]);

  // What the website looks like when somebody wants that version back.
  await change(ada.id, { title: "Ada B", bio: "Changed", photo: null });
  await remove(people, ben.id);
  await remove(past.id, gone.id);
  const cy = await add(people, { title: "Cy", slug: "cy", bio: "Later" });
  query("update source_private.records set payload=jsonb_set(payload,'{values,targetUrl}','\"/second\"') where site='harbour' and collection='redirect-rules'");
  const bad = await publishAll([people, ada.id, cy.id]);
  await change(ada.id, { bio: "A draft" });
  await harbour("delete_collection", { collectionId: past.id, expectedVersion: 1, confirm: true });
  const restoreAll = (body, bearer = adminToken) => session("/api/cms/history", bearer, { revision: good.revision, confirm: true, expectedRevision: bad.revision, ...body }, site);
  const state = () => query("select md5(string_agg(r::text,'' order by id)) from source_private.records r where site='harbour'") +
    query("select count(*) from source_private.checkpoints where site='harbour'");
  const untouched = state();
  const refuses = async (status, code, body, bearer) => {
    const { status: answered, error } = await restoreAll(body, bearer);
    assert.deepEqual([answered, error.code], [status, code], JSON.stringify(error));
    assert.equal(state(), untouched);
    return error.message;
  };
  await refuses(403, "forbidden", {}, token);
  for (const body of [{ confirm: undefined }, { expectedRevision: undefined }, { expectedRevision: "newest" }, { revision: undefined }]) await refuses(400, "validation", body);
  await refuses(404, "not_found", { revision: release.revision });
  for (const expectedRevision of [good.revision, null]) await refuses(409, "conflict", { expectedRevision });
  // The portrait isn't used any more, so it can go. Then the old version can't come back.
  await harbour("delete_asset", { recordId: portrait.id, expectedModifiedAt: portrait.modifiedAt, confirm: true });
  const waitingFiles = query("select deletions from source_private.sites where workspace='cedar-house' and slug='harbour'");
  assert.notEqual(waitingFiles, "[]");
  const missing = await restoreAll({});
  assert.deepEqual([missing.status, missing.error.code, missing.error.message],
    [409, "files_missing", "A file in this version was deleted, so it can’t be restored."]);
  query("update source_private.sites set deletions='[]' where workspace='cedar-house' and slug='harbour'");

  // Two people restore at once. One of them does it.
  const answers = await Promise.all([restoreAll({}), restoreAll({})]);
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409], JSON.stringify(answers));
  const done = answers.find(({ status }) => status === 200).data;
  assert.deepEqual(Object.keys(done).sort(), ["publishedAt", "revision"]);
  const { versions: [newest] } = await harbour("list_versions", { limit: 1 });
  const { versions: all } = await harbour("list_versions");
  assert.deepEqual(newest, { revision: done.revision, publishedAt: done.publishedAt, actor: owner.id, event: "restored",
    restoredFrom: all.find(({ revision }) => revision === good.revision).publishedAt, itemCount: 4 });
  assert.deepEqual(all.map(({ event }) => event), ["restored", "production", "production", "automatic"]);

  const now = await item(ada.id);
  assert.deepEqual([now.values.title, now.values.bio, now.values.photo, now.publishStatus], ["Ada", "One\nTwo", ada.values.photo, "published"]);
  assert.deepEqual(now.liveValues, now.values);
  const earlier = await session(`/api/cms/collections/${people}/records/${ada.id}/history`, adminToken, undefined, site);
  assert.equal(earlier.data.versions[0].values.bio, "A draft");
  assert.equal((await item(ben.id)).publishStatus, "published");
  const later = await item(cy.id);
  assert.deepEqual([later.publishStatus, later.liveValues, later.values.bio], ["not_published", null, "Later"]);
  const served = await run(site, false, () => listPublishedRecords(people, {}));
  assert.deepEqual(served.records.map(row => row.values.title).sort(), ["Ada", "Ben"]);
  assert.equal((await session(rules, adminToken, undefined, site)).data.records[0].values.targetUrl, "/first");
  assert.equal(query("select count(*) from source_private.records where site='harbour' and collection='custom-past'"), "0");
  assert.equal((await harbour("deploy_site", { ...production, revision: done.revision })).triggered, true);
  console.log("Passed restoring a whole website: changed, deleted, added, redirect, removed collection, missing file, conflict and rights");

  // Fields change with the saved values in view, and old versions stay readable.
  const refusal = async (...args) => { const { code, message } = await define(...args, [], 409); return [code, message]; };
  assert.deepEqual(await refusal(2, [{ ...bio, type: "text" }, photo]),
    ["text_has_paragraphs", "“Bio” has paragraphs in saved items, so it can’t become short text."]);
  assert.deepEqual(await refusal(2, [bio, { ...photo, required: true }]),
    ["field_is_empty", "“Photo” is empty in some items. Fill it in everywhere before you make it required."]);
  await change(ada.id, { bio: "One line" });
  await publishAll([people, ada.id]);
  await define(2, [{ ...bio, type: "text", helpText: " One line. " }, photo]);
  assert.equal((await harbour("read_site_schema", {})).collections[0].fields[0].helpText, "One line.");
  const single = await harbour("restore_item_version", { collectionId: people, recordId: ben.id, revision: good.revision,
    expectedModifiedAt: (await item(ben.id)).modifiedAt, confirm: true });
  assert.equal(single.values.bio, "Short");
  await define(3, [{ ...bio, required: true }, photo]);
  console.log("Passed paragraph and empty value checks, help text and restoring one item across them");

  // Archiving, access changes and project deletion must all survive the directory trigger and its foreign keys.
  const agency = async (method, path, body, status = 200) => {
    const res = await originalFetch(new URL("/api/cms/agency/workspaces/cedar-house" + path, endpoint), {
      method, headers: { authorization: "Bearer " + adminToken, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) })
    });
    const reply = await res.json();
    assert.equal(res.status, status, method + " " + path + " " + JSON.stringify(reply).slice(0, 300));
    return reply.data;
  };
  const directory = () => query("select active||'|'||coalesce(project,'-') from source_private.sites where workspace='cedar-house' and slug='journal'");
  const grants = () => query("select string_agg(site,',' order by site) from source_private.site_access where workspace='cedar-house' and person=" + literal(person.id));
  const stored = () => query("select md5(string_agg(to_jsonb(r)::text,'' order by to_jsonb(r)::text)) from source_private.records r where workspace='cedar-house' and site='journal'");
  const grant = sites => agency("PATCH", "/members/" + person.id + "/access", { access: { projects: [], sites } });
  const listed = async () => (await agency("GET", "/members")).members.find(m => m.id === person.id).access.sites;
  await agency("POST", "/projects", { name: "Campaign", slug: "campaign" });
  await agency("PATCH", "/sites/journal/project", { projectKey: "campaign" });
  const content = stored();
  const published = await live();
  assert.equal((await agency("DELETE", "/sites/journal")).archivedSites[0].slug, "journal");
  assert.match(directory(), /^false/);
  assert.equal(stored(), content);
  await assert.rejects(live());
  assert.deepEqual(await listed(), ["journal"]);
  await grant(["journal", "main"]);
  assert.equal(grants(), "journal,main");
  await agency("DELETE", "/projects/campaign");
  await agency("POST", "/sites", { name: "Journal", slug: "journal" }, 409);
  const back = await agency("POST", "/sites/journal/restore", {});
  assert.deepEqual(back.archivedSites, []);
  assert.match(directory(), /^true/);
  assert.doesNotMatch(directory(), /campaign/);
  assert.equal(stored(), content);
  assert.deepEqual(await live(), published);
  await asEditor("get_site_settings");
  // Cleared while archived means gone after the restore.
  await agency("DELETE", "/sites/journal");
  await grant(["main"]);
  assert.equal(grants(), "main");
  await agency("POST", "/sites/journal/restore", {});
  await asEditor("get_site_settings", {}, 403);
  assert.deepEqual(await live(), published);
  console.log("Passed archive, access changes, project deletion and restore against PostgreSQL");
  console.log("Passed real MCP → HTTP → SQL edits, history, media, isolation, conflicts and guarded schema changes");
} finally {
  await Promise.all([admin.close(), editor.close(), remote.close()]);
  api.close();
}
