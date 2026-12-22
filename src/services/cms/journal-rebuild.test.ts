import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { SAMPLE_PEOPLE, sampleAgency } from "../../domains/agency/sample.js";
import { setAgencyStoreForTests } from "../agency/service.js";
import { MemoryAgencyStore } from "../agency/store.js";
import { siteKey, withWorkspace } from "../workspaces.js";
import { buildRevision, samePublication } from "../publishing/revision.js";
import { MemoryDataStore } from "./memory-store.js";
import { setDataStoreForTests } from "./resolve-store.js";
import { deleteRecord, getRecord, publishQueued, saveRecord, setPublishStatus } from "./service.js";
import { rebuildJournalReaders } from "./journal-rebuild.js";
import {
  journalCollections, listProjectPublishedRecords, projectSharing, requireUnboundContentSite, selectedJournalSource, sharedContentRevision
} from "./project-content.js";

const setting = "WORKSPACE_CEDAR_HOUSE__PROJECT_NEWS_SHARED_CONTENT";
const binding = { sourceSite: "shop", collections: [...journalCollections, "products", "customers"], journalReaders: ["journal"] };

function fixture(t: TestContext) {
  const doc = sampleAgency();
  const workspace = doc.workspaces.find(({ key }) => key === "cedar-house")!;
  const project = { key: "news", name: "News", createdAt: workspace.createdAt };
  workspace.projects = [project];
  for (const site of workspace.sites) {
    if (site.slug !== "main") site.projectKey = project.key;
    if (site.slug === "careers") site.features = [];
  }
  const env = process.env;
  process.env = { NODE_ENV: "test", AGENCY_STORE: "memory", [setting]: JSON.stringify(binding) };
  const createdAt = workspace.createdAt;
  const row = { createdAt, modifiedAt: createdAt, publishStatus: "published" as const };
  const author = { name: "Writer", slug: "writer", bio: "Our editor." };
  const topic = { name: "Events", slug: "events" };
  const post = {
    title: "Opening day", slug: "opening", author: "writer", category: "events", excerpt: "At the studio",
    body: "Doors open at noon.", publishedAt: createdAt, coverImage: "https://media.example.test/cedar-house/sites/shop/image.webp"
  };
  setDataStoreForTests(new MemoryDataStore(() => ({
    authors: [{ ...row, id: "author", values: author, liveValues: author }],
    "article-categories": [{ ...row, id: "topic", values: topic, liveValues: topic }],
    articles: [{ ...row, id: "article", publishStatus: "queued_to_publish", values: post, liveValues: null }]
  })));
  setAgencyStoreForTests(new MemoryAgencyStore(doc));
  t.after(() => {
    setAgencyStoreForTests(undefined);
    setDataStoreForTests(undefined);
    process.env = env;
  });
  const inSite = <T>(slug: string, run: () => Promise<T>) =>
    Promise.resolve(withWorkspace({ headers: { "x-workspace": workspace.key, "x-site": slug } }, true, run));
  const map = (personId: string) => projectSharing(doc, personId, workspace.key, project.key);
  return { inSite, workspace, map };
}

test("the admin map shows effective access separately from selected journals and rejects unsafe bindings", async (t) => {
  const { map, workspace, inSite } = fixture(t);
  await assert.rejects(map(SAMPLE_PEOPLE.daniel.id), { status: 404 });
  await assert.rejects(map(SAMPLE_PEOPLE.sofia.id), { status: 404 });
  const view = await map(SAMPLE_PEOPLE.hannah.id);
  assert.deepEqual(view?.source, { name: "Shop", slug: "shop" });
  assert.deepEqual(view?.readers.map(({ slug, journal }) => [slug, journal]), [["careers", false], ["journal", true]]);
  assert.equal(view?.readers[0].collectionIds.includes("products"), false);
  assert.equal(view?.readers[1].collectionIds.includes("products"), true);
  assert.doesNotMatch(JSON.stringify(view), /customers|siteUrl|password|main|@/);
  assert.throws(() => requireUnboundContentSite(workspace, workspace.sites.find((site) => site.slug === "journal")!), { status: 409 });
  await assert.rejects(inSite("main", () => listProjectPublishedRecords("articles", {})), { status: 404 });
  await inSite("careers", async () => assert.equal(selectedJournalSource(), undefined));
  await inSite("journal", async () => {
    assert.equal(selectedJournalSource(), "shop");
    const sharedContent = await sharedContentRevision(async () => "snapshot");
    const reader = { site: siteKey(), revision: "reader", featureDigest: "features", sharedContent };
    const before = { ...reader, sharedContent: { sourceSite: "shop", revision: "snapshot" } };
    assert.notEqual(buildRevision(reader), buildRevision(before));
    assert.equal(samePublication(reader, before), false);
    assert.equal(samePublication(before, reader), false);
  });
  for (const override of [{ journalReaders: ["main"] }, { journalReaders: ["shop"] }, { collections: ["articles"] }]) {
    process.env[setting] = JSON.stringify({ ...binding, ...override });
    await assert.rejects(map(SAMPLE_PEOPLE.hannah.id), { code: "project_content_unconfigured" });
  }
  delete process.env[setting];
  assert.equal(await map(SAMPLE_PEOPLE.hannah.id), null);
});

test("overlapping releases share the pending reader request, and failed readers can be rebuilt", async (t) => {
  const { inSite } = fixture(t);
  process.env[setting] = JSON.stringify({ ...binding, journalReaders: ["careers", "journal"] });
  const destinations: string[] = [];
  const dispatch = async () => {
    destinations.push(siteKey());
    return siteKey() !== "cedar-house/careers";
  };
  await inSite("shop", async () => {
    const outcomes = await Promise.all(journalCollections.map((group) => rebuildJournalReaders([group], dispatch)));
    assert.deepEqual(outcomes, Array(3).fill([{ name: "Careers", slug: "careers" }]));
    assert.deepEqual(destinations.sort(), ["cedar-house/careers", "cedar-house/journal"]);
    assert.deepEqual(await rebuildJournalReaders(["articles"], async () => true), []);
    assert.deepEqual(await rebuildJournalReaders(["products"], dispatch), []);
    assert.equal(siteKey(), "cedar-house/shop");
  });
  await inSite("journal", async () => assert.deepEqual(await rebuildJournalReaders(["articles"], dispatch), []));
  assert.equal(destinations.length, 2);
});

test("publish, update and every live withdrawal rebuild only the opted-in journal", async (t) => {
  const { inSite } = fixture(t);
  const prefix = "WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_";
  const hook = "https://api.vercel.com/v1/integrations/deploy/prj_example/fixture";
  const calls: string[] = [];
  let accepted = true;
  process.env[prefix + "VERCEL_DEPLOY_HOOK_URL"] = hook;
  process.env[prefix + "VERCEL_PROJECT_ID"] = "prj_example";
  process.env[prefix + "VERCEL_TOKEN"] = "fixture";
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (new URL(url).pathname === "/v9/projects/prj_example") return Response.json({ id: "prj_example", name: "journal" });
    if (url.includes("/v9/projects/prj_example/domains")) return Response.json({ domains: [{ name: "journal.example.test", verified: true }] });
    if (url.includes("/config?")) return Response.json({ misconfigured: false });
    if (url.includes("/v6/deployments?")) return Response.json({ deployments: [] });
    assert.equal(url, hook);
    assert.equal(init?.method, "POST");
    calls.push(siteKey());
    return Response.json({}, { status: accepted ? 200 : 502 });
  });
  const read = () => inSite("journal", () => listProjectPublishedRecords("articles", {}));
  const publish = () => publishQueued("articles");
  const queue = () => setPublishStatus("articles", ["article"], "queued_to_publish");
  await inSite("shop", async () => {
    assert.equal((await read()).total, 0);
    await setPublishStatus("authors", ["author"], "queued_to_publish");
    await setPublishStatus("article-categories", ["topic"], "queued_to_publish");
    const burst = await Promise.all(journalCollections.map((collection) => publishQueued(collection)));
    assert.deepEqual(burst, [{ published: 1 }, { published: 1 }, { published: 1 }]);
    assert.deepEqual(calls, ["cedar-house/journal"]);
    const live = await getRecord("articles", "article");
    const draft = await saveRecord("articles", "article", { ...live, values: { ...live.values, title: "Updated" } });
    assert.equal((await read()).records[0].values.title, "Opening day");
    assert.equal(calls.length, 1);
    await queue();
    await publish();
    assert.equal((await read()).records[0].values.title, "Updated");
    const report = t.mock.fn();
    const failures = [{ name: "Journal", slug: "journal" }];
    accepted = false;
    await saveRecord("articles", "article", { ...draft, publishStatus: "not_published" }, undefined, report);
    assert.deepEqual(report.mock.calls[0].arguments, [failures]);
    assert.equal((await read()).total, 0);
    assert.equal(calls.length, 3);
    await queue();
    accepted = true;
    await publish();
    accepted = false;
    await setPublishStatus("articles", ["article"], "not_published", report);
    assert.deepEqual(report.mock.calls[1].arguments, [failures]);
    assert.equal((await read()).total, 0);
    assert.equal(calls.length, 5);
    await queue();
    assert.deepEqual(await publish(), { published: 1, journalRebuildFailures: failures });
    assert.equal((await read()).total, 1);
    await deleteRecord("articles", "article", report);
    assert.deepEqual(report.mock.calls[2].arguments, [failures]);
    assert.equal(report.mock.callCount(), 3);
    assert.equal((await read()).total, 0);
    assert.deepEqual(calls, Array(7).fill("cedar-house/journal"));
  });
});
