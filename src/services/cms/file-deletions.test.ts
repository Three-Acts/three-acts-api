import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createClient } from "@supabase/supabase-js";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import deployStatus from "../../routes/deploy-status.js";
import { FileBlobStore, FileDataStore } from "./file-store.js";
import { MemoryBlobStore, MemoryDataStore } from "./memory-store.js";
import { R2BlobStore } from "./r2-blob-store.js";
import { getDataStore, setBlobStoreForTests, setDataStoreForTests } from "./resolve-store.js";
import { collectDeletedFiles, deleteRecord, publishQueued } from "./service.js";
import { SupabaseBlobStore, SupabaseDataStore } from "./supabase-store.js";
import type { StoredBlob } from "./store.js";

const library = collectionRegistry.find(({ id }) => id === "media-library")!;
const later = () => new Date(Date.now() + 60_000).toISOString();

function setEnv(t: TestContext, env: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
}

function setup(t: TestContext, blobs = new MemoryBlobStore()) {
  setEnv(t, { AUTH_SECRET: "file-deletions-test-secret", CMS_AUTH_MODE: "open", VERCEL_DEPLOY_HOOK_URL: undefined, VERCEL_TOKEN: undefined, VERCEL_PROJECT_ID: undefined });
  setDataStoreForTests(new MemoryDataStore(() => cloneSeedCollections()));
  setBlobStoreForTests(blobs);
  t.after(() => {
    setDataStoreForTests(undefined);
    setBlobStoreForTests(undefined);
  });
  return blobs;
}

/** Uploads a file and adds it to the library, as Assets does. */
async function addAsset(blobs: MemoryBlobStore, name: string, url?: string) {
  const file = url ?? (await blobs.upload({ bucket: "cms-assets", path: `media-library/file/${name}`, contentType: "image/jpeg", data: Buffer.from([1, 2, 3]) })).url;
  const [record] = await getDataStore().insertRecords(library, [{
    publishStatus: "not_published",
    values: { assetName: name, altText: "", license: "owned", sensitive: false, file, fileType: "image/jpeg", fileSize: 3, uploadedAt: new Date().toISOString() }
  }]);
  return { id: record.id, url: file };
}

const queued = async () => (await getDataStore().listFileDeletions()).map(({ url }) => url);
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A publish starting now marks what was deleted before it, as publishQueued does; returns its start. */
async function published() {
  await tick();
  const at = new Date().toISOString();
  await getDataStore().markFileDeletionsPublished(at);
  await tick();
  return at;
}

test("a deleted asset leaves the library at once and keeps its file until a publish made after the delete is live", async (t) => {
  const blobs = setup(t);
  const asset = await addAsset(blobs, "cover.jpg");

  await deleteRecord("media-library", asset.id);
  assert.equal(await getDataStore().getRecord(library, asset.id), null);
  assert.ok(blobs.has(asset.url), "the live site keeps showing the file");
  assert.deepEqual(await queued(), [asset.url]);

  // A rebuild or deploy with no publish since the delete still shows the file.
  assert.deepEqual(await collectDeletedFiles(later()), { deleted: 0, kept: 0, failed: 0 });
  const publish = await published();
  // Content read before that publish started is still live: nothing goes.
  assert.deepEqual(await collectDeletedFiles(new Date(Date.parse(publish) - 1).toISOString()), { deleted: 0, kept: 0, failed: 0 });
  assert.ok(blobs.has(asset.url));

  assert.deepEqual(await collectDeletedFiles(publish), { deleted: 1, kept: 0, failed: 0 });
  assert.equal(blobs.has(asset.url), false);
  assert.deepEqual(await queued(), []);
});

test("a file another asset uses or an outside link isn't queued, and a file back in the library is kept", async (t) => {
  const blobs = setup(t);
  const shared = await addAsset(blobs, "shared.jpg");
  const twin = await addAsset(blobs, "shared copy.jpg", shared.url);
  const outside = await addAsset(blobs, "outside.jpg", "https://images.example/outside.jpg");

  await deleteRecord("media-library", shared.id);
  await deleteRecord("media-library", outside.id);
  assert.deepEqual(await queued(), [], "the twin still uses the file; the outside link isn't ours");

  // Queued, then used again (imported back) before the publish: kept.
  await deleteRecord("media-library", twin.id);
  assert.deepEqual(await queued(), [shared.url]);
  await addAsset(blobs, "back again.jpg", shared.url);
  await published();
  assert.deepEqual(await collectDeletedFiles(later()), { deleted: 0, kept: 1, failed: 0 });
  assert.ok(blobs.has(shared.url));
  assert.deepEqual(await queued(), []);
});

test("a file that can't be deleted waits for the next publish", async (t) => {
  let refuse = true;
  class FlakyBlobStore extends MemoryBlobStore {
    override async delete(blob: StoredBlob) {
      if (refuse) throw new Error("storage is down");
      await super.delete(blob);
    }
  }
  const blobs = setup(t, new FlakyBlobStore());
  const asset = await addAsset(blobs, "flaky.jpg");
  await deleteRecord("media-library", asset.id);
  t.mock.method(console, "error", () => {});

  await published();
  assert.deepEqual(await collectDeletedFiles(later()), { deleted: 0, kept: 0, failed: 1 });
  assert.deepEqual(await queued(), [asset.url]);
  refuse = false;
  // Back in the queue at the time of the failure, so it waits for a publish after it.
  assert.deepEqual(await collectDeletedFiles(later()), { deleted: 0, kept: 0, failed: 0 });
  await published();
  assert.deepEqual(await collectDeletedFiles(later()), { deleted: 1, kept: 0, failed: 0 });
  assert.equal(blobs.has(asset.url), false);
});

test("a file deleted again after coming back waits for a publish made after the latest delete", async (t) => {
  const blobs = setup(t);
  const first = await addAsset(blobs, "back.jpg");
  await deleteRecord("media-library", first.id);
  await published();

  // Imported back, a deployment is made, then it's deleted again.
  const again = await addAsset(blobs, "back again.jpg", first.url);
  await tick();
  const deploymentMade = new Date().toISOString();
  await tick();
  await deleteRecord("media-library", again.id);

  assert.deepEqual(await collectDeletedFiles(deploymentMade), { deleted: 0, kept: 0, failed: 0 });
  assert.ok(blobs.has(first.url), "queuing again moves it to the new time and clears its publish");
  assert.deepEqual(await collectDeletedFiles(later()), { deleted: 0, kept: 0, failed: 0 });
  await published();
  assert.deepEqual(await collectDeletedFiles(later()), { deleted: 1, kept: 0, failed: 0 });
});

test("two spellings of one stored file count as the same file", async (t) => {
  const blobs = setup(t);
  const plain = await addAsset(blobs, "spelled.jpg");
  const versioned = await addAsset(blobs, "spelled again.jpg", `${plain.url}?v=2`);
  await deleteRecord("media-library", plain.id);
  assert.deepEqual(await queued(), [], "the other asset still uses the file");

  // Queued under one URL whichever spelling was deleted, so a later delete moves it.
  await deleteRecord("media-library", versioned.id);
  assert.deepEqual(await queued(), [plain.url]);
  await published();
  const deploymentMade = new Date().toISOString();
  const third = await addAsset(blobs, "spelled third.jpg", plain.url);
  await tick();
  await deleteRecord("media-library", third.id);
  assert.deepEqual(await collectDeletedFiles(deploymentMade), { deleted: 0, kept: 0, failed: 0 });
  assert.ok(blobs.has(plain.url));
});

test("a run deletes at most 120 files, oldest first; the rest wait for the next run", async (t) => {
  const blobs = setup(t);
  const urls: string[] = [];
  for (let index = 0; index < 130; index += 1) {
    urls.push((await blobs.upload({ bucket: "cms-assets", path: `media-library/file/bulk-${index}.jpg`, contentType: "image/jpeg", data: Buffer.from([1]) })).url);
  }
  for (const [index, url] of urls.entries()) await getDataStore().queueFileDeletions([url], new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString());
  await published();
  assert.deepEqual(await collectDeletedFiles(later()), { deleted: 120, kept: 0, failed: 0 });
  assert.deepEqual(await queued(), urls.slice(120));
  assert.deepEqual(await collectDeletedFiles(later()), { deleted: 10, kept: 0, failed: 0 });
});

test("without a deploy hook a publish collects what an earlier publish, older than the content API's cache, made due", async (t) => {
  const blobs = setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const early = await addAsset(blobs, "early.jpg");
  await deleteRecord("media-library", early.id);
  t.mock.timers.tick(60_000);
  await publishQueued("redirect-rules");
  assert.ok(blobs.has(early.url), "a cached answer read before this publish may still use it");

  t.mock.timers.tick(7 * 60_000);
  const recent = await addAsset(blobs, "recent.jpg");
  await deleteRecord("media-library", recent.id);
  await publishQueued("redirect-rules");
  assert.equal(blobs.has(early.url), false, "no cached answer can predate the earlier publish now");
  assert.ok(blobs.has(recent.url), "this publish is too recent for the recent delete");
  t.mock.timers.tick(7 * 60_000);
  await publishQueued("redirect-rules");
  assert.equal(blobs.has(recent.url), false);
});

/**
 * Answers the Vercel API: the deployments, the project's domains, and which
 * deployment each production domain serves (`live`, or `liveByHost` per host).
 */
type VercelState = { deployments: Array<{ uid: string; readyState: string; createdAt: number }>; live: string; liveByHost?: Record<string, string> };

function stubVercel(t: TestContext, state: VercelState) {
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = new URL(String(input));
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.pathname === "/v9/projects/prj_site/domains") {
      return json({ domains: [
        { name: "www.site.example", redirect: "site.example" },
        { name: "site.example", verified: true },
        { name: "site-preview.vercel.app", gitBranch: "preview" },
        { name: "*.site.example", verified: true },
        { name: "new.site.example", verified: false },
        { name: "site.vercel.app", verified: true }
      ] });
    }
    if (url.pathname.startsWith("/v4/aliases/")) {
      const host = decodeURIComponent(url.pathname.slice("/v4/aliases/".length));
      assert.ok(host === "site.example" || host === "site.vercel.app", `only production domains are looked up, not ${host}`);
      return json({ deploymentId: state.liveByHost?.[host] ?? state.live, projectId: "prj_site" });
    }
    if (url.pathname.startsWith("/v13/deployments/")) {
      const deployment = state.deployments.find(({ uid }) => uid === decodeURIComponent(url.pathname.slice("/v13/deployments/".length)));
      return deployment ? json({ ...deployment, projectId: "prj_site", url: "site.example" }) : new Response("{}", { status: 404 });
    }
    return json({ deployments: [...state.deployments].reverse() });
  });
}

async function poll(query: Record<string, string>) {
  let status = 0;
  let body: { data?: { state?: string; id?: string } } = {};
  const response = { setHeader() { return this; }, status(code: number) { status = code; return this; }, json(value: typeof body) { body = value; return this; }, end() { return this; } };
  await deployStatus({ method: "GET", headers: {}, query } as unknown as VercelRequest, response as unknown as VercelResponse);
  assert.equal(status, 200);
  return body.data ?? {};
}

const hooked = { VERCEL_DEPLOY_HOOK_URL: "https://hooks.example/deploy", VERCEL_TOKEN: "token", VERCEL_PROJECT_ID: "prj_site", VERCEL_API_BASE: "https://vercel.invalid" };

test("with a deploy hook, files go once the publish's rebuild is live, polled the way the CMS polls", async (t) => {
  const blobs = setup(t);
  setEnv(t, hooked);
  const asset = await addAsset(blobs, "hooked.jpg");
  await deleteRecord("media-library", asset.id);
  await publishQueued("redirect-rules");
  assert.ok(blobs.has(asset.url), "the old build is live until the rebuild is ready");

  const old = { uid: "dpl_old", readyState: "READY", createdAt: Date.now() - 60_000 };
  const rebuild = { uid: "dpl_new", readyState: "BUILDING", createdAt: Date.now() + 1000 };
  const vercel: VercelState = { deployments: [old, rebuild], live: "dpl_old" };
  stubVercel(t, vercel);

  // The CMS asks by baseline until it learns the id, then by id (use-site-publishing.tsx).
  const first = await poll({ after: "dpl_old", since: new Date().toISOString() });
  assert.equal(first.id, "dpl_new");
  assert.ok(blobs.has(asset.url), "still building");
  rebuild.readyState = "READY";
  vercel.live = "dpl_new";
  assert.equal((await poll({ id: "dpl_new" })).state, "READY");
  assert.equal(blobs.has(asset.url), false);
  assert.deepEqual(await queued(), []);
});

test("a READY build that not every production domain serves yet keeps the files", async (t) => {
  const blobs = setup(t);
  setEnv(t, hooked);
  const asset = await addAsset(blobs, "rolled-back.jpg");
  const older = { uid: "dpl_older", readyState: "READY", createdAt: Date.now() - 3_600_000 };
  await deleteRecord("media-library", asset.id);
  await publishQueued("redirect-rules");
  const rebuild = { uid: "dpl_new", readyState: "READY", createdAt: Date.now() + 1000 };

  // After an Instant Rollback every domain serves the older deployment.
  const vercel: VercelState = { deployments: [older, rebuild], live: "dpl_older" };
  stubVercel(t, vercel);
  assert.equal((await poll({ id: "dpl_new" })).state, "READY");
  assert.ok(blobs.has(asset.url), "the live site is the older deployment, which may still use it");

  // With custom domains staged, the .vercel.app domain moves first.
  vercel.live = "dpl_new";
  vercel.liveByHost = { "site.example": "dpl_older" };
  await poll({ id: "dpl_new" });
  assert.ok(blobs.has(asset.url), "visitors on the custom domain still see the older deployment");
  vercel.liveByHost = {};
  await poll({ id: "dpl_new" });
  assert.equal(blobs.has(asset.url), false);
});

test("a rebuild or deploy with no publish since the delete keeps the files", async (t) => {
  const blobs = setup(t);
  setEnv(t, hooked);
  const asset = await addAsset(blobs, "unpublished.jpg");
  await deleteRecord("media-library", asset.id);
  const deploy = { uid: "dpl_git", readyState: "READY", createdAt: Date.now() + 1000 };
  stubVercel(t, { deployments: [deploy], live: "dpl_git" });
  assert.equal((await poll({ id: "dpl_git" })).state, "READY");
  assert.ok(blobs.has(asset.url), "the live content is the last publish's, which may still use it");
  assert.deepEqual(await queued(), [asset.url]);
});

test("blob stores locate only their own files in a CMS bucket", async (t) => {
  const memory = new MemoryBlobStore();
  assert.deepEqual(memory.locate("/dev-storage/cms-assets/media-library/file/a.jpg"), { bucket: "cms-assets", path: "media-library/file/a.jpg" });
  assert.equal(memory.locate("/dev-storage/other-bucket/a.jpg"), null);
  assert.equal(memory.locate("https://images.example/a.jpg"), null);

  const dir = await mkdtemp(join(tmpdir(), "cms-file-deletions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = new FileBlobStore({ dir });
  const { url } = await files.upload({ bucket: "cms-assets", path: "media-library/file/b.jpg", contentType: "image/jpeg", data: Buffer.from([1]) });
  const blob = files.locate(url);
  assert.deepEqual(blob, { bucket: "cms-assets", path: "media-library/file/b.jpg" });
  await files.delete(blob!);
  await assert.rejects(stat(join(dir, "uploads", "cms-assets", "media-library", "file", "b.jpg")), { code: "ENOENT" });
  await files.delete(blob!);
  await assert.rejects(files.delete({ bucket: "cms-assets", path: "../../outside.txt" }), /outside its bucket/);

  setEnv(t, {
    R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_ACCESS_KEY_ID: "key", R2_SECRET_ACCESS_KEY: "secret",
    R2_PUBLIC_ORIGIN: "https://media.example.test", R2_BUCKET: "site-media"
  });
  const r2 = new R2BlobStore();
  assert.deepEqual(r2.locate("https://media.example.test/default/cms-assets/products/a%20b.jpg"), { bucket: "site-media", path: "default/cms-assets/products/a b.jpg" });
  for (const other of [
    "https://media.example.test/default/sites/launch/cms-assets/a.jpg", // another site of the workspace
    "https://media.example.test/_agency/logos/logo.png", // the agency's own files
    "https://media.example.test/other/cms-assets/a.jpg", // another workspace
    "https://media.example.test/default/cms-assets/%2e%2e/x.jpg",
    "https://elsewhere.example/default/cms-assets/a.jpg"
  ]) assert.equal(r2.locate(other), null, other);
  const sent: unknown[] = [];
  t.mock.method((r2 as unknown as { client: { send: (command: unknown) => Promise<unknown> } }).client, "send", async (command: { input: unknown }) => {
    sent.push(command.input);
    return {};
  });
  await r2.delete({ bucket: "site-media", path: "default/cms-assets/products/a b.jpg" });
  assert.deepEqual(sent, [{ Bucket: "site-media", Key: "default/cms-assets/products/a b.jpg" }]);

  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  setEnv(t, { SUPABASE_URL: "https://project.supabase.invalid", SUPABASE_SERVICE_ROLE_KEY: "service-key" });
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input instanceof Request ? input.url : input), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response("[]", { headers: { "content-type": "application/json" } });
  });
  const supabase = new SupabaseBlobStore();
  assert.deepEqual(supabase.locate("https://project.supabase.invalid/storage/v1/object/public/cms-assets/media/a%20b.jpg"), { bucket: "cms-assets", path: "media/a b.jpg" });
  assert.equal(supabase.locate("https://project.supabase.invalid/storage/v1/object/public/avatars/a.jpg"), null);
  assert.equal(supabase.locate("https://other.supabase.invalid/storage/v1/object/public/cms-assets/a.jpg"), null);
  await supabase.delete({ bucket: "cms-assets", path: "media/a b.jpg" });
  assert.equal(requests.at(-1)?.method, "DELETE");
  assert.match(requests.at(-1)?.url ?? "", /\/storage\/v1\/object\/cms-assets$/);
  assert.deepEqual(requests.at(-1)?.body, { prefixes: ["media/a b.jpg"] });
});

test("the deletion queue moves a re-queued URL to its new time, marks publishes, survives a restart (file store) and writes its own table (Supabase)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cms-file-deletions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = new FileDataStore({ dir, seedIfMissing: false });
  await first.queueFileDeletions(["/api/uploads/cms-assets/a.jpg", "/api/uploads/cms-assets/b.jpg"], "2026-12-01T00:00:00.000Z");
  await first.markFileDeletionsPublished("2026-12-02T00:00:00.000Z");
  await first.queueFileDeletions(["/api/uploads/cms-assets/a.jpg"], "2026-12-05T00:00:00.000Z");
  const second = new FileDataStore({ dir, seedIfMissing: false });
  assert.deepEqual(await second.listFileDeletions(), [
    { url: "/api/uploads/cms-assets/b.jpg", requestedAt: "2026-12-01T00:00:00.000Z", publishedAt: "2026-12-02T00:00:00.000Z" },
    { url: "/api/uploads/cms-assets/a.jpg", requestedAt: "2026-12-05T00:00:00.000Z" }
  ], "queuing again clears the publish");
  assert.deepEqual((await second.listFileDeletions({ publishedBy: "2026-12-09T00:00:00.000Z" })).map(({ url }) => url), ["/api/uploads/cms-assets/b.jpg"]);
  // A later publish marks only what isn't marked yet.
  await second.markFileDeletionsPublished("2026-12-06T00:00:00.000Z");
  assert.deepEqual((await second.listFileDeletions()).map(({ publishedAt }) => publishedAt), ["2026-12-02T00:00:00.000Z", "2026-12-06T00:00:00.000Z"]);
  // Dropping with a stale time leaves the newer request queued.
  await second.dropFileDeletions([{ url: "/api/uploads/cms-assets/a.jpg", requestedAt: "2026-12-01T00:00:00.000Z" }]);
  await second.dropFileDeletions([{ url: "/api/uploads/cms-assets/b.jpg", requestedAt: "2026-12-01T00:00:00.000Z" }]);
  assert.deepEqual((await first.listFileDeletions()).map(({ url }) => url), ["/api/uploads/cms-assets/a.jpg"]);
  assert.ok(JSON.parse(await readFile(join(dir, ".file-deletions.json"), "utf8")).deletions);

  const requests: Array<{ url: URL; method: string; body: unknown; prefer: string | null }> = [];
  const client = createClient("https://cms-provider.invalid", "local-test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      requests.push({ url: new URL(String(input)), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined, prefer: new Headers(init?.headers).get("prefer") });
      const rows = init?.method === "GET" || !init?.method ? [{ url: "https://cdn.example/a.jpg", requested_at: "2026-12-01T00:00:00+00:00", published_at: "2026-12-02T00:00:00+00:00" }] : [];
      return new Response(JSON.stringify(rows), { headers: { "content-type": "application/json" } });
    } }
  });
  const supabase = new SupabaseDataStore(() => client);
  await supabase.queueFileDeletions(["https://cdn.example/a.jpg", "https://cdn.example/a.jpg"], "2026-12-01T00:00:00.000Z");
  assert.equal(requests[0].url.pathname, "/rest/v1/cms_file_deletions");
  assert.equal(requests[0].url.searchParams.get("on_conflict"), "url");
  assert.match(requests[0].prefer ?? "", /resolution=merge-duplicates/, "a URL queued again takes the new time");
  assert.deepEqual(requests[0].body, [{ url: "https://cdn.example/a.jpg", requested_at: "2026-12-01T00:00:00.000Z", published_at: null }]);

  await supabase.markFileDeletionsPublished("2026-12-02T00:00:00.000Z");
  assert.equal(requests.at(-1)?.method, "PATCH");
  assert.deepEqual(requests.at(-1)?.body, { published_at: "2026-12-02T00:00:00.000Z" });
  assert.equal(requests.at(-1)?.url.searchParams.get("published_at"), "is.null");
  assert.equal(requests.at(-1)?.url.searchParams.get("requested_at"), "lte.2026-12-02T00:00:00.000Z");

  assert.deepEqual(await supabase.listFileDeletions({ publishedBy: "2026-12-09T00:00:00.000Z", limit: 120 }), [
    { url: "https://cdn.example/a.jpg", requestedAt: "2026-12-01T00:00:00.000Z", publishedAt: "2026-12-02T00:00:00.000Z" }
  ]);
  assert.equal(requests.at(-1)?.url.searchParams.get("published_at"), "lte.2026-12-09T00:00:00.000Z");
  assert.equal(requests.at(-1)?.url.searchParams.get("limit"), "120");

  await supabase.listFileDeletions({ urls: ["https://cdn.example/a.jpg", "https://cdn.example/b.jpg"], limit: 1 });
  assert.equal(requests.at(-1)?.url.searchParams.get("url"), "in.(https://cdn.example/a.jpg,https://cdn.example/b.jpg)");
  assert.equal(requests.at(-1)?.url.searchParams.get("limit"), "1");

  // One request for many entries, each matched by its URL and the time that was listed.
  const many = Array.from({ length: 41 }, (_, index) => ({ url: `https://cdn.example/${index}.jpg`, requestedAt: `2026-12-01T00:00:${String(index % 60).padStart(2, "0")}.000Z` }));
  const before = requests.length;
  await supabase.dropFileDeletions(many);
  assert.equal(requests.length - before, 3, "20 entries per request");
  const drop = requests[before];
  assert.equal(drop.method, "DELETE");
  assert.match(drop.url.searchParams.get("or") ?? "", /^\(and\(url\.eq\."https:\/\/cdn\.example\/0\.jpg",requested_at\.eq\."2026-12-01T00:00:00\.000Z"\),and\(/);
});
