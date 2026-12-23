import assert from "node:assert/strict";
import test from "node:test";
import { CmsError, collectionRegistry, type CmsCollection, type CmsRecordValue } from "../../domains/cms-schema/index.js";
import { MemoryDataStore } from "./memory-store.js";
import { setDataStoreForTests } from "./resolve-store.js";
import { createRecord, deleteRecord, getRecord, importRecords, publishQueued, saveRecord, setPublishStatus } from "./service.js";

function fixture(id: string): CmsCollection {
  return {
    id, label: id, tableName: id, titleField: "title",
    fields: [
      { key: "title", label: "Title", type: "text", required: true },
      { key: "slug", label: "Slug", type: "slug" },
      { key: "count", label: "Count", type: "number" },
      { key: "kind", label: "Kind", type: "select", options: [{ label: "Article", value: "article" }] },
      { key: "date", label: "Date", type: "datetime" },
      { key: "cover", label: "Cover", type: "image", bucket: "assets", required: true },
      { key: "schema", label: "Schema", type: "textarea", format: "json-ld" },
      { key: "gallery", label: "Gallery", type: "image-gallery", bucket: "assets", maxItems: 1 }
    ],
    listColumns: [{ key: "title", label: "Title" }]
  };
}
const complete = { title: "Ready", cover: "/cover.jpg", count: 1, kind: "article", date: "2026-11-06T09:00:00.000Z", schema: "", gallery: "[]" };
const isValidation = (error: unknown) => error instanceof CmsError && error.code === "validation";

test("publication validates every selected field before mutation, and draft saves preserve live values", async (t) => {
  const collection = fixture("lifecycle-validation");
  const other = fixture("lifecycle-validation-other");
  collectionRegistry.push(collection, other);
  const store = new MemoryDataStore();
  setDataStoreForTests(store);
  t.after(() => {
    collectionRegistry.splice(collectionRegistry.indexOf(collection), 1);
    collectionRegistry.splice(collectionRegistry.indexOf(other), 1);
    setDataStoreForTests(undefined);
  });

  const valid = await createRecord(collection.id, { ...complete, slug: "ready" });
  const blank = await createRecord(collection.id);
  await assert.rejects(setPublishStatus(collection.id, [valid.id, blank.id], "queued_to_publish"), /Title is required/);
  assert.equal((await getRecord(collection.id, valid.id)).publishStatus, "not_published");
  assert.equal((await getRecord(collection.id, blank.id)).publishStatus, "not_published");

  await assert.rejects(setPublishStatus(collection.id, [valid.id, "missing"], "draft"), (error: unknown) => error instanceof CmsError && error.code === "not_found");
  assert.equal((await getRecord(collection.id, valid.id)).publishStatus, "not_published");

  // Persisted legacy/corrupted values must be checked even when they bypassed normal saves.
  const invalidValues: Array<[string, CmsRecordValue]> = [
    ["count", "not a number"], ["count", Infinity], ["kind", "unknown"], ["date", "invalid date"],
    ["cover", ""], ["schema", "{broken"], ["gallery", '[{"src":"/a.jpg"},{"src":"/b.jpg"}]']
  ];
  for (const [field, value] of invalidValues) {
    const [invalid] = await store.insertRecords(collection, [{ publishStatus: "not_published", values: { ...complete, [field]: value } }]);
    await assert.rejects(setPublishStatus(collection.id, [valid.id, invalid.id], "queued_to_publish"), isValidation, field);
    assert.equal((await getRecord(collection.id, valid.id)).publishStatus, "not_published", field);
    await store.deleteRecord(collection, invalid.id);
  }

  await setPublishStatus(collection.id, [valid.id], "queued_to_publish");
  const [invalidQueued] = await store.insertRecords(other, [{ publishStatus: "queued_to_publish", values: { ...complete, title: "" } }]);
  await assert.rejects(publishQueued(), /Title is required/);
  assert.equal((await getRecord(collection.id, valid.id)).publishStatus, "queued_to_publish");
  assert.equal((await getRecord(collection.id, valid.id)).liveValues, null);
  assert.equal((await getRecord(other.id, invalidQueued.id)).publishStatus, "queued_to_publish");
  await store.deleteRecord(other, invalidQueued.id);

  await publishQueued(collection.id);
  const live = await getRecord(collection.id, valid.id);
  const draft = await saveRecord(collection.id, valid.id, { ...live, publishStatus: "draft", values: { ...live.values, title: "" } });
  assert.equal(draft.publishStatus, "draft");
  assert.equal(draft.values.title, "");
  assert.equal(draft.liveValues?.title, "Ready");
  const queued = await saveRecord(collection.id, valid.id, { ...draft, publishStatus: "queued_to_publish", values: { ...draft.values, title: "Next version" } });
  const [dequeued] = await setPublishStatus(collection.id, [queued.id], "draft");
  assert.equal(dequeued.publishStatus, "draft");
  assert.equal(dequeued.liveValues?.title, "Ready");
  assert.equal((await publishQueued(collection.id)).published, 0);
});

test("required rich-text fields block queueing while drafts can remain empty", async (t) => {
  const collection: CmsCollection = { id: "required-rich-text", label: "Notes", tableName: "required_rich_text", fields: [
    { key: "title", label: "Title", type: "text" },
    { key: "story", label: "Story", type: "textarea", format: "rich-text", required: true }
  ], listColumns: [{ key: "title", label: "Title" }] };
  collectionRegistry.push(collection);
  setDataStoreForTests(new MemoryDataStore());
  t.after(() => { collectionRegistry.splice(collectionRegistry.indexOf(collection), 1); setDataStoreForTests(undefined); });
  const draft = await createRecord(collection.id, { title: "Draft", story: "" });
  assert.equal(draft.values.story, "");
  await assert.rejects(setPublishStatus(collection.id, [draft.id], "queued_to_publish"), /Story is required/);
  assert.equal((await getRecord(collection.id, draft.id)).publishStatus, "not_published");
});

test("unique slugs reject the complete import or conflicting write without partial mutation", async (t) => {
  const collection = fixture("lifecycle-uniqueness");
  collectionRegistry.push(collection);
  const store = new MemoryDataStore();
  setDataStoreForTests(store);
  t.after(() => { collectionRegistry.splice(collectionRegistry.indexOf(collection), 1); setDataStoreForTests(undefined); });

  const first = await createRecord(collection.id, { ...complete, slug: "one" });
  await assert.rejects(createRecord(collection.id, { ...complete, slug: "one" }), /Slug must be unique/);
  await assert.rejects(importRecords(collection.id, [{ ...complete, slug: "two" }, { ...complete, slug: "one" }]), /Slug must be unique/);
  assert.equal((await store.listRecords(collection, {})).total, 1);
  await assert.rejects(importRecords(collection.id, [{ slug: "two" }, { slug: "two" }]), /Slug must be unique/);
  assert.equal((await store.listRecords(collection, {})).total, 1);

  const second = await createRecord(collection.id, { ...complete, slug: "two" });
  await assert.rejects(saveRecord(collection.id, second.id, { ...second, values: { ...second.values, slug: "one" } }), /Slug must be unique/);
  assert.equal((await getRecord(collection.id, second.id)).values.slug, "two");
  await saveRecord(collection.id, first.id, first);

  // The shared synchronous engine protects file/memory writes when service preflights race.
  const results = await Promise.allSettled([
    store.insertRecords(collection, [{ publishStatus: "not_published", values: { ...complete, slug: "race" } }]),
    store.insertRecords(collection, [{ publishStatus: "not_published", values: { ...complete, slug: "race" } }])
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
});

test("a refused bulk queue names every failing record and every missing field", async (t) => {
  const collection = fixture("lifecycle-bulk-refusal");
  collectionRegistry.push(collection);
  setDataStoreForTests(new MemoryDataStore());
  t.after(() => {
    collectionRegistry.splice(collectionRegistry.indexOf(collection), 1);
    setDataStoreForTests(undefined);
  });

  const valid = await createRecord(collection.id, { ...complete, slug: "ready" });
  const noCover = await createRecord(collection.id, { ...complete, slug: "no-cover", title: "No cover", cover: "" });
  const blank = await createRecord(collection.id);
  await assert.rejects(setPublishStatus(collection.id, [valid.id, noCover.id, blank.id], "queued_to_publish"), (error: unknown) => {
    assert.ok(isValidation(error));
    const { records } = (error as CmsError).details as { records: Array<{ id: string; title: string; message: string; fields?: Array<{ field: string; message: string }> }> };
    assert.deepEqual(records.map((refusal) => refusal.id), [noCover.id, blank.id]);
    assert.equal(records[0].title, "No cover");
    assert.match(records[0].message, /Cover is required/);
    assert.deepEqual(records[0].fields?.map((issue) => issue.field), ["cover"]);
    assert.equal(records[1].title, "Untitled");
    assert.match(records[1].message, /2 fields need attention: Title is required; Cover is required/);
    assert.deepEqual(records[1].fields?.map((issue) => issue.field), ["title", "cover"]);
    assert.match((error as CmsError).message, /^2 items can't be queued\./);
    return true;
  });
  for (const id of [valid.id, noCover.id, blank.id]) assert.equal((await getRecord(collection.id, id)).publishStatus, "not_published");
});

test("data-mode saves enforce required fields while editorial drafts may stay incomplete", async (t) => {
  const dataCollection: CmsCollection = { ...fixture("lifecycle-data-required"), mode: "data" };
  collectionRegistry.push(dataCollection);
  const store = new MemoryDataStore();
  setDataStoreForTests(store);
  t.after(() => { collectionRegistry.splice(collectionRegistry.indexOf(dataCollection), 1); setDataStoreForTests(undefined); });

  const blankDataRecord = await createRecord(dataCollection.id);
  await assert.rejects(saveRecord(dataCollection.id, blankDataRecord.id, blankDataRecord), (error: unknown) => {
    assert.ok(isValidation(error));
    assert.match((error as Error).message, /Title is required/);
    return true;
  });
  assert.equal((await getRecord(dataCollection.id, blankDataRecord.id)).values.title, "");
  await assert.rejects(importRecords(dataCollection.id, [complete, { ...complete, title: "" }]), (error: unknown) => {
    assert.ok(isValidation(error));
    assert.match((error as Error).message, /Import row 2: Title is required/);
    return true;
  });
  assert.equal((await store.listRecords(dataCollection, {})).total, 1, "a rejected data import creates no partial records");

  const editorial = fixture("lifecycle-editorial-draft");
  collectionRegistry.push(editorial);
  t.after(() => collectionRegistry.splice(collectionRegistry.indexOf(editorial), 1));
  const blankDraft = await createRecord(editorial.id);
  const savedDraft = await saveRecord(editorial.id, blankDraft.id, blankDraft);
  assert.equal(savedDraft.values.title, "");

  const redirect = await createRecord("redirect-rules");
  assert.equal(redirect.values.statusCode, "301");
  assert.equal(redirect.values.permanent, true, "the direct API create applies the registry default before computed fields");
});

test("a referenced slug cannot be changed while other records point at it", async (t) => {
  const store = new MemoryDataStore();
  setDataStoreForTests(store);
  t.after(() => setDataStoreForTests(undefined));

  const author = await createRecord("authors", { name: "Ref Author", slug: "ref-author", bio: "Bio" });
  const article = await createRecord("articles", { title: "Uses ref author", slug: "uses-ref-author", author: "ref-author" });
  await assert.rejects(saveRecord("authors", author.id, { ...author, values: { ...author.values, slug: "renamed-author" } }), (error: unknown) => {
    assert.ok(isValidation(error));
    const details = (error as CmsError).details as { field: string; references: Array<{ id: string; title: string }> };
    assert.equal(details.field, "slug");
    assert.deepEqual(details.references.map((use) => use.id), [article.id]);
    assert.match((error as CmsError).message, /Slug “ref-author” is used by 1 article \(“Uses ref author”\)/);
    return true;
  });
  assert.equal((await getRecord("authors", author.id)).values.slug, "ref-author");

  // Other fields still save; once nothing points at the slug it can change.
  await saveRecord("authors", author.id, { ...author, values: { ...author.values, name: "Ref Author Renamed" } });
  const detached = await getRecord("articles", article.id);
  await saveRecord("articles", article.id, { ...detached, values: { ...detached.values, author: "" } });
  const current = await getRecord("authors", author.id);
  const renamed = await saveRecord("authors", author.id, { ...current, values: { ...current.values, slug: "renamed-author" } });
  assert.equal(renamed.values.slug, "renamed-author");
});


test("redirect code cannot become ambiguous on save or import", async (t) => {
  setDataStoreForTests(new MemoryDataStore());
  t.after(() => setDataStoreForTests(undefined));
  const redirect = await createRecord("redirect-rules", { sourcePath: "redirect-code-proof", targetUrl: "/about" });
  await assert.rejects(saveRecord("redirect-rules", redirect.id, { ...redirect, values: { ...redirect.values, statusCode: "" } }), /Status code is required/);
  assert.equal((await getRecord("redirect-rules", redirect.id)).values.statusCode, "301");
  const [imported] = await importRecords("redirect-rules", [{ sourcePath: "redirect-default-import", targetUrl: "/about" }]);
  assert.equal(imported.values.statusCode, "301");
  assert.equal(imported.values.permanent, true);
  await assert.rejects(importRecords("redirect-rules", [{ sourcePath: "redirect-blank-code", targetUrl: "/about", statusCode: "" }]), /Status code is required/);
});

test("a slug that cannot be one part of a web address is refused before it can go live", async (t) => {
  setDataStoreForTests(new MemoryDataStore());
  t.after(() => setDataStoreForTests(undefined));
  const author = await createRecord("authors", { name: "Ada", slug: "ada", bio: "Bio" });
  await setPublishStatus("authors", [author.id], "queued_to_publish");
  await publishQueued();

  // Drafts stay lenient, as they are for missing required values.
  for (const slug of ["spring/summer", "..", ".", "a?b", "a#b", "100%", "back\\slash", "line\nbreak", "é".repeat(128)]) {
    const draft = await createRecord("authors", { name: "Draft", slug, bio: "Bio" });
    await assert.rejects(setPublishStatus("authors", [draft.id], "queued_to_publish"), (error: unknown) =>
      isValidation(error) && /Slug/.test((error as Error).message), JSON.stringify(slug));
    await assert.rejects(saveRecord("authors", draft.id, { ...draft, publishStatus: "queued_to_publish" }, draft.modifiedAt), /Slug/);
  }
  for (const slug of ["Spring Summer", "été", "v1.2", "a".repeat(200)]) {
    const fine = await createRecord("authors", { name: "Fine", slug, bio: "Bio" });
    await setPublishStatus("authors", [fine.id], "queued_to_publish");
  }
});

test("values the database would refuse get a field message instead of an outage", async (t) => {
  setDataStoreForTests(new MemoryDataStore());
  t.after(() => setDataStoreForTests(undefined));
  const author = (patch: Record<string, unknown>) => createRecord("authors", { name: "Ada", slug: "ada", bio: "Bio", ...patch } as Record<string, CmsRecordValue>);
  const refused = (field: string, pattern: RegExp) => (error: unknown) => isValidation(error) && pattern.test((error as Error).message) && (error as CmsError & { details: { field: string } }).details.field === field;

  await assert.rejects(author({ name: "a\u0000b" }), refused("name", /characters that can’t be saved/));
  await assert.rejects(author({ bio: "a\ud800b" }), refused("bio", /characters that can’t be saved/));
  await assert.rejects(author({ slug: "s".repeat(5000) }), refused("slug", /too long/));
  await assert.rejects(createRecord("articles", { publishedAt: "+099999-01-01T00:00:00Z" }), refused("publishedAt", /valid date/));
  await assert.rejects(createRecord("articles", { publishedAt: "0000-01-01T00:00:00Z" }), refused("publishedAt", /valid date/));
  await author({ name: "Emoji 🎉", slug: "s".repeat(2000) });
});

test("writes that would be silently changed or invented are refused", async (t) => {
  setDataStoreForTests(new MemoryDataStore());
  t.after(() => setDataStoreForTests(undefined));
  const date = (publishedAt: string) => createRecord("articles", { publishedAt });
  for (const impossible of ["2026-02-30", "2026-04-31T10:00:00Z", "2/30/2026", "30 Feb 2026", "February 30, 2026", "1", "March 5"]) {
    await assert.rejects(date(impossible), /valid date/, impossible);
  }
  for (const [given, stored] of [["2028-02-29", "2028-02-29"], ["3/5/2026", "2026-03-05"], ["5 March 2026", "2026-03-05"], ["2026", "2026-01-01"], ["2026-03-05T23:00:00-05:00", "2026-03-06"]]) {
    assert.match(String((await date(given)).values.publishedAt), /^\d{4}-/, given);
    if (/[TZ-]/.test(given)) assert.ok(String((await date(given)).values.publishedAt).startsWith(stored), given);
  }
  await assert.rejects(createRecord("articles", { title: { a: 1 } as unknown as string }), /Title must be text/);
  await assert.rejects(createRecord("articles", { title: ["a"] as unknown as string }), /Title must be text/);
  await assert.rejects(createRecord("products", { price: "0x10" }), /must be a number/);
  for (const row of [null, "abc", 5, []]) {
    await assert.rejects(importRecords("authors", [{ name: "Ok" }, row] as unknown as Array<Record<string, CmsRecordValue>>), /Import row 2: .*column/, JSON.stringify(row));
  }
});

test("a long unique value stored earlier doesn't stop the rest of its record from saving", async (t) => {
  const store = new MemoryDataStore();
  setDataStoreForTests(store);
  t.after(() => setDataStoreForTests(undefined));
  const long = "s".repeat(2100);
  const authors = collectionRegistry.find(({ id }) => id === "authors")!;
  const [stored] = await store.insertRecords(authors, [{ publishStatus: "not_published", values: { name: "Ada", slug: long, bio: "Bio" } }]);
  const saved = await saveRecord("authors", stored.id, { ...stored, values: { ...stored.values, bio: "Edited" } }, stored.modifiedAt);
  assert.equal(saved.values.bio, "Edited");
  await assert.rejects(saveRecord("authors", saved.id, { ...saved, values: { ...saved.values, slug: long + "x" } }, saved.modifiedAt), /too long/);
});

test("an ID in capitals, which Postgres would find, doesn't get past the checks on deleting", async (t) => {
  const store = new MemoryDataStore(() => ({}));
  setDataStoreForTests(store);
  t.after(() => setDataStoreForTests(undefined));
  const topic = await createRecord("article-categories", { name: "Notes", slug: "notes" });
  const get = store.getRecord.bind(store);
  t.mock.method(store, "getRecord", (collection: Parameters<typeof get>[0], id: string) => get(collection, id.toLowerCase()));
  const removed = t.mock.method(store, "deleteRecord", async () => true);
  await assert.rejects(deleteRecord("article-categories", topic.id.toUpperCase()), { code: "not_found" });
  assert.equal(removed.mock.callCount(), 0);
  await deleteRecord("article-categories", topic.id);
  assert.equal(removed.mock.callCount(), 1);
});
