import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import { MemoryDataStore } from "./memory-store.js";
import { setDataStoreForTests } from "./resolve-store.js";
import { createRecord, getRecord, publishQueued, setPublishStatus } from "./service.js";
import type { PublicationQueues } from "./store.js";
import { SupabaseDataStore } from "./supabase-store.js";

const collectionId = "article-categories";
const revision = "4df85802-5762-4cf7-b545-fcea46a1499c";

async function queue(slug: string) {
  const record = await createRecord(collectionId, { name: "Review", slug });
  const [{ id, modifiedAt }] = await setPublishStatus(collectionId, [record.id], "queued_to_publish");
  return { collectionId, id, modifiedAt };
}

test("publication rejects missing, changed, added, duplicated and substituted versions before promoting any record", async (t) => {
  setDataStoreForTests(new MemoryDataStore());
  t.after(() => setDataStoreForTests(undefined));
  const first = await queue("first");
  const second = await queue("second");
  for (const reviewed of [
    [first],
    [first, { ...second, modifiedAt: "2025-01-01T00:00:00Z" }],
    [first, second, { ...second, id: "removed" }],
    [first, { ...second, collectionId: "articles" }],
    [first, { ...second, id: "substitute" }]
  ]) {
    await assert.rejects(publishQueued(collectionId, reviewed), { code: "conflict" });
  }
  await assert.rejects(publishQueued(collectionId, [first, first]), { code: "validation" });
  assert.equal((await getRecord(collectionId, first.id)).liveValues, null);
  assert.equal((await getRecord(collectionId, second.id)).liveValues, null);
  assert.deepEqual(await publishQueued(collectionId, [second, first]), { published: 2 });
  await assert.rejects(publishQueued(collectionId, [second, first]), { code: "conflict" });
});

test("the persistent publish path takes one registry-derived snapshot including empty collections", async (t) => {
  const calls: PublicationQueues[] = [];
  class AtomicStore extends MemoryDataStore {
    async publishReviewed(queues: PublicationQueues) {
      calls.push(queues);
      return { published: 1, revision };
    }
    override async publishQueued(): Promise<number> {
      throw new Error("Individual promotion is unsafe on a persistent store.");
    }
  }
  setDataStoreForTests(new AtomicStore());
  t.after(() => setDataStoreForTests(undefined));
  const reviewed = await queue("reviewed");
  assert.deepEqual(await publishQueued(undefined, [reviewed]), { published: 1, revision });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].article_categories, [{ id: reviewed.id, modifiedAt: reviewed.modifiedAt }]);
  assert.deepEqual(calls[0].articles, []);
  assert.ok(!Object.hasOwn(calls[0], "orders"));
});

test("Supabase compares the approved queue at write time and refuses stale or unavailable promotion", async () => {
  const queues = { articles: [{ id: "row", modifiedAt: "2026-10-13T12:00:00.000123+00:00" }] };
  for (const status of [200, 409, 503]) {
    const client = createClient("https://cms-provider.invalid", "local-test-key", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (url, init) => {
        assert.equal(new URL(String(url)).pathname, "/rest/v1/rpc/cms_publish_reviewed_at");
        assert.deepEqual(JSON.parse(String(init?.body)), { queues, live_revision: revision });
        return Response.json(status === 200 ? { published: 1, revision } : { code: "PT" + status }, { status });
      } }
    });
    const store = new SupabaseDataStore(() => client);
    if (status === 200) assert.deepEqual(await store.publishReviewed(queues, revision), { published: 1, revision });
    else await assert.rejects(store.publishReviewed(queues, revision), { status, code: status === 409 ? "conflict" : "unavailable" });
  }
});
