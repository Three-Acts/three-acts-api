import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { CmsError, parseImageValue, type ListRecordsResult } from "../../domains/cms-schema/index.js";
import { FileDataStore } from "../../services/cms/file-store.js";
import { MemoryDataStore } from "../../services/cms/memory-store.js";
import { setDataStoreForTests } from "../../services/cms/resolve-store.js";
import { createRecord, getRecord, publishQueued, saveRecord, setPublishStatus } from "../../services/cms/service.js";
import type { ApiResponse } from "../../services/http.js";
import publicContentHandler from "./collections/[collectionId]/records.js";

const ARTICLE = {
  title: "A considered morning",
  slug: "a-considered-morning",
  excerpt: "A short guide to brewing coffee with care.",
  body: "Start with freshly ground coffee.\n\nGive the bloom time to settle.",
  coverImage: "/content/editorial-cover.jpg",
  author: "editorial-author",
  publishedAt: "2026-11-06T09:00:00.000Z"
};

/** Exercise the real unauthenticated public handler; only request/response transport objects are test doubles. */
async function readPublicArticles(): Promise<ListRecordsResult> {
  let status = 0;
  let body: ApiResponse<ListRecordsResult> | undefined;
  const headers = new Map<string, unknown>();
  const response = {
    headersSent: false,
    setHeader(name: string, value: unknown) { headers.set(name, value); return this; },
    status(code: number) { status = code; return this; },
    json(value: ApiResponse<ListRecordsResult>) {
      // Model the transport serialization so later store writes cannot mutate a prior response.
      body = JSON.parse(JSON.stringify(value)) as ApiResponse<ListRecordsResult>;
      return this;
    }
  } as unknown as VercelResponse;
  const request = { method: "GET", query: { collectionId: "articles" }, headers: {} } as unknown as VercelRequest;

  await publicContentHandler(request, response);

  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(body?.ok, "public content responds with a success envelope without authentication");
  assert.match(String(headers.get("Cache-Control")), /public/);
  return body.data;
}

/** File tests use a unique temporary directory and reopen the store to prove disk-backed snapshots. */
async function isolatedStore(t: TestContext, backend: "memory" | "file"): Promise<() => void> {
  t.after(() => setDataStoreForTests(undefined));
  if (backend === "memory") {
    setDataStoreForTests(new MemoryDataStore());
    return () => {};
  }

  const dir = await mkdtemp(join(tmpdir(), "cms-editorial-public-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reopen = () => setDataStoreForTests(new FileDataStore({ dir }));
  reopen();
  return reopen;
}

async function publishAuthor() {
  const author = await createRecord("authors", { name: "Editor", slug: ARTICLE.author, bio: "Editorial contributor." });
  await setPublishStatus("authors", [author.id], "queued_to_publish");
  await publishQueued("authors");
}

for (const backend of ["memory", "file"] as const) {
  test(`${backend}: article draft, queue, promotion and unpublish reach the public content API correctly`, async (t) => {
    const reopen = await isolatedStore(t, backend);
    await publishAuthor();
    const created = await createRecord("articles", ARTICLE);
    assert.deepEqual(await readPublicArticles(), { records: [], total: 0 }, "a new article is private");

    await setPublishStatus("articles", [created.id], "queued_to_publish");
    assert.equal((await readPublicArticles()).total, 0, "queueing alone does not make a new article public");
    assert.deepEqual(await publishQueued("articles"), { published: 1 });
    reopen();
    const initialPublic = await readPublicArticles();
    assert.equal(initialPublic.total, 1);
    assert.equal(initialPublic.records[0].id, created.id);
    assert.equal(initialPublic.records[0].values.title, ARTICLE.title);
    assert.equal(initialPublic.records[0].values.body, ARTICLE.body);
    assert.equal(parseImageValue(initialPublic.records[0].values.coverImage)?.src, ARTICLE.coverImage);

    const live = await getRecord("articles", created.id);
    const draft = await saveRecord("articles", created.id, {
      ...live,
      publishStatus: "draft",
      values: { ...live.values, title: "A slower morning", body: "This revision is still being reviewed.", coverImage: "/content/revised-cover.jpg" }
    }, live.modifiedAt);
    reopen();
    assert.equal((await getRecord("articles", created.id)).values.title, "A slower morning", "editor reads saved working values");
    assert.deepEqual((await readPublicArticles()).records[0].values, initialPublic.records[0].values, "public response preserves every published field while the draft changes");

    await setPublishStatus("articles", [draft.id], "queued_to_publish");
    assert.deepEqual((await readPublicArticles()).records[0].values, initialPublic.records[0].values, "queued edits still preserve the old public snapshot");
    assert.deepEqual(await publishQueued("articles"), { published: 1 });
    reopen();
    const revisedPublic = await readPublicArticles();
    assert.equal(revisedPublic.total, 1);
    assert.deepEqual(revisedPublic.records[0].values, draft.values, "promotion exposes exactly the reviewed working values");

    await setPublishStatus("articles", [draft.id], "not_published");
    reopen();
    assert.deepEqual(await readPublicArticles(), { records: [], total: 0 }, "unpublish removes the article from public reads");
    const retained = await getRecord("articles", draft.id);
    assert.deepEqual(retained.values, draft.values, "unpublished content remains editable in the CMS");
    assert.equal(retained.liveValues, null);
  });

  test(`${backend}: an incomplete article blocks a bulk queue before any selected item or public snapshot changes`, async (t) => {
    const reopen = await isolatedStore(t, backend);
    await publishAuthor();
    const article = await createRecord("articles", ARTICLE);
    await setPublishStatus("articles", [article.id], "queued_to_publish");
    await publishQueued("articles");
    const live = await getRecord("articles", article.id);
    const draft = await saveRecord("articles", article.id, { ...live, publishStatus: "draft", values: { ...live.values, title: "Pending revision" } });
    const incomplete = await createRecord("articles", { ...ARTICLE, slug: "unfinished-morning", title: "" });
    const publicBefore = await readPublicArticles();

    // Put the valid article first to catch implementations that mutate during validation.
    await assert.rejects(
      setPublishStatus("articles", [draft.id, incomplete.id], "queued_to_publish"),
      (error: unknown) => error instanceof CmsError && error.code === "validation" && /Title is required/.test(error.message)
    );

    reopen();
    assert.deepEqual(await getRecord("articles", draft.id), draft, "the earlier valid selection is not partially queued");
    assert.deepEqual(await getRecord("articles", incomplete.id), incomplete, "the invalid selection is unchanged");
    assert.deepEqual(await readPublicArticles(), publicBefore, "rejected editorial action leaves public output unchanged");
    assert.deepEqual(await publishQueued("articles"), { published: 0 }, "failed queue leaves nothing eligible for accidental promotion");
  });
}
