import { parseFileValue } from "./files.js";
import { parseImageGallery, parseImageValue } from "./images.js";
import { parseLinkValue } from "./links.js";
import { parseMultipleValue, parseObjectValue } from "./structured.js";
import type { CmsCollection, CmsField, CmsRecord } from "./types.js";

/** Signed query strings and fragments do not select different stored objects. */
export function assetAddress(url: string): string {
  const path = url.split(/[?#]/, 1)[0];
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

type AssetVersion = { url: string; name?: string };

/** Keep the original display name, including characters normalised away in storage keys. */
export function assetFileVersions({ file, assetName, previousFiles }: CmsRecord["values"]): AssetVersion[] {
  const versions = new Map<string, AssetVersion>();
  function add(url: unknown, name?: unknown) {
    if (typeof url !== "string" || !url) return;
    const address = assetAddress(url);
    if (!address || versions.has(address)) return;
    versions.set(address, typeof name === "string" && name ? { url, name } : { url });
  }

  add(file, assetName);
  if (typeof previousFiles === "string" && previousFiles) {
    let previous: unknown;
    try { previous = JSON.parse(previousFiles); } catch { /* Legacy row with no usable history. */ }
    if (Array.isArray(previous)) {
      for (const entry of previous) {
        if (typeof entry === "string") add(entry);
        else if (entry && typeof entry === "object") add(entry.url, entry.name);
      }
    }
  }
  return [...versions.values()];
}

/** Newest first, one URL per stored object, including the current one if present. */
export function assetFileUrls(values: CmsRecord["values"]): string[] {
  return assetFileVersions(values).map(version => version.url);
}

/** Only a change to the actual file advances history. The caller supplies the stored revision. */
export function trackAssetReplacement(previous: CmsRecord["values"], next: CmsRecord["values"]): void {
  next.previousFiles = previous.previousFiles ?? "";
  if (previous.file === next.file) return;
  const current = typeof next.file === "string" ? assetAddress(next.file) : "";
  next.previousFiles = JSON.stringify(assetFileVersions(previous).filter(({ url }) => assetAddress(url) !== current));
}

export type AssetUse = {
  assetUrl: string;
  collectionId: string;
  collectionLabel: string;
  mode?: CmsCollection["mode"];
  recordId: string;
  recordTitle: string;
  fieldPath: string;
  fieldLabel: string;
  working: boolean;
  live: boolean;
};

const FILE_FIELD_TYPES = new Set(["image", "image-gallery", "asset", "file", "video", "link", "richText"]);

function canUseAsset(field: CmsField, collection: CmsCollection): boolean {
  if (field.type === "object") return field.fields.some(child => canUseAsset(child, collection));
  // A redirect destination is a URL even though its editor is a plain text input.
  if (field.type === "text") return collection.settingsView === "redirects" && field.key === "targetUrl";
  return FILE_FIELD_TYPES.has(field.type) || (field.type === "textarea" && field.format === "rich-text");
}

/** The library owns files. Only references from content block removing a row. */
export function assetUseSources(registry: readonly CmsCollection[]): CmsCollection[] {
  return registry.filter(collection => collection.id !== "media-library" && collection.fields.some(field => canUseAsset(field, collection)));
}

function addresses(field: CmsField, value: string): string[] {
  if (field.type === "image-gallery") return parseImageGallery(value).map(image => image.src);
  if (field.type === "image") return [parseImageValue(value)?.src ?? ""];
  if (field.type === "file" || field.type === "video") return [parseFileValue(value)?.src ?? ""];
  if (field.type === "link") return [parseLinkValue(value)?.href ?? ""];
  if (field.type === "asset" || field.type === "text") return [value.trim()];
  // Markdown links, HTML and bare URLs. Keep readable references inside malformed legacy rows.
  return value.match(/(?:https?:\/\/|\/)[^\s"'<>\\)\]]+/gi) ?? [];
}

/** One use per record, field and file, even when both snapshots still point at it. */
export function findAssetUses(collection: CmsCollection, records: readonly CmsRecord[], urls: readonly string[]): AssetUse[] {
  const wanted = new Map(urls.filter(Boolean).map(url => [assetAddress(url), url]));
  if (!wanted.size) return [];
  const uses = new Map<string, AssetUse>();
  for (const record of records) {
    const title = collection.titleField ? record.values[collection.titleField] : undefined;
    function visit(fields: readonly CmsField[], values: CmsRecord["values"], snapshot: "working" | "live", path = "", label = "") {
      for (const field of fields) {
        if (!canUseAsset(field, collection)) continue;
        const fieldPath = path + field.key;
        const fieldLabel = label + field.label;
        const raw = values[field.key];
        if (typeof raw !== "string" || !raw) continue;
        let rows = [raw];
        if (field.cardinality === "multiple") {
          try { rows = parseMultipleValue(raw).filter((row): row is string => typeof row === "string"); }
          catch { /* Keep a readable URL in a malformed value. */ }
        }
        for (const row of rows) {
          if (field.type === "object") {
            try {
              const item = parseObjectValue(row);
              if (item) visit(field.fields, item.values, snapshot, fieldPath + ".", fieldLabel + " › ");
              continue;
            } catch { /* Inspect the malformed row, then continue with siblings. */ }
          }
          for (const url of addresses(field, row)) {
            const assetUrl = wanted.get(assetAddress(url));
            if (!assetUrl) continue;
            const key = JSON.stringify([record.id, fieldPath, assetUrl]);
            const use = uses.get(key) ?? {
              collectionId: collection.id, collectionLabel: collection.label, mode: collection.mode, recordId: record.id,
              recordTitle: (typeof title === "string" && title) || "Untitled",
              assetUrl, fieldPath, fieldLabel, working: false, live: false
            };
            use[snapshot] = true;
            uses.set(key, use);
          }
        }
      }
    }
    visit(collection.fields, record.values, "working");
    if (record.liveValues) visit(collection.fields, record.liveValues, "live");
  }
  return [...uses.values()];
}
