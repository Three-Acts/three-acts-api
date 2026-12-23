import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import { planRedirects, toArticle, type RedirectRule } from "../../contracts/content/index.js";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { seedRecord } from "../../domains/cms-schema/seed/index.js";
import { MemoryDataStore } from "./memory-store.js";
import { FileDataStore } from "./file-store.js";
import { createSlugRedirect, liveRedirects } from "./redirects.js";
import { setDataStoreForTests } from "./resolve-store.js";
import { createRecord, getRecord, importRecords, importUpdates, listPublishedRecords, listRecords, publishQueued, saveRecord, setPublishStatus, validatedQueue } from "./service.js";
import { SupabaseDataStore } from "./supabase-store.js";

const redirects = "redirect-rules";
const rule = (sourcePath: string, targetUrl: string): RedirectRule => ({ sourcePath, targetUrl, statusCode: 301, permanent: true });
const authors = [seedRecord({ id: "editor", createdAt: "2026-10-01T00:00:00Z", values: { name: "Editor", slug: "editor" } })];
const article = (slug: string) => seedRecord({
  id: slug, createdAt: "2026-10-01T00:00:00Z",
  values: { title: "Moving " + slug, slug, body: "Content", excerpt: "Example", author: "editor", coverImage: "https://images.example/a.jpg", publishedAt: "2026-10-02T00:00:00Z" }
});

test("site graph follows local relative and absolute destinations and reports only the cycle", () => {
  const site = "https://journal.example";
  const path = [rule("legacy", "/about"), rule("/about/", "/studio?campaign=first"), rule("studio", "contact#us")];
  assert.throws(() => planRedirects([...path, rule("/contact", site + "/%61bout/")], [], site), /\/about → \/studio → \/contact → \/about/);
  assert.throws(() => planRedirects([rule("/same/", "./same?x")]), /\/same → \/same/);
  assert.throws(() => planRedirects([rule("about", "/a"), rule("/about/", "/b")]), /Conflicting redirects/);
  assert.equal(planRedirects([...path, rule("contact", "https://external.example/about"), rule("about", "/studio?campaign=first")], [], site).rules.length, 4);
  assert.equal(planRedirects(Array.from({ length: 5000 }, (_, index) => rule(String(index), "/" + (index + 1)))).rules.length, 5000);
});

test("concurrent opposite edges cannot both commit, and a late conflicting CSV row leaves prior records intact", async (t) => {
  setDataStoreForTests(new MemoryDataStore());
  t.after(() => setDataStoreForTests(undefined));
  const results = await Promise.allSettled(["a", "b"].map((sourcePath, index) =>
    createRecord(redirects, { sourcePath, targetUrl: index ? "/a" : "/b" })));
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.ok(rejected && rejected.reason instanceof Error);
  assert.match(rejected.reason.message, /Redirect loop/);
  await assert.rejects(importRecords(redirects, [
    { sourcePath: "news", targetUrl: "/today" }, { sourcePath: "old", targetUrl: "/new" }, { sourcePath: "new", targetUrl: "/old" }
  ]), /Redirect loop/);
  assert.equal((await listRecords(redirects, {})).total, 1);
  const rows = await importRecords(redirects, [{ sourcePath: "north", targetUrl: "/home" }, { sourcePath: "south", targetUrl: "/home" }]);
  await assert.rejects(importUpdates(redirects, "sourcePath", [
    { sourcePath: "north", targetUrl: "/south" }, { sourcePath: "south", targetUrl: "/north" }
  ]), /Redirect loop/);
  assert.equal((await getRecord(redirects, rows[0].id)).values.targetUrl, "/home");
});

test("an opted-in rename is reviewed, cancelled, retried, published twice, then renamed back without a cycle", async (t) => {
  setDataStoreForTests(new MemoryDataStore(() => ({ authors, articles: [article("a"), article("other")] })));
  t.after(() => setDataStoreForTests(undefined));
  async function rename(slug: string, previousSlugs: string[]) {
    const record = await getRecord("articles", "a");
    return saveRecord("articles", "a", { ...record, publishStatus: "queued_to_publish", values: { ...record.values, slug, previousSlugs: JSON.stringify(previousSlugs) } });
  }
  async function live() {
    const { records } = await listPublishedRecords("articles", {});
    return toArticle(records.find(({ id }) => id === "a")!)!;
  }
  await assert.rejects(rename("b", ["forged"]), /previous live addresses/);
  await rename("b", ["a"]);
  assert.equal((await live()).slug, "a");
  await assert.rejects(createRecord(redirects, { sourcePath: "blog/b", targetUrl: "/blog/a" }), /queued article “Moving a”.*\/blog\/a → \/blog\/b → \/blog\/a/);
  await assert.rejects(createRecord(redirects, { sourcePath: "blog/b", targetUrl: "/contact" }), /would hide/);
  const reverted = await rename("a", ["a"]);
  assert.equal(reverted.values.previousSlugs, "");
  await rename("b", []);
  assert.equal((await getRecord("articles", "a")).values.previousSlugs, "");
  const move = await rename("b", ["a"]);
  await assert.rejects(createSlugRedirect("articles", "a", { liveSlug: "a", slug: "b" }), /already redirects/);
  await assert.rejects(publishQueued("articles", [{ collectionId: "articles", id: "a", modifiedAt: "stale" }]), { code: "conflict" });
  assert.equal((await live()).slug, "a");
  await publishQueued("articles", [{ collectionId: "articles", id: "a", modifiedAt: move.modifiedAt }]);
  assert.deepEqual((await live()).previousSlugs, ["a"]);
  const other = await getRecord("articles", "other");
  await saveRecord("articles", "other", { ...other, publishStatus: "draft", values: { ...other.values, slug: "a" } });
  await assert.rejects(setPublishStatus("articles", ["other"], "queued_to_publish"), /would hide/);
  await saveRecord("articles", "other", { ...other, publishStatus: "draft" });
  await rename("c", ["b"]);
  await publishQueued("articles");
  assert.deepEqual((await live()).previousSlugs, ["a", "b"]);
  await rename("a", ["c"]);
  await publishQueued("articles");
  assert.deepEqual(planRedirects([], [await live()]).moves, [
    { sourcePath: "/blog/b", targetUrl: "/blog/a" }, { sourcePath: "/blog/c", targetUrl: "/blog/a" }
  ]);
});

test("after restart a saved alias still blocks a conflicting edit and is never inherited on import", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "redirect-files-"));
  t.after(async () => {
    setDataStoreForTests(undefined);
    await rm(dir, { recursive: true, force: true });
  });
  setDataStoreForTests(new FileDataStore({ dir, seedIfMissing: true, loadSeed: () => ({ authors, articles: [article("notes")] }) }));
  const record = await getRecord("articles", "notes");
  const values = { ...record.values, slug: "journal", previousSlugs: '["notes"]' };
  await saveRecord("articles", "notes", { ...record, publishStatus: "queued_to_publish", values });
  await publishQueued("articles");
  const independent = await createRecord(redirects, { sourcePath: "archive", targetUrl: "/blog/journal" });
  setDataStoreForTests(new FileDataStore({ dir }));
  await assert.rejects(saveRecord(redirects, independent.id, {
    ...independent, values: { ...independent.values, sourcePath: "blog/journal", targetUrl: "/blog/notes" }
  }), /Redirect loop/);
  assert.equal((await getRecord(redirects, independent.id)).values.sourcePath, "archive");
  const [copy] = await importRecords("articles", [{ ...values, slug: "copy" }]);
  assert.equal(copy.values.previousSlugs, "");
});

test("review refuses an already stored collision before staging or promoting any article", async (t) => {
  const item = article("old");
  item.values = { ...item.values, slug: "new", previousSlugs: '["old"]' };
  item.publishStatus = "queued_to_publish";
  setDataStoreForTests(new MemoryDataStore(() => ({
    articles: [item], [redirects]: [seedRecord({ id: "rule", createdAt: item.createdAt, values: { sourcePath: "blog/new", targetUrl: "/blog/old" } })]
  })));
  t.after(() => setDataStoreForTests(undefined));
  await assert.rejects(validatedQueue(), /Redirect loop/);
  await assert.rejects(publishQueued("articles"), /Redirect loop/);
  assert.equal((await getRecord("articles", "old")).liveValues?.slug, "old");
});

test("Supabase sends the revision read before both graph inputs and surfaces a stale insert", async () => {
  const revision = "063316d4-4b44-406a-83c4-285f447b827e";
  const calls: string[] = [];
  const client = createClient("https://cms-provider.invalid", "test-only", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path.endsWith("/cms_publication")) return Response.json({ route_revision: revision });
      if (init?.method === "POST") {
        assert.equal(JSON.parse(String(init.body))[0].checked_route_revision, revision);
        return Response.json({ code: "PT409", message: "Paths changed" }, { status: 409 });
      }
      return Response.json([], { headers: { "content-range": "*/0" } });
    } }
  });
  const store = new SupabaseDataStore(() => client);
  await assert.rejects(store.insertRecords(collectionRegistry.find(({ id }) => id === redirects)!, [
    { values: { sourcePath: "old", targetUrl: "/new" }, publishStatus: "not_published" }
  ]), { code: "conflict" });
  assert.deepEqual(calls, ["/rest/v1/cms_publication", "/rest/v1/articles", "/rest/v1/redirect_rules", "/rest/v1/redirect_rules"]);
});

test("a pending article link leaves the original page live until the exact article is approved", async (t) => {
  const item = article("post");
  setDataStoreForTests(new MemoryDataStore(() => ({ authors, articles: [item] })));
  t.after(() => setDataStoreForTests(undefined));
  const draft = await saveRecord("articles", item.id, {
    ...item, publishStatus: "draft", values: { ...item.values, slug: "renamed" }
  });
  await createSlugRedirect("articles", item.id, { liveSlug: "post", slug: "renamed" });
  assert.deepEqual(await liveRedirects(), []);
  await assert.rejects(createRecord(redirects, { sourcePath: "blog/post/", targetUrl: "/contact" }), /would hide/);
  await publishQueued(undefined, [{ collectionId: "articles", id: item.id, modifiedAt: draft.modifiedAt }], "selected");
  assert.deepEqual(await liveRedirects(), [rule("blog/post", "/blog/renamed")]);
});

test("a redirect that can never apply is refused, and blank or unsafe rules stay out of the public list", async (t) => {
  const store = new MemoryDataStore();
  setDataStoreForTests(store);
  t.after(() => setDataStoreForTests(undefined));
  const add = (sourcePath: string, targetUrl: string) => createRecord(redirects, { sourcePath, targetUrl });

  for (const target of ["//evil.example", "/\\evil.example", "/ok\r\nSet-Cookie: a=b", "/a\u0001b", "javascript:alert(1)", "mailto:a@b.test", "/$1", "https://user:pw@host.test/", "https:///x", "https://x.test/two words"]) {
    await assert.rejects(add("from-here", target), /Target URL/, JSON.stringify(target));
  }
  for (const source of ["/", "api/hello", "/sitemap.xml", "a b", "page?id=1", "page#part", "été", "a%20b", "a//b", "https://old.example/x"]) {
    await assert.rejects(add(source, "/new"), /Source path/, JSON.stringify(source));
  }
  // Websites serve these, so they are still accepted.
  for (const [source, target] of [
    [" spaced ", "/new "], ["//doubled", "about"], ["trailing//", "./about"], ["old%2Dpage", "/my page\n"], ["a/../dotted", "../up"]
  ]) await add(source, target);
  // Source adds an empty rule first and fills it in afterwards.
  await createRecord(redirects);
  await add("half-done", "");
  await add("/finished/", "https://example.test/x?y=1#z");
  // Stored before these checks: still editable, never served.
  const [old] = await store.insertRecords(collectionRegistry.find(({ id }) => id === redirects)!, [{ publishStatus: "published", values: { sourcePath: "kept", targetUrl: "//evil.example", statusCode: "301" } }]);
  await saveRecord(redirects, old.id, { ...old, values: { ...old.values, notes: "Looked at" } }, old.modifiedAt);

  const served = (await liveRedirects()).map(({ sourcePath }) => sourcePath);
  assert.ok(served.includes("/finished/"));
  for (const hidden of ["", "half-done", "kept"]) assert.ok(!served.includes(hidden), JSON.stringify(hidden));
});
