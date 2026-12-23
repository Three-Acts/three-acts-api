import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import { collectionRegistry, type CmsRecord } from "../../domains/cms-schema/index.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { FileDataStore } from "./file-store.js";
import { MemoryDataStore } from "./memory-store.js";
import { setDataStoreForTests } from "./resolve-store.js";
import { createRecord, getRecord, listPublishedRecords, publishQueued, setPublishStatus } from "./service.js";
import { SupabaseDataStore } from "./supabase-store.js";

const categories = "article-categories";
const review = (collectionId: string, { id, modifiedAt }: CmsRecord) => ({ collectionId, id, modifiedAt });

test("selected saved drafts and queued rows are isolated from the rest of the queue across a local restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "selected-publish-"));
  t.after(async () => { setDataStoreForTests(undefined); await rm(dir, { recursive: true, force: true }); });
  setDataStoreForTests(new FileDataStore({ dir }));
  const items = [];
  for (const name of ["draft", "queued", "waiting", "off"]) items.push(await createRecord(categories, { name, slug: name }));
  const [draft] = await setPublishStatus(categories, [items[0].id], "draft");
  const [queued, waiting] = await setPublishStatus(categories, [items[1].id, items[2].id], "queued_to_publish");
  const versions = [review(categories, draft), review(categories, queued)];
  await assert.rejects(publishQueued(undefined, [], "selected"), { code: "validation" });
  await assert.rejects(publishQueued(undefined, [versions[0], versions[0]], "selected"), { code: "validation" });
  for (const invalid of [review(categories, items[3]), { ...versions[1], modifiedAt: "changed" }, { ...versions[1], collectionId: "orders" }]) {
    await assert.rejects(publishQueued(undefined, [versions[0], invalid], "selected"), { code: "conflict" });
  }
  assert.equal((await listPublishedRecords(categories, {})).total, 0);
  assert.deepEqual(await publishQueued(undefined, versions, "selected"), { published: 2 });
  setDataStoreForTests(new FileDataStore({ dir }));
  assert.equal((await listPublishedRecords(categories, {})).total, 2);
  assert.equal((await getRecord(categories, draft.id)).liveValues?.name, "draft");
  assert.deepEqual(await getRecord(categories, waiting.id), waiting);
  await assert.rejects(publishQueued(undefined, versions, "selected"), { code: "conflict" });
  assert.deepEqual(await publishQueued(undefined, [review(categories, waiting)]), { published: 1 });
});

test("a selected slug cannot take a path retained by another draft's live copy", async t => {
  const seed = cloneSeedCollections();
  const [moving, taking] = seed[categories];
  moving.publishStatus = taking.publishStatus = "draft";
  moving.liveValues = { ...moving.values, slug: "harbour" };
  moving.values.slug = "jetty";
  taking.liveValues = null;
  taking.values.slug = "harbour";
  setDataStoreForTests(new MemoryDataStore(() => seed));
  t.after(() => setDataStoreForTests(undefined));
  const first = review(categories, taking);
  await assert.rejects(publishQueued(undefined, [first], "selected"), /must be unique/);
  assert.equal((await getRecord(categories, moving.id)).liveValues?.slug, "harbour");
  assert.deepEqual(await publishQueued(undefined, [first, review(categories, moving)], "selected"), { published: 2 });
});

test("typed links and slug references require a live target or the exact target in the review", async t => {
  const seed = cloneSeedCollections();
  const article = seed.articles[0];
  const author = seed.authors.find(r => r.values.slug === article.values.author)!;
  const study = seed["case-studies"][0];
  const client = seed.clients.find(r => r.id === study.values.client)!;
  for (const row of [article, author, study, client]) {
    row.publishStatus = "draft";
    row.liveValues = null;
  }
  setDataStoreForTests(new MemoryDataStore(() => seed));
  t.after(() => setDataStoreForTests(undefined));
  const a = review("articles", article);
  const b = review("case-studies", study);
  await assert.rejects(publishQueued(undefined, [a], "selected"), /Publish the referenced item/);
  await assert.rejects(publishQueued(undefined, [b], "selected"), /referenced record/);
  assert.deepEqual(await publishQueued(undefined, [a, b, review("authors", author), review("clients", client)], "selected"), { published: 4 });
});

test("the complete reviewed queue checks live slugs and referenced drafts before promoting any row", async t => {
  const seed = cloneSeedCollections();
  const article = seed.articles[0];
  const author = seed.authors.find(r => r.values.slug === article.values.author)!;
  author.liveValues = null;
  author.publishStatus = "draft";
  article.publishStatus = "queued_to_publish";
  // A newly chosen author: one that is live that way already keeps publishing.
  article.liveValues = { ...article.values, author: "someone-else" };
  const [moving, taking] = seed[categories];
  moving.publishStatus = "draft";
  moving.liveValues = { ...moving.values, slug: "retained" };
  moving.values.slug = "renamed";
  taking.publishStatus = "queued_to_publish";
  taking.liveValues = null;
  taking.values.slug = "retained";
  const store = new MemoryDataStore(() => ({
    articles: [article], authors: [author], [categories]: [moving, taking]
  }));
  setDataStoreForTests(store);
  t.after(() => setDataStoreForTests(undefined));
  const a = review("articles", article);
  const b = review(categories, taking);
  await assert.rejects(publishQueued(undefined, [a, b]), new RegExp(`Author “${article.values.author}” on “${article.values.title}” isn't on the site\\. Publish the referenced item`));
  const [waiting] = await setPublishStatus("articles", [article.id], "draft");
  await assert.rejects(publishQueued(undefined, [b]), /must be unique/);
  assert.deepEqual(await getRecord("articles", article.id), waiting);
  assert.deepEqual(await getRecord(categories, taking.id), taking);
});

test("persistent selected promotion passes registry projections and a pinned revision only", async () => {
  const revision = "f141b254-934d-46cf-8f87-ae3940c3c235";
  const queues = { articles: [{ id: "row", modifiedAt: "2026-12-01T10:00:00Z" }] };
  const article = collectionRegistry.find(c => c.id === "articles")!;
  for (const status of [200, 409, 423, 503]) {
    const client = createClient("https://cms-provider.invalid", "test", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (url, init) => {
        assert.equal(new URL(String(url)).pathname, "/rest/v1/rpc/cms_apply_selection");
        const body = JSON.parse(String(init?.body));
        assert.equal(body.live_revision, revision);
        assert.deepEqual(body.queues, queues);
        assert.equal(body.columns_by_table.articles.coverImage, "cover_image");
        assert.equal(body.content, undefined);
        return Response.json(status === 200 ? { published: 1, revision } : { code: "PT" + status }, { status });
      } }
    });
    const store = new SupabaseDataStore(() => client);
    const result = store.publishSelected([article], queues, revision);
    if (status === 200) assert.deepEqual(await result, { published: 1, revision });
    else await assert.rejects(result, { code: status === 503 ? "unavailable" : "conflict" });
  }
});
