import { siteBucket, siteObject } from "./site-buckets.js";
import { assetFileUrls, CmsError, hasPublishWorkflow, type CmsCollection, type CmsRecord } from "../../domains/cms-schema/index.js";
import { isCollectionEnabled } from "../features.js";
import { ApiError } from "../http.js";
import { siteKey, workspacesEnabled } from "../workspaces.js";
import { getBlobStore, getDataStore } from "./resolve-store.js";
import { siteCollectionRegistry } from "./site-registry.js";

type AssetUse = {
  assetUrl: string;
  collectionId: string;
  collectionLabel: string;
  recordId: string;
  recordTitle: string;
  fieldPath: string;
  fieldLabel: string;
  working?: boolean;
  live?: boolean;
  snapshot: "working" | "published" | "staging";
};

export const fileUrl = (url: string) => url.replace(/[?#].*$/, "");

// URLs occur as scalars, JSON inside JSON (composable fields), markdown links,
// rich text and JSON-LD. Ignore cache parameters but never match a filename prefix.
function mentions(text: string, url: string) {
  let from = 0;
  for (;;) {
    const index = text.indexOf(url, from);
    if (index === -1) return false;
    from = index + url.length;
    if (from === text.length || /[\s?#"'<>\\)\]},]/.test(text[from])) return true;
  }
}

function findUses(collection: CmsCollection | undefined, rows: CmsRecord[], files: Map<string, string>, staging: boolean, output: AssetUse[]) {
  // A disabled feature can be switched back on. Retain its files but never
  // expose its records, titles, field names or counts through the asset panel.
  const visible = collection && isCollectionEnabled(collection.id) ? collection : undefined;
  for (const row of rows) {
    const title = visible?.titleField && row.values[visible.titleField];
    const fields = new Map<string, AssetUse>();
    function scan(values: CmsRecord["values"], snapshot: AssetUse["snapshot"]) {
      for (const [key, value] of Object.entries(values)) {
        if (typeof value !== "string" || !value.includes("/")) continue;
        // Only the upload field can own a file on an inbound submission.
        if (collection?.id === "form-submissions" && key !== "attachment") continue;
        const text = value.replace(/\\+\//g, "/");
        for (const [url, original] of files) {
          if (!mentions(text, url)) continue;
          const field = key + "\0" + url;
          const previous = fields.get(field);
          if (previous) {
            if (snapshot === "published") previous.live = true;
            continue;
          }
          if (!visible) {
            if (!output.some(use => use.collectionId === "disabled" && use.assetUrl === original && use.snapshot === snapshot)) {
              output.push({
                assetUrl: original, collectionId: "disabled", collectionLabel: "Disabled feature",
                recordId: "hidden", recordTitle: "Content", fieldPath: "hidden", fieldLabel: "Ask a site administrator", snapshot
              });
            }
            continue;
          }
          const use: AssetUse = {
            working: snapshot === "working", live: snapshot === "published",
            assetUrl: original, collectionId: visible.id, collectionLabel: visible.label, recordId: row.id,
            recordTitle: visible.id !== "form-submissions" && typeof title === "string" && title ? title : "Record",
            fieldPath: key, fieldLabel: visible.fields.find(field => field.key === key)?.label ?? key, snapshot
          };
          fields.set(field, use);
          output.push(use);
        }
      }
    }
    if (staging) scan(row.values, "staging");
    else {
      scan(row.values, "working");
      if (row.liveValues) scan(row.liveValues, "published");
    }
  }
}

async function scanSite(files: Map<string, string>): Promise<AssetUse[]> {
  const store = getDataStore();
  const registry = siteCollectionRegistry();
  const collections = registry.filter(collection =>
    hasPublishWorkflow(collection) || collection.id === "redirect-rules" ||
    // Shared websites have no upload field on submissions, so their inbox can't hold a file.
    (collection.id === "form-submissions" && collection.fields.some(({ key }) => key === "attachment")));
  const uses: AssetUse[] = [];
  for (let i = 0; i < collections.length; i += 4) {
    await Promise.all(collections.slice(i, i + 4).map(async collection => {
      const { records, total } = await store.listRecords(collection, {});
      if (records.length !== total) throw new CmsError("unavailable", "Some file uses could not be checked. Try again.");
      findUses(collection, records, files, false, uses);
    }));
  }

  // Staging is an independent snapshot, even after a draft is edited or deleted.
  const { stagingConfigured, readStaging } = await import("../publishing/staging.js");
  if (stagingConfigured()) {
    const staged = await readStaging().catch((error: unknown) => {
      if (error instanceof ApiError && error.code === "staging_missing") return;
      throw error;
    });
    if (staged) {
      for (const [id, records] of Object.entries(staged.collections)) {
        const collection = collections.find(item => item.id === id);
        findUses(collection, records, files, true, uses);
      }
      const redirects = registry.find(item => item.id === "redirect-rules");
      if (redirects) findUses(redirects, staged.redirects.map(rule => ({
        id: rule.sourcePath, publishStatus: "published", createdAt: "", modifiedAt: "",
        values: { sourcePath: rule.sourcePath, targetUrl: rule.targetUrl }
      })), files, true, uses);
    }
  }
  return uses;
}

export async function assetUses(urls: string[]): Promise<AssetUse[]> {
  const files = new Map<string, string>();
  for (const url of urls) {
    const path = fileUrl(url);
    if (path) files.set(path, url);
  }
  if (!files.size) return [];
  const uses = await scanSite(files);
  // Published shared collections are covered by the source's live values and
  // the deployment barrier in collectDeletedFiles. Check separately authored
  // links on reader sites too, without disclosing another site's records.
  if (workspacesEnabled()) {
    const { sharedReadersReady } = await import("./project-content.js");
    const origin = process.env.R2_PUBLIC_ORIGIN?.replace(/\/$/, "");
    const origins = [origin, siteBucket(siteKey())?.origin];
    const shared = new Map([...files].filter(([url]) =>
      origins.some(base => base && url.startsWith(base + "/")) && getBlobStore().locate(url)));
    if (shared.size && !await sharedReadersReady(async () => !(await scanSite(shared)).length)) {
      throw new CmsError("validation", "A linked website may still use this file. Check the other sites in the project and publish their changes first.");
    }
  }
  return uses;
}

export async function requireUnusedAsset(asset: CmsRecord) {
  const [use] = await assetUses(assetFileUrls(asset.values));
  if (use?.collectionId === "disabled") throw new CmsError("validation", "A disabled feature still uses this file. Ask a site administrator to enable it and change the reference first.");
  if (use) throw new CmsError("validation", `This asset is still in use. The file is used in ${use.collectionLabel} · ${use.fieldLabel} (${use.snapshot}). Change the reference and publish any affected versions first.`);
}

function fileLinks(rows: CmsRecord["values"][]) {
  const urls = new Set<string>();
  for (const values of rows) {
    for (const value of Object.values(values)) {
      if (typeof value !== "string" || !value.includes("/")) continue;
      const text = value.replace(/\\+\//g, "/");
      for (const [url] of text.matchAll(/(?:https?:\/\/|\/)[^\s"'<>\\)\]},?#]+/g)) {
        // Both root-level legacy uploads and current folder-based keys use the
        // generated filename. Only the current site's blob store may resolve it.
        if (url.includes("/cms-") || siteObject(url.slice(url.lastIndexOf("/") + 1))) urls.add(url);
      }
    }
  }
  return urls;
}

// A file can still be present while its deletion is in flight. Filter by URL
// before limiting so a long queue can't hide a pending file. Existing references
// are protected by the collector and needn't block an unrelated edit.
export async function requireAvailableFiles(rows: CmsRecord["values"][], previous?: CmsRecord["values"]) {
  const links = fileLinks(rows);
  if (previous && links.size) for (const url of fileLinks([previous])) links.delete(url);
  const urls = [...links];
  for (let index = 0; index < urls.length; index += 10) {
    const pending = await getDataStore().listFileDeletions({ urls: urls.slice(index, index + 10), limit: 1 });
    if (pending.length) throw new CmsError("validation", "This file is queued for deletion. Upload it again or choose another file.");
  }
  return urls;
}

/** How many files these values need that are gone, or about to go. What the site uses now is still there. */
export async function countMissingFiles(rows: CmsRecord["values"][], current: CmsRecord["values"][]): Promise<number> {
  const inUse = fileLinks(current);
  const urls = [...fileLinks(rows)].filter(url => !inUse.has(url));
  if (!urls.length) return 0;
  const blobs = getBlobStore();
  const files = urls.flatMap(url => {
    const object = blobs.locate(url);
    return object ? [{ url, object }] : [];
  });
  if (!files.length) return 0;
  if (!blobs.exists) throw new CmsError("unavailable", "Could not verify the files in this version.");
  const exists = blobs.exists.bind(blobs);
  const pending = new Set((await getDataStore().listFileDeletions()).map(({ url }) => url));
  let missing = 0;
  for (let index = 0; index < files.length; index += 20) {
    const present = await Promise.all(files.slice(index, index + 20).map(({ url, object }) => !pending.has(url) && exists(object)));
    missing += present.filter(found => !found).length;
  }
  return missing;
}

/** Probe only known objects in this site's own store. Never fetch an editor-provided URL. */
export async function assertRestorableAssets(values: CmsRecord["values"], previous?: CmsRecord["values"]) {
  const urls = await requireAvailableFiles([values], previous);
  if (!urls.length) return;
  const blobs = getBlobStore();
  const files = urls.map(url => blobs.locate(url)).filter(object => object !== null);
  if (!files.length) return;
  if (!blobs.exists || files.length > 100) throw new CmsError("unavailable", "Could not verify the files in this version.");
  const exists = blobs.exists.bind(blobs);
  for (let index = 0; index < files.length; index += 5) {
    const present = await Promise.all(files.slice(index, index + 5).map(exists));
    if (present.includes(false)) throw new CmsError("validation", "A file used by this version is missing. Choose another version or upload the file again.");
  }
}
