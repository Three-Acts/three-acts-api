import { randomUUID, timingSafeEqual } from "node:crypto";
import { sharedStore, siteWrite } from "../cms/shared-store.js";
import { siteCollectionRegistry } from "../cms/site-registry.js";
import { CmsError, hasPublishWorkflow, type CmsCollection, type CmsRecord, type ReviewedRecord } from "../../domains/cms-schema/index.js";
import { buildRecord } from "../cms/build-record.js";
import { publicRedirects } from "../cms/redirects.js";
import type { PublicationQueues } from "../cms/store.js";
import { listPublishedRecords, listRecords, previewQueue, validatedQueue } from "../cms/service.js";
import { isCollectionEnabled } from "../features.js";
import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { sharedCms, siteKey, workspaceEnv } from "../workspaces.js";
import { readRevision } from "./revision.js";

// The entire response (including its JSON envelope) must fit in a single build request.
const maxBytes = 3584 * 1024;
const maxRows = 3000;

type Snapshot = {
  site: string;
  revision: string;
  collections: Record<string, CmsRecord[]>;
  redirects: ReturnType<typeof publicRedirects>;
  media?: Record<string, string>;
  /** Holds an unapproved working copy. The website keeps these builds out of search results. */
  preview?: true;
};

function stagingSecret(): string | undefined {
  const token = workspaceEnv("STAGING_CONTENT_SECRET");
  return token && /^[!-~]{32,512}$/.test(token) ? token : undefined;
}

export function stagingConfigured(): boolean {
  return Boolean(stagingSecret());
}

export function requireStagingSecret(input: unknown) {
  const key = stagingSecret();
  if (!key || typeof input !== "string" || Buffer.byteLength(input) !== key.length ||
      !timingSafeEqual(Buffer.from(key), Buffer.from(input))) {
    throw new ApiError(401, "unauthorized", "A staging build credential is required.");
  }
}

function unavailable(): never {
  throw new CmsError("unavailable", "Check this site’s staging credentials and database migration.");
}

function tooLarge(): never {
  throw new ApiError(413, "staging_too_large", "The site exceeds the staging snapshot limit.");
}

/**
 * Overlay only reviewed working copies on the last public versions. A draft
 * edit keeps its original live values. A new draft has no version to show.
 * This operation never advances the public marker, deletes files or dequeues.
 */
export async function stageReviewed(reviewed: ReviewedRecord[], scope?: "selected"): Promise<{ published: number; revision: string }> {
  if (!Array.isArray(reviewed)) throw new CmsError("validation", "Review the current queue before staging.");
  if (reviewed.length > maxRows) tooLarge();
  return siteWrite(() => stageReviewedOnce(reviewed, scope));
}

async function stageReviewedOnce(reviewed: ReviewedRecord[], scope?: "selected") {
  const liveRevision = await requireStaging();
  const { collections, queues, queued } = await validatedQueue(undefined, reviewed, scope);
  const snapshot = await assemble(collections, queued, randomUUID());
  await store(snapshot, queues, liveRevision, scope === "selected" ? "cms_apply_selection" : "cms_stage_reviewed");
  return { published: reviewed.length, revision: snapshot.revision };
}

/**
 * Put live content, the current queue and at most one more saved record on
 * the staging website. Like a staging publish, this changes neither the queue
 * nor the live content. `published` counts the working copies included.
 */
export function stagePreview(reviewed: ReviewedRecord[]): Promise<{ published: number; revision: string; preview: true }> {
  return siteWrite(() => stagePreviewOnce(reviewed));
}

async function stagePreviewOnce(reviewed: ReviewedRecord[]): Promise<{ published: number; revision: string; preview: true }> {
  const liveRevision = await requireStaging();
  const { collections, queues, queued } = await previewQueue(reviewed);
  const snapshot: Snapshot = { ...await assemble(collections, queued, randomUUID()), preview: true };
  await store(snapshot, queues, liveRevision, "cms_stage_reviewed");
  const published = [...queued.values()].reduce((total, records) => total + records.length, 0);
  return { published, revision: snapshot.revision, preview: true };
}

async function requireStaging(): Promise<string> {
  if ((!getServiceClient() && !sharedCms()) || !stagingConfigured()) unavailable();
  return await readRevision() ?? unavailable();
}

/** The database confirms that the queue and live content still match before it keeps the snapshot. */
async function store(snapshot: Snapshot, queues: PublicationQueues, liveRevision: string, operation: "cms_apply_selection" | "cms_stage_reviewed") {
  if (sharedCms()) return sharedStore().stage(snapshot, queues, liveRevision, operation === "cms_apply_selection");
  const db = getServiceClient();
  if (!db) unavailable();
  const { error } = await db.rpc(operation, { queues, live_revision: liveRevision, content: snapshot })
    .abortSignal(AbortSignal.timeout(8000));
  if (error?.code === "PT423") {
    throw new CmsError("conflict", snapshot.preview
      ? "Queued items are scheduled for staging. Cancel that schedule in Publish → Schedules before previewing."
      : "Cancel the schedule in Publish → Schedules before publishing these items now.");
  }
  if (error?.code === "PT409") throw new CmsError("conflict", "The queue or published content changed. Review the current items again.");
  if (error) unavailable();
}

async function assemble(collections: CmsCollection[], queued: Map<string, CmsRecord[]>, revision: string) {
  const snapshot: Snapshot = { site: siteKey(), revision, collections: {}, redirects: [] };
  if (sharedCms()) {
    const media = queued.get("media-library") ?? [];
    const { files } = await sharedStore().replacements(new Set(media.map(row => row.id)));
    if (Object.keys(files).length) snapshot.media = files;
  }
  let remaining = maxRows;
  let bytes = 0;
  for (const collection of collections) {
    if (collection.id === "media-library") continue;
    const live = await listPublishedRecords(collection.id, { limit: remaining + 1 }, { omitAnalyticsSettings: true });
    if (live.total > remaining) tooLarge();
    const rows = new Map(live.records.map((record) => [record.id, record]));
    if (rows.size !== live.total) throw new CmsError("conflict", "Published content changed. Review the queue again.");
    for (const record of queued.get(collection.id) ?? []) rows.set(record.id, record);
    remaining -= rows.size;
    if (remaining < 0) tooLarge();
    const records = [...rows.values()].map((record) => buildRecord(collection, record, "published"));
    records.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id));
    bytes += Buffer.byteLength(JSON.stringify(records));
    if (bytes > maxBytes) tooLarge();
    snapshot.collections[collection.id] = records;
  }
  const rules = await listRecords("redirect-rules", { limit: remaining + 1 });
  if (rules.total > remaining) tooLarge();
  snapshot.redirects = publicRedirects(rules.records, snapshot.collections);
  if (Buffer.byteLength(JSON.stringify(snapshot)) > maxBytes) tooLarge();

  return snapshot;
}

export async function readStaging(): Promise<Snapshot> {
  if (sharedCms()) {
    const saved = await sharedStore().staging<Snapshot>();
    if (saved) {
      if (saved.site !== siteKey()) unavailable();
      return saved;
    }
    // A first Git build must work on an empty site. Never infer staging
    // approval from the current queue, even for a signed-in administrator.
    const revision = await readRevision();
    if (!revision) unavailable();
    const snapshot = await assemble(siteCollectionRegistry().filter((c) => hasPublishWorkflow(c) && isCollectionEnabled(c.id)), new Map(), revision);
    if (revision !== await readRevision()) throw new CmsError("conflict", "Publication changed during the build.");
    return snapshot;
  }
  const db = getServiceClient();
  if (!db) unavailable();
  const { data, error } = await db.from("cms_staging_content").select("snapshot").eq("id", 1)
    .abortSignal(AbortSignal.timeout(5000)).maybeSingle();
  if (error) unavailable();
  if (!data) throw new ApiError(404, "staging_missing", "Publish to staging before building this site.");
  const snapshot = data.snapshot as Snapshot;
  if (snapshot?.site !== siteKey() || typeof snapshot.revision !== "string" ||
      !snapshot.collections || !Array.isArray(snapshot.redirects)) unavailable();
  return snapshot;
}
