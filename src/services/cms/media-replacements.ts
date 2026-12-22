import { assetFileUrls } from "../../domains/cms-schema/asset-uses.js";
import { CmsError, type CmsRecord } from "../../domains/cms-schema/index.js";
import { libraryKey, siteBucket } from "./site-buckets.js";
import { siteKey } from "../workspaces.js";

type Values = CmsRecord["values"];

// Only Source-issued keys on this site's public R2 origin are eligible. No
// remote fetches, signed URLs, private assets or editor-supplied redirects.
export function mediaKey(url: unknown, site = siteKey(), origin = process.env.R2_PUBLIC_ORIGIN) {
  if (typeof url !== "string" || !origin) return;
  const storage = siteBucket(site);
  if (storage && url.startsWith(storage.origin + "/")) {
    const name = url.slice(storage.origin.length + 1);
    return libraryKey.test(name) ? "/" + name : undefined;
  }
  const [workspace, slug] = site.split("/");
  const prefix = "/" + workspace + (slug === "main" ? "" : "/sites/" + slug) + "/cms-assets/media_library/file/";
  const base = origin.replace(/\/$/, "");
  if (!url.startsWith(base + prefix)) return;
  const tail = url.slice(base.length + prefix.length);
  if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\/[a-z0-9.-]+$/.test(tail) && !/\/\.+$/.test(tail)) {
    return prefix + tail;
  }
}

/** The website puts a file where the old one was, so a replacement has to work in the same place. */
function kind(values: Values) {
  const type = values.fileType;
  if (typeof type !== "string" || !type) return;
  if (type.startsWith("image/")) return "image";
  return type.startsWith("video/") ? "video" : "document";
}

/** In the shared store only, metadata edits preserve the last approved alias
 * snapshot. A new upload has no aliases and does not join the queue. */
export function queueReplacement(previous: CmsRecord, saved: CmsRecord) {
  saved.liveValues = previous.liveValues ?? null;
  if (previous.values.file === saved.values.file) return;
  const old = mediaKey(previous.values.file);
  const expected = kind(previous.values);
  if (!old || !expected) return;
  if (kind(saved.values) !== expected || !mediaKey(saved.values.file)) {
    const article = expected === "image" ? "an" : "a";
    throw new CmsError("validation", `Replace ${article} ${expected} with another ${expected} uploaded to this site's media library.`);
  }
  saved.publishStatus = "queued_to_publish";
}

/** Publish the minimum reference data. Never include asset metadata in
 * anonymous reads or the staging snapshot. */
export function approvedFile(values: Values): Values {
  const [file, ...aliases] = assetFileUrls(values);
  if (!kind(values) || !mediaKey(file)) throw new CmsError("validation", "This replacement needs a valid site file.");
  return { file, previousFiles: JSON.stringify(aliases.filter(url => mediaKey(url))) };
}

export function fileAliases(rows: CmsRecord[], reviewed?: ReadonlySet<string>) {
  const files: Record<string, string> = {};
  for (const row of rows) {
    const values = reviewed?.has(row.id) ? approvedFile(row.values) : row.liveValues;
    if (!values) continue;
    const target = mediaKey(values.file);
    if (!target) continue;
    for (const old of assetFileUrls(values).slice(1)) {
      const key = mediaKey(old);
      if (!key || key === target) continue;
      if (files[key] && files[key] !== target) throw new CmsError("conflict", "A file has conflicting replacements.");
      files[key] = target;
    }
  }
  return files;
}
