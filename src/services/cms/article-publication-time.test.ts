import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { toArticle } from "../../contracts/content/mappers.js";
import { collectionRegistry, type CmsRecord } from "../../domains/cms-schema/index.js";
import { FileDataStore } from "./file-store.js";
import { MemoryDataStore } from "./memory-store.js";

const articles = collectionRegistry.find(collection => collection.id === "articles")!;
const firstDate = "2026-09-06T10:00:00Z";
const original: CmsRecord = {
  id: "one", createdAt: "2026-09-01T10:00:00Z", modifiedAt: "2026-09-28T10:00:00Z", publishStatus: "published",
  values: { title: "Launch", slug: "launch", publishedAt: firstDate }
};
const seed = () => ({ articles: [{ ...original, liveValues: original.values }] });

for (const backend of ["memory", "file"]) {
  test(`${backend} keeps article dates across drafts and advances them only on selected or full publication`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "article-live-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    let store = backend === "memory" ? new MemoryDataStore(seed) : new FileDataStore({ dir, loadSeed: seed });
    const live = async () => toArticle((await store.listLiveRecords(articles, {})).records[0])!;
    const before = await live();
    assert.equal(before.updatedAt, original.modifiedAt);
    const draft = await store.updateRecord(articles, { ...original, values: { ...original.values, title: "Draft headline" } });
    assert.ok(draft && draft !== "conflict" && draft.publishStatus === "draft");
    assert.notEqual(draft.modifiedAt, before.updatedAt);
    if (backend === "file") store = new FileDataStore({ dir });
    assert.deepEqual(await live(), before);

    await store.publishSelected([articles], { articles: [{ id: draft.id, modifiedAt: draft.modifiedAt }] });
    const first = await live();
    assert.equal(first.title, "Draft headline");
    assert.equal(first.publishedAt, firstDate);
    assert.ok(Date.parse(first.updatedAt) > Date.parse(draft.modifiedAt));
    const [queued] = await store.setPublishStatus(articles, [draft.id], "queued_to_publish");
    const saved = await store.updateRecord(articles, { ...queued, values: { ...queued.values, title: "Next release" } });
    assert.ok(saved && saved !== "conflict");
    if (backend === "file") store = new FileDataStore({ dir });
    assert.deepEqual(await live(), first);

    await store.publishQueued(articles);
    const second = await live();
    assert.equal(second.title, "Next release");
    assert.equal(second.publishedAt, firstDate);
    assert.ok(Date.parse(second.updatedAt) > Date.parse(saved.modifiedAt));
    assert.equal((await store.listVersions(articles, draft.id, { offset: 0, limit: 10 })).length, 2);
    assert.ok(!JSON.stringify((await store.listRecords(articles, {})).records).includes("publicationTimes"));
  });
}

test("legacy article drafts use the live publication date instead of the working version time", async () => {
  const store = new MemoryDataStore(() => ({
    articles: [{ ...original, publishStatus: "draft", liveValues: original.values, values: { ...original.values, publishedAt: "2026-10-31" } }]
  }));
  const [live] = (await store.listLiveRecords(articles, {})).records;
  assert.equal(live.modifiedAt, firstDate);
});
