/**
 * Record lifecycle for publish-workflow ("editorial") collections. The site
 * renders a record's `liveValues` snapshot, never its working `values`:
 * - "published": working values match the live snapshot.
 * - "draft": working values differ from the live snapshot (or there is none
 *   yet). The site keeps the old snapshot; a build does NOT promote the draft.
 * - "queued_to_publish": like draft, but the next publish promotes the working
 *   values into the live snapshot and the build ships them.
 * - "not_published": the record exists but is not on the site at all (no
 *   snapshot).
 * "published" is only reached via `publishQueued` (or by saving values that
 * equal the snapshot); clients can never set it directly.
 */
export type PublishStatus = "published" | "draft" | "queued_to_publish" | "not_published";

export type CmsRecordValue = string | number | boolean | null | undefined;

export type CmsRecord = {
  id: string;
  publishStatus: PublishStatus;
  createdAt: string;
  modifiedAt: string;
  values: Record<string, CmsRecordValue>;
  /**
   * The snapshot the live site renders (set by `publishQueued`, cleared when
   * unpublished). Null/absent when the record has never been published or for
   * collections without a publish workflow. Read-only for clients.
   */
  liveValues?: Record<string, CmsRecordValue> | null;
};

export const contentApiPaths = {
  records: (collectionId: string) => `/content/collections/${encodeURIComponent(collectionId)}/records` as const,
  projectRecords: (collectionId: string) => `/content/project/collections/${encodeURIComponent(collectionId)}/records` as const
};
