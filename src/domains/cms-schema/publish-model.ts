import { hasPublishWorkflow, isComputedField } from "./columns.js";
import type { CmsCollection, CmsField, CmsRecord, CmsRecordValue, PublishStatus } from "./types.js";
import { parseMultipleValue, parseObjectValue } from "./structured.js";
import { defaultValueForField } from "./validation.js";

/** Field-by-field equality where missing, null and "" are the same empty value. */
export function sameRecordValues(a: Record<string, CmsRecordValue>, b: Record<string, CmsRecordValue>): boolean {
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if ((a[key] ?? "") !== (b[key] ?? "")) return false;
  }
  return true;
}

/**
 * A field's value in one form, so two copies of it can be compared. A field
 * added since the last publish has no live value, while a save writes its empty
 * default. The database returns a date with an offset, while a save writes it
 * in UTC. Lists and groups are compared by what their own fields hold.
 */
export function comparableFieldValue(field: CmsField, value: CmsRecordValue | undefined): CmsRecordValue {
  try {
    if (field.cardinality === "multiple") {
      return JSON.stringify(parseMultipleValue(value).map((item) => comparableFieldValue({ ...field, cardinality: "single" }, item)));
    }
    if (field.type === "object") {
      const item = parseObjectValue(value);
      return item ? JSON.stringify([item.id, ...field.fields.map((child) => comparableFieldValue(child, item.values[child.key]))]) : "";
    }
  } catch {
    return value ?? ""; // Not a list or group any more, so compare it as stored.
  }
  if (value === undefined || value === null || value === "") return defaultValueForField(field);
  const time = field.type === "datetime" ? Date.parse(String(value)) : NaN;
  return Number.isNaN(time) ? value : time;
}

/**
 * Whether an item holds what its live copy holds. A live value whose field has
 * since been removed is not a change. Nor is a calculated value: it follows
 * other fields, and one added since the last publish has no live value.
 */
function matchesLive(collection: CmsCollection, values: Record<string, CmsRecordValue>, live: Record<string, CmsRecordValue>): boolean {
  const known = new Set(collection.fields.map(({ key }) => key));
  return collection.fields.every((field) => isComputedField(field) || values[field.key] === live[field.key] ||
    comparableFieldValue(field, values[field.key]) === comparableFieldValue(field, live[field.key])) &&
    Object.keys(values).every((key) => known.has(key) || (values[key] ?? "") === (live[key] ?? ""));
}

/**
 * The publish model on save (see `PublishStatus`), shared by every data
 * store and the mock adapter so they cannot drift. Clients never set
 * `published` or `liveValues` directly:
 * - no publish workflow: the stored status stays and there is no snapshot;
 * - "not_published": off the site, the snapshot is cleared;
 * - "queued_to_publish": stays queued, the snapshot is kept until promoted;
 * - otherwise ("published" echoed back, or "draft"): "published" when the
 *   values match the live snapshot, else "draft" (the site keeps the snapshot).
 */
export function resolveSavedStatus(
  collection: CmsCollection,
  stored: Pick<CmsRecord, "publishStatus" | "liveValues">,
  requested: PublishStatus | undefined,
  values: Record<string, CmsRecordValue>
): Pick<CmsRecord, "publishStatus" | "liveValues"> {
  if (!hasPublishWorkflow(collection)) {
    return { publishStatus: stored.publishStatus, liveValues: null };
  }

  const liveValues = stored.liveValues ?? null;
  const status = requested ?? stored.publishStatus;

  if (status === "not_published") return { publishStatus: "not_published", liveValues: null };
  if (status === "queued_to_publish") return { publishStatus: "queued_to_publish", liveValues };
  return { publishStatus: liveValues && matchesLive(collection, values, liveValues) ? "published" : "draft", liveValues };
}
