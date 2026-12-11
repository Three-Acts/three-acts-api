import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyComputedFields, computeReadingTime } from "./computed.js";
import { collectionRegistry } from "./registry.js";
import { isReadOnlyField } from "./columns.js";

const articles = collectionRegistry.find((collection) => collection.id === "articles")!;
const words = (count: number) => Array.from({ length: count }, (_, index) => `word${index}`).join(" ");

describe("computeReadingTime", () => {
  it("is 0 for empty text and at least 1 minute otherwise", () => {
    assert.equal(computeReadingTime(""), 0);
    assert.equal(computeReadingTime("   \n "), 0);
    assert.equal(computeReadingTime("One word"), 1);
  });

  it("does not count Markdown markers as words", () => {
    assert.equal(computeReadingTime(`## Heading\n\n- ${words(225)}`), 2);
    assert.equal(computeReadingTime(`## - > ** ${words(225)}`), 1);
  });

  it("rounds up whole minutes at 225 words per minute", () => {
    assert.equal(computeReadingTime(words(225)), 1);
    assert.equal(computeReadingTime(words(226)), 2);
    assert.equal(computeReadingTime(words(900)), 4);
  });
});

describe("applyComputedFields", () => {
  it("marks the articles reading time as a read-only computed field", () => {
    const field = articles.fields.find((candidate) => candidate.key === "readingTime")!;
    assert.equal(isReadOnlyField(field), true);
  });

  it("computes on create and when the source changes", () => {
    assert.equal(applyComputedFields(articles, { body: words(500), readingTime: 99 }).readingTime, 3);
    assert.equal(applyComputedFields(articles, { body: words(500), readingTime: 7 }, { body: words(10), readingTime: 7 }).readingTime, 3);
  });

  it("keeps the stored value when the source is unchanged, so untouched saves never differ from the live snapshot", () => {
    const previous = { body: words(500), readingTime: 7 };
    assert.equal(applyComputedFields(articles, { body: words(500), readingTime: 1 }, previous).readingTime, 7);
  });

  it("does not count link targets as words", () => {
    assert.equal(computeReadingTime(`[Read the docs](https://example.com/${"a/".repeat(10)}) ${words(222)}`), 1);
  });

  it("reuses the live value when the source returns to the live source", () => {
    const live = { body: words(500), readingTime: 9 };
    assert.equal(applyComputedFields(articles, { body: words(500) }, { body: words(10), readingTime: 1 }, live).readingTime, 9);
    assert.equal(applyComputedFields(articles, { body: words(600) }, { body: words(10), readingTime: 1 }, live).readingTime, 3);
  });

  it("fills a missing stored value even when the source is unchanged", () => {
    assert.equal(applyComputedFields(articles, { body: words(500) }, { body: words(500), readingTime: "" }).readingTime, 3);
  });
});

describe("permanent-redirect", () => {
  const redirects = collectionRegistry.find((collection) => collection.id === "redirect-rules")!;
  it("always follows the status code, overriding a stored contradiction", () => {
    assert.equal(applyComputedFields(redirects, { statusCode: "301", permanent: false }, { statusCode: "301", permanent: false }).permanent, true);
    assert.equal(applyComputedFields(redirects, { statusCode: "308" }).permanent, true);
    assert.equal(applyComputedFields(redirects, { statusCode: "302", permanent: true }).permanent, false);
    assert.equal(applyComputedFields(redirects, { statusCode: "" }).permanent, false);
  });
});
