import { hasPublishWorkflow } from "./columns.js";
import type { CmsCollection, CmsRecord, CmsRecordValue, PublishStatus } from "./types.js";

/** Field-by-field equality where missing, null and "" are the same empty value. */
export function sameRecordValues(a: Record<string, CmsRecordValue>, b: Record<string, CmsRecordValue>): boolean {
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if ((a[key] ?? "") !== (b[key] ?? "")) return false;
  }
  return true;
}

/**
 * The publish model on save (see `PublishStatus`), shared by every data
 * store and the mock adapter so they cannot drift. Clients never set
 * `published` or `liveValues` directly:
 * - no publish workflow: the stored status stays and there is no snapshot;
 * - "not_published": off the site, the snapshot is cleared;
 * - "queued_to_publish": stays queued, the snapshot is kept until promoted;
 * - otherwise ("published" echoed back, or "draft"): "published" when the
 *   values match the live snapshot, else "draft" (the site keeps the snapshot).
 */
export function resolveSavedStatus(
  collection: CmsCollection,
  stored: Pick<CmsRecord, "publishStatus" | "liveValues">,
  requested: PublishStatus | undefined,
  values: Record<string, CmsRecordValue>
): Pick<CmsRecord, "publishStatus" | "liveValues"> {
  if (!hasPublishWorkflow(collection)) {
    return { publishStatus: stored.publishStatus, liveValues: null };
  }

  const liveValues = stored.liveValues ?? null;
  const status = requested ?? stored.publishStatus;

  if (status === "not_published") return { publishStatus: "not_published", liveValues: null };
  if (status === "queued_to_publish") return { publishStatus: "queued_to_publish", liveValues };
  return { publishStatus: liveValues && sameRecordValues(values, liveValues) ? "published" : "draft", liveValues };
}
