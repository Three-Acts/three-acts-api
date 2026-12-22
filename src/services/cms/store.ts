import type { InquiryBriefDownload } from "../../contracts/forms/models.js";
import { effectiveInventory } from "../../contracts/commerce/presentation.js";
import type { RecordVersion, VersionQuery } from "./versions.js";
import { collectionRegistry, type CmsCollection, type CmsRecord, type CmsRecordValue, type ListRecordsOptions, type ListRecordsResult, type PublishStatus } from "../../domains/cms-schema/index.js";

/**
 * Server-side storage contracts for the CMS API, deliberately provider-agnostic.
 * `CmsService` (./service.ts) is the only caller: it owns validation and the
 * collection contract (readonly mode, required fields, etc.), so every
 * implementation here can stay a thin, honest mapping onto its backend.
 *
 * To add another backend (plain Postgres via pg/Drizzle, Cloudflare R2 via the
 * S3 API, ...), implement these two interfaces and register the result in
 * `resolve-store.ts`.
 */
/**
 * `liveValuesPatch`: operational fields (stock counts, availability) that the
 * site changes on a published record must reach the live snapshot at once —
 * they are not editorial drafts. When set, stores that track live snapshots
 * merge the patch into `liveValues` as well as `values`, so a published
 * record stays published instead of becoming a draft. Stores without live
 * snapshots ignore it.
 */
export type UpdateRecordOptions = { liveValuesPatch?: Record<string, CmsRecordValue> };

/** Project both counts from one read, without exposing any working fields. */
export function publicSnapshot(collection: CmsCollection, record: CmsRecord): CmsRecord {
  const { liveValues, id, createdAt, modifiedAt, publishStatus } = record;
  const values = { ...liveValues };
  if (collection.id === "products" && (values.availability === "in_stock" || values.availability === "low_stock")) {
    values.inventory = effectiveInventory(values.inventory, record.values.inventory);
    if (values.inventory === 0) values.availability = "out_of_stock";
  }
  return { id, createdAt, modifiedAt, publishStatus, values };
}

/** A stored file to delete: when its asset was deleted, and when the first publish after that started. */
export type QueuedFileDeletion = { url: string; requestedAt: string; publishedAt?: string };

/** Which entries `listFileDeletions` returns: those published by a time (all when unset), at most `limit`. */
export type FileDeletionQuery = { publishedBy?: string; limit?: number; url?: string; urls?: string[] };

/** Oldest first: by publish, then by request. */
export function byPublishThenRequest(a: QueuedFileDeletion, b: QueuedFileDeletion): number {
  const published = Date.parse(a.publishedAt ?? "9999-12-31") - Date.parse(b.publishedAt ?? "9999-12-31");
  return published || Date.parse(a.requestedAt) - Date.parse(b.requestedAt);
}

/** `listFileDeletions` over entries held in memory or a file. */
export function selectFileDeletions(entries: QueuedFileDeletion[], { limit, publishedBy, url, urls }: FileDeletionQuery = {}): QueuedFileDeletion[] {
  if (urls) entries = entries.filter(entry => urls.includes(entry.url));
  const by = publishedBy === undefined ? undefined : Date.parse(publishedBy);
  const selected = by === undefined ? entries : entries.filter(({ publishedAt }) => publishedAt !== undefined && Date.parse(publishedAt) <= by);
  return selected.filter((entry) => url === undefined || entry.url === url).sort(byPublishThenRequest).slice(0, limit);
}

/** Marks entries requested by `publishedAt` and not yet published. */
export function markPublished(entries: QueuedFileDeletion[], publishedAt: string): QueuedFileDeletion[] {
  const at = Date.parse(publishedAt);
  return entries.map((entry) => (entry.publishedAt === undefined && Date.parse(entry.requestedAt) <= at ? { ...entry, publishedAt } : entry));
}

/** A row to insert. `createdAt` defaults to now. */
export type NewRecordRow = { id?: string; publishStatus: PublishStatus; values: Record<string, CmsRecordValue>; createdAt?: string; briefData?: string };

/** Table names come from the site registry. Include empty queues to catch newly queued rows. */
export type PublicationQueues = Record<string, { id: string; modifiedAt: string }[]>;

/** Mirrors the migration backfill for older local files and seed fixtures. */
export function articlePublicationTime(record: CmsRecord): string {
  if (record.publishStatus === "published") return record.modifiedAt;
  const date = record.liveValues?.publishedAt;
  return typeof date === "string" && Number.isFinite(Date.parse(date)) ? date : record.createdAt;
}

export interface CmsDataStore {
  readonly name: string;

  listShopperOrders?(collection: CmsCollection, customerId: string | undefined, legacyEmail?: string, number?: string): Promise<CmsRecord[]>;
  listRecords(collection: CmsCollection, options: ListRecordsOptions): Promise<ListRecordsResult>;

  /**
   * Optional: the records the live site renders, with `values` set to each
   * record's `liveValues` snapshot (published records plus draft/queued edits
   * of published records). Stores that don't track snapshots omit this and the
   * public content route falls back to `listRecords` with
   * `publishStatus: "published"`.
   */
  listLiveRecords?(collection: CmsCollection, options: ListRecordsOptions): Promise<ListRecordsResult>;

  countRecords(collection: CmsCollection, filter?: { publishStatus?: PublishStatus; unread?: true }): Promise<number>;

  getRecord(collection: CmsCollection, recordId: string): Promise<CmsRecord | null>;
  /** Bounded receipt lookup for submission imports on remote stores. */
  recordsByIds?(collection: CmsCollection, ids: string[]): Promise<CmsRecord[]>;

  /** Private data is deliberately outside the CMS values and normal read projections. */
  getSubmissionBrief(collection: CmsCollection, recordId: string): Promise<InquiryBriefDownload | null>;
  /** Change only the shared acknowledgement, even if a form has been retired. */
  markSubmissionRead(collection: CmsCollection, recordId: string): Promise<CmsRecord | null>;

  /** Kept atomically with successful edits. Scope every lookup to this collection and record. */
  listVersions?(collection: CmsCollection, recordId: string, query: VersionQuery): Promise<RecordVersion[]>;

  /** The store owns ids and timestamps for new rows; a row may give its creation date (a restored submission). */
  insertRecords(collection: CmsCollection, rows: NewRecordRow[]): Promise<CmsRecord[]>;

  /**
   * Persists `record` as given (the caller has already merged/validated
   * values). Implementations always stamp the modified column with "now".
   * When `expectedModifiedAt` is provided, the update is conditioned on the
   * stored record still having that `modifiedAt` (optimistic concurrency):
   * - returns the updated record on success
   * - returns `"conflict"` when the record exists but its stored
   *   `modifiedAt` no longer matches `expectedModifiedAt`
   * - returns `null` when the record does not exist at all
   */
  updateRecord(
    collection: CmsCollection,
    record: CmsRecord,
    expectedModifiedAt?: string,
    options?: UpdateRecordOptions
  ): Promise<CmsRecord | "conflict" | null>;

  /** Returns whether a row was actually deleted. */
  deleteRecord(collection: CmsCollection, recordId: string, expectedModifiedAt?: string): Promise<boolean>;

  /** Persistent stores promote the exact preflight snapshots and advance one site revision atomically. */
  publishReviewed?(queues: PublicationQueues, liveRevision?: string): Promise<{ published: number; revision: string }>;

  /** Promote only these saved versions. Refuse stale reviews without touching other queued rows. */
  publishSelected?(collections: CmsCollection[], queues: PublicationQueues, liveRevision?: string): Promise<{ published: number; revision?: string }>;

  /** Flips every `queued_to_publish` record in this collection to `published`; returns the count changed. */
  publishQueued(collection: CmsCollection): Promise<number>;

  /**
   * Sets `status` (and stamps the modified column with "now") on every id in
   * `recordIds` that exists in this collection. Returns the updated records
   * in the same order as `recordIds`, silently skipping unknown ids.
   */
  setPublishStatus(collection: CmsCollection, recordIds: string[], status: PublishStatus): Promise<CmsRecord[]>;

  /**
   * The site's queue of stored files to delete (`collectDeletedFiles` in
   * service.ts): an asset deleted from the library keeps its file until a
   * publish made after the delete is live.
   *
   * Queuing a URL that's already queued moves it to the new time and clears
   * its publish: the file was in use again until then. Each publish marks
   * the entries requested by its start that no publish has marked yet. The
   * list is oldest publish first. Dropping removes an entry only while its
   * request time is the one given, so a URL queued again meanwhile stays.
   */
  queueFileDeletions(urls: string[], requestedAt: string): Promise<void>;
  markFileDeletionsPublished(publishedAt: string): Promise<void>;
  listFileDeletions(query?: FileDeletionQuery): Promise<QueuedFileDeletion[]>;
  dropFileDeletions(entries: QueuedFileDeletion[]): Promise<void>;
}

type BlobLocation = {
  bucket: string;
  path: string;
  contentType: string;
  /** `agency`: belongs to the agency rather than one site, e.g. a workspace logo, so it isn't filed under a workspace or site. */
  scope?: "agency";
};
type BlobReference = { path: string; url: string };
type BlobUploadTarget = BlobReference & { uploadUrl: string; headers: Record<string, string> };

/** Where a stored file lives, in the blob store's own terms. */
export type StoredBlob = { bucket: string; path: string };

export interface CmsBlobStore {
  readonly name: string;

  upload(input: BlobLocation & { data: Buffer }): Promise<BlobReference>;
  prepareUpload?(input: BlobLocation & { size: number }): Promise<BlobUploadTarget>;
  /**
   * The stored file a public URL points at, when it's this store's file in
   * one of the CMS buckets for the current site; `null` for anything else (an
   * outside link, another site's file), which is never deleted.
   */
  locate(url: string): StoredBlob | null;
  /** Check a site-owned file before restoring a historical reference to it. */
  exists?(blob: StoredBlob): Promise<boolean>;
  /** Deletes a stored file. A file that's already gone counts as deleted. */
  delete(blob: StoredBlob): Promise<void>;
}

/** The buckets CMS fields upload into: the only ones a CMS delete may touch. */
export function cmsBuckets(): Set<string> {
  return new Set(collectionRegistry.flatMap((collection) => collection.fields.flatMap((field) => ("bucket" in field && typeof field.bucket === "string" ? [field.bucket] : []))));
}
