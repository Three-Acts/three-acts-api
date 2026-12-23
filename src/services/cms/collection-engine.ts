import { randomUUID } from "node:crypto";
import { validateRouteChanges } from "../../domains/cms-schema/redirects.js";
import { currentSite } from "../workspaces.js";
import { CmsError, hasPublishWorkflow, resolveSavedStatus, sameRecordValues, validateUniqueFieldValues } from "../../domains/cms-schema/index.js";
import type { CmsCollection, CmsRecord, CmsRecordValue, ListRecordsOptions, ListRecordsResult, PublishStatus } from "../../domains/cms-schema/index.js";
import { pageArticles } from "./article-page.js";
import { articlePublicationTime, publicSnapshot, type NewRecordRow, type PublicationQueues } from "./store.js";
import { supportsVersions, versionValues, type RecordVersion, type VersionQuery } from "./versions.js";

/** Two writes in one clock tick must still produce distinct optimistic versions. */
export function nextModifiedAt(record: CmsRecord): string {
  const previous = Date.parse(record.modifiedAt);
  return new Date(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0)).toISOString();
}

/** Field types whose values are matched against a free-text search term. */
const SEARCHABLE_FIELD_TYPES = new Set(["text", "textarea", "slug"]);

/** Statuses whose live snapshot is on the site (a draft or queued record keeps serving its last published snapshot). */
const LIVE_STATUSES = new Set<PublishStatus>(["published", "draft", "queued_to_publish"]);

export type StoredRecord = CmsRecord & { briefData?: string };

/** Never copy private storage metadata (submission bytes or edit history) into a CMS response. */
export function cloneRecord(record: StoredRecord): CmsRecord {
  const { id, createdAt, modifiedAt, publishStatus, values, liveValues } = record;
  return { id, createdAt, modifiedAt, publishStatus, values: { ...values }, liveValues: liveValues ? { ...liveValues } : null };
}

function getSortValue(record: CmsRecord, key: string): CmsRecordValue {
  switch (key) {
    case "id":
      return record.id;
    case "publishStatus":
      return record.publishStatus;
    case "createdAt":
      return record.createdAt;
    case "modifiedAt":
      return record.modifiedAt;
    default:
      return record.values[key];
  }
}

function compareValues(a: CmsRecordValue, b: CmsRecordValue): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1;
  return String(a).localeCompare(String(b));
}

/**
 * In-memory query/mutation engine for a single collection's records: search,
 * sort, paginate, the publish/live-snapshot model, id/timestamp stamping.
 *
 * Shared by `MemoryDataStore` and `FileDataStore` so this record logic is
 * written once instead of copy-pasted between them. The engine operates
 * directly on the `records` array passed into the constructor (mutating it in
 * place via `unshift`/`splice`/index-assignment), so a caller that keeps its
 * own reference to that same array — e.g. to persist it to disk — observes
 * every change without the engine needing to know about persistence at all.
 * `onChange` fires synchronously after any call that actually mutated the
 * array, before the mutating method returns.
 */
export class RecordCollectionEngine {
  constructor(
    private readonly collection: CmsCollection,
    private readonly records: StoredRecord[],
    private readonly onChange?: () => void,
    private readonly relatedRows?: (id: string) => CmsRecord[] | undefined,
    private readonly history = new Map<string, RecordVersion[]>(),
    private readonly publicationTimes = new Map<string, string>()
  ) {
    if (collection.id === "articles") {
      for (const row of records) {
        if (row.liveValues && !publicationTimes.has(row.id)) publicationTimes.set(row.id, articlePublicationTime(row));
      }
    }
  }

  /** Recheck at the mutation itself, after any concurrent asynchronous preflights. */
  private checkRoutes(candidates: CmsRecord[]) {
    const id = this.collection.id;
    if (id !== "articles" && id !== "redirect-rules") return;
    const rows = (key: string) => key === id ? this.records : this.relatedRows?.(key) ?? [];
    validateRouteChanges(id, candidates, rows("articles"), rows("redirect-rules"), currentSite()?.siteUrl);
  }

  list(options: ListRecordsOptions): ListRecordsResult {
    if (options.articlePage && this.collection.id === "articles") {
      const page = pageArticles(this.records, options);
      return { ...page, records: page.records.map(cloneRecord) };
    }
    return this.query(this.records.map(cloneRecord), options);
  }

  /**
   * What the live site renders: editorial records that have a live snapshot
   * (published, or a draft/queued edit of a published record), with `values`
   * replaced by that snapshot so unpublished working values never leak.
   */
  listLive(options: ListRecordsOptions): ListRecordsResult {
    if (!hasPublishWorkflow(this.collection)) {
      return { records: [], total: 0 };
    }
    const live = this.records
      .filter((record) => LIVE_STATUSES.has(record.publishStatus) && record.liveValues)
      .map((record) => ({
        ...publicSnapshot(this.collection, record),
        modifiedAt: this.publicationTimes.get(record.id) ?? record.modifiedAt
      }));
    return this.query(live, {
      ...options, publishStatus: undefined, sort: options.sort ?? { key: "createdAt", direction: "desc" }
    });
  }

  private query(input: CmsRecord[], options: ListRecordsOptions): ListRecordsResult {
    let records = input;

    if (options.publishStatus) {
      records = records.filter((record) => record.publishStatus === options.publishStatus);
    }

    if (options.search) {
      const term = options.search.toLowerCase();
      const searchableKeys = this.collection.fields.filter((field) => SEARCHABLE_FIELD_TYPES.has(field.type)).map((field) => field.key);
      records = records.filter((record) => searchableKeys.some((key) => String(record.values[key] ?? "").toLowerCase().includes(term)));
    }

    const sortKey = options.sort?.key ?? "modifiedAt";
    const direction = options.sort?.direction === "asc" ? 1 : -1;
    records.sort((a, b) => {
      // Keep equal creation times in the same stable order as Supabase,
      // even when an editor saves a row during pagination.
      if (sortKey === "createdAt") {
        return (Date.parse(a.createdAt) - Date.parse(b.createdAt)) * direction || a.id.localeCompare(b.id);
      }
      return compareValues(getSortValue(a, sortKey), getSortValue(b, sortKey)) * direction;
    });

    const total = records.length;
    const offset = options.offset ?? 0;
    const page = options.limit !== undefined ? records.slice(offset, offset + options.limit) : records.slice(offset);

    return { records: page, total };
  }

  count(filter?: { publishStatus?: PublishStatus; unread?: true }): number {
    if (filter?.unread) {
      return this.records.filter((record) => record.values.unread === "yes" && (!filter.publishStatus || record.publishStatus === filter.publishStatus)).length;
    }
    if (!filter?.publishStatus) {
      return this.records.length;
    }
    return this.records.filter((record) => record.publishStatus === filter.publishStatus).length;
  }

  get(recordId: string): CmsRecord | null {
    const record = this.records.find((item) => item.id === recordId);
    return record ? cloneRecord(record) : null;
  }

  markSubmissionRead(recordId: string) {
    if (this.collection.id !== "form-submissions") return null;
    const row = this.records.find(({ id }) => id === recordId);
    if (!row) return null;
    if (row.values.unread === "yes") {
      row.values = { ...row.values, unread: "" };
      row.modifiedAt = nextModifiedAt(row);
      this.onChange?.();
    }
    return cloneRecord(row);
  }

  getSubmissionBrief(recordId: string) {
    if (this.collection.id !== "form-submissions") return null;
    const row = this.records.find(({ id }) => id === recordId);
    const name = row?.values.briefName;
    return row?.values.form === "inquiry" && row.briefData && typeof name === "string" && name
      ? { name, data: row.briefData } : null;
  }

  listVersions(recordId: string, query: VersionQuery): RecordVersion[] {
    const versions = this.history.get(recordId) ?? [];
    const selected = "versionId" in query
      ? versions.filter(version => version.id === query.versionId)
      : versions.slice(query.offset, query.offset + query.limit);
    return selected.map(version => ({ ...version, values: { ...version.values } }));
  }

  insert(rows: NewRecordRow[]): CmsRecord[] {
    const now = new Date().toISOString();
    const inserted = rows.map(
      (row): StoredRecord => ({
        id: row.id ?? randomUUID(),
        ...(row.briefData && { briefData: row.briefData }),
        publishStatus: row.publishStatus,
        createdAt: row.createdAt ?? now,
        modifiedAt: now,
        values: { ...row.values },
        liveValues: null
      })
    );

    if (rows.some((row) => row.id && this.records.some(({ id }) => id === row.id))) throw new Error("Duplicate record ID.");
    validateUniqueFieldValues(this.collection, inserted, this.records);
    this.checkRoutes(inserted);
    // A record inserted as published is live at once, as in the Supabase store.
    if (hasPublishWorkflow(this.collection)) {
      for (const record of inserted) {
        if (record.publishStatus !== "published") continue;
        record.liveValues = { ...record.values };
        if (this.collection.id === "articles") this.publicationTimes.set(record.id, now);
      }
    }
    this.records.unshift(...inserted);
    this.onChange?.();
    return inserted.map(cloneRecord);
  }

  update(record: CmsRecord, expectedModifiedAt?: string, liveValuesPatch?: Record<string, CmsRecordValue>): CmsRecord | "conflict" | null {
    const index = this.records.findIndex((item) => item.id === record.id);

    if (index < 0) {
      return null;
    }

    if (expectedModifiedAt !== undefined && this.records[index].modifiedAt !== expectedModifiedAt) {
      return "conflict";
    }

    const stored = this.records[index];
    // A live patch (site-driven stock changes) lands in the snapshot too, so
    // the publish model below compares against the patched snapshot and a
    // published record whose only change is that patch stays published.
    const base = liveValuesPatch && stored.liveValues ? { ...stored, liveValues: { ...stored.liveValues, ...liveValuesPatch } } : stored;
    const updated: StoredRecord = {
      ...cloneRecord(record),
      ...(stored.briefData && { briefData: stored.briefData }),
      ...this.resolveSnapshot(base, record),
      modifiedAt: nextModifiedAt(stored)
    };
    validateUniqueFieldValues(this.collection, [updated], this.records);
    this.checkRoutes([updated]);
    if (supportsVersions(this.collection)) {
      const values = versionValues(this.collection, stored.values, "capture");
      if (!sameRecordValues(values, versionValues(this.collection, updated.values, "capture"))) {
        const versions = this.history.get(stored.id) ?? [];
        versions.unshift({ id: randomUUID(), createdAt: stored.modifiedAt, values });
        this.history.set(stored.id, versions);
      }
    }
    this.records[index] = updated;
    if (!updated.liveValues) this.publicationTimes.delete(record.id);
    this.onChange?.();
    return cloneRecord(updated);
  }

  /** The shared publish model (`resolveSavedStatus` in the schema package). */
  private resolveSnapshot(stored: CmsRecord, next: CmsRecord): Pick<CmsRecord, "publishStatus" | "liveValues"> {
    return resolveSavedStatus(this.collection, stored, next.publishStatus, next.values);
  }

  delete(recordId: string, expectedModifiedAt?: string): boolean {
    const index = this.records.findIndex((item) => item.id === recordId);
    if (index < 0) {
      return false;
    }
    if (expectedModifiedAt !== undefined && this.records[index].modifiedAt !== expectedModifiedAt) {
      throw new CmsError("conflict", "This record changed while it was being checked. Reload and try again.");
    }
    this.records.splice(index, 1);
    this.history.delete(recordId);
    this.publicationTimes.delete(recordId);
    this.onChange?.();
    return true;
  }

  private promote(record: CmsRecord) {
    record.publishStatus = "published";
    record.liveValues = { ...record.values };
    record.modifiedAt = nextModifiedAt(record);
    if (this.collection.id === "articles") this.publicationTimes.set(record.id, record.modifiedAt);
  }

  /** Recheck every reviewed version before changing any local collection.
   * No asynchronous work can interleave validation and promotion. */
  static publishSelected(engines: RecordCollectionEngine[], queues: PublicationQueues) {
    const selected: { engine: RecordCollectionEngine; row: CmsRecord }[] = [];
    for (const engine of engines) {
      const queue = queues[engine.collection.tableName];
      const expected = new Map(queue.map(row => [row.id, row.modifiedAt]));
      if (queue.length !== expected.size) throw new CmsError("validation", "Review each selected item only once.");
      for (const row of engine.records) {
        if (expected.get(row.id) !== row.modifiedAt || !["draft", "queued_to_publish"].includes(row.publishStatus)) continue;
        expected.delete(row.id);
        selected.push({ engine, row });
      }
      if (expected.size) throw new CmsError("conflict", "Selected content changed. Review the items again.");
    }
    for (const { engine, row } of selected) engine.promote(row);
    for (const engine of engines) engine.onChange?.();
    return { published: selected.length };
  }

  publishQueued(selection?: ReadonlySet<string>): number {
    let count = 0;

    for (const record of this.records) {
      if (record.publishStatus === "queued_to_publish" && (!selection || selection.has(record.id))) {
        this.promote(record);
        count += 1;
      }
    }

    if (count > 0) {
      this.onChange?.();
    }
    return count;
  }

  setPublishStatus(recordIds: string[], status: PublishStatus): CmsRecord[] {
    const byId = new Map(this.records.map((record) => [record.id, record]));
    if (this.collection.id === "articles" && status === "queued_to_publish") {
      const ids = new Set(recordIds);
      this.checkRoutes(this.records.filter(({ id }) => ids.has(id)).map((row) => ({ ...row, publishStatus: status })));
    }
    const updated: CmsRecord[] = [];

    for (const id of recordIds) {
      const record = byId.get(id);
      if (!record) {
        continue;
      }
      record.publishStatus = status;
      if (status === "not_published") {
        record.liveValues = null;
        this.publicationTimes.delete(id);
      }
      record.modifiedAt = nextModifiedAt(record);
      updated.push(cloneRecord(record));
    }

    if (updated.length > 0) {
      this.onChange?.();
    }
    return updated;
  }
}
