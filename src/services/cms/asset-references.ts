import { assetAddress, assetFileUrls, assetUseSources, CmsError, findAssetUses } from "../../domains/cms-schema/index.js";
import { getDataStore } from "./resolve-store.js";
import { siteCollectionRegistry } from "./site-registry.js";

/** Recheck the site's working and live references, failing closed on partial reads. */
export async function referencedAssetUrls(urls: readonly string[], { skipLibrary = false } = {}): Promise<Set<string>> {
  const referenced = new Set<string>();
  if (!urls.length) return referenced;
  const registry = siteCollectionRegistry();
  const store = getDataStore();
  const sources = assetUseSources(registry);
  const library = registry.find(collection => collection.id === "media-library");
  if (library && !skipLibrary) sources.push(library);
  for (const collection of sources) {
    const { records, total } = await store.listRecords(collection, {});
    if (records.length < total) throw new CmsError("unavailable", "Some file uses could not be checked. Try again.");
    if (collection === library) {
      for (const record of records) {
        for (const url of assetFileUrls(record.values)) referenced.add(assetAddress(url));
      }
    } else {
      for (const use of findAssetUses(collection, records, urls)) referenced.add(assetAddress(use.assetUrl));
    }
  }
  return new Set(urls.filter(url => referenced.has(assetAddress(url))));
}
