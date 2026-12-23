import {
  CmsError, assertReferencesKept, validateReferences, validateUniqueFieldValues,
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
  published: (collectionId: string) => Promise<CmsRecord[]>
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
      await validateReferences(collection.fields, candidate.values, async (target, id) =>
        (await projected(target)).some(record => record.id === id)
      );
      for (const field of collection.fields) {
        const reference = "reference" in field && field.reference;
        const value = candidate.values[field.key];
        // What is live that way already keeps publishing: the website copes with a
        // missing author or category, and nothing else in the release should wait.
        if (!reference || !value || candidate.liveValues?.[field.key] === value) continue;
        const targets = await projected(reference.collectionId);
        if (!targets.some(row => row.values[reference.valueField] === value)) {
          throw new CmsError("validation", `${field.label} “${value}” on “${String(candidate.values[collection.titleField ?? "title"] || "Untitled")}” isn't on the site. Publish the referenced item first or review both items together.`, { details: { field: field.key } });
        }
      }
    }
  }
}
