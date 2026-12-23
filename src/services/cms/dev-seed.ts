import { hasPublishWorkflow } from "../../domains/cms-schema/columns.js";
import { collectionRegistry } from "../../domains/cms-schema/registry.js";
import { cloneSeedCollections, type SeedCollections } from "../../domains/cms-schema/seed/index.js";
import { createValidationCollector, validateFieldValue } from "../../domains/cms-schema/validation.js";

/**
 * The demo content, in the form a save stores. Some of it is written another
 * way, such as a link as plain text, so without this the first save of an item
 * would make fields nobody touched differ from the live site.
 */
export function devSeed(): SeedCollections {
  const seed = cloneSeedCollections();
  for (const collection of collectionRegistry.filter(hasPublishWorkflow)) {
    for (const record of seed[collection.id] ?? []) {
      for (const values of [record.values, record.liveValues]) {
        if (!values) continue;
        for (const field of collection.fields) {
          const value = values[field.key];
          if (value !== undefined) values[field.key] = createValidationCollector().attempt(() => validateFieldValue(field, value, false), value);
        }
      }
    }
  }
  return seed;
}
