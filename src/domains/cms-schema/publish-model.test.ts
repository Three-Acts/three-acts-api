import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collectionRegistry } from "./registry.js";
import { resolveSavedStatus, sameRecordValues } from "./publish-model.js";
import type { CmsCollection, CmsRecordValue } from "./types.js";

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
