import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import handler from "../../../api/index.js";
import { listRecordsQuery, type CmsRecord, type ListRecordsOptions, type ListRecordsResult } from "../../domains/cms-schema/index.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { MemoryDataStore } from "../../services/cms/memory-store.js";
import { pageArticles } from "../../services/cms/article-page.js";
import { setDataStoreForTests } from "../../services/cms/resolve-store.js";

test("editorial ordering keeps ties stable across pages and invalid dates last", () => {
  const row = (id: string, title: string, createdAt: string): CmsRecord => ({
    id, createdAt, modifiedAt: "2026-01-01", publishStatus: "draft", values: { title, featured: true, category: "guide" }
  });
  const records = [row("a", "Article 10", "unknown"), row("b", "Article 2", "2025-12-01"), row("c", "Article 2", "2025-12-01")];
  for (const key of ["title", "createdAt"]) {
    const sort = { key, direction: key === "title" ? "asc" as const : "desc" as const };
    assert.deepEqual([0, 1, 2].map((offset) => pageArticles(records, { limit: 1, offset, sort }).records[0].id), ["b", "c", "a"]);
  }
  assert.equal(pageArticles(records, { search: "true" }).total, 0);
  assert.equal(pageArticles(records, { search: "2 guide" }).total, 0);
  assert.equal(records[0].id, "a");
});

test("local editorial page filters working records globally and never changes ordinary reads", async (t) => {
  const env = process.env;
  process.env = {
    NODE_ENV: "test", CMS_AUTH_MODE: "open", AUTH_SECRET: "local-articles-auth-secret",
    CMS_WORKSPACES: JSON.stringify([{ slug: "alpha", name: "Example", members: ["editor@example.test"] }])
  };
  const seed = cloneSeedCollections();
  const articles = seed.articles;
  const oldest = [...articles].sort((a, b) => a.modifiedAt.localeCompare(b.modifiedAt))[0];
  Object.assign(oldest.values, { title: "Outside 15 / 100% _ ☃", readingTime: 73975, author: "unique-author" });
  oldest.publishStatus = "draft";
  seed.authors.unshift({ ...oldest, id: "unique-author", values: { slug: "unique-author", name: "Léa de Vries" } });
  const store = new MemoryDataStore(() => seed);
  setDataStoreForTests(store);
  const reads: ListRecordsOptions[] = [];
  const read = store.listRecords.bind(store);
  t.mock.method(store, "listRecords", (...args: Parameters<typeof read>) => {
    if (args[0].id === "articles") reads.push(args[1]);
    return read(...args);
  });
  const api = createServer(handler);
  t.after(() => {
    api.close();
    process.env = env;
    setDataStoreForTests(undefined);
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const base = "http://127.0.0.1:" + (api.address() as AddressInfo).port;
  const signIn = await fetch(base + "/api/auth/sign-in", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope: "cms", email: "editor@example.test", password: "local" })
  });
  const headers = { "X-Workspace": "alpha", Authorization: "Bearer " + (await signIn.json()).data.token };
  const url = base + "/api/cms/collections/articles/records";
  const query = async (options: ListRecordsOptions = {}): Promise<ListRecordsResult> => {
    const response = await fetch(url + listRecordsQuery({ articlePage: true, limit: 15, ...options }), { headers });
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };
  const first = await query();
  assert.equal(first.records.length, 15);
  assert.equal(first.total, articles.length);
  assert.equal(first.articleCount, articles.length);
  assert.equal(first.records.some((record) => record.id === oldest.id), false);
  assert.deepEqual(reads.map((request) => request.limit), [15]);
  for (const search of [" 100% _ ☃ ", "LÉA DE VRIES", "73975"]) {
    const result = await query({ search, publishStatus: "draft" });
    assert.deepEqual(result.records.map((record) => record.id), [oldest.id]);
    assert.equal(result.total, 1);
    assert.equal(result.articleCount, articles.length);
    assert.equal((await query({ search, publishStatus: "published" })).total, 0);
  }
  const byTitle = { key: "title", direction: "asc" } as const;
  const result = await query({ sort: byTitle });
  const all: CmsRecord[] = [];
  for (let offset = 0; offset < result.total; offset += 15) all.push(...(await query({ sort: byTitle, offset })).records);
  assert.equal(new Set(all.map((row) => row.id)).size, articles.length);
  const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  const ordinary = await query({ articlePage: false, limit: undefined });
  assert.equal(ordinary.articleCount, undefined);
  const title = (record: CmsRecord) => String(record.values.title || "Untitled");
  const sorted = ordinary.records.sort((a, b) => collator.compare(title(a), title(b)));
  assert.deepEqual(all.map((row) => row.id), sorted.map((row) => row.id));
  assert.equal((await fetch(url + "?articlePage=1&limit=-2", { headers })).status, 400);
  assert.equal((await fetch(url + "?publishStatus=invalid", { headers })).status, 400);
  assert.equal((await fetch(url + "?articlePage=1", { headers: { "X-Workspace": "alpha" } })).status, 401);
});
