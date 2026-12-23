import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { CmsError, parseImageGallery, validateFieldValue, type CmsField, type CmsRecord, type ImportUpdateResult } from "../../domains/cms-schema/index.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import importRoute from "../../routes/cms/collections/[collectionId]/import.js";
import { ApiError, type ApiResponse } from "../http.js";
import { MemoryBlobStore, MemoryDataStore } from "./memory-store.js";
import { setBlobStoreForTests, setDataStoreForTests } from "./resolve-store.js";
import { Readable } from "node:stream";
import { getDataStore } from "./resolve-store.js";
import { validateLocalReferences } from "../publishing/local-snapshot.js";
import { createRecord, findRecords, getRecord, importRecords, importUpdates, getCollectionOrThrow, isPrivateAddress, isPrivateImageHost, publishQueued, saveRecord, setImageRequesterForTests, setPublishStatus, type ImageResponse } from "./service.js";

const ENV_KEYS = ["AUTH_SECRET", "CMS_AUTH_MODE"] as const;

function setup(t: TestContext) {
  const original = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.AUTH_SECRET = "imports-test-secret";
  process.env.CMS_AUTH_MODE = "open";
  setDataStoreForTests(new MemoryDataStore(() => cloneSeedCollections()));
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    setDataStoreForTests(undefined);
  });
}

async function post<T>(collectionId: string, body: unknown): Promise<{ status: number | undefined; body?: ApiResponse<T> }> {
  let status: number | undefined;
  let result: ApiResponse<T> | undefined;
  const response = {
    setHeader() { return this; },
    status(code: number) { status = code; return this; },
    json(value: ApiResponse<T>) { result = structuredClone(value); return this; },
    end() { return this; }
  };
  await importRoute({ method: "POST", headers: {}, query: { collectionId }, body } as unknown as VercelRequest, response as unknown as VercelResponse);
  return { status, body: result };
}

const isValidation = (pattern: RegExp) => (error: unknown) => error instanceof CmsError && error.code === "validation" && pattern.test(error.message);

test("a redirect import skips From paths that already redirect, and still refuses repeats in the file", async (t) => {
  setup(t);
  const before = await findRecords("redirect-rules", () => true);
  const imported = await importRecords("redirect-rules", [
    { sourcePath: "documentation", targetUrl: "/docs/start" },
    { sourcePath: "old-journal", targetUrl: "/journal", statusCode: "302" }
  ], { onExisting: "skip" });
  assert.deepEqual(imported.map((record) => record.values.sourcePath), ["old-journal"]);
  assert.equal(imported[0].values.statusCode, "302");
  const after = await findRecords("redirect-rules", () => true);
  assert.equal(after.length, before.length + 1);
  assert.equal(after.find((record) => record.values.sourcePath === "documentation")?.values.targetUrl, "/docs", "the existing redirect is unchanged");

  await assert.rejects(importRecords("redirect-rules", [{ sourcePath: "dup", targetUrl: "/a" }, { sourcePath: "dup", targetUrl: "/b" }], { onExisting: "skip" }), /must be unique/);
  // Without the option an existing path is still refused, as before.
  await assert.rejects(importRecords("redirect-rules", [{ sourcePath: "documentation", targetUrl: "/docs" }]), /must be unique/);
});

test("form submissions can be restored from a backup, keeping their dates", async (t) => {
  setup(t);
  const [restored] = await importRecords("form-submissions", [
    { submittedBy: "Ada Mokoena", email: "ada@studio.example", message: "Hello", form: "contact", submittedAt: "2026-03-02T09:30:00.000Z" }
  ]);
  assert.equal(restored.values.form, "contact");
  assert.equal(restored.values.submittedAt, "2026-03-02T09:30:00.000Z");
  assert.ok(restored.values.submissionId, "the site's id is still generated");
  assert.equal(restored.createdAt, "2026-03-02T09:30:00.000Z", "it lists as received, not as imported");
});

test("page settings update by URL: matched pages change as drafts, other rows are counted, nothing else moves", async (t) => {
  setup(t);
  const about = (await findRecords("page-settings", (record) => record.values.pagePath === "/about"))[0];
  const result = await importUpdates("page-settings", "pagePath", [
    { pagePath: "https://old.example/about/", metaTitle: "About the studio" },
    { pagePath: "/no-such-page", metaTitle: "Ignored" }
  ]);
  assert.equal(result.unmatched, 1);
  assert.deepEqual(result.records.map((record) => record.id), [about.id]);
  const saved = await getRecord("page-settings", about.id);
  assert.equal(saved.values.metaTitle, "About the studio");
  assert.equal(saved.values.metaDescription, about.values.metaDescription, "columns the file doesn't have keep their values");
  assert.equal(saved.values.pagePath, "/about", "an import never changes a page's URL");
  assert.equal(saved.publishStatus, "draft");
});

test("a bad row in a page settings update names the row and changes nothing", async (t) => {
  setup(t);
  const pages = await findRecords("page-settings", () => true);
  const home = pages.find((record) => record.values.pagePath === "/")!;
  await assert.rejects(
    importUpdates("page-settings", "pagePath", [{ pagePath: "/", metaTitle: "Home again" }, { pagePath: "/about", schemaMarkup: "{not json" }]),
    isValidation(/^Import row 2:/)
  );
  assert.equal((await getRecord("page-settings", home.id)).values.metaTitle, home.values.metaTitle);
  await assert.rejects(importUpdates("page-settings", "nope", []), isValidation(/no nope field/));
  // Matching needs a field that names one record.
  await assert.rejects(importUpdates("page-settings", "metaTitle", [{ metaTitle: "x" }]), isValidation(/isn’t unique/));
});

test("an imported update keeps a queued page queued and publishes nothing", async (t) => {
  setup(t);
  const about = (await findRecords("page-settings", (record) => record.values.pagePath === "/about"))[0];
  await saveRecord("page-settings", about.id, { ...about, publishStatus: "queued_to_publish" }, about.modifiedAt);
  const { records: [updated] } = await importUpdates("page-settings", "pagePath", [{ pagePath: "/about", metaTitle: "Queued and changed" }]);
  assert.equal(updated.publishStatus, "queued_to_publish");
  assert.equal(updated.values.metaTitle, "Queued and changed");
});

test("the authenticated import route recovers a submission receipt without sending the rows again", async (t) => {
  setup(t);
  const restore = { id: "ad900cdf-cfb4-4a31-b72c-1e5f5bce80d9", count: 1 };
  const rows = [{ submittedBy: "Visitor", email: "visitor@example.test", phone: "+27 11 7654321", form: "contact" }];
  const create = await post<CmsRecord[]>("form-submissions", { rows, restore });
  assert.equal(create.status, 200);
  assert.ok(create.body?.ok);
  const check = await post<CmsRecord[]>("form-submissions", { rows: [], restore: { ...restore, checkOnly: true } });
  assert.deepEqual(check.body, create.body);
  const replay = await post<CmsRecord[]>("form-submissions", { rows, restore });
  assert.deepEqual(replay.body, create.body);
  assert.equal((await post("form-submissions", { rows, restore, match: "email" })).status, 400);
});

test("the import route updates with `match` and skips with `onExisting`", async (t) => {
  setup(t);
  const updated = await post<ImportUpdateResult>("page-settings", { rows: [{ pagePath: "/about", metaTitle: "From the route" }], match: "pagePath" });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.ok(updated.body?.ok);
  assert.equal(updated.body.data.records.length, 1);

  const skipped = await post<CmsRecord[]>("redirect-rules", { rows: [{ sourcePath: "documentation", targetUrl: "/docs" }], onExisting: "skip" });
  assert.equal(skipped.status, 200, JSON.stringify(skipped.body));
  assert.ok(skipped.body?.ok);
  assert.deepEqual(skipped.body.data, []);

  const bad = await post("page-settings", { rows: [], match: 4 });
  assert.equal(bad.status, 400);
});

type StubImage = { status?: number; type?: string; length?: number | null; chunks?: Uint8Array[] };

/** Swaps the network for answers keyed by URL; records what was asked for. */
function stubImages(t: TestContext, answers: Record<string, StubImage>): { fetched: string[]; blobs: MemoryBlobStore } {
  const fetched: string[] = [];
  const blobs = new MemoryBlobStore();
  setImageRequesterForTests(async (url) => {
    fetched.push(String(url));
    const answer = answers[String(url)] ?? { status: 404 };
    const chunks = answer.chunks ?? [new Uint8Array([1, 2, 3, 4])];
    return {
      status: answer.status ?? 200,
      contentType: answer.type ?? "image/jpeg",
      contentLength: answer.length === undefined ? chunks.reduce((total, chunk) => total + chunk.length, 0) : answer.length,
      body: Readable.from(chunks)
    } satisfies ImageResponse;
  });
  setBlobStoreForTests(blobs);
  t.after(() => {
    setImageRequesterForTests(undefined);
    setBlobStoreForTests(undefined);
  });
  return { fetched, blobs };
}

test("a product import fetches linked images into Assets and points the product at the stored copy", async (t) => {
  setup(t);
  const { fetched } = stubImages(t, { "https://cdn.example/mug%20front.jpg": {} });
  const assetsBefore = (await findRecords("media-library", () => true)).length;

  const [product] = await importRecords("products", [
    { title: "Mug", slug: "imported-mug", sku: "IMP-MUG-1", price: 120, currency: "ZAR", images: "https://cdn.example/mug%20front.jpg" }
  ], { downloadImages: true });
  assert.deepEqual(fetched, ["https://cdn.example/mug%20front.jpg"]);
  const [image] = parseImageGallery(product.values.images);
  assert.match(image.src, /^\/dev-storage\/cms-assets\/products\/images\/.+front\.jpg$/);
  assert.equal(image.fileName, "mug front.jpg");
  const assets = await findRecords("media-library", () => true);
  assert.equal(assets.length, assetsBefore + 1);
  assert.equal(assets.find((asset) => asset.values.file === image.src)?.values.assetName, "mug front.jpg");

  // Without the option a gallery can't take a bare link. It is refused, not emptied.
  await assert.rejects(importRecords("products", [{ title: "Cup", sku: "IMP-CUP-1", images: "https://cdn.example/cup.jpg" }]), isValidation(/^Import row 1: Images has an image that can’t be read/));
});

test("an image that can't be used refuses the import, names the row and adds nothing to Assets", async (t) => {
  setup(t);
  const big = 4 * 1024 * 1024;
  const { fetched, blobs } = stubImages(t, {
    "https://cdn.example/ok.jpg": {},
    "https://cdn.example/moved.jpg": { status: 301 },
    "https://cdn.example/page.jpg": { type: "text/html" },
    "https://cdn.example/huge.jpg": { length: big + 1 },
    // No length given: the body is read with a cap and stops past the limit.
    "https://cdn.example/stream.jpg": { length: null, chunks: Array.from({ length: 5 }, () => new Uint8Array(1024 * 1024)) }
  });
  const assetsBefore = (await findRecords("media-library", () => true)).length;
  const attempt = (url: string, sku: string) => importRecords("products", [
    { title: "Fine", sku: `${sku}-A`, images: "https://cdn.example/ok.jpg" },
    { title: "Lamp", sku, images: url }
  ], { downloadImages: true });

  await assert.rejects(attempt("https://cdn.example/missing.jpg", "L1"), isValidation(/^Import row 2: Images couldn’t be downloaded from https:\/\/cdn\.example\/missing\.jpg\. The server answered 404\.$/));
  await assert.rejects(attempt("https://cdn.example/moved.jpg", "L2"), isValidation(/redirects aren’t followed/));
  await assert.rejects(attempt("https://cdn.example/page.jpg", "L3"), isValidation(/isn’t an image/));
  await assert.rejects(attempt("https://cdn.example/huge.jpg", "L4"), isValidation(/over the 4 MiB limit/));
  await assert.rejects(attempt("https://cdn.example/stream.jpg", "L5"), isValidation(/over the 4 MiB limit/));
  await assert.rejects(attempt("http://cdn.example/plain.jpg", "L6"), isValidation(/Only https/));
  const before = fetched.length;
  await assert.rejects(attempt("https://127.0.0.1/a.jpg", "L7"), isValidation(/isn’t on the public web/));
  await assert.rejects(attempt("https://localhost./a.jpg", "L8"), isValidation(/isn’t on the public web/));
  assert.ok(!fetched.slice(before).some((url) => !url.endsWith("/ok.jpg")), "a private address is never fetched");
  assert.equal((await findRecords("media-library", () => true)).length, assetsBefore, "no image from a refused import shows in Assets");
  assert.deepEqual(blobs.urls(), [], "and none is left in storage");
});

test("a product import that fails after its images arrived takes their Assets entries and files with it", async (t) => {
  setup(t);
  const { blobs } = stubImages(t, { "https://cdn.example/a.jpg": {} });
  const assetsBefore = (await findRecords("media-library", () => true)).length;
  const store = getDataStore();
  const insert = store.insertRecords.bind(store);
  t.mock.method(store, "insertRecords", async (collection: { id: string }, rows: never) => {
    if (collection.id === "products") throw new Error("database went away");
    return insert(collection as never, rows);
  });
  await assert.rejects(importRecords("products", [{ title: "Bowl", sku: "IMP-BOWL", images: "https://cdn.example/a.jpg" }], { downloadImages: true }), /database went away/);
  assert.equal((await findRecords("media-library", () => true)).length, assetsBefore);
  assert.deepEqual(blobs.urls(), [], "the downloaded file is deleted too");
});

test("a failed import keeps the file of an Assets entry it couldn't remove", async (t) => {
  setup(t);
  const { blobs } = stubImages(t, { "https://cdn.example/kept.jpg": {} });
  const store = getDataStore();
  const insert = store.insertRecords.bind(store);
  t.mock.method(store, "insertRecords", async (collection: { id: string }, rows: never) => {
    if (collection.id === "products") throw new Error("database went away");
    return insert(collection as never, rows);
  });
  t.mock.method(store, "deleteRecord", async () => {
    throw new Error("database went away");
  });
  await assert.rejects(importRecords("products", [{ title: "Bowl", sku: "IMP-BOWL-2", images: "https://cdn.example/kept.jpg" }], { downloadImages: true }), /database went away/);
  const [entry] = await findRecords("media-library", ({ values }) => typeof values.file === "string" && blobs.urls().includes(values.file));
  assert.ok(entry, "the Assets entry is still there");
  assert.equal(blobs.urls().length, 1, "so its file stays with it");
});

test("private hosts and addresses are recognised", () => {
  for (const host of ["localhost", "localhost.", "api.localhost", "printer.local", "metadata.google.internal.", "10.0.0.4", "172.20.1.1", "192.168.1.9", "169.254.169.254", "100.64.0.1", "[::1]", "fd12:3456::1", "intranet"]) {
    assert.equal(isPrivateImageHost(host), true, host);
  }
  for (const host of ["cdn.example", "8.8.8.8", "172.32.0.1", "images.studio.example"]) {
    assert.equal(isPrivateImageHost(host), false, host);
  }
  // What a name resolves to is checked on connect, against the same ranges.
  for (const address of ["127.0.0.1", "0.0.0.0", "10.1.2.3", "198.18.0.1", "224.0.0.1", "::1", "::", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "fe90::1", "fec0::1", "fd00::1", "ff02::1", "not-an-ip"]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ["93.184.216.34", "2606:4700:4700::1111", "172.32.0.1"]) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});

test("a canonical URL follows Source's rule, and a stored bad one blocks nothing else", async (t) => {
  setup(t);
  const [about, home] = await Promise.all(["/about", "/"].map(async (path) =>
    (await findRecords("page-settings", (record) => record.values.pagePath === path))[0]));
  const save = async (values: CmsRecord["values"]) => {
    const current = await getRecord("page-settings", about.id);
    return saveRecord("page-settings", about.id, { ...current, values: { ...current.values, ...values }, publishStatus: "draft" }, current.modifiedAt);
  };
  for (const bad of ["javascript:alert(1)", "about", "www.example.com/about", "data:text/html,x", "https://", "https://a b", " https://example.com/"]) {
    await assert.rejects(save({ canonicalUrl: bad }), isValidation(/^Canonical URL needs a full address \(https:\/\/…\) or a path starting with “\/”\.$/), bad);
  }
  await assert.rejects(save({ canonicalUrl: "/a b" }), isValidation(/^Canonical URL can’t contain spaces\.$/));
  await assert.rejects(importUpdates("page-settings", "pagePath", [{ pagePath: "/about", canonicalUrl: "about" }]), isValidation(/Canonical URL/));
  for (const good of ["", "/about", "https://example.com/about", "HTTP://example.com"]) {
    assert.equal((await save({ canonicalUrl: good })).values.canonicalUrl, good);
  }

  // Saved before the rule existed.
  const collection = getCollectionOrThrow("page-settings");
  const stored = await getRecord("page-settings", about.id);
  await getDataStore().updateRecord(collection, { ...stored, values: { ...stored.values, canonicalUrl: "about" } });
  assert.equal((await save({ metaTitle: "Edited" })).values.canonicalUrl, "about");
  await setPublishStatus("page-settings", [about.id, home.id], "queued_to_publish");
  await publishQueued("page-settings");
  assert.equal((await getRecord("page-settings", about.id)).liveValues?.canonicalUrl, "about");
  await assert.rejects(save({ canonicalUrl: "still-bad" }), isValidation(/Canonical URL/));
});

test("a partly applied update import says which rows were saved and which were not", async (t) => {
  setup(t);
  const store = getDataStore();
  const pages = await findRecords("page-settings", () => true);
  const [first, second, third] = ["/", "/about", "/contact"].map((path) => pages.find((page) => page.values.pagePath === path)!);
  const update = store.updateRecord.bind(store);
  store.updateRecord = async (collection, record, expected) => record.id === second.id ? "conflict" : update(collection, record, expected);
  const rows = [first, second, third].map((page) => ({ pagePath: page.values.pagePath, metaTitle: `New title ${page.values.pagePath}` }));

  await assert.rejects(importUpdates("page-settings", "pagePath", rows), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    // Not "conflict": Source would replace the message with its own.
    assert.deepEqual([error.status, error.code], [422, "partial_import"]);
    assert.match(error.message, /^2 of 3 items were updated\. Not updated: row 2 \(.*changed.*\)\. Import the file again/);
    assert.deepEqual(error.details, { saved: [{ row: 1, id: first.id }, { row: 3, id: third.id }], unsaved: [{ row: 2, id: second.id, message: "This record was changed elsewhere. Reload and try again." }] });
    return true;
  });
  assert.equal((await getRecord("page-settings", third.id)).values.metaTitle, "New title /contact");

  // An outage stops the import, and the row it struck may or may not be saved.
  store.updateRecord = async (collection, record, expected) => {
    if (record.id === second.id) throw new CmsError("unavailable", "The website database is unavailable.");
    return update(collection, record, expected);
  };
  await assert.rejects(importUpdates("page-settings", "pagePath", rows), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.code, "partial_import");
    assert.match(error.message, /^1 of 3 items were updated\. Not updated: rows 2, 3\. Row 2 may have been saved/);
    return true;
  });
});

test("a redirect import saves the good rows and names every refused one", async (t) => {
  setup(t);
  const sources = async () => (await findRecords("redirect-rules", () => true)).map((record) => record.values.sourcePath);
  const rows = [
    { sourcePath: "old-one", targetUrl: "/new" }, { sourcePath: "index.php?p=12", targetUrl: "/new" }, { sourcePath: "old-two", targetUrl: "about" },
    { sourcePath: "été", targetUrl: "/new" }, { sourcePath: "old-three", targetUrl: "//evil.example" },
    // Already redirects, so it is skipped rather than refused.
    { sourcePath: "documentation", targetUrl: "//evil.example" }
  ];
  await assert.rejects(importRecords("redirect-rules", rows, { onExisting: "skip" }), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.deepEqual([error.status, error.code], [422, "partial_import"]);
    assert.match(error.message, /^2 rows were imported and 3 rows weren’t imported\. Rows 2, 4: Source path .* Row 5: Target URL /);
    // Importing the whole file again would be refused for the rows already saved.
    assert.match(error.message, /Correct those rows and import only them\.$/);
    return true;
  });
  const saved = await sources();
  assert.ok(saved.includes("old-one") && saved.includes("old-two") && !saved.includes("old-three"));
  await assert.rejects(importRecords("redirect-rules", [{ sourcePath: "a?b", targetUrl: "/new" }]), isValidation(/^1 row wasn’t imported\. Row 1: /));
});

test("an image, gallery, video or file value that can't be read is refused, never emptied", async (t) => {
  setup(t);
  const [product] = await findRecords("products", () => true);
  const save = (collection: string, record: CmsRecord, values: CmsRecord["values"]) =>
    saveRecord(collection, record.id, { ...record, publishStatus: "draft", values: { ...record.values, ...values } });
  const bad = (field: string) => (error: unknown) => error instanceof CmsError && error.code === "validation" &&
    (error.details as { field: string }).field === field && /can’t be read/.test(error.message);

  for (const images of [[{ url: "https://a.example/new.webp" }], '[{"src":"/a.webp"}', "a.webp|b.webp", "https://a.example/new.webp", 5, ["/a.webp", {}, { alt: "b" }]]) {
    await assert.rejects(save("products", product, { images: images as string }), bad("images"), JSON.stringify(images));
    await assert.rejects(importUpdates("products", "slug", [{ slug: product.values.slug, images: images as string }]), /can’t be read/);
  }
  const [article] = await findRecords("articles", () => true);
  for (const coverImage of [{ url: "/a.webp" }, 7, true, '{"src":"/a.webp"', ["/a.webp", "/b.webp"]]) {
    await assert.rejects(save("articles", article, { coverImage: coverImage as string }), bad("coverImage"), JSON.stringify(coverImage));
  }
  assert.deepEqual((await getRecord("products", product.id)).values.images, product.values.images);

  // Emptying, and the forms that were read before, still work.
  assert.equal((await save("articles", article, { coverImage: "" })).values.coverImage, "");
  const two = await save("products", await getRecord("products", product.id), { images: ["/a.webp", { src: "/b.webp" }] as unknown as string });
  assert.deepEqual(parseImageGallery(two.values.images).map(({ src }) => src), ["/a.webp", "/b.webp"]);
  assert.equal((await save("products", two, { images: "[]" })).values.images, "[]");

  // What is already stored stays as it is while other fields are saved.
  const store = getDataStore();
  const collection = getCollectionOrThrow("products");
  const current = await getRecord("products", product.id);
  await store.updateRecord(collection, { ...current, values: { ...current.values, images: "a.webp|b.webp" } });
  const renamed = await save("products", await getRecord("products", product.id), { title: "Renamed" });
  assert.deepEqual([renamed.values.title, renamed.values.images], ["Renamed", "a.webp|b.webp"]);
});

test("an unknown author or category can't be queued, while one that is already live can be published again", async (t) => {
  setup(t);
  const [article] = (await findRecords("articles", () => true)).filter((record) => record.liveValues);
  const save = async (values: CmsRecord["values"], publishStatus: CmsRecord["publishStatus"] = "draft") => {
    const current = await getRecord("articles", article.id);
    return saveRecord("articles", article.id, { ...current, publishStatus, values: { ...current.values, ...values } });
  };
  for (const [field, label] of [["author", "Author"], ["category", "Category"]]) {
    const before = String(article.values[field]);
    await save({ [field]: "nobody-here" });
    const refusal = new RegExp(`${label} “nobody-here” doesn’t exist`);
    await assert.rejects(setPublishStatus("articles", [article.id], "queued_to_publish"), refusal);
    await assert.rejects(save({}, "queued_to_publish"), refusal);
    await save({ [field]: before });
  }
  // An item that is live with a value nothing has keeps publishing.
  const store = getDataStore();
  const collection = getCollectionOrThrow("articles");
  const current = await getRecord("articles", article.id);
  const orphaned = { ...current.values, author: "left-long-ago" };
  await store.updateRecord(collection, { ...current, publishStatus: "published", values: orphaned }, undefined, { liveValuesPatch: { author: "left-long-ago" } });
  await save({ title: "Edited" });
  const [queued] = await setPublishStatus("articles", [article.id], "queued_to_publish");
  assert.equal(queued.publishStatus, "queued_to_publish");
  await publishQueued("articles");
  const published = await getRecord("articles", article.id);
  assert.deepEqual([published.publishStatus, published.liveValues?.title], ["published", "Edited"]);
  // A scheduled publish and a selected one name exact versions, and pass too.
  const again = await save({ title: "Edited again" });
  await publishQueued(undefined, [{ collectionId: "articles", id: again.id, modifiedAt: again.modifiedAt }], "selected");
  assert.equal((await getRecord("articles", article.id)).liveValues?.title, "Edited again");
  // The local staging content build makes the same exception.
  const record = await getRecord("articles", article.id);
  await validateLocalReferences({ collections: {}, redirects: [] }, [{ collection, record: { ...record, values: { ...record.values, category: "" } }, title: "Edited" }]);
});

test("a category that is live under its old name can still be chosen", async (t) => {
  setup(t);
  const category = await createRecord("article-categories", { name: "Old name", slug: "old-name" });
  await setPublishStatus("article-categories", [category.id], "queued_to_publish");
  await publishQueued("article-categories");
  const live = await getRecord("article-categories", category.id);
  await saveRecord("article-categories", category.id, { ...live, publishStatus: "draft", values: { ...live.values, slug: "new-name" } });
  const [article] = (await findRecords("articles", () => true)).filter((record) => record.liveValues);
  await saveRecord("articles", article.id, { ...article, publishStatus: "draft", values: { ...article.values, category: "old-name" } });
  await setPublishStatus("articles", [article.id], "queued_to_publish");
  await publishQueued("articles");
  assert.equal((await getRecord("articles", article.id)).liveValues?.category, "old-name");
});

test("a required image that can't be read is never published", async (t) => {
  setup(t);
  const [article] = (await findRecords("articles", () => true)).filter((record) => record.liveValues);
  const collection = getCollectionOrThrow("articles");
  await getDataStore().updateRecord(collection, { ...article, publishStatus: "draft", values: { ...article.values, coverImage: '{"url":"/a.webp"}' } });
  await assert.rejects(setPublishStatus("articles", [article.id], "queued_to_publish"), /Cover image can’t be read/);
  const stored = await getRecord("articles", article.id);
  await assert.rejects(saveRecord("articles", article.id, { ...stored, publishStatus: "published" }), isValidation(/Cover image can’t be read/));
});

test("a list whose first item is empty doesn't empty a single image, video or file", () => {
  for (const type of ["image", "video", "file"] as const) {
    const field = { key: "media", label: "Media", type } as CmsField;
    for (const raw of [["", "https://example.test/x.webp"], [null, { src: "https://example.test/x.webp" }]]) {
      assert.throws(() => validateFieldValue(field, raw as unknown as string, false), /Media can’t be read/, type + JSON.stringify(raw));
      assert.throws(() => validateFieldValue(field, JSON.stringify(raw), false), /Media can’t be read/, type);
    }
    assert.equal(validateFieldValue(field, ["", null] as unknown as string, false), "");
  }
});

test("values that aren't an object are refused instead of creating or saving a blank record", async (t) => {
  setup(t);
  const count = async () => (await findRecords("articles", () => true)).length;
  const before = await count();
  const [article] = await findRecords("articles", () => true);
  for (const values of ["abc", [1], null, 5]) {
    await assert.rejects(createRecord("articles", values as unknown as CmsRecord["values"]), isValidation(/object of field values/), JSON.stringify(values));
    await assert.rejects(saveRecord("articles", article.id, { ...article, values: values as unknown as CmsRecord["values"] }), isValidation(/object of field values/));
  }
  assert.equal(await count(), before);
});
