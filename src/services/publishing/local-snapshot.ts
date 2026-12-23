import { isDeepStrictEqual } from "node:util";
import {
  CmsError, hasPublishWorkflow, validateReferences, type CmsCollection, type CmsRecord
} from "../../domains/cms-schema/index.js";
import { buildRecord } from "../cms/build-record.js";
import type { MemoryDataStore } from "../cms/memory-store.js";
import { publicRedirects, validateReleaseRedirects } from "../cms/redirects.js";
import { siteCollectionRegistry } from "../cms/site-registry.js";
import { isCollectionEnabled } from "../features.js";

export type Selection = { collection: CmsCollection; record: CmsRecord; title: string }[];
export type LocalSnapshot = { collections: Record<string, CmsRecord[]>; redirects: ReturnType<typeof publicRedirects> };

/** Only versions visible to this release can satisfy references. A later queued draft cannot. */
export async function validateLocalReferences(snapshot: LocalSnapshot, selection: Selection) {
  for (const { collection, record, title } of selection) {
    await validateReferences(collection.fields, record.values, async (target, id) =>
      Boolean(snapshot.collections[target]?.some((row) => row.id === id)));
    for (const field of collection.fields) {
      if (!("reference" in field) || !field.reference || !record.values[field.key]) continue;
      if (record.liveValues?.[field.key] === record.values[field.key]) continue;
      const { collectionId, valueField } = field.reference;
      if (!snapshot.collections[collectionId]?.some((row) => row.values[valueField] === record.values[field.key])) {
        throw new CmsError("validation", `Check ${field.label} on “${title}”. Publish its reference or include it in this release.`);
      }
    }
  }
}

/** Called synchronously at staging, on status checks and immediately before committing. */
export function inspectSelection(store: MemoryDataStore, selection: Selection) {
  const registry = siteCollectionRegistry();
  const snapshot: LocalSnapshot = { collections: {}, redirects: [] };
  const ids = new Map<CmsCollection, Set<string>>();
  const changed: string[] = [];
  let published = 0;
  let publishedAt = "";
  for (const collection of registry) {
    if (!hasPublishWorkflow(collection) || !isCollectionEnabled(collection.id)) continue;
    const { live, working } = store.releaseRows(collection);
    const effective = new Map(live.map((row) => [row.id, row]));
    for (const item of selection) {
      if (item.collection.id !== collection.id) continue;
      const current = working.find(({ id }) => id === item.record.id);
      if (current?.publishStatus === "published" && isDeepStrictEqual(current.liveValues, item.record.values)) {
        published++;
        if (current.modifiedAt > publishedAt) publishedAt = current.modifiedAt;
      }
      if (!isDeepStrictEqual(item.record, current) || !isDeepStrictEqual(item.collection, collection)) {
        changed.push(item.title);
        continue;
      }
      if (!ids.has(collection)) ids.set(collection, new Set());
      ids.get(collection)!.add(item.record.id);
      effective.set(item.record.id, item.record);
    }
    snapshot.collections[collection.id] = [...effective.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((row) => buildRecord(collection, row, "published"));
  }
  for (const item of selection) {
    if (!snapshot.collections[item.collection.id]) changed.push(item.title);
  }
  const rules = registry.find(({ id }) => id === "redirect-rules");
  const redirects = rules ? store.releaseRows(rules).working : [];
  validateReleaseRedirects(snapshot.collections.articles ?? [], redirects);
  snapshot.redirects = publicRedirects(redirects, snapshot.collections);
  return { changed, ids, snapshot, supersededAt: published === selection.length ? publishedAt : undefined };
}

/** A new working edit on an unrelated live row can change its modifiedAt without changing public content. */
export function sameContent(a: LocalSnapshot, b: LocalSnapshot) {
  return isDeepStrictEqual(a.redirects, b.redirects) &&
    Object.keys(a.collections).length === Object.keys(b.collections).length &&
    Object.entries(a.collections).every(([id, rows]) => {
      const other = b.collections[id];
      return other?.length === rows.length && rows.every((row, index) =>
        row.id === other[index].id && row.createdAt === other[index].createdAt &&
        isDeepStrictEqual(row.values, other[index].values));
    });
}

/** A local JSON content build. Never calls a hosting provider or claims an HTML deployment. */
export function buildLocalContent(revision: string, snapshot: LocalSnapshot) {
  const artifact = JSON.stringify({ revision, ...snapshot }, null, 2);
  const parsed = JSON.parse(artifact);
  if (parsed.revision !== revision || !sameContent(snapshot, parsed)) throw new Error("Content build mismatch.");
  return artifact;
}
