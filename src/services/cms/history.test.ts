import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import { collectionRegistry, type CmsRecord } from "../../domains/cms-schema/index.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { FileDataStore } from "./file-store.js";
import { listRecordVersions, restoreRecordVersion } from "./history.js";
import { MemoryBlobStore, MemoryDataStore } from "./memory-store.js";
import { setBlobStoreForTests, setDataStoreForTests } from "./resolve-store.js";
import { deleteRecord, getRecord, importUpdates, listRecords, saveRecord, setPublishStatus, updateSystemRecord } from "./service.js";
import { SupabaseDataStore } from "./supabase-store.js";

beforeEach(() => {
  setDataStoreForTests(new MemoryDataStore(cloneSeedCollections));
  setBlobStoreForTests(new MemoryBlobStore());
});
afterEach(() => {
  setDataStoreForTests(undefined);
  setBlobStoreForTests(undefined);
});

function edit(collection: string, record: CmsRecord, changes: CmsRecord["values"]) {
  return saveRecord(collection, record.id, {
    ...record, values: { ...record.values, ...changes }, publishStatus: "draft"
  }, record.modifiedAt);
}

test("page history includes imports and persists with the record, without publishing a restore", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cms-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  setDataStoreForTests(new FileDataStore({ dir, loadSeed: cloneSeedCollections }));
  const collection = "page-settings";
  const home = await getRecord(collection, "page-settings-home");
  const edited = await edit(collection, home, { pageName: "New Home", metaTitle: "A", ogTitle: "Draft social title" });
  const imported = await importUpdates(collection, "pagePath", [{ pagePath: "/", metaTitle: "B", ogTitle: "Imported" }]);
  const queued = (await setPublishStatus(collection, [home.id], "queued_to_publish"))[0];
  setDataStoreForTests(new FileDataStore({ dir }));
  const { versions } = await listRecordVersions(collection, home.id);
  assert.deepEqual(versions.map(v => v.values.metaTitle), ["A", home.values.metaTitle]);
  assert.equal(versions[0].createdAt, edited.modifiedAt);
  assert.ok(!("pagePath" in versions[0].values));
  await assert.rejects(restoreRecordVersion(collection, home.id, versions[0].id, imported.records[0].modifiedAt), { code: "conflict" });
  const restored = await restoreRecordVersion(collection, home.id, versions[0].id, queued.modifiedAt);
  assert.equal(restored.publishStatus, "draft");
  assert.equal(restored.values.metaTitle, "A");
  assert.equal(restored.values.ogTitle, "Draft social title");
  assert.equal(restored.values.pagePath, "/");
  assert.deepEqual(restored.liveValues, home.liveValues);
  const after = await listRecordVersions(collection, home.id);
  assert.equal(after.versions[0].values.metaTitle, "B");
  assert.equal(after.versions[0].values.ogTitle, "Imported");
  await deleteRecord(collection, home.id);
  const reloaded = new FileDataStore({ dir });
  assert.deepEqual(await reloaded.listVersions(collectionRegistry.find(c => c.id === collection)!, home.id, { offset: 0, limit: 1 }), []);
});

test("version restores are scoped and validated, and a failed restore adds no history", async () => {
  const [a, b] = (await listRecords("articles", {})).records;
  const changed = await edit("articles", a, { slug: "temporary-history-fixture" });
  const { versions } = await listRecordVersions("articles", a.id);
  assert.equal(versions.length, 1);
  assert.ok(!("readingTime" in versions[0].values));
  await assert.rejects(restoreRecordVersion("articles", b.id, versions[0].id, b.modifiedAt), { code: "not_found" });
  await edit("articles", b, { slug: a.values.slug });
  await assert.rejects(restoreRecordVersion("articles", a.id, versions[0].id, changed.modifiedAt), { code: "validation" });
  assert.deepEqual((await listRecordVersions("articles", a.id)).versions, versions);
  assert.equal((await getRecord("articles", a.id)).values.slug, "temporary-history-fixture");
});

test("a restore cannot resurrect a managed file that has been removed", async () => {
  const article = await getRecord("articles", "article-afternoon-launch");
  const missing = await edit("articles", article, { coverImage: "/dev-storage/cms-assets/removed.jpg" });
  const current = await edit("articles", missing, { coverImage: article.values.coverImage });
  const { versions } = await listRecordVersions("articles", article.id);
  await assert.rejects(restoreRecordVersion("articles", article.id, versions[0].id, current.modifiedAt), /file used by this version is missing/i);
  assert.equal((await getRecord("articles", article.id)).modifiedAt, current.modifiedAt);
});

test("commerce and redirect restores retain current counters and inventory, excluding operational collections", async () => {
  const cases = [
    { id: "products", field: "price", value: 129, counter: "inventory", count: 30 },
    { id: "discount-codes", field: "description", value: "Short sale", counter: "timesUsed", count: 90 },
    { id: "redirect-rules", field: "targetUrl", value: "/new-page", counter: "hits", count: 2200 }
  ];
  for (const { id, field, value, counter, count } of cases) {
    const original = (await listRecords(id, {})).records[0];
    const saved = await edit(id, original, { [field]: value });
    const fresh = await updateSystemRecord(id, saved.id, { [counter]: count }, { live: true });
    const { versions } = await listRecordVersions(id, saved.id);
    assert.equal(versions.length, 1);
    assert.ok(!(counter in versions[0].values));
    const restored = await restoreRecordVersion(id, saved.id, versions[0].id, fresh.modifiedAt);
    assert.equal(restored.values[counter], count);
    assert.equal(restored.values[field], original.values[field]);
  }
  for (const id of ["orders", "form-submissions", "customers", "product-reviews", "media-library"]) {
    await assert.rejects(listRecordVersions(id, "private"), { code: "not_found" });
  }
});

test("disabled analytics are excluded from historical settings and never overwritten on restore", async (t) => {
  const original = process.env.PLATFORM_FEATURES;
  t.after(() => {
    if (original === undefined) delete process.env.PLATFORM_FEATURES;
    else process.env.PLATFORM_FEATURES = original;
  });
  process.env.PLATFORM_FEATURES = "analytics";
  const site = await getRecord("site-settings", "site-settings-main");
  const saved = await edit("site-settings", site, { siteName: "Edited", analyticsId: "next" });
  process.env.PLATFORM_FEATURES = "forms";
  const { versions } = await listRecordVersions("site-settings", saved.id);
  assert.ok(!("analyticsId" in versions[0].values));
  const restored = await restoreRecordVersion("site-settings", saved.id, versions[0].id, saved.modifiedAt);
  assert.equal(restored.values.siteName, site.values.siteName);
  assert.equal(restored.values.analyticsId, "next");
});

test("history pages are newest first, skip unchanged saves and accept a finite offset", async () => {
  let row = await getRecord("articles", "article-afternoon-launch");
  row = await edit("articles", row, { title: row.values.title });
  for (let i = 1; i <= 22; i++) row = await edit("articles", row, { title: String(i) });
  const first = await listRecordVersions("articles", row.id);
  assert.equal(first.versions.length, 20);
  assert.equal(first.hasMore, true);
  assert.equal(first.versions[0].values.title, "21");
  const second = await listRecordVersions("articles", row.id, 20);
  assert.equal(second.hasMore, false);
  assert.equal(second.versions.length, 2);
  assert.equal(second.versions[0].values.title, "1");
  await assert.rejects(listRecordVersions("articles", row.id, -1), { code: "validation" });
});

test("Supabase looks up a version by collection, record and ID and keeps later schema additions untouched", async () => {
  const client = createClient("https://cms-provider.invalid", "test", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async input => {
      const url = new URL(String(input));
      assert.equal(url.pathname, "/rest/v1/cms_record_versions");
      assert.equal(url.searchParams.get("collection_table"), "eq.page_settings");
      assert.equal(url.searchParams.get("record_id"), "eq.a");
      assert.equal(url.searchParams.get("id"), "eq.version");
      return Response.json([{ id: "version", saved_at: "2026-01-10", snapshot: { page_name: "Home", og_title: "Earlier" } }]);
    } }
  });
  const store = new SupabaseDataStore(() => client);
  const pages = collectionRegistry.find(c => c.id === "page-settings")!;
  assert.deepEqual(await store.listVersions(pages, "a", { versionId: "version" }), [{
    id: "version", createdAt: "2026-01-10", values: { pageName: "Home", ogTitle: "Earlier" }
  }]);
});
