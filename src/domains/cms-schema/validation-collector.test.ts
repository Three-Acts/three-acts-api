import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CmsError } from "./errors.js";
import { collectionRegistry } from "./registry.js";
import { createValidationCollector, defaultValueForField, validateFieldValue } from "./validation.js";

const articles = collectionRegistry.find((collection) => collection.id === "articles")!;

describe("createValidationCollector", () => {
  it("names every refused field at once, first field first", () => {
    const issues = createValidationCollector();
    for (const field of articles.fields) issues.attempt(() => validateFieldValue(field, defaultValueForField(field), true), "");
    assert.throws(() => issues.throwIfAny(), (error: unknown) => {
      assert.ok(error instanceof CmsError);
      assert.equal(error.code, "validation");
      const details = error.details as { field: string; fields: Array<{ field: string; message: string }> };
      const required = articles.fields.filter((field) => field.required && !("computed" in field && field.computed)).map((field) => field.key);
      assert.deepEqual(details.fields.map((issue) => issue.field), required);
      assert.equal(details.field, required[0]);
      assert.match(error.message, new RegExp(`^${required.length} fields need attention: `));
      return true;
    });
  });

  it("rethrows a single refusal unchanged and passes non-validation errors through", () => {
    const single = createValidationCollector();
    single.attempt(() => { throw new CmsError("validation", "Title is required.", { details: { field: "title" } }); }, "");
    assert.throws(() => single.throwIfAny(), { message: "Title is required." });
    const other = createValidationCollector();
    assert.throws(() => other.attempt(() => { throw new CmsError("conflict", "changed"); }, ""), { code: "conflict" });
    assert.doesNotThrow(() => other.throwIfAny());
  });
});
