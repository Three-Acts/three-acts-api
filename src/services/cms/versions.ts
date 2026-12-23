import { defaultValueForField, hasPublishWorkflow, isReadOnlyField, type CmsCollection, type CmsRecord } from "../../domains/cms-schema/index.js";
import { isLinkedRedirect, linkedPaths } from "./redirect-policy.js";

export type { RecordVersion } from "../../domains/cms-schema/index.js";
export type VersionQuery = { offset: number; limit: number } | { versionId: string };

export function supportsVersions(collection: CmsCollection): boolean {
  return hasPublishWorkflow(collection) || collection.id === "discount-codes" || collection.id === "redirect-rules";
}

// These fields are writable in some contexts but replaying them alongside a
// description, price or redirect would rewind business operations or routing.
export const redirectCounters = ["hits", "lastHitAt"];
const protectedFields: Record<string, readonly string[]> = {
  products: ["inventory", "availability"],
  "discount-codes": ["timesUsed"],
  "page-settings": ["pagePath"],
  "redirect-rules": redirectCounters
};

/** Reapply the current registry on reads so retired fields cannot be restored. */
export function versionValues(collection: CmsCollection, values: CmsRecord["values"], mode: "capture" | "read", current = values): CmsRecord["values"] {
  const result: CmsRecord["values"] = {};
  for (const field of collection.fields) {
    if (isReadOnlyField(field) || protectedFields[collection.id]?.includes(field.key)) continue;
    if (isLinkedRedirect(collection.id, current) && linkedPaths.includes(field.key)) continue;
    // Capture a previously blank field, but never clear a new field absent from an older schema.
    if (mode === "read" && !Object.hasOwn(values, field.key)) continue;
    result[field.key] = values[field.key] ?? defaultValueForField(field);
  }
  return result;
}
