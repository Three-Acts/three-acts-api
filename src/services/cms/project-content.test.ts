import assert from "node:assert/strict";
import test from "node:test";
import { sampleAgency } from "../../domains/agency/sample.js";
import { setAgencyStoreForTests } from "../agency/service.js";
import { MemoryAgencyStore } from "../agency/store.js";
import { siteKey, withWorkspace } from "../workspaces.js";
import { MemoryDataStore } from "./memory-store.js";
import { listProjectPublishedRecords, requireUnboundContentSite, sharedContentRevision, sharedReadersReady } from "./project-content.js";
import { collectDeletedFiles } from "./service.js";
import { getDataStore, setDataStoreForTests } from "./resolve-store.js";

test("a portal tracks the designated source's revision, media fields and retirement", async (t) => {
  const doc = sampleAgency();
  const workspace = doc.workspaces.find(({ key }) => key === "cedar-house")!;
  const source = workspace.sites.find(({ slug }) => slug === "shop")!;
  const portal = workspace.sites.find(({ slug }) => slug === "journal")!;
  const project = { key: "retail", name: "Retail", createdAt: source.createdAt };
  source.projectKey = project.key;
  portal.projectKey = project.key;
  workspace.projects = [project];
  const env = process.env;
  process.env = {
    NODE_ENV: "test", AGENCY_STORE: "memory",
    WORKSPACE_CEDAR_HOUSE__PROJECT_RETAIL_SHARED_CONTENT: JSON.stringify({ sourceSite: source.slug, collections: ["articles"] })
  };
  setAgencyStoreForTests(new MemoryAgencyStore(doc));
  const publishedCover = "https://media.example.test/cedar-house/sites/shop/cover.webp";
  setDataStoreForTests(new MemoryDataStore(() => ({
    articles: [{
      id: "article", createdAt: source.createdAt, modifiedAt: source.createdAt, publishStatus: "draft",
      values: { coverImage: "https://media.example.test/cedar-house/sites/shop/unpublished.webp" },
      liveValues: { coverImage: publishedCover }
    }]
  })));
  t.after(() => {
    process.env = env;
    setDataStoreForTests(undefined);
    setAgencyStoreForTests(undefined);
  });

  assert.throws(() => requireUnboundContentSite(workspace, source), { code: "project_content_bound" });
  assert.doesNotThrow(() => requireUnboundContentSite(workspace, portal));
  const headers = { "x-workspace": workspace.key, "x-site": portal.slug };
  await withWorkspace({ headers }, true, async () => {
    const page = await listProjectPublishedRecords("articles", {});
    assert.equal(page.sourceSite, "shop");
    assert.equal(page.records[0]?.values.coverImage, publishedCover);
    assert.ok(page.mediaFields.includes("coverImage"));
    assert.ok(!page.mediaFields.includes("title"));

    let revision = "first-revision";
    const read = async () => {
      assert.equal(siteKey(), "cedar-house/shop");
      return revision;
    };
    assert.deepEqual(await sharedContentRevision(read), { sourceSite: "shop", revision });
    revision = "second-revision";
    assert.deepEqual(await sharedContentRevision(read), { sourceSite: "shop", revision });
    assert.equal(siteKey(), "cedar-house/journal");
  });
  await withWorkspace({ headers: { ...headers, "x-site": source.slug } }, true, async () => {
    assert.equal(await sharedContentRevision(async () => assert.fail("no self-dependency")), undefined);
    assert.equal(await sharedReadersReady(async () => false), false);
    assert.equal(await sharedReadersReady(async () => { throw new Error("service unavailable"); }), false);
    assert.equal(await sharedReadersReady(async (site) => {
      assert.equal(siteKey(), "cedar-house/journal");
      return site === source.slug;
    }), true);
    const now = new Date().toISOString();
    const store = getDataStore();
    await store.queueFileDeletions([publishedCover], now);
    await store.markFileDeletionsPublished(now);
    assert.deepEqual(await collectDeletedFiles(now), { deleted: 0, kept: 1, failed: 0 });
    assert.equal((await store.listFileDeletions()).length, 1);
  });
  delete process.env.WORKSPACE_CEDAR_HOUSE__PROJECT_RETAIL_SHARED_CONTENT;
  assert.doesNotThrow(() => requireUnboundContentSite(workspace, source));
});
