import {
  CmsError, collectionRegistry, isPermanentRedirectCode, type CmsRecord, type SlugRedirectBody
} from "../../domains/cms-schema/index.js";
import { isCollectionEnabled } from "../features.js";
import { createSystemRecord, findRecords, getRecord, listPublishedRecords, updateSystemRecord } from "./service.js";

type RedirectStatusCode = 301 | 302 | 307 | 308;
type RedirectRule = {
  sourcePath: string;
  targetUrl: string;
  statusCode: RedirectStatusCode;
  permanent: boolean;
};

function statusCodeFrom(value: unknown): RedirectStatusCode {
  const parsed = Number(value);
  return parsed === 301 || parsed === 302 || parsed === 307 || parsed === 308 ? parsed : 301;
}

// Only a slug with a declared route creates a public page. Never trust an
// editor-supplied path, origin or record snapshot for this decision.
const prefixes = new Map<string, string>();
for (const collection of collectionRegistry) {
  const field = collection.fields.find(field => field.type === "slug" && field.key === "slug");
  if (field?.type === "slug" && field.urlPrefix) {
    prefixes.set(collection.id, field.urlPrefix.replace(/^(?:https?:\/\/)?[^/]+/i, ""));
  }
}

function safeSlug(value: unknown): value is string {
  return typeof value === "string" && /^[\w~-][\w.~-]{0,254}$/.test(value);
}

function sourceOf(record: CmsRecord) {
  return String(record.values.sourcePath ?? "").trim().replace(/^\/+|\/+$/g, "");
}

// ruleId is an existing, system-only identifier. Imports and editor saves
// cannot set it. A record can have several retired paths over its lifetime.
function owner(collectionId: string, recordId: string) {
  return `slug:${collectionId}:${encodeURIComponent(recordId)}`;
}

export async function createSlugRedirect(collectionId: string, recordId: string, request: SlugRedirectBody) {
  const prefix = prefixes.get(collectionId);
  if (!prefix || !safeSlug(request?.liveSlug) || !safeSlug(request.slug) || request.liveSlug === request.slug) {
    throw new CmsError("validation", "Choose a page with a new, valid slug.");
  }
  const record = await getRecord(collectionId, recordId);
  if (record.liveValues?.slug !== request.liveSlug || record.values.slug !== request.slug) {
    throw new CmsError("conflict", "The saved or published slug changed. Check the page before creating a redirect.");
  }
  const sourcePath = prefix.slice(1) + request.liveSlug;
  const targetUrl = prefix + request.slug;
  const ruleId = `${owner(collectionId, recordId)}:${request.liveSlug}`;
  const matches = await findRecords("redirect-rules", rule => sourceOf(rule) === sourcePath);
  const existing = matches[0];
  if (existing) {
    if (matches.length > 1 || existing.values.ruleId !== ruleId || existing.values.statusCode !== "301") {
      throw new CmsError("conflict", "This path already has a rule. Review it in Settings → Redirects.");
    }
    if (existing.values.targetUrl === targetUrl) return existing;
    if (!request.replaceModifiedAt || request.replaceModifiedAt !== existing.modifiedAt) {
      throw new CmsError("conflict", "The redirect changed. Review it in Settings → Redirects.");
    }
    return updateSystemRecord("redirect-rules", existing.id, { targetUrl }, { expectedModifiedAt: existing.modifiedAt });
  }
  if (request.replaceModifiedAt) throw new CmsError("conflict", "The redirect was removed. Reload and try again.");
  return createSystemRecord("redirect-rules", { ruleId, sourcePath, targetUrl, statusCode: "301" });
}

/** Load live snapshots only for collections with linked rules. Legacy manual
 * rules keep their existing behavior without loading extra collections. */
export async function liveRedirects() {
  const records = await findRecords("redirect-rules", () => true);
  const ids = new Set<string>();
  for (const record of records) {
    const [kind, id] = String(record.values.ruleId).split(":");
    if (kind === "slug" && prefixes.has(id) && isCollectionEnabled(id)) ids.add(id);
  }
  const collections: Record<string, CmsRecord[]> = {};
  await Promise.all([...ids].map(async id => {
    collections[id] = (await listPublishedRecords(id, {})).records;
  }));
  return publicRedirects(records, collections);
}

/** Use the exact destination snapshot, whether staging or live. Draft slugs
 * must never reach the public API or hijack a path reused by another page. */
export function publicRedirects(records: CmsRecord[], collections: Record<string, CmsRecord[]>): RedirectRule[] {
  const pages = new Map<string, string>();
  for (const [id, prefix] of prefixes) {
    for (const row of collections[id] ?? []) {
      if (safeSlug(row.values.slug)) pages.set(prefix + row.values.slug, owner(id, row.id));
    }
  }
  const linked = new Map<string, { page: string; target: string }>();
  for (const rule of records) {
    const [kind, collection, id, slug] = String(rule.values.ruleId).split(":");
    const prefix = prefixes.get(collection);
    if (kind !== "slug" || !prefix || !safeSlug(slug)) continue;
    const path = prefix + slug;
    if (path !== "/" + sourceOf(rule)) continue;
    if (!pages.has(path)) linked.set(path, { page: `slug:${collection}:${id}`, target: String(rule.values.targetUrl) });
  }
  const redirects: RedirectRule[] = [];
  for (const record of records) {
    const sourcePath = String(record.values.sourcePath ?? "");
    let targetUrl = String(record.values.targetUrl ?? "");
    if (String(record.values.ruleId).startsWith("slug:")) {
      const link = linked.get("/" + sourceOf(record));
      if (!link) continue;
      // After several opted-in renames, flatten the chain to one HTTP hop.
      const seen = new Set<string>();
      while (!seen.has(targetUrl)) {
        const next = linked.get(targetUrl);
        if (!next || next.page !== link.page) break;
        seen.add(targetUrl);
        targetUrl = next.target;
      }
      if (pages.get(targetUrl) !== link.page) continue;
    }
    const statusCode = statusCodeFrom(record.values.statusCode);
    redirects.push({ sourcePath, targetUrl, statusCode, permanent: isPermanentRedirectCode(statusCode) });
  }
  return redirects;
}
