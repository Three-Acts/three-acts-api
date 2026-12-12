import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { AuthUser } from "../../domains/auth/index.js";
import type { LocalReleaseAction, LocalReleaseStatus, ReviewedRecord, SitePublishing } from "../../domains/cms-schema/index.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import localRelease from "../../routes/cms/local-release.js";
import publish from "../../routes/cms/publish.js";
import publishing from "../../routes/cms/publishing.js";
import { issueSession } from "../auth/sessions.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { createRecord, getRecord, listPublishedRecords, publishQueued, saveRecord, setPublishStatus, validatedQueue } from "../cms/service.js";
import type { ApiHandler, ApiResponse } from "../http.js";
import { LocalScheduler } from "./local-release.js";
import { buildLocalContent } from "./local-snapshot.js";

const actor: AuthUser = { id: "cms:editor@example.test", email: "editor@example.test", name: "Editor", scope: "cms" };
const day = 86_400_000;
const launch = { action: "schedule", localTime: "2027-01-01T09:00", zone: "Africa/Johannesburg" } as const;

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-01T06:59:00Z") });
  const old = process.env;
  process.env = {
    CMS_LOCAL_SCHEDULE: "1", CMS_DATA_BACKEND: "memory", AUTH_SECRET: "local-release-test-secret-at-least-32", CMS_AUTH_MODE: "env",
    CMS_EDITORS: `${actor.email}:fixture,second@example.test:fixture`
  };
  const store = new MemoryDataStore();
  setDataStoreForTests(store);
  t.after(() => { process.env = old; setDataStoreForTests(undefined); });
  return store;
}

async function call<T>(handler: ApiHandler, body?: unknown, editor: AuthUser | null = actor, expected = 200): Promise<T> {
  let status = 0;
  let result: ApiResponse<T> | undefined;
  await handler({
    method: body ? "POST" : "GET", body, query: {},
    headers: editor ? { authorization: `Bearer ${issueSession(editor).token}` } : {}
  } as unknown as VercelRequest, {
    setHeader() { return this; },
    status(code: number) { status = code; return this; },
    json(value: ApiResponse<T>) { result = structuredClone(value); return this; }
  } as unknown as VercelResponse);
  assert.equal(status, expected, JSON.stringify(result));
  if (expected !== 200) assert.ok(result && !result.ok);
  return result?.ok ? result.data : undefined as T;
}

const request = (command?: LocalReleaseAction) => call<LocalReleaseStatus>(localRelease, command);
async function queue(collectionId = "article-categories", slug = "tea"): Promise<ReviewedRecord> {
  const row = await createRecord(collectionId, collectionId === "articles" ? {
    title: slug, slug, author: "author", excerpt: "Tea", body: "Brew tea.", coverImage: "/tea.jpg", publishedAt: "2026-01-02T03:00:00.000Z"
  } : { name: slug, slug, bio: "Author" });
  const [{ id, modifiedAt }] = await setPublishStatus(collectionId, [row.id], "queued_to_publish");
  return { collectionId, id, modifiedAt };
}

async function schedule(reviewed: ReviewedRecord[], localTime: string = launch.localTime) {
  const { release } = await request({ action: "stage", reviewed });
  assert.equal(release?.status, "staged");
  const approved = await request({ ...launch, localTime, revision: release.revision });
  assert.equal(approved.release?.status, "scheduled");
  return release.revision;
}

test("09:00 Johannesburg promotes only staged articles, keeps their editorial dates and returns the JSON content build", async (t) => {
  fixture(t);
  assert.equal((await call<SitePublishing>(publishing)).localSchedule, true);
  const author = await queue("authors", "author");
  const article = await queue("articles", "reviewed");
  const revision = await schedule([author, article]);
  const later = await queue("articles", "later");
  const preview = await request({ action: "download", revision });
  assert.deepEqual(JSON.parse(preview.artifact!).collections.articles.map(({ id }: { id: string }) => id), [article.id]);
  t.mock.timers.tick(59_999);
  assert.equal((await listPublishedRecords("articles", {})).total, 0);
  assert.equal((await request()).release?.scheduledAt, "2027-01-01T07:00:00.000Z");
  t.mock.timers.tick(1);
  const live = await listPublishedRecords("articles", {});
  assert.equal(live.total, 1);
  assert.equal(live.records[0].values.publishedAt, "2026-01-02T03:00:00.000Z");
  assert.equal((await getRecord("articles", later.id)).publishStatus, "queued_to_publish");
  const result = await request({ action: "download", revision });
  assert.equal(result.release?.status, "built");
  const snapshot = JSON.parse(result.artifact!);
  assert.equal(snapshot.collections.articles.length, 1);
  assert.equal(snapshot.collections.articles[0].id, article.id);
  assert.equal(snapshot.revision, revision);
  assert.equal(snapshot.collections.orders, undefined);
  assert.equal(snapshot.collections.articles[0].liveValues, undefined);
});

test("the local sample site's saved queue can be staged and built without a hosting account", async (t) => {
  fixture(t);
  setDataStoreForTests(new MemoryDataStore(cloneSeedCollections));
  const { queued } = await validatedQueue();
  const reviewed = [...queued].flatMap(([collectionId, rows]) => rows.map(({ id, modifiedAt }) => ({ collectionId, id, modifiedAt })));
  await schedule(reviewed);
  t.mock.timers.tick(60_000);
  assert.equal((await request()).release?.status, "built");
});

test("long waits re-arm against absolute time and cancellation cannot be replayed against another launch", async (t) => {
  fixture(t);
  const row = await queue();
  const previous = await schedule([row]);
  assert.equal((await request({ action: "cancel", revision: previous })).release?.status, "cancelled");
  await schedule([row], "2027-01-31T09:00");
  await call(localRelease, { action: "cancel", revision: previous }, actor, 409);
  for (let i = 0; i < 30; i++) t.mock.timers.tick(day);
  t.mock.timers.tick(59_999);
  assert.equal((await request()).release?.status, "scheduled");
  assert.equal((await getRecord(row.collectionId, row.id)).liveValues, null);
  t.mock.timers.tick(1);
  assert.equal((await request()).release?.status, "built");
});

test("changing one reviewed item stops the whole release before launch and names the original title", async (t) => {
  fixture(t);
  const first = await queue();
  const second = await queue("article-categories", "coffee");
  await schedule([first, second]);
  const original = await getRecord(first.collectionId, first.id);
  await saveRecord(first.collectionId, first.id, { ...original, values: { ...original.values, name: "New" } });
  const release = (await request()).release;
  assert.equal(release?.status, "stale");
  assert.deepEqual(release.changed, ["tea"]);
  t.mock.timers.tick(60_000);
  assert.equal((await getRecord(second.collectionId, second.id)).liveValues, null);
});

test("a withdrawn dependency invalidates the reviewed snapshot at launch, and a later draft cannot supply it", async (t) => {
  fixture(t);
  const author = await queue("authors", "author");
  await publishQueued("authors");
  const article = await queue("articles", "reviewed");
  await schedule([article]);
  await setPublishStatus("authors", [author.id], "not_published");
  t.mock.timers.tick(60_000);
  assert.equal((await request()).release?.status, "stale");
  assert.equal((await listPublishedRecords("articles", {})).total, 0);
  await call(localRelease, { action: "stage", reviewed: [article] }, actor, 400);
});

test("manual publication supersedes a timer without launching a second build", async (t) => {
  fixture(t);
  const row = await queue();
  await schedule([row]);
  const result = await call<{ published: number }>(publish, { reviewed: [row] });
  assert.equal(result.published, 1);
  const published = await getRecord(row.collectionId, row.id);
  await saveRecord(row.collectionId, row.id, { ...published, publishStatus: "draft", values: { ...published.values, name: "New draft" } });
  t.mock.timers.tick(60_000);
  const release = (await request()).release;
  assert.equal(release?.status, "superseded");
  assert.equal(release.publishedAt, "2027-01-01T06:59:00.000Z");
});

test("a new redirect requires fresh review, including when the API wakes after the launch time", async (t) => {
  fixture(t);
  const row = await queue();
  await schedule([row]);
  await createRecord("redirect-rules", { sourcePath: "/outdated", targetUrl: "/latest" });
  t.mock.timers.tick(10 * 60_000);
  assert.equal((await request()).release?.status, "stale");
  assert.equal((await getRecord(row.collectionId, row.id)).liveValues, null);
  const revision = await schedule([row], "2027-01-01T09:10");
  t.mock.timers.tick(60_000);
  const { artifact } = await request({ action: "download", revision });
  assert.equal(JSON.parse(artifact!).redirects[0].targetUrl, "/latest");
});

test("approval rechecks current authority, hosted and anonymous modes fail closed, restart changes instance", async (t) => {
  fixture(t);
  const before = await request();
  await call(localRelease, undefined, null, 403);
  const row = await queue();
  await schedule([row]);
  process.env.CMS_EDITORS = "second@example.test:fixture";
  t.mock.timers.tick(60_000);
  const next = { ...actor, id: "cms:second@example.test", email: "second@example.test" };
  assert.equal((await call<LocalReleaseStatus>(localRelease, undefined, next)).release?.status, "denied");
  assert.equal((await getRecord(row.collectionId, row.id)).liveValues, null);
  setDataStoreForTests(new MemoryDataStore());
  const reset = await call<LocalReleaseStatus>(localRelease, undefined, next);
  assert.notEqual(reset.instance, before.instance);
  assert.equal(reset.release, undefined);
  process.env.CMS_LOCAL_SCHEDULE = "0";
  await call(localRelease, undefined, next, 403);
  process.env.CMS_LOCAL_SCHEDULE = "1";
  process.env.VERCEL = "1";
  await call(localRelease, undefined, next, 503);
});

test("invalid dates, past times, unknown zones, empty and competing reviews cannot displace approval", async (t) => {
  fixture(t);
  await call(localRelease, { action: "stage", reviewed: [] }, actor, 400);
  const reviewed = [await queue()];
  const { release } = await request({ action: "stage", reviewed });
  const command = { ...launch, revision: release!.revision };
  for (const localTime of ["2027-01-01T08:59", "2027-02-30T09:00", "invalid"]) {
    await call(localRelease, { ...command, localTime }, actor, 400);
  }
  await call(localRelease, { ...command, zone: "America/New_York" }, actor, 400);
  await request({ ...command, zone: "UTC" });
  await call(localRelease, { action: "stage", reviewed }, actor, 409);
  assert.equal((await request()).release?.scheduledAt, "2027-01-01T09:00:00.000Z");
  await request({ action: "cancel", revision: command.revision });
});

test("failed local build leaves promoted records live and a retry reads the frozen revision after other edits", async (t) => {
  const store = fixture(t);
  let attempts = 0;
  const service = new LocalScheduler(store, (revision, snapshot) => {
    if (++attempts === 1) throw new Error("Build failed");
    return buildLocalContent(revision, snapshot);
  });
  const row = await queue();
  const { release } = await service.request(actor, { action: "stage", reviewed: [row] });
  const revision = release!.revision;
  await service.request(actor, { ...launch, revision });
  t.mock.timers.tick(60_000);
  assert.equal((await service.request(actor)).release?.status, "build_failed");
  const published = await getRecord(row.collectionId, row.id);
  assert.equal(published.liveValues?.name, "tea");
  await saveRecord(row.collectionId, row.id, { ...published, publishStatus: "draft", values: { ...published.values, name: "Edited" } });
  await service.request(actor, { action: "rebuild", revision });
  const rebuilt = await service.request(actor, { action: "download", revision });
  assert.equal(JSON.parse(rebuilt.artifact!).collections[row.collectionId][0].values.name, "tea");
  assert.equal((await getRecord(row.collectionId, row.id)).values.name, "Edited");
  assert.equal(attempts, 2);
});
