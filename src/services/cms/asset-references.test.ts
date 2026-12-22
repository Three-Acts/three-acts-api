import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { assetFileUrls, assetFileVersions, collectionRegistry, findAssetUses, type CmsRecord } from "../../domains/cms-schema/index.js";
import { referencedAssetUrls } from "./asset-references.js";
import { MemoryBlobStore, MemoryDataStore } from "./memory-store.js";
import { setBlobStoreForTests, setDataStoreForTests } from "./resolve-store.js";
import { collectDeletedFiles, createRecord, deleteRecord, saveRecord } from "./service.js";

const articles = collectionRegistry.find(collection => collection.id === "articles")!;
const library = collectionRegistry.find(collection => collection.id === "media-library")!;

function setup(t: TestContext) {
  const store = new MemoryDataStore();
  const blobs = new MemoryBlobStore();
  setDataStoreForTests(store);
  setBlobStoreForTests(blobs);
  t.after(() => {
    setDataStoreForTests(undefined);
    setBlobStoreForTests(undefined);
  });
  const upload = async (name: string) => (await blobs.upload({
    bucket: "cms-assets", path: `media-library/file/${name}.jpg`, contentType: "image/jpeg", data: Buffer.from([1])
  })).url;
  return { store, blobs, upload };
}

const image = (src: string) => JSON.stringify({ src, alt: "An open-air theatre" });

test("reusing a file across two records preserves the object and its live history across A → B → C", async t => {
  const { store, blobs, upload } = setup(t);
  const a = await upload("a");
  const asset = await createRecord(library.id, { assetName: "Dawn édition 01.jpg", file: a, previousFiles: '["forged"]' });
  const [first, second] = await store.insertRecords(articles, [
    { publishStatus: "queued_to_publish", values: { title: "First", coverImage: image(a) } },
    { publishStatus: "draft", values: { title: "Second", coverImage: image(a) } }
  ]);
  await store.publishQueued(articles);
  const uses = () => store.listRecords(articles, {}).then(({ records }) => findAssetUses(articles, records, [a]));
  assert.equal((await uses()).length, 2);
  assert.deepEqual(blobs.urls(), [a]);
  await assert.rejects(deleteRecord(library.id, asset.id), /still in use/);

  const b = await upload("b");
  const c = await upload("c");
  const replace = (record: CmsRecord, file: string) => saveRecord(library.id, record.id, {
    ...record, values: { ...record.values, file, assetName: file === b ? "B.jpg" : "C.jpg", previousFiles: '["forged"]' }
  }, record.modifiedAt);
  const replaced = await replace(await replace(asset, b), c);
  assert.deepEqual(assetFileUrls(replaced.values), [c, b, a]);
  assert.deepEqual(assetFileVersions(replaced.values).map(version => version.name), ["C.jpg", "B.jpg", "Dawn édition 01.jpg"]);
  await createRecord(library.id, { assetName: "copy.jpg", file: b + "?download=1" });
  await store.updateRecord(articles, { ...second, values: { ...second.values, coverImage: image(c) } });
  await store.updateRecord(articles, { ...first, publishStatus: "draft", values: { ...first.values, coverImage: image(b) } });
  assert.deepEqual((await uses()).map(use => [use.recordTitle, use.working, use.live]), [["First", false, true]]);
  assert.deepEqual(await referencedAssetUrls([a, b, c], { skipLibrary: true }), new Set([a, b, c]));
  await store.deleteRecord(articles, second.id);
  await store.updateRecord(articles, { ...first, publishStatus: "queued_to_publish", values: { ...first.values, coverImage: image("/another.jpg") } });
  await assert.rejects(deleteRecord(library.id, asset.id), /still in use/, "a live-only use blocks deletion");
  await store.publishQueued(articles);
  await deleteRecord(library.id, asset.id);
  assert.deepEqual((await store.listFileDeletions()).map(row => row.url).sort(), [a, c]);
  assert.deepEqual(blobs.urls(), [a, b, c]);
  const after = new Date(Date.now() + 5000).toISOString();
  await store.markFileDeletionsPublished(after);
  assert.deepEqual(await collectDeletedFiles(after), { deleted: 2, kept: 0, failed: 0 });
  assert.deepEqual(blobs.urls(), [b]);
});

test("a late draft reference retains a queued file, including an alternate query string", async t => {
  const { store, blobs, upload } = setup(t);
  const url = await upload("late");
  const asset = await createRecord(library.id, { assetName: "late.jpg", file: url });
  await deleteRecord(library.id, asset.id);
  const after = new Date(Date.now() + 5000).toISOString();
  await store.markFileDeletionsPublished(after);
  await store.insertRecords(articles, [{ publishStatus: "draft", values: { coverImage: image(url + "?size=640") } }]);
  assert.deepEqual(await collectDeletedFiles(after), { deleted: 0, kept: 1, failed: 0 });
  assert.ok(blobs.has(url));
});

test("a redirect target protects current and earlier PDFs, including a redirect saved after deletion", async t => {
  const { store, blobs } = setup(t);
  const redirects = collectionRegistry.find(collection => collection.id === "redirect-rules")!;
  const uploadPdf = async (file: string) => (await blobs.upload({
    bucket: "cms-assets", path: `media-library/file/${file}.pdf`, contentType: "application/pdf", data: Buffer.from([1])
  })).url;
  const current = await uploadPdf("guide");
  const asset = await createRecord(library.id, { assetName: "guide.pdf", file: current });
  const redirect = await createRecord(redirects.id, {
    sourcePath: "downloads", targetUrl: current + "?download=1#page=2", statusCode: "302", notes: current
  });
  assert.deepEqual(findAssetUses(redirects, [redirect], [current]).map(use => use.fieldPath), ["targetUrl"]);
  await assert.rejects(deleteRecord(library.id, asset.id), /still in use/);
  const next = await uploadPdf("new");
  await saveRecord(library.id, asset.id, { ...asset, values: { ...asset.values, file: next } });
  await assert.rejects(deleteRecord(library.id, asset.id), /still in use/);
  assert.deepEqual(await referencedAssetUrls([current, next], { skipLibrary: true }), new Set([current]));

  const lateUrl = await uploadPdf("late");
  const late = await createRecord(library.id, { assetName: "late.pdf", file: lateUrl });
  await deleteRecord(library.id, late.id);
  const after = new Date(Date.now() + 5000).toISOString();
  await store.markFileDeletionsPublished(after);
  const lateRule = { sourcePath: "guide", targetUrl: lateUrl, statusCode: "302", evidence: next };
  await assert.rejects(createRecord(redirects.id, lateRule), /queued for deletion/);
  // An older writer could still race the deletion after the availability check.
  await store.insertRecords(redirects, [{ values: lateRule, publishStatus: "not_published" }]);
  assert.deepEqual(await referencedAssetUrls([current, next, lateUrl], { skipLibrary: true }), new Set([current, next, lateUrl]));
  assert.deepEqual(await collectDeletedFiles(after), { deleted: 0, kept: 1, failed: 0 });
  assert.ok(blobs.has(lateUrl));
});

test("metadata submitted from an older library record cannot undo a replacement", async t => {
  const { store, upload } = setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const first = await createRecord(library.id, { assetName: "first.jpg", file: await upload("first") });
  t.mock.timers.tick(1000);
  const nextUrl = await upload("second");
  const updated = await saveRecord(library.id, first.id, { ...first, values: { ...first.values, file: nextUrl } });
  await assert.rejects(saveRecord(library.id, first.id, { ...first, values: { ...first.values, altText: "Old caption" } }), /changed elsewhere/);
  const current = await store.getRecord(library, updated.id);
  assert.deepEqual(assetFileUrls(current!.values), [nextUrl, first.values.file]);
});

test("an incomplete reference scan never removes the library record or queues its file", async t => {
  const { store, upload } = setup(t);
  const asset = await createRecord(library.id, { assetName: "first.jpg", file: await upload("first") });
  const original = store.listRecords.bind(store);
  t.mock.method(store, "listRecords", (collection: typeof articles, options: Parameters<typeof original>[1]) =>
    collection.id === articles.id ? { records: [], total: 1 } : original(collection, options));
  await assert.rejects(deleteRecord(library.id, asset.id), /could not be checked/);
  assert.ok(await store.getRecord(library, asset.id));
  assert.deepEqual(await store.listFileDeletions(), []);
});
