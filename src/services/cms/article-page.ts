import { CmsError, type CmsCollection, type CmsRecord, type ListRecordsOptions, type ListRecordsResult } from "../../domains/cms-schema/index.js";
import type { CmsDataStore } from "./store.js";

/** Only the local collection engine sees these indexes. Never accept them from the wire. */
export type ArticleQuery = ListRecordsOptions & { matchingLabels?: Map<string, Set<string>> };

export async function articleQuery(store: CmsDataStore, collection: CmsCollection, options: ListRecordsOptions, resolve: (id: string) => CmsCollection): Promise<ArticleQuery> {
  if (collection.id !== "articles" || !["file", "memory"].includes(store.name)) {
    throw new CmsError("validation", "Paged articles require a local file or memory store. Remove the pagedArticles option to use the regular list.");
  }
  const search = options.search?.trim().toLowerCase();
  if (!search) return { ...options, search: undefined };
  // Use the same slug -> displayed name mapping as the table. Only resolve
  // these two reference sources, through the active site's collection checks.
  const matchingLabels = new Map<string, Set<string>>();
  for (const field of collection.fields) {
    if (field.type !== "text" || !field.reference || !["authors", "article-categories"].includes(field.reference.collectionId)) continue;
    const target = resolve(field.reference.collectionId);
    const { records } = await store.listRecords(target, {});
    const seen = new Set<string>();
    const matches = new Set<string>();
    for (const row of records) {
      const value = String(row.values[field.reference.valueField] ?? "");
      if (!value.trim() || seen.has(value)) continue;
      seen.add(value);
      if (String(row.values[target.titleField ?? "name"] || value).toLowerCase().includes(search)) matches.add(value);
    }
    matchingLabels.set(field.key, matches);
  }
  return { ...options, search, matchingLabels };
}

const titles = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const title = (record: CmsRecord) => String(record.values.title || record.values.name || "Untitled");
function timestamp(value: string) {
  const time = Date.parse(value);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/** The file and memory stores already hold all articles. Sort references,
 * then clone only the returned rows. Preserve the ordinary list's stable
 * modified-time order on ties in the requested sort. */
export function pageArticles(records: readonly CmsRecord[], { search, publishStatus, sort, offset = 0, limit, matchingLabels }: ArticleQuery): ListRecordsResult {
  const matches = records.filter((record) => {
    if (publishStatus && record.publishStatus !== publishStatus) return false;
    if (!search || title(record).toLowerCase().includes(search)) return true;
    return Object.entries(record.values).some(([key, value]) =>
      value != null && typeof value !== "boolean" &&
      (String(value).toLowerCase().includes(search) || matchingLabels?.get(key)?.has(String(value)))
    );
  });
  const direction = sort?.direction === "asc" ? 1 : -1;
  matches.sort((left, right) => {
    const key = sort?.key === "createdAt" ? "createdAt" : "modifiedAt";
    const order = sort?.key === "title"
      ? titles.compare(title(left), title(right))
      : timestamp(left[key]) - timestamp(right[key]);
    return order * direction || right.modifiedAt.localeCompare(left.modifiedAt);
  });
  return { records: matches.slice(offset, limit === undefined ? undefined : offset + limit), total: matches.length, articleCount: records.length };
}
