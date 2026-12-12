import type { VercelRequest } from "@vercel/node";
import type { AuthUser } from "../../domains/auth/index.js";
import { hasPublishWorkflow, type CmsCollection, type CmsRecord } from "../../domains/cms-schema/index.js";
import { mayViewCollection } from "../auth/operations.js";
import { isCollectionEnabled, siteFeatures } from "../features.js";
import { ApiError } from "../http.js";
import { limitRequest } from "../request-limit.js";
import { currentSite, isHosted, requireWorkspace, siteKey, workspaceEnv } from "../workspaces.js";
import { buildRecord } from "./build-record.js";
import { getDataStore } from "./resolve-store.js";
import { isPrivateImageHost } from "./service.js";
import { siteCollectionRegistry } from "./site-registry.js";

const maxRecords = 3000;
const maxJsonBytes = 3584 * 1024;
const maxHtmlBytes = 2 * 1024 * 1024;
const rendering = new Set<string>();

type Target = { collectionId: string; recordId: string };
type Selection = { target?: Target; path?: string };
type PreviewLabel = { label: string; publishStatus: CmsRecord["publishStatus"] } & (
  { kind: "page" } | { kind: "cms"; collectionId: string; collectionLabel: string }
);

function previewLabel(collection: CmsCollection, row: CmsRecord): PreviewLabel {
  const page = collection.id === "page-settings";
  const value = row.values[collection.titleField ?? "name"] || row.values.name || row.values.title;
  // Labels follow Source's record name, never the search result or social title.
  const label = typeof value === "string" ? value.trim().slice(0, 512) : "";
  const publishStatus = row.publishStatus;
  if (page) return { kind: "page", label: label || "Untitled page", publishStatus };
  return {
    kind: "cms", label: label || "Untitled", publishStatus,
    collectionId: collection.id, collectionLabel: collection.label
  };
}

function invalid(): never {
  throw new ApiError(400, "invalid_preview", "Select a saved record or a page on this website.");
}

function unconfigured(): never {
  throw new ApiError(503, "preview_unconfigured", "Configure a preview renderer for this website.");
}

function missing(): never {
  throw new ApiError(404, "preview_page_missing", "This page is unavailable in the saved preview.");
}

function busy(): never {
  throw new ApiError(429, "preview_busy", "The preview is busy. Try again shortly.");
}

function failed(): never {
  throw new ApiError(502, "preview_failed", "The website preview could not be rendered.");
}

function tooLarge(): never {
  throw new ApiError(413, "preview_failed", "The saved content exceeds the preview limit.");
}

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function pagePath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 &&
    (value === "/" || /^\/(?:[A-Za-z0-9_~-][A-Za-z0-9_.~-]*\/)*[A-Za-z0-9_~-][A-Za-z0-9_.~-]*\/?$/.test(value));
}

function selection(input: unknown): Selection {
  if (!object(input) || Object.keys(input).some((key) => key !== "target" && key !== "path")) invalid();
  const { target, path } = input;
  if (path !== undefined && !pagePath(path)) invalid();
  if (target === undefined) return { path };
  if (!object(target) || Object.keys(target).some((key) => key !== "collectionId" && key !== "recordId")) invalid();
  const { collectionId, recordId } = target;
  if (typeof collectionId !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(collectionId) ||
      typeof recordId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(recordId)) invalid();
  return { target: { collectionId, recordId }, path };
}

function trustedOrigin(value: unknown, allowLocal: boolean): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.origin !== value) return false;
  if (allowLocal && !isHosted() && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    return url.protocol === "http:" || url.protocol === "https:";
  }
  return url.protocol === "https:" && !isPrivateImageHost(url.hostname);
}

function rendererConfig() {
  const origin = workspaceEnv("DRAFT_PREVIEW_ORIGIN");
  const secret = workspaceEnv("DRAFT_PREVIEW_SECRET");
  if (!trustedOrigin(origin, true) || !secret || !/^[!-~]{32,512}$/.test(secret)) unconfigured();
  return { origin, secret };
}

async function snapshot(editor: AuthUser, selected: Selection, signal: AbortSignal) {
  const workspace = requireWorkspace().key;
  const site = currentSite()!.slug;
  const features = siteFeatures().filter((feature) => feature !== "analytics");
  const registry = siteCollectionRegistry().filter((collection) => hasPublishWorkflow(collection) &&
    collection.id !== "redirect-rules" && isCollectionEnabled(collection.id) && mayViewCollection(collection.id, editor));
  const target = registry.some(({ id }) => id === selected.target?.collectionId) ? selected.target : undefined;
  if (selected.target && !target && selected.path === undefined) missing();
  const store = getDataStore();
  const collections: Record<string, CmsRecord[]> = {};
  let faqBaseline: CmsRecord | undefined;
  const labels = new Map<string, Map<string, PreviewLabel>>();
  let scanned = 0;
  let bytes = 0;
  for (const collection of registry) {
    const rows: CmsRecord[] = [];
    const seen = new Set<string>();
    let total: number | undefined;
    do {
      signal.throwIfAborted();
      const result = await store.listRecords(collection, {
        // Match public collections, including the store's ascending ID tie-break.
        limit: 100, offset: seen.size, sort: { key: "createdAt", direction: "desc" }
      });
      if (total !== undefined && total !== result.total) busy();
      total = result.total;
      if (scanned + total > maxRecords) tooLarge();
      if ((seen.size < total && !result.records.length) || seen.size + result.records.length > total) failed();
      for (const row of result.records) {
        if (seen.has(row.id)) busy();
        seen.add(row.id);
        if (row.publishStatus !== "published" && row.publishStatus !== "draft" && row.publishStatus !== "queued_to_publish" &&
            !(row.publishStatus === "not_published" && target?.collectionId === collection.id && row.id === target.recordId)) continue;
        let record: CmsRecord;
        if (collection.id === "faqs") {
          // Fallback must use the same scoped, declared fields as the public
          // website. Only the explicitly selected FAQ can expose working text.
          const live = row.publishStatus !== "not_published" && row.liveValues
            ? buildRecord(collection, { ...row, values: row.liveValues }, "published")
            : undefined;
          if (target?.collectionId === collection.id && target.recordId === row.id) {
            record = buildRecord(collection, row);
            if (row.publishStatus !== "published") faqBaseline = live;
          } else {
            if (!live) continue;
            record = live;
          }
        } else {
          record = buildRecord(collection, row);
        }
        bytes += Buffer.byteLength(JSON.stringify(record));
        if (bytes > maxJsonBytes) tooLarge();
        rows.push(record);
      }
    } while (seen.size < total);
    scanned += seen.size;
    collections[collection.id] = rows;
    labels.set(collection.id, new Map(rows.map(row => [row.id, previewLabel(collection, row)])));
  }
  // The original editor record can disappear while navigating in preview.
  // Keep an explicit page usable without forwarding a stale target to Web.
  const available = target && labels.get(target.collectionId)?.has(target.recordId) ? target : undefined;
  if (target && !available && selected.path === undefined) missing();
  const body = JSON.stringify({ workspace, site, features, target: available, path: selected.path, collections, faqBaseline });
  if (Buffer.byteLength(body) > maxJsonBytes) tooLarge();
  return { body, labels };
}

/** A renderer can link a generated page only to a record in this request's snapshot. */
function linkedPages(records: unknown, paths: string[], labels: Map<string, Map<string, PreviewLabel>>) {
  if (!Array.isArray(records) || records.length > paths.length) failed();
  const available = new Set(paths);
  return records.map(record => {
    if (!object(record) || !pagePath(record.path) || !available.delete(record.path) ||
        typeof record.collectionId !== "string" || typeof record.recordId !== "string") failed();
    const label = labels.get(record.collectionId)?.get(record.recordId);
    if (!label) failed();
    return { path: record.path, ...label };
  });
}

/**
 * Client code arrives from the site's configured renderer, separate from editor
 * HTML. Never forward arbitrary URLs, filesystem names or a second asset host.
 * Older renderers are still useful for links and native controls.
 */
function previewRuntime(input: unknown, secret: string) {
  if (input === undefined) return;
  if (!object(input) || !object(input.modules) || !Array.isArray(input.scripts) ||
      input.scripts.length > 8 || Object.keys(input.modules).length > 160) failed();
  const modules: Record<string, string> = {};
  let size = 0;
  for (const [path, source] of Object.entries(input.modules)) {
    if (!/^\/_astro\/(?:[\w-]+\/)*[\w.-]+\.m?js$/.test(path) || path.includes("..") ||
        path.length > 256 || typeof source !== "string" || !source || source.length % 4 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(source)) failed();
    size += source.length;
    if (size > 1536 * 1024) tooLarge();
    const bytes = Buffer.from(source, "base64");
    if (bytes.toString("base64") !== source || bytes.includes(secret)) failed();
    modules[path] = source;
  }
  const scripts = input.scripts.map((source: unknown) => {
    if (typeof source !== "string" || !source || source.length > 32768 || /<\/script/i.test(source)) failed();
    return source;
  });
  return { modules, scripts };
}

async function readResult(response: Response, secret: string, labels: Map<string, Map<string, PreviewLabel>>) {
  if (response.status !== 200 || !response.body || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "") ||
      Number(response.headers.get("content-length")) > maxJsonBytes) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 404) missing();
    if (response.status === 429) busy();
    if (response.status === 401 || response.status === 403) unconfigured();
    failed();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxJsonBytes) {
      await reader.cancel().catch(() => {});
      failed();
    }
    chunks.push(value);
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!object(data)) failed();
  const { html, path, paths, pageRecords, mediaOrigin } = data;
  if (typeof html !== "string" || !html.trim() || Buffer.byteLength(html) > maxHtmlBytes ||
      !pagePath(path) || !Array.isArray(paths) || paths.length > 4096 || !paths.every(pagePath) || !paths.includes(path) ||
      (mediaOrigin !== undefined && !trustedOrigin(mediaOrigin, false))) failed();
  // Older per-site renderers still send the path list only.
  const pages = pageRecords === undefined ? undefined : linkedPages(pageRecords, paths, labels);
  const runtime = previewRuntime(data.runtime, secret);
  const result = { html, path, paths, ...(runtime ? { runtime } : {}), ...(pages ? { pages } : {}), ...(mediaOrigin ? { mediaOrigin } : {}) };
  const serialized = JSON.stringify(result);
  if (serialized.includes(secret) || Buffer.byteLength(serialized) > maxJsonBytes) failed();
  return result;
}

/** Each request uses its own tenant scope. No editable fields, headers or query strings can override the destination. */
export async function renderDraftPreview(request: VercelRequest, editor: AuthUser, input: unknown) {
  const selected = selection(input);
  const { origin, secret } = rendererConfig();
  const key = siteKey();
  if (rendering.has(key) || rendering.size >= 8) busy();
  rendering.add(key);
  const deadline = AbortSignal.timeout(30_000);
  const run = async () => {
    await limitRequest(request, "draft-preview", editor.id, 60);
    const { body, labels } = await snapshot(editor, selected, deadline);
    deadline.throwIfAborted();
    const response = await fetch(`${origin}/render`, {
      method: "POST", body, redirect: "error", credentials: "omit", cache: "no-store",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", Accept: "application/json" },
      signal: AbortSignal.any([deadline, AbortSignal.timeout(25_000)])
    });
    return { ...await readResult(response, secret, labels), assetOrigin: origin };
  };
  try {
    // Bound even a stalled database page. Any late result stops before the
    // next page or renderer request, so it cannot trigger a second build.
    const timeout = new Promise<never>((_, reject) => {
      deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
    });
    return await Promise.race([run(), timeout]);
  } catch (error) {
    if (deadline.aborted || (error instanceof Error && error.name === "TimeoutError")) {
      throw new ApiError(504, "timeout", "The draft preview took too long.");
    }
    if (error instanceof ApiError && error.code === "rate_limited") busy();
    if (error instanceof ApiError && error.code.startsWith("preview_")) throw error;
    failed();
  } finally {
    rendering.delete(key);
  }
}
