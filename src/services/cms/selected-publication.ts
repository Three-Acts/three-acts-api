import {
  CmsError, assertReferencesKept, newReferences, validateUniqueFieldValues,
  type CmsCollection, type CmsRecord
} from "../../domains/cms-schema/index.js";

/**
 * An edit can be unique among working copies but collide with a
 * different record's still-live slug. Likewise, a draft referenced by ID or
 * slug may exist in the editor but not on the website. Check the actual
 * overlay without publishing the referenced draft behind the editor's back.
 */
export async function validatePublicationProjection(
  collections: CmsCollection[],
  selected: Map<string, CmsRecord[]>,
  published: (collectionId: string) => Promise<CmsRecord[]>,
  /** Any saved record, published or not, so a refusal can say which it is. */
  find: (collectionId: string, id: string) => Promise<CmsRecord | null> = async () => null
) {
  const projection = new Map<string, Promise<CmsRecord[]>>();
  function projected(id: string) {
    let pending = projection.get(id);
    if (!pending) {
      pending = published(id).then(live => {
        const rows = new Map(live.map(row => [row.id, row]));
        for (const row of selected.get(id) ?? []) rows.set(row.id, { ...row, liveValues: null });
        return [...rows.values()];
      });
      projection.set(id, pending);
    }
    return pending;
  }

  for (const collection of collections) {
    const candidates = selected.get(collection.id);
    if (!candidates?.length) continue;
    validateUniqueFieldValues(collection, candidates, await projected(collection.id));
    for (const candidate of candidates) {
      if (candidate.liveValues) {
        await assertReferencesKept(collection, candidate.liveValues, candidate.values, related => projected(related.id));
      }
      const title = String(candidate.values[collection.titleField ?? "title"] || "Untitled");
      for (const { field, collectionId, valueField, value } of newReferences(collection.fields, candidate.values, candidate.liveValues)) {
        const targets = await projected(collectionId);
        if (targets.some(row => (valueField ? row.values[valueField] : row.id) === value)) continue;
        const details = { field: field.key };
        let named = value;
        if (!valueField) {
          const target = await find(collectionId, String(value));
          if (!target) throw new CmsError("validation", `${field.label} on “${title}” points at an item that doesn't exist. Choose another item.`, { details });
          named = target.values.title || target.values.name || target.values.question || "Untitled";
        }
        throw new CmsError("validation", `${field.label} “${String(named)}” on “${title}” isn't on the site. Publish the referenced item first or review both items together.`, { details });
      }
    }
  }
}
