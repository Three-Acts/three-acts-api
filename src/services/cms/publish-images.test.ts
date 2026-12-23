import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import handler from "../../../api/index.js";
import { CmsError, collectionRegistry, hasPublishWorkflow, type CmsCollection } from "../../domains/cms-schema/index.js";
import { devSeed } from "./dev-seed.js";
import { MemoryDataStore } from "./memory-store.js";
import { setDataStoreForTests } from "./resolve-store.js";
import { createRecord, deleteRecord, getRecord, publishQueued, saveRecord, setPublishStatus } from "./service.js";

const collection: CmsCollection = {
  id: "image-sources", label: "Image sources", tableName: "image-sources", titleField: "title",
  fields: [
    { key: "title", label: "Title", type: "text", required: true },
    { key: "cover", label: "Cover", type: "image", bucket: "assets", required: true },
    { key: "gallery", label: "Gallery", type: "image-gallery", bucket: "assets" },
    { key: "extras", label: "Extras", type: "image", bucket: "assets", cardinality: "multiple" }
  ],
  listColumns: [{ key: "title", label: "Title" }]
};

function use(t: { after(run: () => void): void }, store: MemoryDataStore) {
  collectionRegistry.push(collection);
  setDataStoreForTests(store);
  t.after(() => {
    collectionRegistry.splice(collectionRegistry.indexOf(collection), 1);
    setDataStoreForTests(undefined);
  });
}
const isValidation = (error: unknown) => error instanceof CmsError && error.code === "validation";

test("an item is queued only with images a browser can load", async (t) => {
  use(t, new MemoryDataStore());
  for (const [field, value] of [
    ["cover", "x"], ["cover", "images/a.jpg"], ["cover", '{"src":"www.example.com/a.jpg"}'], ["cover", "data:image/png;base64,AAAA"],
    ["cover", "blob:http://localhost/1"], ["cover", "https://"], ["gallery", '[{"src":"/a.jpg"},{"src":"x"}]']
  ]) {
    // Drafts may hold anything that isn't a script. Queuing is where it's checked.
    const record = await createRecord(collection.id, { title: "T", cover: "/a.jpg", [field]: value });
    await assert.rejects(setPublishStatus(collection.id, [record.id], "queued_to_publish"), (error: unknown) =>
      isValidation(error) && /needs an uploaded image or an address starting with https:\/\/ or \//.test((error as Error).message), value);
    await assert.rejects(saveRecord(collection.id, record.id, { ...record, publishStatus: "queued_to_publish" }), isValidation, value);
  }
  for (const src of ["https://images.example/a.jpg", "http://images.example/my photo.jpg", "/api/uploads/cms-assets/a.jpg", "//images.example/a.jpg"]) {
    const record = await createRecord(collection.id, { title: "T", cover: src, extras: JSON.stringify([src]) });
    await setPublishStatus(collection.id, [record.id], "queued_to_publish");
  }
});

test("an image that is already live never blocks a later publish", async (t) => {
  const store = new MemoryDataStore();
  use(t, store);
  const [old] = await store.insertRecords(collection, [{ publishStatus: "queued_to_publish", values: { title: "Old", cover: "legacy.jpg", gallery: "[]", extras: "[]" } }]);
  // The store publishes what was queued before this check existed.
  await store.publishQueued(collection);
  const live = await getRecord(collection.id, old.id);
  const edited = await saveRecord(collection.id, old.id, { ...live, publishStatus: "draft", values: { ...live.values, title: "Edited" } });
  await setPublishStatus(collection.id, [edited.id], "queued_to_publish");
  assert.equal((await publishQueued(collection.id)).published, 1);
});

test("every seeded item's images can be published", async (t) => {
  const seed = devSeed();
  const store = new MemoryDataStore();
  use(t, store);
  let checked = 0;
  for (const seeded of collectionRegistry.filter(hasPublishWorkflow)) {
    for (const record of seed[seeded.id] ?? []) {
      for (const field of seeded.fields) {
        if (field.type !== "image" && field.type !== "image-gallery") continue;
        const value = record.values[field.key];
        if (!value || value === "[]") continue;
        const probe = await createRecord(collection.id, { title: "T", cover: "/a.jpg", [field.type === "image" ? "cover" : "gallery"]: value });
        await setPublishStatus(collection.id, [probe.id], "queued_to_publish");
        checked += 1;
      }
    }
  }
  assert.ok(checked > 20, String(checked));
});

test("delete can refuse an item that other records name by slug", async (t) => {
  const store = new MemoryDataStore(devSeed);
  setDataStoreForTests(store);
  t.after(() => setDataStoreForTests(undefined));
  const author = await createRecord("authors", { name: "Sam Writer", slug: "sam-writer" });
  const spare = await createRecord("authors", { name: "Nobody", slug: "nobody" });
  const article = await createRecord("articles", { title: "Uses Sam", slug: "uses-sam", author: "sam-writer" });
  await assert.rejects(deleteRecord("authors", author.id, undefined, { refuseReferenced: true }), (error: unknown) => {
    assert.ok(isValidation(error));
    assert.match((error as CmsError).message, /Sam Writer.*used by 1 record.*Uses Sam.*deleteReferenced/);
    assert.deepEqual((error as CmsError).details, { references: [{ collectionId: "articles", collectionLabel: "Articles", id: article.id, title: "Uses Sam" }] });
    return true;
  });
  await deleteRecord("authors", spare.id, undefined, { refuseReferenced: true });
  // Source warns in the browser and then deletes, so the default is unchanged.
  await deleteRecord("authors", author.id);
});

test("the delete route refuses a referenced item only when asked to check", async (t) => {
  const env = process.env;
  process.env = { NODE_ENV: "test", CMS_AUTH_MODE: "open", AUTH_SECRET: "local-reference-check-secret" };
  setDataStoreForTests(new MemoryDataStore(devSeed));
  const api = createServer(handler);
  t.after(() => { api.close(); process.env = env; setDataStoreForTests(undefined); });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const author = await createRecord("authors", { name: "Sam Writer", slug: "sam-writer" });
  await createRecord("articles", { title: "Uses Sam", slug: "uses-sam", author: "sam-writer" });
  const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}/api/cms/collections/authors/records/${author.id}`;
  const refused = await fetch(url + "?referenceCheck=1", { method: "DELETE" });
  assert.equal(refused.status, 400, await refused.clone().text());
  assert.match((await refused.json()).error.message, /used by 1 record/);
  assert.equal((await getRecord("authors", author.id)).id, author.id);
  // Source and older clients send no check and delete as before.
  const deleted = await fetch(url, { method: "DELETE" });
  assert.equal(deleted.status, 200, await deleted.text());
});
