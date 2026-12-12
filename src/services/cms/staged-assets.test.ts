import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { MemoryBlobStore, MemoryDataStore } from "./memory-store.js";
import { setBlobStoreForTests, setDataStoreForTests } from "./resolve-store.js";
import { collectDeletedFiles, createRecord, prepareAssetUpload, saveRecord, uploadAsset } from "./service.js";

const library = collectionRegistry.find((collection) => collection.id === "media-library")!;
const metadata = { fileName: "A photo.jpg", contentType: "image/jpeg", size: 1 };
const values = (file: string) => ({ file, assetName: metadata.fileName, fileSize: 1, license: "owned" });
const upload = () => uploadAsset(library.id, "file", { ...metadata, data: "YQ==" });

function setup(t: TestContext, blobs = new MemoryBlobStore()) {
  const store = new MemoryDataStore();
  setDataStoreForTests(store);
  setBlobStoreForTests(blobs);
  t.after(() => {
    setDataStoreForTests(undefined);
    setBlobStoreForTests(undefined);
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  async function publish(hours: number) {
    t.mock.timers.tick(hours * 3_600_000);
    const now = new Date().toISOString();
    await store.markFileDeletionsPublished(now);
    return collectDeletedFiles(now);
  }
  return { store, blobs, publish };
}

test("failed insert, two overlapping retries and a lost reply share one stored object and one library row", async (t) => {
  const { blobs, store, publish } = setup(t);
  const asset = await upload();
  const create = () => createRecord(library.id, values(asset.url));
  const insert = store.insertRecords.bind(store);
  const failure = t.mock.method(store, "insertRecords", async () => { throw new Error("database unavailable"); });
  await assert.rejects(create(), /database unavailable/);
  failure.mock.restore();
  await publish(12);
  assert.ok(blobs.has(asset.url));
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const firstAttempt = new Promise<void>((resolve) => { started = resolve; });
  const delayed = t.mock.method(store, "insertRecords", async (...args: Parameters<typeof insert>) => {
    started();
    await pending;
    return insert(...args);
  }, { times: 1 });
  const first = create();
  await firstAttempt;
  const second = await create();
  release();
  assert.equal((await first).id, second.id);
  delayed.mock.restore();
  const edited = await saveRecord(library.id, second.id, { ...second, values: { ...second.values, altText: "Changed later" } }, second.modifiedAt);
  assert.deepEqual(await create(), edited);
  assert.deepEqual(await store.listFileDeletions(), []);
  assert.equal(await store.countRecords(library), 1);
  await publish(25);
  assert.deepEqual(blobs.urls(), [asset.url]);
});

test("the grace period protects delayed replacements and orphaned bytes are reclaimed only after a later publish", async (t) => {
  const { blobs, store, publish } = setup(t);
  const record = await createRecord(library.id, values("https://example.test/previous.jpg"));
  const abandoned = await upload();
  const replacement = await upload();
  const replace = () => saveRecord(library.id, record.id, { ...record, values: { ...record.values, ...values(replacement.url) } }, record.modifiedAt);
  const failure = t.mock.method(store, "updateRecord", async () => { throw new Error("offline"); });
  await assert.rejects(replace(), /offline/);
  failure.mock.restore();
  await publish(23);
  assert.equal(blobs.urls().length, 2);
  assert.equal((await replace()).values.file, replacement.url);
  await publish(2);
  assert.deepEqual(blobs.urls(), [replacement.url]);
  await assert.rejects(createRecord(library.id, values(abandoned.url)), /no longer pending/);
});

test("signed targets are staged before issuing the receipt, ordinary field uploads are excluded, references survive", async (t) => {
  class Direct extends MemoryBlobStore {
    async prepareUpload(input: { bucket: string; path: string }) {
      const { url, path } = await this.upload({ ...input, contentType: "image/jpeg", data: Buffer.from("a") });
      return { url, path, headers: {}, uploadUrl: "https://upload.invalid" };
    }
  }
  const { blobs, store, publish } = setup(t, new Direct());
  const target = await prepareAssetUpload(library.id, "file", { ...metadata, mode: "prepare" });
  assert.equal(target.mode, "direct");
  const url = target.asset.url;
  assert.equal((await store.listFileDeletions({ url })).length, 1);
  const articles = collectionRegistry.find(({ id }) => id === "articles")!;
  const other = await uploadAsset(articles.id, "coverImage", { ...metadata, data: "YQ==" });
  await store.insertRecords(articles, [{ values: { coverImage: JSON.stringify({ src: url }) }, publishStatus: "draft" }]);
  assert.equal((await store.listFileDeletions()).length, 1);
  await publish(25);
  assert.ok(blobs.has(other.url));
  assert.ok(blobs.has(url));
});

test("a failed staging write does not leak bridge bytes and a partial reference check never authorises deletion", async (t) => {
  const { store, blobs, publish } = setup(t);
  const broken = t.mock.method(store, "queueFileDeletions", async () => { throw new Error("queue unavailable"); });
  await assert.rejects(upload(), /queue unavailable/);
  assert.deepEqual(blobs.urls(), []);
  broken.mock.restore();
  const abandoned = await upload();
  const partial = t.mock.method(store, "listRecords", async () => ({ records: [], total: 1 }));
  await assert.rejects(publish(25), /could not be checked/);
  assert.ok(blobs.has(abandoned.url));
  assert.equal((await store.listFileDeletions()).length, 1);
  partial.mock.restore();
  await publish(1);
  assert.deepEqual(blobs.urls(), []);
});
