import { randomUUID } from "node:crypto";
import { validateRouteChanges } from "../../domains/cms-schema/redirects.js";
import {
  CmsError, defaultValueForField, hasPublishWorkflow, sameRecordValues, validateUniqueFieldValues, type CmsCollection, type CmsRecord
} from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { currentSite } from "../workspaces.js";
import { countMissingFiles } from "./asset-uses.js";
import { nextModifiedAt } from "./collection-engine.js";
import { finishPublish } from "./service.js";
import { sharedStore, type PublishedVersion, type SharedRecord } from "./shared-store.js";
import { fieldContract, isShopCollection, parseSharedCollections, siteCollectionRegistry } from "./site-registry.js";
import { redirectCounters, versionValues } from "./versions.js";

type Values = CmsRecord["values"];
type Content = Record<string, SharedRecord[]>;
/** One collection as it was, with only the fields that still exist and mean the same. */
type RestoredCollection = { collection: CmsCollection; items: Map<string, Values> };

const isRedirects = ({ id }: CmsCollection) => id === "redirect-rules";

/** The website's pages, items, settings and redirects. The media library, products and messages stay as they are. */
const isRestored = (collection: CmsCollection) =>
  !isShopCollection(collection) && (hasPublishWorkflow(collection) || isRedirects(collection));

export function restoredCollections({ collections, records }: Pick<PublishedVersion, "collections" | "records">): RestoredCollection[] {
  const before = new Map(parseSharedCollections(JSON.stringify(collections)).map(({ id, fields }) =>
    [id, new Set(fields.map((field) => field.key + fieldContract(field)))]));
  return siteCollectionRegistry().filter(isRestored).map((collection) => {
    const own = collection.id.startsWith("custom-");
    const fields = collection.fields.filter((field) =>
      !(isRedirects(collection) && redirectCounters.includes(field.key)) &&
      (!own || before.get(collection.id)?.has(field.key + fieldContract(field))));
    const items = new Map(records.filter((record) => record.collection === collection.id).map(({ id, values }) =>
      [id, Object.fromEntries(fields.filter(({ key }) => Object.hasOwn(values, key)).map(({ key }) => [key, values[key]]))]));
    return { collection, items };
  });
}

/** The replaced version stays in the item's history. Redirects have none, because websites read the whole rule. */
function restoreItem(collection: CmsCollection, row: SharedRecord, restored: Values): SharedRecord {
  // A field added since keeps what is live, so nobody's draft of it goes live unseen.
  const values = { ...(row.liveValues ?? row.values), ...restored };
  const unchanged = sameRecordValues(row.values, values);
  if (isRedirects(collection)) return unchanged ? row : { ...row, values, modifiedAt: nextModifiedAt(row) };
  if (unchanged && row.publishStatus === "published" && row.liveValues && sameRecordValues(row.liveValues, values)) return row;
  const replaced = { id: randomUUID(), createdAt: row.modifiedAt, values: versionValues(collection, row.values, "capture") };
  return {
    ...row, values, liveValues: { ...values }, publishStatus: "published", modifiedAt: nextModifiedAt(row),
    ...(!unchanged && { editHistory: [replaced, ...row.editHistory ?? []] })
  };
}

/** An item that isn't in the version stops being live. A draft that never was stays a draft. */
function withdraw(row: SharedRecord): SharedRecord {
  return row.liveValues ? { ...row, liveValues: null, publishStatus: "not_published", modifiedAt: nextModifiedAt(row) } : row;
}

/** An item that was deleted since. It existed by the time of the version, which is all that is known of its age. */
function recreate(collection: CmsCollection, id: string, restored: Values, createdAt: string): SharedRecord {
  const values = Object.fromEntries(collection.fields.map((field) => [field.key, restored[field.key] ?? defaultValueForField(field)]));
  return {
    id, createdAt, modifiedAt: new Date().toISOString(), publishStatus: "published",
    values, liveValues: isRedirects(collection) ? null : { ...values }
  };
}

/** Changes the content in place and returns the collections whose live content may have changed. */
export function restoreContent(content: Content, restored: RestoredCollection[], publishedAt: string): string[] {
  const createdAt = new Date(publishedAt).toISOString();
  const changed: string[] = [];
  for (const { collection, items } of restored) {
    const rows = content[collection.id] ?? [];
    const present = new Set(rows.map(({ id }) => id));
    const next = rows.flatMap((row) => {
      const values = items.get(row.id);
      if (values) return [restoreItem(collection, row, values)];
      // A redirect can't be unpublished, so one added since goes.
      return isRedirects(collection) ? [] : [withdraw(row)];
    });
    for (const [id, values] of items) {
      if (!present.has(id)) next.push(recreate(collection, id, values, createdAt));
    }
    if (next.length === rows.length && next.every((row, index) => row === rows[index])) continue;
    content[collection.id] = next;
    changed.push(collection.id);
  }
  requireValidContent(content, restored);
  return changed;
}

/** An address that somebody used again since can't belong to two items. */
function requireValidContent(content: Content, restored: RestoredCollection[]) {
  try {
    for (const { collection } of restored) validateUniqueFieldValues(collection, content[collection.id] ?? [], []);
    validateRouteChanges("redirect-rules", content["redirect-rules"] ?? [], content.articles ?? [], [], currentSite()?.siteUrl);
  } catch (error) {
    if (!(error instanceof CmsError)) throw error;
    throw new ApiError(409, "restore_blocked", `This version can’t be restored yet. ${error.message}`);
  }
}

/**
 * Puts the whole website back to one version and publishes that as a new one.
 * Everything is checked first, and the database refuses the save when anything
 * changed in the meantime. The rebuild is the usual separate step.
 */
export async function restoreSite(revision: string, expectedRevision: string | null) {
  const store = sharedStore();
  const { current, latest, ...version } = await store.readVersion(revision);
  if (latest !== expectedRevision) throw new ApiError(409, "conflict", "The website was published since you opened this version. Reload and try again.");
  const restored = restoredCollections(version);
  const missing = await countMissingFiles(
    restored.flatMap(({ items }) => [...items.values()]),
    Object.values(current).flat().flatMap(({ values, liveValues }) => liveValues ? [values, liveValues] : [values])
  );
  if (missing) {
    throw new ApiError(409, "files_missing", missing === 1
      ? "A file in this version was deleted, so it can’t be restored."
      : `${missing} files in this version were deleted, so it can’t be restored.`);
  }
  const saved = await store.restoreVersion(revision, (content) => restoreContent(content, restored, version.publishedAt));
  const journalRebuildFailures = await finishPublish(saved.result);
  return { revision: saved.revision, publishedAt: saved.publishedAt, ...(journalRebuildFailures.length && { journalRebuildFailures }) };
}
