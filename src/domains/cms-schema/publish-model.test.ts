import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collectionRegistry } from "./registry.js";
import { resolveSavedStatus, sameRecordValues } from "./publish-model.js";
import type { CmsCollection, CmsField, CmsRecordValue } from "./types.js";

const articles = collectionRegistry.find((collection) => collection.id === "articles")!;
const orders = collectionRegistry.find((collection) => collection.id === "orders")!;
const live = { title: "Live", body: "Text" };

describe("resolveSavedStatus (the shared publish model)", () => {
  it("keeps the snapshot and makes edits of a published record a draft", () => {
    assert.deepEqual(resolveSavedStatus(articles, { publishStatus: "published", liveValues: live }, "published", { ...live, title: "Edited" }), { publishStatus: "draft", liveValues: live });
  });
  it("returns to published when values match the snapshot again (missing, null and \"\" are equal)", () => {
    assert.deepEqual(resolveSavedStatus(articles, { publishStatus: "draft", liveValues: live }, "draft", { ...live, excerpt: null }), { publishStatus: "published", liveValues: live });
  });
  it("returns to published when a value is only stored in another form", () => {
    const extended: CmsCollection = { ...articles, fields: [
      ...articles.fields,
      { key: "featured", label: "Featured", type: "boolean" },
      { key: "weeks", label: "Weeks", type: "number" },
      { key: "photos", label: "Photos", type: "image-gallery", bucket: "photos" }
    ] };
    const snapshot = { ...live, publishedAt: "2026-11-06T10:00:00+00:00" };
    const status = (values: Record<string, CmsRecordValue>) =>
      resolveSavedStatus(extended, { publishStatus: "draft", liveValues: snapshot }, "draft", { ...snapshot, publishedAt: "2026-11-06T10:00:00.000Z", featured: false, weeks: 0, photos: "[]", ...values }).publishStatus;
    assert.equal(status({}), "published");
    const changes: Record<string, CmsRecordValue>[] = [{ featured: true }, { weeks: 1 }, { photos: '["a"]' }, { publishedAt: "2026-11-06T11:00:00.000Z" }, { publishedAt: null }, { title: "" }, { removedField: "x" }];
    for (const change of changes) assert.equal(status(change), "draft", JSON.stringify(change));
  });
  it("compares lists and groups by their fields, and ignores a live value whose field is gone", () => {
    const group = (cardinality?: "multiple"): CmsField => ({ key: "group", label: "Group", type: "object", cardinality, fields: [
      { key: "open", label: "Open", type: "boolean" }, { key: "street", label: "Street", type: "text" }, { key: "from", label: "From", type: "datetime" }
    ] });
    const status = (field: CmsField, before: unknown, after: unknown) => resolveSavedStatus(
      { ...articles, fields: [...articles.fields, field] },
      { publishStatus: "draft", liveValues: { ...live, removed: "Old", group: JSON.stringify(before) } }, "draft", { ...live, group: JSON.stringify(after) }
    ).publishStatus;
    const before = { id: "a", values: { street: "Main", from: "2026-11-06T10:00:00+00:00" } };
    const after = { id: "a", values: { open: false, street: "Main", from: "2026-11-06T10:00:00.000Z" } };
    assert.equal(status(group(), before, after), "published");
    assert.equal(status(group("multiple"), [JSON.stringify(before)], [JSON.stringify(after)]), "published");
    const dates: CmsField = { key: "group", label: "Dates", type: "datetime", cardinality: "multiple" };
    assert.equal(status(dates, ["2026-11-06T10:00:00+00:00"], ["2026-11-06T10:00:00.000Z"]), "published");
    const edited = { id: "a", values: { ...after.values, street: "Side" } };
    assert.equal(status(group(), before, edited), "draft");
    assert.equal(status(group("multiple"), [JSON.stringify(before)], [JSON.stringify(edited)]), "draft");
    assert.equal(status(group("multiple"), [JSON.stringify(before)], [JSON.stringify(after), JSON.stringify({ ...after, id: "b" })]), "draft");
    assert.equal(status(group(), "not a group", "another text"), "draft");
  });
  it("ignores a calculated value, which only follows the field it is worked out from", () => {
    const status = (values: Record<string, CmsRecordValue>) =>
      resolveSavedStatus(articles, { publishStatus: "draft", liveValues: live }, "draft", { ...live, readingTime: 1, ...values }).publishStatus;
    assert.equal(status({}), "published");
    assert.equal(status({ body: "Longer text", readingTime: 2 }), "draft");
  });
  it("keeps queued records queued and clears the snapshot on unpublish", () => {
    assert.equal(resolveSavedStatus(articles, { publishStatus: "queued_to_publish", liveValues: live }, undefined, { ...live, title: "x" }).publishStatus, "queued_to_publish");
    assert.deepEqual(resolveSavedStatus(articles, { publishStatus: "published", liveValues: live }, "not_published", live), { publishStatus: "not_published", liveValues: null });
  });
  it("never publishes a record without a snapshot, and ignores status for collections without a workflow", () => {
    assert.equal(resolveSavedStatus(articles, { publishStatus: "not_published", liveValues: null }, "published", live).publishStatus, "draft");
    assert.deepEqual(resolveSavedStatus(orders, { publishStatus: "published", liveValues: null }, "draft", {}), { publishStatus: "published", liveValues: null });
  });
  it("sameRecordValues treats missing, null and empty string alike", () => {
    assert.equal(sameRecordValues({ a: "", b: null }, {}), true);
    assert.equal(sameRecordValues({ a: 0 }, { a: "" }), false);
  });
});
