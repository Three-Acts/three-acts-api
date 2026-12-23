import assert from "node:assert/strict";
import { test } from "node:test";
import { hasPublishWorkflow, isReadOnlyField } from "../../domains/cms-schema/columns.js";
import { resolveSavedStatus } from "../../domains/cms-schema/publish-model.js";
import { collectionRegistry } from "../../domains/cms-schema/registry.js";
import { validateFieldValue } from "../../domains/cms-schema/validation.js";
import { devSeed } from "./dev-seed.js";

test("saving published demo content without a change leaves it published", () => {
  const seed = devSeed();
  let checked = 0;
  for (const collection of collectionRegistry.filter(hasPublishWorkflow)) {
    for (const record of seed[collection.id] ?? []) {
      if (record.publishStatus !== "published") continue;
      const saved = { ...record.values };
      for (const field of collection.fields) if (!isReadOnlyField(field)) saved[field.key] = validateFieldValue(field, record.values[field.key], false);
      assert.equal(resolveSavedStatus(collection, record, "draft", saved).publishStatus, "published", `${collection.id}/${record.id}`);
      checked += 1;
    }
  }
  assert.ok(checked > 20);
});
