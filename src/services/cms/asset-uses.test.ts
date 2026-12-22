import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import handler from "../../../api/index.js";
import { withWorkspace } from "../workspaces.js";
import { collectionRegistry, type CmsRecord } from "../../domains/cms-schema/index.js";
import { assetUses, assertRestorableAssets } from "./asset-uses.js";
import { MemoryBlobStore, MemoryDataStore } from "./memory-store.js";
import { setBlobStoreForTests, setDataStoreForTests } from "./resolve-store.js";
import { listRecordVersions, restoreRecordVersion } from "./history.js";
import { collectDeletedFiles, createRecord, deleteRecord, getRecord, saveRecord } from "./service.js";

const row = (id: string, values: CmsRecord["values"], liveValues?: CmsRecord["values"]): CmsRecord => ({
  id, values, liveValues, createdAt: "2026-11-25T00:00:00Z", modifiedAt: "2026-11-25T00:00:00Z", publishStatus: "draft"
});

async function setup(t: TestContext, content: (url: string) => Record<string, CmsRecord[]> = () => ({})) {
  const env = process.env;
  process.env = { NODE_ENV: "test", PUBLISH_TOKEN: "demo", AUTH_SECRET: "asset-uses-fixture" };
  const blobs = new MemoryBlobStore();
  const { url } = await blobs.upload({ bucket: "cms-assets", path: "media_library/file/test.jpg", contentType: "image/jpeg", data: Buffer.from([1]) });
  const asset = row("asset", { file: url, assetName: "test.jpg", license: "owned" });
  const store = new MemoryDataStore(() => ({ "media-library": [asset], ...content(url) }));
  setDataStoreForTests(store);
  setBlobStoreForTests(blobs);
  t.after(() => {
    process.env = env;
    setDataStoreForTests(undefined);
    setBlobStoreForTests(undefined);
  });
  return { asset, url, store, blobs };
}

async function serve(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

test("the protected asset check and direct writes honor draft, live, rich text and metadata references", async t => {
  const { asset, url, store } = await setup(t, file => ({
    articles: [row("intro", { body: JSON.stringify({ text: "[Photo](" + file + "?v=2)" }), title: "Intro" })],
    "site-settings": [row("site", { siteName: "Shop", schemaMarkup: JSON.stringify({ image: file + "#share" }) })],
    products: [row("item", { images: file + ".bak" }, { images: JSON.stringify([JSON.stringify({ src: file })]) })]
  }));
  const base = await serve(t, createServer(handler));
  const request = (path: string, method: string, body?: object, token = "demo") => fetch(base + "/api/cms/" + path, {
    method, headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  assert.equal((await request("media/uses", "POST", { ids: [asset.id] }, "wrong")).status, 401);
  assert.equal((await request("media/uses", "POST", { ids: ["unknown"] })).status, 404);
  const usages = await request("media/uses", "POST", { ids: [asset.id] });
  assert.equal(usages.status, 200);
  const result = (await usages.json()).data;
  assert.equal(result.complete, true);
  assert.deepEqual(result.uses.map((use: { fieldPath: string; snapshot: string }) => use.fieldPath + "/" + use.snapshot).sort(),
    ["body/working", "images/published", "schemaMarkup/working"]);
  const path = "collections/media-library/records/" + asset.id;
  const replacement = { ...asset, values: { ...asset.values, file: "https://example.com/other.jpg" } };
  for (const response of [await request(path, "DELETE"), await request(path, "PUT", { record: replacement })]) {
    assert.equal(response.status, 400);
    assert.match((await response.json()).error.message, /file is used/);
  }
  const metadata = await saveRecord("media-library", asset.id, { ...asset, values: { ...asset.values, altText: "This is fine" } });
  assert.equal(metadata.values.file, url);
  assert.equal(metadata.values.altText, "This is fine");
  assert.deepEqual(await store.listFileDeletions(), []);
});

test("deletion checks staging independently and fails closed on a broken snapshot", async t => {
  const { url, asset } = await setup(t);
  let site = "default/main";
  const db = await serve(t, createServer((_, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify([{ snapshot: { site, revision: "review", redirects: [], collections: {
      "page-settings": [row("faq", { openGraphImage: JSON.stringify({ src: url }) })]
    } } }]));
  }));
  Object.assign(process.env, { STAGING_CONTENT_SECRET: "long-enough-staging-test-credential", SUPABASE_URL: db, SUPABASE_SERVICE_ROLE_KEY: "fake-role" });
  assert.equal((await assetUses([url]))[0]?.snapshot, "staging");
  await assert.rejects(deleteRecord("media-library", asset.id), /staging/);
  site = "different/site";
  await assert.rejects(deleteRecord("media-library", asset.id), { code: "unavailable" });
  assert.equal((await getRecord("media-library", asset.id)).values.file, url);
});

test("collection rechecks restored references and history cannot restore a missing managed object", async t => {
  const { url, asset, store, blobs } = await setup(t);
  await deleteRecord("media-library", asset.id);
  const at = new Date(Date.now() + 60_000).toISOString();
  await store.markFileDeletionsPublished(at);
  const articles = collectionRegistry.find(({ id }) => id === "articles")!;
  const values = { body: JSON.stringify({ href: url + "?version=2" }) };
  await store.insertRecords(articles, [{ values, publishStatus: "draft" }]);
  assert.deepEqual(await collectDeletedFiles(at), { deleted: 0, kept: 1, failed: 0 });
  assert.ok(blobs.has(url));
  await assertRestorableAssets(values);
  await blobs.delete(blobs.locate(url)!);
  await assert.rejects(assertRestorableAssets(values), /file used by this version is missing/);
  await assertRestorableAssets({ image: "https://external.example/cms-assets/example.png" });
});

test("restores and edits reject a queued file while its physical deletion is suspended", async t => {
  const { url, asset, store, blobs } = await setup(t, file => ({
    articles: [row("intro", { title: "Draft", coverImage: file })]
  }));
  const article = await getRecord("articles", "intro");
  const current = await saveRecord("articles", article.id, {
    ...article, values: { ...article.values, coverImage: "" }
  });
  const { versions } = await listRecordVersions("articles", article.id);
  assert.equal(versions[0].values.coverImage, url);
  await deleteRecord("media-library", asset.id);
  const at = new Date(Date.now() + 60_000).toISOString();
  await store.markFileDeletionsPublished(at);
  let entered!: () => void, release!: () => void;
  const deleting = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const remove = blobs.delete.bind(blobs);
  blobs.delete = async blob => {
    entered();
    await resume;
    await remove(blob);
  };
  blobs.exists = async () => assert.fail("The deletion queue must be checked before storage");
  const collecting = collectDeletedFiles(at);
  await deleting;
  try {
    assert.ok(blobs.has(url));
    await assert.rejects(restoreRecordVersion("articles", article.id, versions[0].id, current.modifiedAt), /queued for deletion/);
    await assert.rejects(saveRecord("articles", article.id, {
      ...current, values: { ...current.values, body: "[Download](" + url + "?v=2)" }
    }), /queued for deletion/);
    await assert.rejects(createRecord("media-library", asset.values), /queued for deletion/);
  } finally {
    release();
    await collecting;
  }
  assert.equal(blobs.has(url), false);
  assert.equal((await getRecord("articles", article.id)).modifiedAt, current.modifiedAt);
});

test("a legacy queued file still in use does not block editing an unrelated field", async t => {
  const { asset, url, store } = await setup(t);
  await store.queueFileDeletions([url], new Date().toISOString());
  const result = await saveRecord("media-library", asset.id, { ...asset, values: { ...asset.values, altText: "Updated" } });
  assert.equal(result.values.altText, "Updated");
});

test("replacing an unused asset retains its previous file until the library record is deleted", async t => {
  const { url, asset, store, blobs } = await setup(t);
  await saveRecord("media-library", asset.id, { ...asset, values: { ...asset.values, file: "https://example.com/new.jpg" } });
  assert.deepEqual(await store.listFileDeletions(), []);
  await deleteRecord("media-library", asset.id);
  assert.deepEqual((await store.listFileDeletions()).map(entry => entry.url), [url]);
  assert.ok(blobs.has(url));
});

test("a file swap while a deletion is being checked cannot remove the replacement", async t => {
  const { asset, store } = await setup(t);
  const collection = collectionRegistry.find(({ id }) => id === "media-library")!;
  const original = store.listRecords.bind(store);
  let changed = false;
  store.listRecords = async (...args) => {
    if (!changed) {
      changed = true;
      await store.updateRecord(collection, { ...asset, values: { ...asset.values, file: "https://example.com/new.jpg" } });
    }
    return original(...args);
  };
  await assert.rejects(deleteRecord(collection.id, asset.id), { code: "conflict" });
  assert.equal((await getRecord(collection.id, asset.id)).values.file, "https://example.com/new.jpg");
  assert.deepEqual(await store.listFileDeletions(), []);
});

for (const snapshot of ["working", "published", "staging"] as const) {
  test(`disabled commerce protects ${snapshot} files without exposing product details`, async t => {
    function products(file: string) {
      const image = { images: JSON.stringify([{ src: file }]), title: "Private product" };
      return ["secret-a", "secret-b"].map(id => snapshot === "published"
        ? row(id, { title: "New title" }, image) : row(id, image));
    }
    const { asset, url, store, blobs } = await setup(t, file => ({
      products: snapshot === "staging" ? [] : products(file)
    }));
    process.env.CMS_WORKSPACES = JSON.stringify([{ slug: "shop-demo", name: "Shop", members: [] }]);
    process.env.WORKSPACE_SHOP_DEMO_PLATFORM_FEATURES = "";
    if (snapshot === "staging") {
      const db = await serve(t, createServer((_, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify([{ snapshot: {
          site: "shop-demo/main", revision: "review", redirects: [], collections: { products: products(url) }
        } }]));
      }));
      Object.assign(process.env, {
        WORKSPACE_SHOP_DEMO_STAGING_CONTENT_SECRET: "long-enough-staging-test-credential",
        WORKSPACE_SHOP_DEMO_SUPABASE_URL: db, WORKSPACE_SHOP_DEMO_SUPABASE_SERVICE_ROLE_KEY: "fake-role"
      });
    }
    await withWorkspace({ headers: { "x-workspace": "shop-demo" } }, true, async () => {
      const uses = await assetUses([url]);
      assert.equal(uses.length, 1);
      assert.equal(uses[0].collectionLabel, "Disabled feature");
      assert.equal(uses[0].snapshot, snapshot);
      assert.doesNotMatch(JSON.stringify(uses), /product|images|secret-|private/i);
      await assert.rejects(deleteRecord("media-library", asset.id), /disabled feature/);
      await assert.rejects(saveRecord("media-library", asset.id, {
        ...asset, values: { ...asset.values, file: "https://example.com/replacement.jpg" }
      }), /disabled feature/);
      // An older deletion is due, with no library entry to protect the object.
      await store.deleteRecord(collectionRegistry.find(item => item.id === "media-library")!, asset.id);
      const now = new Date().toISOString();
      await store.queueFileDeletions([url], now);
      await store.markFileDeletionsPublished(now);
      assert.deepEqual(await collectDeletedFiles(now), { deleted: 0, kept: 1, failed: 0 });
      assert.ok(blobs.has(url));
      process.env.WORKSPACE_SHOP_DEMO_PLATFORM_FEATURES = "commerce";
      assert.equal((await assetUses([url]))[0]?.collectionId, "products");
    });
  });
}

test("restores reject pending deletions for both flat and folder-based site objects", async t => {
  const { store } = await setup(t);
  for (const prefix of ["", "videos/", "media/"]) {
    const url = "https://site-assets.example.org/" + prefix + "tour-42b16320-8808-480b-8231-83302a784bae.mp4";
    await store.queueFileDeletions([url], new Date().toISOString());
    await assert.rejects(assertRestorableAssets({ src: url + "?v=1" }), /queued for deletion/);
  }
});
