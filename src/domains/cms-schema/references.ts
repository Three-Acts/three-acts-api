import { CmsError } from "./errors.js";
import { collectionRegistry } from "./registry.js";
import type { CmsCollection, CmsRecord, CmsRecordValue, PrimitiveField } from "./types.js";
import type { CmsField } from "./types.js";
import { parseMultipleValue, parseObjectValue } from "./structured.js";

/** A field in some collection that stores another collection's `valueField` (see `PrimitiveField.reference`). */
export type ReferencingField = { collection: CmsCollection; field: PrimitiveField; valueField: string };

/** Every registry field that references `targetCollectionId`. */
export function referencingFields(targetCollectionId: string, registry: CmsCollection[] = collectionRegistry): ReferencingField[] {
  const result: ReferencingField[] = [];
  for (const collection of registry) {
    for (const field of collection.fields) {
      const reference = "reference" in field ? field.reference : undefined;
      if (reference?.collectionId === targetCollectionId) result.push({ collection, field: field as PrimitiveField, valueField: reference.valueField });
    }
  }
  return result;
}

/** A record that points at a value, in its working values or its live snapshot. */
export type ReferenceUse = { collectionId: string; collectionLabel: string; id: string; title: string };

/** Records of `collection` whose `fieldKey` (working or live) equals `value`. */
export function referenceUses(collection: CmsCollection, records: CmsRecord[], fieldKey: string, value: string): ReferenceUse[] {
  return records
    .filter((record) => String(record.values[fieldKey] ?? "") === value || String(record.liveValues?.[fieldKey] ?? "") === value)
    .map((record) => ({
      collectionId: collection.id,
      collectionLabel: collection.label,
      id: record.id,
      title: String((collection.titleField ? record.values[collection.titleField] : "") || "Untitled")
    }));
}

/**
 * Refuses a save that would change a value other records point at (usually a
 * slug), because references are stored by value: renaming it would silently
 * orphan them. `loadRecords` returns a referencing collection's records.
 */
export async function assertReferencesKept(
  collection: CmsCollection,
  before: Record<string, CmsRecordValue>,
  after: Record<string, CmsRecordValue>,
  loadRecords: (collection: CmsCollection) => Promise<CmsRecord[]> | CmsRecord[]
): Promise<void> {
  for (const reference of referencingFields(collection.id)) {
    const previous = String(before[reference.valueField] ?? "");
    if (!previous || previous === String(after[reference.valueField] ?? "")) continue;
    const uses = referenceUses(reference.collection, await loadRecords(reference.collection), reference.field.key, previous);
    if (uses.length === 0) continue;
    const label = collection.fields.find((field) => field.key === reference.valueField)?.label ?? reference.valueField;
    const noun = uses.length === 1 ? reference.collection.label.toLowerCase().replace(/s$/, "") : reference.collection.label.toLowerCase();
    const named = uses.slice(0, 3).map((use) => `“${use.title}”`).join(", ") + (uses.length > 3 ? ` and ${uses.length - 3} more` : "");
    throw new CmsError(
      "validation",
      `${label} “${previous}” is used by ${uses.length} ${noun} (${named}). Choose a different ${reference.field.label.toLowerCase()} on ${uses.length === 1 ? "it" : "them"} first, or keep this ${label.toLowerCase()}.`,
      { details: { field: reference.valueField, references: uses } }
    );
  }
}

/** Check nested typed reference IDs on writes; legacy slug metadata remains value based. */
export async function validateReferences(fields: CmsField[], values: Record<string, CmsRecordValue>, exists: (collectionId: string, id: string) => Promise<boolean>): Promise<void> {
  for (const field of fields) {
    const items = field.cardinality === "multiple" ? parseMultipleValue(values[field.key]) : [values[field.key]];
    for (const raw of items) {
      if (field.type === "object") {
        const item = parseObjectValue(raw);
        if (item) await validateReferences(field.fields, item.values, exists);
      } else if (field.type === "reference" && raw) {
        if (typeof raw !== "string" || !(await exists(field.collectionId, raw))) throw new CmsError("validation", `${field.label}: referenced record is missing. Choose another item.`, { details: { field: field.key } });
      }
    }
  }
}

export async function resolveReferences(ids: string[], get: (id: string) => Promise<CmsRecord | null>): Promise<Array<CmsRecord | null>> { return Promise.all(ids.map(get)); }
