import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { sampleAgency, SAMPLE_PEOPLE } from "../src/domains/agency/sample.ts";
import { signSessionToken } from "../src/domains/auth/server/index.ts";
import { requireCmsAuth } from "../src/services/auth/sessions.ts";
import { MemoryBlobStore } from "../src/services/cms/memory-store.ts";
import { setBlobStoreForTests } from "../src/services/cms/resolve-store.ts";
import { listRecordVersions, restoreRecordVersion } from "../src/services/cms/history.ts";
import { createSlugRedirect } from "../src/services/cms/redirects.ts";
import {
  createRecord, createSystemRecord, deleteRecord, getRecord, importRecords, importUpdates, listPublishedRecords, listRecords,
  publishQueued, saveRecord, setPublishStatus, uploadAsset
} from "../src/services/cms/service.ts";
import { siteCollectionRegistry } from "../src/services/cms/site-registry.ts";
import { sharedStore, SiteCollision, siteWrite } from "../src/services/cms/shared-store.ts";
import { readStaging, stagePreview, stageReviewed } from "../src/services/publishing/staging.ts";
import { withWorkspace } from "../src/services/workspaces.ts";

// Writers that really run at the same time: each request is its own psql
// session, so PostgreSQL does the locking. The arguments are the fixture socket
// and, for a second API process, how many items it should save.
const [socket, database, childWrites] = process.argv.slice(2);
assert.match(socket, /^\/tmp\/source-shared\.[a-zA-Z0-9]+$/);

/** One psql session per request, like one PostgREST connection. */
function query(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn("psql", ["-X", "-qAt", "-h", socket, "-U", "fixture", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", database]);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => code ? reject(Object.assign(new Error(stderr), { stderr })) : resolve(stdout.trim()));
    child.stdin.end(sql);
  });
}
const literal = value => value == null ? "null" : "'" + String(value).replaceAll("'", "''") + "'";
let calls = [];
let lose;
// Another request, made after this one has read and before its next commit.
let meanwhile;
const outside = AsyncLocalStorage.snapshot();
// How long the database takes to answer each operation, in milliseconds.
let slow = () => 0;
// The one product of the shop this fixture doesn't install.
let product;
globalThis.fetch = async (url, init) => {
  const target = new URL(url);
  assert.equal(target.origin, "https://shared.invalid");
  if (target.pathname === "/rest/v1/agency_documents") {
    assert.equal(init.method, "GET");
    return new Response(await query("select jsonb_agg(jsonb_build_object('version',version,'document',document)) from public.agency_documents where id='agency';"),
      { headers: { "Content-Type": "application/json" } });
  }
  const method = target.pathname.split("/").at(-1);
  const { ws, website, actor_id, session_nonce, operation, input } = JSON.parse(init.body);
  calls.push(operation ?? method);
  if (method === "source_shop") return Response.json({ data: [product], total: 1 });
  const args = (method === "source_form_submit" ? [ws, website, JSON.stringify(input)]
    : [ws, website, actor_id, session_nonce, operation, JSON.stringify(input)]).map(literal);
  const delay = slow(operation);
  if (operation === "commit" && meanwhile) {
    const other = meanwhile;
    meanwhile = undefined;
    await outside(other);
  }
  if (delay) await wait(delay, undefined, { signal: init.signal });
  try {
    const answer = await query("set role service_role; select public." + method + "(" + args.join(",") + ");");
    // The database saved it, but the answer never arrives.
    if (operation === "commit" && lose) { lose = false; throw new TypeError("connection reset"); }
    return new Response(method === "source_form_submit" ? JSON.stringify(answer) : answer, { headers: { "Content-Type": "application/json" } });
  } catch (error) {
    const [, code, message] = /ERROR: +(PT\d{3}): (.*)/.exec(error.stderr) ?? [];
    if (!code) throw error;
    return Response.json({ code, message, details: null }, { status: Number(code.slice(2)) });
  }
};

Object.assign(process.env, {
  SOURCE_SHARED_CMS: "1", AGENCY_SUPABASE_URL: "https://shared.invalid",
  AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture", AUTH_SECRET: "fixture-auth-secret"
});
const doc = sampleAgency();
const w = doc.workspaces.find(x => x.key === "cedar-house");
const venues = "custom-venues", shows = "custom-shows";
function png() { return Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"); }
w.sites.find(x => x.slug === "journal").collections = [
  { id: "custom-stories", label: "Stories", fields: [{ key: "body", label: "Body", type: "textarea" }] },
  { id: venues, label: "Venues", fields: [{ key: "city", label: "City", type: "text" }] },
  { id: shows, label: "Shows", fields: [{ key: "venue", label: "Venue", type: "reference", collectionId: venues, cardinality: "single" }] }
];
const person = SAMPLE_PEOPLE.daniel;
w.members.find(m => m.personId === person.id).access = { projects: [], sites: ["journal"] };
setBlobStoreForTests(new MemoryBlobStore());
const token = signSessionToken({ sub: person.id, email: person.email, name: person.name, scope: "cms", ttlSeconds: 600 }, process.env.AUTH_SECRET).token;
/** One API request. */
const edit = work => {
  const req = { headers: { "x-workspace": w.key, "x-site": "journal", authorization: "Bearer " + token } };
  return withWorkspace(req, true, async () => {
    requireCmsAuth(req);
    return work();
  });
};
const create = (collection, values) => edit(() => createRecord(collection, values));
const save = (collection, row, values) => edit(() => saveRecord(collection, row.id, { ...row, values: { ...row.values, ...values } }, row.modifiedAt));
const all = async collection => (await edit(() => listRecords(collection, {}))).records;
const together = (count, work) => Promise.allSettled(Array.from({ length: count }, (_, i) => work(i)));
const succeeded = results => results.filter(r => r.status === "fulfilled").map(r => r.value);
const failures = results => results.filter(r => r.status === "rejected").map(r => r.reason);
const expectAll = (results, label) => assert.deepEqual(failures(results).map(e => e.message), [], label);
const expectOne = (results, label, error) => {
  assert.equal(succeeded(results).length, 1, label + ": " + failures(results).map(e => e.message).join("; "));
  for (const reason of failures(results)) assert.deepEqual([reason.code, reason.message], error, label);
};
const changed = ["conflict", "This record was changed elsewhere. Reload and try again."];

if (childWrites) {
  // Another API process: the retry queue isn't shared with it.
  const results = await together(Number(childWrites), i => create(venues, { title: "Child", slug: `child-${process.pid}-${i}` }));
  expectAll(results, "second process");
  process.exit(0);
}

await query("update public.agency_documents set document=" + literal(JSON.stringify(doc)) + " where id='agency';");

// Nobody else writing: one read and one commit, as before.
calls = [];
const solo = await create(venues, { title: "Solo", slug: "solo" });
assert.deepEqual(calls, ["read", "commit"]);
calls = [];
await save(venues, solo, { city: "Leeds" });
assert.deepEqual(calls, ["read", "commit"]);

for (const writers of [2, 5, 12, 40]) {
  calls = [];
  const started = Date.now();
  const made = await together(writers, i => create(venues, { title: "Hall " + i, slug: `hall-${writers}-${i}` }));
  expectAll(made, writers + " creates");
  const rows = succeeded(made);
  expectAll(await together(writers, i => save(venues, rows[i], { city: "City " + i })), writers + " saves of different items");
  const after = await all(venues);
  for (const [i, row] of rows.entries()) assert.equal(after.filter(r => r.id === row.id && r.values.city === "City " + i).length, 1);

  const same = after.find(r => r.id === rows[0].id);
  expectOne(await together(writers, i => save(venues, same, { city: "Winner " + i })), writers + " saves of one item", changed);

  expectOne(await together(writers, () => create(venues, { title: "Twin", slug: "twin-" + writers })), writers + " creates with one slug",
    ["validation", `Slug must be unique. “twin-${writers}” is already in use.`]);
  assert.equal((await all(venues)).filter(r => r.values.slug === "twin-" + writers).length, 1);

  const gone = await together(writers, i => edit(() => deleteRecord(venues, rows[i].id)));
  expectAll(gone, writers + " deletes");
  console.log(`${writers} parallel writers: ${calls.filter(c => c === "commit").length} commits sent, ${Date.now() - started} ms`);
}

// A venue can't be deleted while a show is being pointed at it: one of the two wins.
let pointed = 0;
for (let round = 0; round < 10; round++) {
  const venue = await create(venues, { title: "Stage", slug: "stage-" + round });
  const show = await create(shows, { title: "Gig", slug: "gig-" + round });
  const link = () => save(shows, show, { venue: venue.id });
  const remove = () => edit(() => deleteRecord(venues, venue.id));
  const [first, second] = await Promise.allSettled(round % 2 ? [link(), remove()] : [remove(), link()]);
  const [linked, removed] = round % 2 ? [first, second] : [second, first];
  assert.notEqual(linked.status, removed.status, "one of delete and reference wins");
  assert.equal((linked.reason ?? removed.reason).code, "validation");
  const stored = (await edit(() => getRecord(shows, show.id))).values.venue;
  const exists = (await all(venues)).some(r => r.id === venue.id);
  assert.equal(Boolean(stored), exists, "no dangling reference");
  pointed += exists;
}
console.log(`Delete against reference: 10 rounds, ${pointed} kept the venue, none left a dangling reference`);

// Status changes and publishing alongside unrelated saves.
const items = succeeded(await together(8, i => create(venues, { title: "P" + i, slug: "p-" + i })));
const queued = await together(4, i => edit(() => setPublishStatus(venues, [items[i].id], "queued_to_publish")));
expectAll(queued, "status changes");
const reviewed = succeeded(queued).map(([r]) => ({ collectionId: venues, id: r.id, modifiedAt: r.modifiedAt }));
const published = await Promise.allSettled([
  edit(() => publishQueued(undefined, reviewed)),
  ...items.slice(4).map(row => save(venues, row, { city: "Busy" }))
]);
expectAll(published, "publish alongside saves");
assert.equal(published[0].value.published, 4);
const twice = await all(venues);
const draft = twice.find(r => r.id === items[7].id);
const [again] = await edit(() => setPublishStatus(venues, [draft.id], "queued_to_publish"));
const release = () => edit(() => publishQueued(undefined, [{ collectionId: venues, id: again.id, modifiedAt: again.modifiedAt }]));
const both = await together(2, release);
assert.equal(succeeded(both).length, 1, "one of two identical publishes");
assert.equal(failures(both)[0].code, "conflict");
console.log("Passed publishing and status changes alongside other writes");

// Uploading several files at once, as Source does.
const pngBytes = png();
for (const count of [2, 5, 12]) {
  const uploads = await together(count, async i => {
    const up = await edit(() => uploadAsset("media-library", "file", { fileName: `f${count}-${i}.png`, contentType: "image/png", size: pngBytes.length, data: pngBytes.toString("base64") }));
    return create("media-library", { assetName: `f${count}-${i}`, file: up.url, license: "owned" });
  });
  expectAll(uploads, count + " uploads");
  expectAll(await together(count, i => edit(() => deleteRecord("media-library", succeeded(uploads)[i].id))), count + " asset deletes");
}
const queuedFiles = Number(await query("select jsonb_array_length(deletions) from source_private.sites where workspace='cedar-house' and slug='journal';"));
assert.equal(queuedFiles, 19, "every deleted file is queued once");
console.log("Passed parallel uploads and asset deletes");

// A lost answer may have saved, so it is never sent again.
calls = [];
lose = true;
await assert.rejects(create(venues, { title: "Lost", slug: "lost" }), { code: "unavailable" });
assert.deepEqual(calls, ["read", "commit"]);
assert.equal((await all(venues)).filter(r => r.values.slug === "lost").length, 1);

// Another API process writing at the same time.
const other = promisify(execFile)(process.execPath, ["--import", "tsx", "integration/shared-writers.mjs", socket, database, "12"]);
const [mine] = await Promise.all([together(12, i => create(venues, { title: "Parent", slug: "parent-" + i })), other]);
expectAll(mine, "first process");
const slugs = (await all(venues)).map(r => r.values.slug);
assert.equal(slugs.filter(s => /^(child|parent)-/.test(s)).length, 24);
console.log("Passed writers in two processes");

// A write that names no version must not replace what someone else did to the
// same item meanwhile. Different items still go through.
const overlap = (mine, theirs) => {
  meanwhile = async () => { await theirs(); };
  return edit(mine).then(value => ({ value }), error => ({ error }));
};
const stored = (collection, id) => edit(() => getRecord(collection, id));
const refusedLike = async (label, mine, theirs, kept) => {
  const { error } = await overlap(mine, theirs);
  assert.deepEqual(error && [error.status, error.code, error.message], [409, ...changed], label);
  await kept?.();
};
let made = 0;
const venue = () => create(venues, { title: "Table", slug: "table-" + made++, city: "Old" });
const unversioned = (row, values) => ({ id: row.id, publishStatus: row.publishStatus, values: { ...row.values, ...values } });
const write = (row, values) => () => saveRecord(venues, row.id, unversioned(row, values));
const theirs = (row, values) => async () => { await save(venues, row, values); };
const kept = (row, key, value) => async () => assert.equal((await stored(venues, row.id)).values[key], value);

for (const [label, mine, b, key, value] of [
  ["versioned, same field", row => () => saveRecord(venues, row.id, { ...row, values: { ...row.values, city: "Mine" } }, row.modifiedAt), { city: "Theirs" }, "city", "Theirs"],
  ["versioned, another field", row => () => saveRecord(venues, row.id, { ...row, values: { ...row.values, title: "Mine" } }, row.modifiedAt), { city: "Theirs" }, "city", "Theirs"],
  ["unversioned, same field", row => write(row, { city: "Mine" }), { city: "Theirs" }, "city", "Theirs"],
  ["unversioned, another field, whole record", row => write(row, { title: "Mine" }), { city: "Theirs" }, "city", "Theirs"],
  ["unversioned, another field, changed fields only", row => () => saveRecord(venues, row.id, { id: row.id, values: { title: "Mine" } }), { city: "Theirs" }, "title", "Table"]
]) {
  const row = await venue();
  await refusedLike(label, mine(row), theirs(row, b), kept(row, key, value));
}
{
  const row = await venue();
  await refusedLike("delete", () => deleteRecord(venues, row.id), theirs(row, { city: "Theirs" }), kept(row, "city", "Theirs"));
  await refusedLike("delete of an item they deleted", () => deleteRecord(venues, row.id), () => edit(() => deleteRecord(venues, row.id)));
  const saved = await venue();
  await refusedLike("save of an item they deleted", write(saved, { city: "Mine" }), () => edit(() => deleteRecord(venues, saved.id)));
}
{
  const row = await venue();
  await refusedLike("queue for publishing", () => setPublishStatus(venues, [row.id], "queued_to_publish"), theirs(row, { city: "Unreviewed" }),
    async () => assert.notEqual((await stored(venues, row.id)).publishStatus, "queued_to_publish"));
}
{
  const [row] = await edit(async () => setPublishStatus(venues, [(await venue()).id], "queued_to_publish"));
  const review = [{ collectionId: venues, id: row.id, modifiedAt: row.modifiedAt }];
  await refusedLike("withdraw while they publish", () => setPublishStatus(venues, [row.id], "not_published"),
    () => edit(() => publishQueued(undefined, review)), async () => assert.equal((await stored(venues, row.id)).publishStatus, "published"));
}
{
  const file = await edit(() => uploadAsset("media-library", "file", { fileName: "alt.png", contentType: "image/png", size: png().length, data: png().toString("base64") }));
  const asset = await create("media-library", { assetName: "alt", file: file.url, license: "owned" });
  const older = { id: asset.id, publishStatus: asset.publishStatus, values: { ...asset.values, assetName: "mine" } };
  await refusedLike("asset saved without any version", () => saveRecord("media-library", asset.id, older),
    () => save("media-library", asset, { assetName: "theirs" }), async () => assert.equal((await stored("media-library", asset.id)).values.assetName, "theirs"));
}
{
  const rule = await create("redirect-rules", { sourcePath: "table-rule", targetUrl: "/a" });
  await refusedLike("redirect rule", () => saveRecord("redirect-rules", rule.id, unversioned(rule, { targetUrl: "/mine" })),
    () => save("redirect-rules", rule, { targetUrl: "/theirs" }), async () => assert.equal((await stored("redirect-rules", rule.id)).values.targetUrl, "/theirs"));
}
{
  // Publishing the whole queue must not pick up what someone queued meanwhile.
  const [mine, other] = [await venue(), await venue()];
  await edit(() => setPublishStatus(venues, [mine.id], "queued_to_publish"));
  await refusedLike("publish while they queue", () => publishQueued(), () => edit(() => setPublishStatus(venues, [other.id], "queued_to_publish")),
    async () => assert.equal((await stored(venues, other.id)).publishStatus, "queued_to_publish"));
  await edit(() => publishQueued());
  // Different items go through.
  const [a, b] = [await venue(), await venue()];
  const { error } = await overlap(write(a, { city: "A" }), theirs(b, { city: "B" }));
  assert.ifError(error);
  await kept(a, "city", "A")(); await kept(b, "city", "B")();
  // A request with a second commit: the asset goes, then its file is queued.
  const file = await edit(() => uploadAsset("media-library", "file", { fileName: "two.png", contentType: "image/png", size: png().length, data: png().toString("base64") }));
  const asset = await create("media-library", { assetName: "two", file: file.url, license: "owned" });
  let commits = 0;
  slow = operation => {
    if (operation === "commit" && ++commits === 1) meanwhile = async () => { await save(venues, a, { city: "Again" }).catch(() => create(venues, { title: "Other", slug: "other-" + made++ })); };
    return 0;
  };
  calls = [];
  await edit(() => deleteRecord("media-library", asset.id));
  slow = () => 0;
  assert.ok(calls.filter(c => c === "commit").length >= 4, "both commits were made again or around another write");
}

// An update import: one row someone else changed is reported, the rest save,
// and a later row still saves after another write to the site.
{
  const rows = [await venue(), await venue(), await venue()];
  let commits = 0;
  slow = operation => {
    if (operation === "commit") {
      commits += 1;
      if (commits === 1) meanwhile = async () => {};
      if (commits === 2) meanwhile = theirs(rows[1], { city: "Theirs" });
      if (commits === 4) meanwhile = async () => { await create(venues, { title: "Elsewhere", slug: "elsewhere-" + made++ }); };
    }
    return 0;
  };
  await assert.rejects(edit(() => importUpdates(venues, "slug", rows.map(row => ({ slug: row.values.slug, city: "Imported" })))),
    error => error.code === "partial_import" && /^2 of 3 items were updated\. Not updated: row 2 /.test(error.message));
  slow = () => 0;
  meanwhile = undefined;
  assert.deepEqual(await Promise.all(rows.map(async row => (await stored(venues, row.id)).values.city)), ["Imported", "Theirs", "Imported"]);
}

// Access removed part way through an import is a refusal, not a doubt.
{
  const rows = [await venue(), await venue(), await venue()];
  const access = member => query("update public.agency_documents set document=" + literal(JSON.stringify(member)) + " where id='agency';");
  const without = structuredClone(doc);
  without.workspaces.find(x => x.key === "cedar-house").members.find(m => m.personId === person.id).access = { projects: [], sites: [] };
  let commits = 0;
  slow = operation => { if (operation === "commit" && ++commits === 2) meanwhile = () => access(without); return 0; };
  await assert.rejects(edit(() => importUpdates(venues, "slug", rows.map(row => ({ slug: row.values.slug, city: "Imported" })))),
    error => error.status === 403 && error.code === "forbidden" && /^1 of 3 items were updated\. Not updated: rows 2, 3\./.test(error.message) && !/may have been saved/.test(error.message));
  slow = () => 0;
  await access(doc);
}
console.log("Passed writes that name no version, and partly applied imports");

// A save inside a larger write that has already committed is run again itself:
// running the whole write again would repeat what it saved.
{
  const slugs = ["outer-" + made++, "inner-" + made++];
  await edit(() => siteWrite(async () => {
    await createRecord(venues, { title: "Outer", slug: slugs[0] });
    meanwhile = async () => { await create(venues, { title: "Elsewhere", slug: "elsewhere-" + made++ }); };
    await createRecord(venues, { title: "Inner", slug: slugs[1] });
  }));
  assert.equal(meanwhile, undefined, "the second commit collided");
  const saved = (await all(venues)).map(row => row.values.slug);
  assert.deepEqual(slugs.map(slug => saved.filter(item => item === slug).length), [1, 1], "nested write");
}

// A delete that names an older version is refused, with nothing else writing.
{
  const old = await venue();
  await save(venues, old, { city: "Newer" });
  await assert.rejects(edit(() => deleteRecord(venues, old.id, undefined, { expectedModifiedAt: old.modifiedAt })), { code: "conflict" });
  assert.equal((await stored(venues, old.id)).values.city, "Newer");
}

// Every other operation that is made again after a write elsewhere.
const elsewhere = () => ({ meanwhile: (meanwhile = async () => { await create(venues, { title: "Elsewhere", slug: "elsewhere-" + made++ }); }) });
{
  elsewhere();
  const imported = await edit(() => importRecords(venues, [{ title: "In", slug: "imported-" + made++ }]));
  assert.equal(imported.length, 1, "new-row import");

  // A restore checks again that the files the version uses are still there.
  const file = await edit(() => uploadAsset("media-library", "file", { fileName: "kept.png", contentType: "image/png", size: png().length, data: png().toString("base64") }));
  await create("media-library", { assetName: "kept", file: file.url, license: "owned" });
  const row = await venue();
  const edited = await save(venues, await save(venues, row, { city: file.url }), { city: "New" });
  const { versions } = await edit(() => listRecordVersions(venues, row.id));
  meanwhile = () => edit(() => sharedStore().queueFileDeletions([file.url], new Date().toISOString()));
  await assert.rejects(edit(() => restoreRecordVersion(venues, row.id, versions[0].id, edited.modifiedAt)), /queued for deletion/, "version restore");

  // A delete that names a version is refused when the item changed meanwhile.
  const doomed = await venue();
  const { error } = await overlap(() => deleteRecord(venues, doomed.id, undefined, { expectedModifiedAt: doomed.modifiedAt }), theirs(doomed, { city: "Theirs" }));
  assert.equal(error?.code, "conflict", "delete with a version");
  await kept(doomed, "city", "Theirs")();

  // The same redirect made twice at once is one rule, not a clash. Only shop
  // pages have linked redirects on a shared site, so give this one a product.
  const withShop = structuredClone(doc);
  Object.assign(withShop.workspaces.find(x => x.key === "cedar-house").sites.find(x => x.slug === "journal"), { shop: true, features: ["commerce"] });
  const directory = document => query("update public.agency_documents set document=" + literal(JSON.stringify(document)) + " where id='agency';");
  await directory(withShop);
  product = { id: "00000000-0000-4000-8000-000000000001", publish_status: "published", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", slug: "tea-new", published_data: { slug: "tea-old" } };
  const link = () => createSlugRedirect("products", product.id, { liveSlug: "tea-old", slug: "tea-new" });
  const raced = await overlap(link, () => edit(link));
  assert.ifError(raced.error);
  assert.equal(raced.value.values.sourcePath, "shop/tea-old", "slug redirect");
  await directory(doc);

  process.env.WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_STAGING_CONTENT_SECRET = "s".repeat(40);
  /** Another write lands just before the staging snapshot is stored. */
  const stagedTwice = async (label, work) => {
    const real = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = async (url, init) => {
      if (JSON.parse(init.body ?? "{}").operation === "stage" && !attempts++) await outside(() => create(venues, { title: "Elsewhere", slug: "elsewhere-" + made++ }));
      return real(url, init);
    };
    const result = await edit(work);
    globalThis.fetch = real;
    assert.equal(attempts, 2, label + " ran again");
    return result;
  };
  const draft = await venue();
  assert.equal((await stagedTwice("preview", () => stagePreview([{ collectionId: venues, id: draft.id, modifiedAt: draft.modifiedAt }]))).preview, true);
  const [next] = await edit(() => setPublishStatus(venues, [draft.id], "queued_to_publish"));
  assert.equal((await stagedTwice("staging", () => stageReviewed([{ collectionId: venues, id: next.id, modifiedAt: next.modifiedAt }], "selected"))).published, 1);
}
{
  // Once an operation has committed, it is never run again.
  let runs = 0;
  await assert.rejects(edit(() => siteWrite(async () => {
    runs += 1;
    await sharedStore().queueFileDeletions(["https://files.invalid/once"], new Date().toISOString());
    throw new SiteCollision();
  })), { code: "conflict" });
  assert.equal(runs, 1);
}
console.log("Passed every other operation made again, and none after a commit");

// A show keeps publishing, and staging, after its live venue is withdrawn. A
// new choice of that venue is refused by name, and staging says the same.
{
  const home = await venue();
  const show = await create(shows, { title: "Kept show", slug: "kept-" + made++, venue: home.id });
  const queue = async row => (await edit(() => setPublishStatus(shows, [row.id], "queued_to_publish")))[0];
  const picked = async () => (await stored(venues, home.id));
  await edit(() => setPublishStatus(venues, [home.id], "queued_to_publish"));
  await queue(show);
  await edit(() => publishQueued());
  await edit(() => setPublishStatus(venues, [home.id], "not_published"));
  assert.equal((await picked()).publishStatus, "not_published");
  const version = row => ({ collectionId: shows, id: row.id, modifiedAt: row.modifiedAt });
  let edited = await queue(await save(shows, await stored(shows, show.id), { title: "Typo fixed" }));
  assert.equal((await edit(() => stagePreview([version(edited)]))).preview, true);
  assert.equal((await edit(() => stageReviewed([version(edited)], "selected"))).published, 1);
  edited = await queue(await stored(shows, show.id));
  await edit(() => publishQueued());
  assert.equal((await stored(shows, show.id)).liveValues.title, "Typo fixed");
  const fresh = await queue(await create(shows, { title: "New show", slug: "new-" + made++, venue: home.id }));
  const refusal = new RegExp(`Venue “${home.values.title}” on “New show” isn't on the site\\. Publish`);
  await assert.rejects(edit(() => stageReviewed([version(fresh)], "selected")), refusal);
  await assert.rejects(edit(() => publishQueued(undefined, [version(fresh)], "selected")), refusal);
  await edit(() => setPublishStatus(shows, [fresh.id], "draft"));
}
console.log("Passed withdrawn references on a shared site");

// Writers that wait their turn don't hold up anyone who can't collide, and two
// imports that arrive meanwhile still can't both add the same thing.
{
  let release, held;
  const gate = new Promise(resolve => { release = resolve; });
  const holding = new Promise(resolve => { held = resolve; });
  const real = globalThis.fetch;
  let commits = 0;
  const row = await venue();
  const withForms = structuredClone(doc);
  withForms.workspaces.find(x => x.key === "cedar-house").sites.find(x => x.slug === "journal").features = ["forms"];
  await query("update public.agency_documents set document=" + literal(JSON.stringify(withForms)) + " where id='agency';");
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body ?? "{}");
    if (body.operation === "commit" && JSON.stringify(body.input).includes("Held")) {
      commits += 1;
      if (commits === 1) await outside(() => create(venues, { title: "Elsewhere", slug: "elsewhere-" + made++ }));
      if (commits === 2) { held(); await gate; }
    }
    return real(url, init);
  };
  const retrying = edit(write(row, { city: "Held" }));
  await holding;
  const soon = work => Promise.race([work, wait(5000).then(() => { throw new Error("waited behind an editor"); })]);
  const visitor = { headers: { "x-workspace": w.key, "x-site": "journal" } };
  await soon(withWorkspace(visitor, true, () => createSystemRecord("form-submissions", { form: "contact", submittedBy: "Visitor", email: "v@example.test", submissionId: "sub-" + made, message: "Hello" })));
  const slug = "both-" + made++;
  const imports = together(2, () => edit(() => importRecords(venues, [{ title: "Both", slug }], { onExisting: "skip" })));
  // The one that loses waits its turn, so the held write is let go after a moment.
  setTimeout(release, 1000);
  const results = await imports;
  await retrying;
  globalThis.fetch = real;
  await query("update public.agency_documents set document=" + literal(JSON.stringify(doc)) + " where id='agency';");
  expectAll(results, "two imports while another write waits");
  assert.equal((await all(venues)).filter(r => r.values.slug === slug).length, 1);
}
console.log("Passed submissions and imports beside a waiting write");

// The answer comes within Source's 20 seconds however slow the database is.
const answersIn = async (label, work, code) => {
  const started = Date.now();
  const error = await work().then(() => null, reason => reason);
  const took = Date.now() - started;
  assert.ok(took < 18_500, `${label} took ${took} ms`);
  if (code) assert.equal(error?.code, code, label);
  console.log(`${label}: ${error?.code ?? "saved"} after ${Math.round(took / 100) / 10} s`);
};
const collide = () => query("update source_private.sites set generation=generation+1 where workspace='cedar-house' and slug='journal';");
{
  const real = globalThis.fetch;
  let commits = 0;
  globalThis.fetch = async (url, init) => {
    if (JSON.parse(init.body ?? "{}").operation === "commit" && !commits++) await collide();
    return real(url, init);
  };
  slow = operation => operation === "read" ? 2500 : operation === "commit" ? 7000 : 0;
  await answersIn("A slow database and one collision", () => create(venues, { title: "Slow", slug: "slow-" + made++ }), "busy");
  // Quick collisions, then a database that stalls.
  const began = Date.now();
  globalThis.fetch = async (url, init) => {
    if (JSON.parse(init.body ?? "{}").operation === "commit" && Date.now() - began < 9000) await collide();
    return real(url, init);
  };
  slow = operation => operation === "revision" ? 0 : Date.now() - began > 8900 ? 7900 : operation === "commit" ? 700 : 0;
  await answersIn("Collisions, then a stalled database", () => create(venues, { title: "Stall", slug: "stall-" + made++ }));
  globalThis.fetch = real;
  slow = () => 0;
}

// A website that never stops changing gets an honest answer.
const busy = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (new URL(url).pathname.endsWith("source_cms") && JSON.parse(init.body).operation === "commit") {
    await query("update source_private.sites set generation=generation+1 where workspace='cedar-house' and slug='journal';");
  }
  return busy(url, init);
};
calls = [];
await assert.rejects(create(venues, { title: "Never", slug: "never" }), { status: 503, code: "busy", message: "The site is busy. Try again." });
console.log(`Gave up as busy after ${calls.filter(c => c === "commit").length} attempts`);

globalThis.fetch = busy;

// Reproduce the first failing staging and storage cases from the production
// review through the shared store. Leave an unreviewed edit on a live story.
const stories = "custom-stories";
const body = "x".repeat(8000);
let inserted = 0;
for (const count of [450, 520]) {
  const batch = await edit(() => sharedStore().insertRecords(siteCollectionRegistry().find(c => c.id === stories),
    Array.from({ length: count - inserted }, (_, i) => ({
      publishStatus: "published", values: { title: "Story " + i, slug: "story-" + (inserted + i), body }
    }))));
  inserted = count;
  await save(stories, batch[0], { body: "d".repeat(8000) });
  const row = await venue();
  const [draft] = await edit(() => setPublishStatus(venues, [row.id], "queued_to_publish"));
  const staged = await edit(() => stageReviewed([{ collectionId: venues, id: draft.id, modifiedAt: draft.modifiedAt }], "selected"));
  const read = fn => withWorkspace({ headers: { "x-workspace": w.key, "x-site": "journal" } }, true, fn);
  const snapshot = await read(readStaging);
  assert.equal(snapshot.revision, staged.revision);
  assert.equal(snapshot.collections[stories].length, count);
  assert.ok(snapshot.collections[stories].every(row => row.values.body === body && !row.liveValues));
  const last = await read(() => listPublishedRecords(stories, { offset: 400, limit: 200 }));
  assert.equal(last.total, count);
  assert.deepEqual(last.records, snapshot.collections[stories].slice(400));
  console.log(`Passed shared staging and live pagination of ${count} articles with 8000-byte bodies`);
}
