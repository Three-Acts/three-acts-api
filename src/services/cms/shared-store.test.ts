import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { sampleAgency } from "../../domains/agency/sample.js";
import type { CmsRecord } from "../../domains/cms-schema/index.js";
import { setAgencyStoreForTests } from "../agency/service.js";
import { MemoryAgencyStore } from "../agency/store.js";
import { requestScope, withWorkspace } from "../workspaces.js";
import { listRecordVersions, restoreRecordVersion } from "./history.js";
import { sharedStore } from "./shared-store.js";
import { siteCollectionRegistry } from "./site-registry.js";

const custom = "custom-posts";
const page = { offset: 0, limit: 30 };
const review = ({ id, modifiedAt }: CmsRecord) => ({ id, modifiedAt });

// Emulate only source_cms read/commit. Keep the raw RPC payload between
// requests so a new request has to reload the private metadata.
function fixture(t: TestContext) {
  const original = process.env;
  process.env = {
    NODE_ENV: "test", SOURCE_SHARED_CMS: "1", AGENCY_SUPABASE_URL: "https://shared.invalid",
    AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture", R2_PUBLIC_ORIGIN: "https://assets.example.org",
    R2_SITE_DOMAIN: "example.org"
  };
  t.after(() => {
    setAgencyStoreForTests(undefined);
    process.env = original;
  });
  const doc = sampleAgency();
  const workspace = doc.workspaces.find(({ key }) => key === "cedar-house")!;
  const site = workspace.sites.find(({ slug }) => slug === "journal")!;
  site.features = [];
  site.collections = [{ id: custom, label: "Posts", fields: [{ key: "copy", label: "Copy", type: "textarea" }] }];
  setAgencyStoreForTests(new MemoryAgencyStore(doc));
  const records: Record<string, CmsRecord[]> = {};
  let generation = 0;
  let revision = "initial";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(String(url), "https://shared.invalid/rest/v1/rpc/source_cms");
    const { operation, ws, website, actor_id, input } = JSON.parse(String(init.body));
    assert.equal(ws, workspace.key);
    assert.equal(website, site.slug);
    assert.equal(actor_id, "editor");
    if (operation === "read") return Response.json({ records, generation, revision, deletions: [] });
    assert.equal(operation, "commit");
    assert.equal(input.generation, generation);
    for (const { collection, record } of input.put) {
      const rows = records[collection] ??= [];
      records[collection] = [record, ...rows.filter(row => row.id !== record.id)];
    }
    for (const { collection, id } of input.remove) {
      records[collection] = records[collection].filter(row => row.id !== id);
    }
    generation++;
    if (input.publish) revision = "published-" + generation;
    return Response.json({ generation, revision });
  });
  const run = <T>(work: (store: ReturnType<typeof sharedStore>) => Promise<T>, editor = true) =>
    Promise.resolve(withWorkspace({ headers: { "x-workspace": workspace.key, "x-site": site.slug } }, true, () => {
      if (editor) requestScope().editor = { id: "editor" };
      return work(sharedStore());
    }));
  return { run, records };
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
  const { run, records } = fixture(t);
  await run(async store => {
    const c = collection();
    await store.insertRecords(c, [{ publishStatus: "not_published", values: { slug: "draft", title: "Draft" } }]);
    assert.equal((await store.replacements()).revision, "initial");
    await store.insertRecords(c, [{ id: "fixed", publishStatus: "published", values: { slug: "live", title: "Live" } }]);
    assert.match((await store.replacements()).revision, /^published-/);
    assert.deepEqual((await store.listLiveRecords(c, {})).records.map(row => row.values.title), ["Live"]);
  });
  assert.deepEqual(records[custom].find(row => row.id === "fixed")?.liveValues, { slug: "live", title: "Live" });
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
