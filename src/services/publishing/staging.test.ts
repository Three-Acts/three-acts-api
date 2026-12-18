import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import handler from "../../../api/index.js";
import type { CmsRecord } from "../../domains/cms-schema/index.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { getRecord, listPublishedRecords, setPublishStatus } from "../cms/service.js";
import { withWorkspace } from "../workspaces.js";
import { readStaging, stageReviewed } from "./staging.js";

const collectionId = "article-categories";
const modifiedAt = "2026-12-10T11:00:00Z";
const secret = "fixture-test-website-stage-build-credential";
const liveRevision = "7352bd9a-0165-48bd-9e1d-a2ed28164b5d";

const record = (id: string, publishStatus: CmsRecord["publishStatus"], live?: string): CmsRecord => ({
  id, publishStatus, createdAt: modifiedAt, modifiedAt,
  values: { name: id, slug: id, extra: "private" },
  liveValues: live ? { name: live, slug: id, extra: "private" } : null
});

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

test("staging snapshots hold reviewed and live content only, with a site-specific build credential", async (t) => {
  const original = process.env;
  t.after(() => { process.env = original; setDataStoreForTests(undefined); });
  let staged: Awaited<ReturnType<typeof readStaging>> | undefined;
  let rejectConcurrentEdit = false;
  let writes = 0;
  const db = await listen(t, createServer(async (req, res) => {
    const path = req.url?.split("?")[0];
    res.setHeader("content-type", "application/json");
    if (path === "/rest/v1/cms_publication") return res.end(JSON.stringify({ revision: liveRevision }));
    if (path === "/rest/v1/rpc/cms_apply_selection") {
      let text = "";
      for await (const chunk of req) text += chunk;
      const { queues, live_revision, content } = JSON.parse(text);
      assert.equal(live_revision, liveRevision);
      assert.deepEqual(queues, { article_categories: [{ id: "unreleased", modifiedAt }] });
      staged = content;
      return res.end(JSON.stringify({ published: 1, revision: content.revision }));
    }
    if (path === "/rest/v1/rpc/cms_stage_reviewed") {
      let text = "";
      for await (const chunk of req) text += chunk;
      const { queues, live_revision, content } = JSON.parse(text);
      assert.equal(live_revision, liveRevision);
      assert.ok(Array.isArray(queues.articles));
      assert.equal(queues.article_categories.length, 2);
      assert.equal(queues.orders, undefined);
      if (rejectConcurrentEdit) return res.writeHead(409).end(JSON.stringify({ code: "PT409" }));
      writes++;
      staged = content;
      return res.writeHead(204).end();
    }
    if (path === "/rest/v1/cms_staging_content") return res.end(JSON.stringify(staged ? [{ snapshot: staged }] : []));
    return res.writeHead(500).end();
  }));
  const siteHeaders = { "x-workspace": "alpha", "x-site": "blog" };
  process.env = {
    NODE_ENV: "test",
    CMS_WORKSPACES: JSON.stringify([{ slug: "alpha", name: "Alpha", members: [], sites: [
      { slug: "main", name: "Main" }, { slug: "blog", name: "Journal" }
    ] }]),
    WORKSPACE_ALPHA__SITE_BLOG_SUPABASE_URL: db,
    WORKSPACE_ALPHA__SITE_BLOG_SUPABASE_SERVICE_ROLE_KEY: "fake-role",
    WORKSPACE_ALPHA__SITE_BLOG_PLATFORM_FEATURES: "",
    WORKSPACE_ALPHA__SITE_BLOG_STAGING_CONTENT_SECRET: secret,
    WORKSPACE_ALPHA_STAGING_CONTENT_SECRET: "different-site-staging-build-credential"
  };
  setDataStoreForTests(new MemoryDataStore(() => ({
    [collectionId]: [
      record("rewrite", "queued_to_publish", "previous"), record("new", "queued_to_publish"),
      record("working", "draft", "public"), record("unreleased", "draft"), record("removed", "not_published"),
      record("unchanged", "published", "unchanged")
    ],
    orders: [record("private", "published", "private")],
    products: [record("disabled", "published", "disabled")],
    "redirect-rules": [{ ...record("rule", "not_published"), values: { sourcePath: "/old", targetUrl: "/new", statusCode: 308, permanent: false } }]
  })));
  const api = await listen(t, createServer(handler));
  const read = (credential = secret, site = "blog") => fetch(api + "/api/site/staging", {
    headers: { ...siteHeaders, "x-site": site, "x-staging-secret": credential }
  });
  assert.equal((await read("")).status, 401);
  assert.equal((await read(secret.replace("stage", "wrong"))).status, 401);
  assert.equal((await read(secret, "main")).status, 401);
  assert.equal((await read()).status, 404);
  await withWorkspace({ headers: siteHeaders }, true, async () => {
    const reviewed = ["new", "rewrite"].map((id) => ({ collectionId, id, modifiedAt }));
    await assert.rejects(stageReviewed(reviewed.slice(1)), { code: "conflict" });
    await assert.rejects(stageReviewed(Array(3001).fill(reviewed[0])), { status: 413 });
    rejectConcurrentEdit = true;
    await assert.rejects(stageReviewed(reviewed), { code: "conflict" });
    rejectConcurrentEdit = false;
    assert.equal(writes, 0);
    const previous = await listPublishedRecords(collectionId, {});
    const { published, revision } = await stageReviewed(reviewed);
    assert.equal(published, 2);
    assert.notEqual(revision, liveRevision);
    assert.equal(writes, 1);
    assert.deepEqual(await listPublishedRecords(collectionId, {}), previous);
    assert.equal((await getRecord(collectionId, "new")).publishStatus, "queued_to_publish");
    await setPublishStatus(collectionId, ["new"], "draft");
    const response = await read();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const snapshot = (await response.json()).data as Awaited<ReturnType<typeof readStaging>>;
    assert.equal(snapshot.site, "alpha/blog");
    assert.equal(snapshot.revision, revision);
    assert.deepEqual(snapshot.redirects, [{ sourcePath: "/old", targetUrl: "/new", statusCode: 308, permanent: true }]);
    assert.deepEqual(snapshot.collections[collectionId].map((r) => r.values.name), ["new", "rewrite", "unchanged", "public"]);
    assert.ok(snapshot.collections[collectionId].every((r) => r.publishStatus === "published" && !r.liveValues));
    assert.deepEqual(snapshot.collections.products, undefined);
    assert.deepEqual(snapshot.collections.orders, undefined);
    assert.doesNotMatch(JSON.stringify(snapshot), /private|previous|secret/);
    const subset = await stageReviewed([{ collectionId, id: "unreleased", modifiedAt }], "selected");
    assert.equal(subset.published, 1);
    const selected = await readStaging();
    assert.equal(selected.revision, subset.revision);
    assert.deepEqual(selected.collections[collectionId].map(row => row.values.name), ["previous", "unchanged", "unreleased", "public"]);
    assert.deepEqual(await listPublishedRecords(collectionId, {}), previous);
    assert.equal((await getRecord(collectionId, "rewrite")).publishStatus, "queued_to_publish");
    assert.equal((await getRecord(collectionId, "unreleased")).publishStatus, "draft");
    if (staged) staged.site = "alpha/main";
    assert.equal((await read()).status, 503);
  });
});
