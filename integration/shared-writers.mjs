import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { sampleAgency, SAMPLE_PEOPLE } from "../src/domains/agency/sample.ts";
import { signSessionToken } from "../src/domains/auth/server/index.ts";
import { requireCmsAuth } from "../src/services/auth/sessions.ts";
import { MemoryBlobStore } from "../src/services/cms/memory-store.ts";
import { setBlobStoreForTests } from "../src/services/cms/resolve-store.ts";
import {
  createRecord, deleteRecord, getRecord, listRecords, publishQueued, saveRecord, setPublishStatus, uploadAsset
} from "../src/services/cms/service.ts";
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
  calls.push(operation);
  const args = [ws, website, actor_id, session_nonce, operation, JSON.stringify(input)].map(literal);
  try {
    const answer = await query("set role service_role; select public." + method + "(" + args.join(",") + ");");
    // The database saved it, but the answer never arrives.
    if (operation === "commit" && lose) { lose = false; throw new TypeError("connection reset"); }
    return new Response(answer, { headers: { "Content-Type": "application/json" } });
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
w.sites.find(x => x.slug === "journal").collections = [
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
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
for (const count of [2, 5, 12]) {
  const uploads = await together(count, async i => {
    const up = await edit(() => uploadAsset("media-library", "file", { fileName: `f${count}-${i}.png`, contentType: "image/png", size: png.length, data: png.toString("base64") }));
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
