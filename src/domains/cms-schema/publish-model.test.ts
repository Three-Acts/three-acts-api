import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collectionRegistry } from "./registry.js";
import { resolveSavedStatus, sameRecordValues } from "./publish-model.js";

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
