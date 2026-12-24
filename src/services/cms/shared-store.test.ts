import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { sampleAgency } from "../../domains/agency/sample.js";
import type { CmsRecord } from "../../domains/cms-schema/index.js";
import { setAgencyStoreForTests } from "../agency/service.js";
import { MemoryAgencyStore } from "../agency/store.js";
import { requestScope, withWorkspace } from "../workspaces.js";
import { listRecordVersions, restoreRecordVersion } from "./history.js";
import { MemoryBlobStore } from "./memory-store.js";
import { setBlobStoreForTests } from "./resolve-store.js";
import { restoreSite } from "./site-restore.js";
import { sharedStore } from "./shared-store.js";
import { siteCollectionRegistry } from "./site-registry.js";

const custom = "custom-posts";
const page = { offset: 0, limit: 30 };
const review = ({ id, modifiedAt }: CmsRecord) => ({ id, modifiedAt });

type Version = {
  revision: string; publishedAt: string; event: string; restoredFrom?: string; collections: unknown[];
  records: { collection: string; id: string; values: CmsRecord["values"] }[];
};

// Emulate only source_cms read/commit and one whole version. Keep the raw RPC
// payload between requests so a new request has to reload the private metadata.
function fixture(t: TestContext) {
  const original = process.env;
  process.env = {
    NODE_ENV: "test", SOURCE_SHARED_CMS: "1", AGENCY_SUPABASE_URL: "https://shared.invalid",
    AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture", R2_PUBLIC_ORIGIN: "https://assets.example.org",
    R2_SITE_DOMAIN: "example.org"
  };
  t.after(() => {
    setAgencyStoreForTests(undefined);
    setBlobStoreForTests(undefined);
    process.env = original;
  });
  const doc = sampleAgency();
  const workspace = doc.workspaces.find(({ key }) => key === "cedar-house")!;
  const site = workspace.sites.find(({ slug }) => slug === "journal")!;
  site.features = [];
  site.collections = [{ id: custom, label: "Posts", fields: [{ key: "copy", label: "Copy", type: "textarea" }] }];
  setAgencyStoreForTests(new MemoryAgencyStore(doc));
  const blobs = new MemoryBlobStore();
  setBlobStoreForTests(blobs);
  const define = (fields: object[]) => {
    site.collections = [{ id: custom, label: "Posts", fields }];
    setAgencyStoreForTests(new MemoryAgencyStore(doc));
  };
  const records: Record<string, CmsRecord[]> = {};
  const versions: Version[] = [];
  let deletions: unknown[] = [];
  let generation = 0;
  let revision = "initial";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { operation, ws, website, actor_id, input } = JSON.parse(String(init.body));
    assert.equal(String(url), "https://shared.invalid/rest/v1/rpc/" + (operation === "history" ? "source_history" : "source_cms"));
    assert.equal(ws, workspace.key);
    assert.equal(website, site.slug);
    assert.equal(actor_id, "editor");
    if (operation === "read") return Response.json({ records, generation, revision, deletions });
    if (operation === "history") {
      assert.equal(input.whole, true);
      const { publishedAt, collections, records } = versions.find(version => version.revision === input.revision)!;
      return Response.json({ publishedAt, collections, records, latest: versions.at(-1)!.revision });
    }
    assert.equal(operation, "commit");
    if (input.generation !== generation) return Response.json({ code: "PT409", message: "Site changed during review" }, { status: 409 });
    for (const { collection, record } of input.put) {
      const rows = records[collection] ??= [];
      records[collection] = [record, ...rows.filter(row => row.id !== record.id)];
    }
    for (const { collection, id } of input.remove) {
      records[collection] = records[collection].filter(row => row.id !== id);
    }
    deletions = input.deletions;
    generation++;
    if (!input.publish) return Response.json({ generation, revision });
    revision = "published-" + generation;
    const publishedAt = new Date().toISOString();
    versions.push(structuredClone({
      revision, publishedAt, event: input.event ?? "production", restoredFrom: input.restoredFrom, collections: input.collections,
      records: Object.entries(records).flatMap(([collection, rows]) => rows.flatMap(({ id, values, liveValues }) => {
        const live = collection === "redirect-rules" ? values : liveValues;
        return live ? [{ collection, id, values: live }] : [];
      }))
    }));
    return Response.json({ generation, revision, publishedAt });
  });
  const run = <T>(work: (store: ReturnType<typeof sharedStore>) => Promise<T>, editor = true) =>
    Promise.resolve(withWorkspace({ headers: { "x-workspace": workspace.key, "x-site": site.slug } }, true, () => {
      if (editor) requestScope().editor = { id: "editor" };
      return work(sharedStore());
    }));
  return { run, records, versions, define, blobs };
}

const collection = (id = custom) => siteCollectionRegistry().find(item => item.id === id)!;

test("shared item history survives a new request, stays private, and restores only to the working copy", async t => {
  const { run, records } = fixture(t);
  const id = await run(async store => {
    const c = collection();
    const [item] = await store.insertRecords(c, [{ publishStatus: "draft", values: { slug: "one", title: "Unreleased" } }]);
    const saved = await store.updateRecord(c, { ...item, values: { ...item.values, title: "Reviewed" } }, item.modifiedAt);
    assert.ok(saved && saved !== "conflict");
    assert.doesNotMatch(JSON.stringify(saved), /Unreleased|editHistory/);
    const queues = { [c.tableName]: [review(saved)] };
    await assert.rejects(store.publishSelected([c], queues, "stale"), { code: "conflict" });
    await store.publishSelected([c], queues, "initial");
    return item.id;
  });
  assert.match(JSON.stringify(records), /Unreleased/);
  await run(async store => {
    const c = collection();
    const current = (await store.getRecord(c, id))!;
    assert.equal(current.publishStatus, "published");
    assert.doesNotMatch(JSON.stringify([current, await store.listRecords(c, {}), await store.listLiveRecords(c, {})]), /Unreleased|editHistory/);
    const { versions } = await listRecordVersions(custom, id);
    assert.deepEqual(versions.map(v => v.values.title), ["Unreleased"]);
    assert.deepEqual(await store.listVersions(c, "other", { versionId: versions[0].id }), []);
    const restored = await restoreRecordVersion(custom, id, versions[0].id, current.modifiedAt);
    assert.equal(restored.publishStatus, "draft");
    assert.equal(restored.values.title, "Unreleased");
    assert.equal(restored.liveValues?.title, "Reviewed");
    await assert.rejects(store.deleteRecord(c, id, current.modifiedAt), { code: "conflict" });
    assert.equal(await store.deleteRecord(c, id, restored.modifiedAt), true);
    assert.deepEqual(await store.listVersions(c, id, page), []);
  });
  await run(async store => {
    await assert.rejects(store.listVersions(collection(), id, page), { status: 403 });
  }, false);
});

test("shared history hides disabled analytics and never persists previous redirect details", async t => {
  const { run, records } = fixture(t);
  await run(async store => {
    const settings = collection("site-settings");
    const [original] = await store.insertRecords(settings, [
      { publishStatus: "draft", values: { siteName: "Example", analyticsId: "previous-analytics" } }
    ]);
    await store.updateRecord(settings, { ...original, values: { siteName: "Changed", analyticsId: "current-analytics" } });
    const history = await listRecordVersions(settings.id, original.id);
    assert.equal(history.versions[0].values.siteName, "Example");
    assert.doesNotMatch(JSON.stringify(history), /analyticsId|previous-analytics/);

    const rules = collection("redirect-rules");
    const [rule] = await store.insertRecords(rules, [
      { publishStatus: "published", values: { sourcePath: "/a", targetUrl: "/b", statusCode: "301", notes: "Private" } }
    ]);
    await store.updateRecord(rules, { ...rule, values: { ...rule.values, notes: "New" } });
    assert.doesNotMatch(JSON.stringify(records[rules.id]), /Private|editHistory/);
    await assert.rejects(store.listVersions(rules, rule.id, page), { code: "not_found" });
  });
});

test("shared edits retain the newest 20 versions per record and fit within a site-wide history budget", async t => {
  const { run } = fixture(t);
  await run(async store => {
    const c = collection();
    const [small, a, b] = await store.insertRecords(c, ["small", "a", "b"].map(slug => ({
      publishStatus: "draft", values: { slug, title: "0", copy: slug === "small" ? "" : slug.repeat(1200000) }
    })));
    for (let i = 1; i <= 22; i++) {
      await store.updateRecord(c, { ...small, values: { ...small.values, title: String(i) } });
    }
    const versions = await store.listVersions(c, small.id, page);
    assert.equal(versions.length, 20);
    assert.equal(versions[0].values.title, "21");
    assert.equal(versions.at(-1)?.values.title, "2");
    await store.updateRecord(c, { ...a, values: { ...a.values, copy: "new" } });
    await store.updateRecord(c, { ...b, values: { ...b.values, copy: "new" } });
    const retained = (await store.listVersions(c, a.id, page)).concat(await store.listVersions(c, b.id, page));
    assert.equal(retained.length, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(retained)) < 2 * 1024 * 1024);
  });
});

test("shared selection leaves other queued items intact and exposes only approved image references", async t => {
  const { run, records } = fixture(t);
  await run(async store => {
    const media = collection("media-library");
    const image = "https://cedar-house--journal-assets.example.org/media/banner_42b16320-8808-480b-8231-83302a784bae.webp";
    const replacement = image.replace("banner_", "replacement_");
    const [queued] = await store.insertRecords(collection(), [
      { publishStatus: "queued_to_publish", values: { title: "Later", slug: "later" } }
    ]);
    const [asset] = await store.insertRecords(media, [
      { publishStatus: "published", values: { file: image, fileType: "image/webp", assetName: "Private" } }
    ]);
    const updated = await store.updateRecord(media, {
      ...asset, values: { ...asset.values, file: replacement, previousFiles: JSON.stringify([image]) }
    });
    assert.ok(updated && updated !== "conflict");
    const selected = { [media.tableName]: [review(updated)] };
    await assert.rejects(store.publishReviewed({ ...selected, [collection().tableName]: [] }), { code: "conflict" });
    assert.deepEqual((await store.replacements()).files, {});
    const result = await store.publishSelected([media], selected, "initial");
    assert.equal(result.published, 1);
    assert.equal((await store.getRecord(collection(), queued.id))?.publishStatus, "queued_to_publish");
    assert.deepEqual(Object.values((await store.replacements()).files), [new URL(replacement).pathname]);
    assert.doesNotMatch(JSON.stringify(records[media.id][0].liveValues), /Private|assetName|editHistory/);
    await store.publishReviewed({ [collection().tableName]: [review(queued)] }, result.revision);
    assert.equal((await store.getRecord(collection(), queued.id))?.publishStatus, "published");
  });
});

test("a record inserted as published is live at once under a new revision", async t => {
  const { run, records, versions } = fixture(t);
  await run(async store => {
    const c = collection();
    await store.insertRecords(c, [{ publishStatus: "not_published", values: { slug: "draft", title: "Draft" } }]);
    assert.equal((await store.replacements()).revision, "initial");
    await store.insertRecords(c, [{ id: "fixed", publishStatus: "published", values: { slug: "live", title: "Live" } }]);
    assert.match((await store.replacements()).revision, /^published-/);
    assert.deepEqual((await store.listLiveRecords(c, {})).records.map(row => row.values.title), ["Live"]);
  });
  assert.deepEqual(records[custom].find(row => row.id === "fixed")?.liveValues, { slug: "live", title: "Live" });
  assert.deepEqual(versions.map(({ event }) => event), ["automatic"], "nobody chose to publish it");
});

test("documents and videos replace on the next publish like images, and only with the same kind", async t => {
  const { run, records } = fixture(t);
  const base = "https://cedar-house--journal-assets.example.org/";
  const files = [
    { type: "application/pdf", old: "pdf/menu_42b16320-8808-480b-8231-83302a784bae.pdf", next: "pdf/menu-2_52b16320-8808-480b-8231-83302a784bae.pdf" },
    { type: "text/csv", old: "media/prices_62b16320-8808-480b-8231-83302a784bae.csv", next: "media/prices-2_72b16320-8808-480b-8231-83302a784bae.csv" },
    { type: "video/mp4", old: "videos/tour_82b16320-8808-480b-8231-83302a784bae.mp4", next: "videos/tour-2_92b16320-8808-480b-8231-83302a784bae.mp4" }
  ];
  await run(async store => {
    const media = collection("media-library");
    for (const { type, old, next } of files) {
      const [asset] = await store.insertRecords(media, [
        { publishStatus: "published", values: { file: base + old, fileType: type, assetName: "Private" } }
      ]);
      const swap = (fileType: string, file = base + next) => store.updateRecord(media, {
        ...asset, values: { ...asset.values, file, fileType, previousFiles: JSON.stringify([base + old]) }
      });
      await assert.rejects(swap("image/webp"), { code: "validation", message: /with another (document|video)/ });
      await assert.rejects(swap(type === "video/mp4" ? "application/pdf" : "video/mp4"), { code: "validation" });
      await assert.rejects(swap(type, "https://elsewhere.example/" + next), { code: "validation" });
      const updated = await swap(type);
      assert.ok(updated && updated !== "conflict");
      assert.equal(updated.publishStatus, "queued_to_publish");
      assert.equal((await store.replacements()).files["/" + old], undefined);
      assert.equal((await store.replacements(new Set([updated.id]))).files["/" + old], "/" + next);
      await store.publishSelected([media], { [media.tableName]: [review(updated)] });
      assert.equal((await store.replacements()).files["/" + old], "/" + next);
    }
  });
  assert.doesNotMatch(JSON.stringify(records["media-library"].map(row => row.liveValues)), /Private|fileType/);
});

const copy = { key: "copy", label: "Copy", type: "textarea" };
type Store = ReturnType<typeof sharedStore>;

/** Saves an item and publishes it. */
async function publishItem(store: Store, values: CmsRecord["values"], id?: string) {
  const c = collection();
  const existing = id ? await store.getRecord(c, id) : null;
  const [row] = existing
    ? [await store.updateRecord(c, { ...existing, values, publishStatus: "queued_to_publish" })]
    : await store.insertRecords(c, [{ ...(id && { id }), publishStatus: "queued_to_publish", values }]);
  assert.ok(row && row !== "conflict");
  await store.publishSelected([c], { [c.tableName]: [review(row)] });
  return row.id;
}

test("restoring a version brings back the whole website and keeps everything it replaces", async t => {
  const { run, records, versions, define } = fixture(t);
  define([copy, { key: "note", label: "Note", type: "text" }]);
  const rules = "redirect-rules";
  await run(async store => {
    await publishItem(store, { slug: "one", title: "One", copy: "First\nline", note: "Old note" }, "one");
    await publishItem(store, { slug: "gone", title: "Gone", copy: "Kept" }, "gone");
    await store.insertRecords(collection(rules), ["kept", "removed"].map(id =>
      ({ id, publishStatus: "published", values: { sourcePath: "/" + id, targetUrl: "/old", statusCode: "301", hits: 1 } })));
    await publishItem(store, { slug: "same", title: "Same" }, "same");
  });
  const version = versions.at(-1)!;
  // Since then: one field left, one came, and the copy got help text.
  define([{ ...copy, helpText: "Two sentences." }, { key: "place", label: "Place", type: "text" }]);
  await run(async store => {
    const c = collection();
    await publishItem(store, { slug: "one", title: "Two", copy: "Second", place: "Leeds" }, "one");
    const one = (await store.getRecord(c, "one"))!;
    await store.updateRecord(c, { ...one, publishStatus: "draft", values: { ...one.values, title: "My draft", place: "York" } });
    await store.deleteRecord(c, "gone", (await store.getRecord(c, "gone"))!.modifiedAt);
    await publishItem(store, { slug: "later", title: "Later" }, "later");
    await store.insertRecords(c, [
      { id: "idea", publishStatus: "draft", values: { slug: "idea", title: "Idea" } },
      { id: "ready", publishStatus: "queued_to_publish", values: { slug: "ready", title: "Ready" } }
    ]);
    const redirects = collection(rules);
    const kept = (await store.getRecord(redirects, "kept"))!;
    await store.updateRecord(redirects, { ...kept, values: { ...kept.values, targetUrl: "/new", hits: 9 } });
    await store.deleteRecord(redirects, "removed", (await store.getRecord(redirects, "removed"))!.modifiedAt);
    await store.insertRecords(redirects, [{ id: "added", publishStatus: "published", values: { sourcePath: "/added", targetUrl: "/x", statusCode: "301" } }]);
  });

  const before = structuredClone(records);
  const answer = await run(() => restoreSite(version.revision, versions.at(-1)!.revision));
  const made = versions.at(-1)!;
  assert.deepEqual(answer, { revision: made.revision, publishedAt: made.publishedAt });
  assert.deepEqual([made.event, made.restoredFrom], ["restored", version.revision]);
  const row = (id: string, name = custom) => records[name].find(item => item.id === id)!;

  // Changed: live and saved text both go back. The field added since keeps what is live, not somebody's draft of it.
  const one = row("one");
  assert.deepEqual(one.values, { slug: "one", title: "One", copy: "First\nline", place: "Leeds" });
  assert.deepEqual([one.liveValues, one.publishStatus], [one.values, "published"]);
  await run(async () => {
    const { versions: [replaced] } = await listRecordVersions(custom, "one");
    assert.deepEqual([replaced.values.title, replaced.values.place], ["My draft", "York"]);
  });
  // Deleted: back under its own ID. Fields it never had start at their default.
  assert.deepEqual([row("gone").values, row("gone").publishStatus], [{ title: "Gone", slug: "gone", copy: "Kept", place: "" }, "published"]);
  // Added: off the website, with its text kept.
  assert.deepEqual([row("later").publishStatus, row("later").liveValues, row("later").values.title], ["not_published", null, "Later"]);
  // Never live, or the same in both: untouched.
  for (const id of ["idea", "ready", "same"]) assert.deepEqual(row(id), before[custom].find(item => item.id === id));
  assert.deepEqual(records[rules].map(({ id, values }) => [id, values.targetUrl, values.hits]).sort(), [["kept", "/old", 9], ["removed", "/old", 0]]);
  assert.doesNotMatch(JSON.stringify(records[rules]), /editHistory/);
  assert.deepEqual(new Set(made.records.map(({ id }) => id)), new Set(["one", "gone", "same", "kept", "removed"]));

  // The newest version again changes nothing but the version list.
  const settled = structuredClone(records);
  await run(() => restoreSite(made.revision, made.revision));
  assert.deepEqual(records, settled);
});

test("a collection or field that became something else is skipped by a restore", async t => {
  const { run, records, versions, define } = fixture(t);
  define([{ key: "copy", label: "Copy", type: "number" }]);
  await run(store => publishItem(store, { slug: "one", title: "One", copy: 4 }, "one"));
  versions[0].collections.push({ id: "custom-left", label: "Left", fields: [] });
  versions[0].records.push({ collection: "custom-left", id: "x", values: { slug: "x", title: "X" } });
  define([copy]);
  await run(store => publishItem(store, { slug: "one", title: "Two", copy: "Words" }, "one"));
  await run(() => restoreSite(versions[0].revision, versions[1].revision));
  assert.deepEqual(records[custom][0].liveValues, { slug: "one", title: "One", copy: "Words" });
  assert.equal(records["custom-left"], undefined);
});

test("a restore changes nothing when a file is gone, an address is taken or somebody published first", async t => {
  const { run, records, versions, blobs } = fixture(t);
  const upload = (name: string) => blobs.upload({ bucket: "cms-assets", path: "media/" + name, contentType: "image/webp", data: Buffer.from([1]) });
  const [first, second, shared] = (await Promise.all(["cms-first.webp", "cms-second.webp", "cms-shared.webp"].map(upload))).map(({ url }) => url);
  await run(store => publishItem(store, { slug: "one", title: "One", copy: `${first} ${second} ${shared}` }, "one"));
  await run(store => publishItem(store, { slug: "one", title: "Two", copy: shared }, "one"));
  const [old, current] = versions;
  const restore = (expected: string | null = current.revision) => run(() => restoreSite(old.revision, expected));
  const before = JSON.stringify(records);

  await blobs.delete(blobs.locate(first)!);
  // Still in use on the website, so nobody asks the file store about it.
  await blobs.delete(blobs.locate(shared)!);
  await assert.rejects(restore(), { status: 409, code: "files_missing", message: "A file in this version was deleted, so it can’t be restored." });
  await run(store => store.queueFileDeletions([second], new Date().toISOString()));
  await assert.rejects(restore(), { code: "files_missing", message: "2 files in this version were deleted, so it can’t be restored." });
  for (const seen of [old.revision, null]) await assert.rejects(restore(seen), { status: 409, code: "conflict" });
  assert.equal(JSON.stringify(records), before);
  assert.equal(versions.length, 2);

  await Promise.all(["cms-first.webp", "cms-second.webp"].map(upload));
  await run(async store => store.dropFileDeletions(await store.listFileDeletions()));
  // Another item took the address since.
  await run(async store => {
    const c = collection();
    const one = (await store.getRecord(c, "one"))!;
    await store.updateRecord(c, { ...one, values: { ...one.values, slug: "moved" } });
    await store.insertRecords(c, [{ id: "new", publishStatus: "draft", values: { slug: "one", title: "New" } }]);
  });
  await assert.rejects(restore(), { status: 409, code: "restore_blocked", message: /^This version can’t be restored yet\. / });
  await run(async store => { await store.deleteRecord(collection(), "new", (await store.getRecord(collection(), "new"))!.modifiedAt); });

  // Somebody saves between the read and the commit.
  await assert.rejects(run(async store => {
    await store.readVersion(old.revision);
    records[custom][0].modifiedAt = "2026-12-22T00:00:00.000Z";
    await run(other => other.insertRecords(collection(), [{ publishStatus: "draft", values: { slug: "race", title: "Race" } }]));
    return restoreSite(old.revision, current.revision);
  }), { code: "conflict" });
  assert.equal(versions.length, 2);
  await restore();
  assert.equal(records[custom].find(({ id }) => id === "one")!.liveValues!.title, "One");
});

test("a restore waits for the database that can answer with a whole version", async t => {
  const { run, versions } = fixture(t);
  await run(store => publishItem(store, { slug: "one", title: "One" }, "one"));
  const answer = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const response = await answer(url, init);
    if (!url.endsWith("/source_history")) return response;
    const { publishedAt, collections, records } = await response.json();
    return Response.json({ publishedAt, collections, records });
  });
  await assert.rejects(run(() => restoreSite(versions[0].revision, versions[0].revision)), { code: "unavailable" });
  assert.equal(versions.length, 1);
});

test("an older database that still enforces quotas points to the shared database update", async t => {
  const { run } = fixture(t);
  const answer = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) =>
    JSON.parse(String(init.body)).operation === "commit" ? Response.json({ code: "PT413", message: "full" }, { status: 413 }) : answer(url, init));
  await assert.rejects(run(store => publishItem(store, { slug: "one", title: "One" })), { status: 413, code: "site_full", message: /apply the shared database updates/ });
});
