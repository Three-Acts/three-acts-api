import type { SupabaseClient } from "@supabase/supabase-js";
import { currentSite } from "../workspaces.js";
import {
  CmsError,
  collectionRegistry,
  validateRouteChanges,
  columnForField,
  hasPublishWorkflow,
  resolveSavedStatus,
  systemColumnsFor,
  type CmsCollection,
  type CmsField,
  type CmsRecord,
  type CmsRecordValue,
  type ListRecordsOptions,
  type ListRecordsResult,
  type PublishStatus
} from "../../domains/cms-schema/index.js";
import { getServiceClient } from "../supabase.js";
import type { RecordVersion, VersionQuery } from "./versions.js";
import { articlePublicationTime, cmsBuckets, publicSnapshot, type CmsBlobStore, type CmsDataStore, type FileDeletionQuery, type NewRecordRow, type PublicationQueues, type QueuedFileDeletion, type StoredBlob, type UpdateRecordOptions } from "./store.js";

/** Field types whose backing column is free text and safe to `ilike` search over. */
const SEARCHABLE_FIELD_TYPES = new Set<CmsField["type"]>(["text", "textarea", "slug"]);

function requireClient(): SupabaseClient {
  const client = getServiceClient();
  if (!client) {
    throw new CmsError("unavailable", "Supabase is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  }
  return client;
}

/** A concurrent editor can claim the same discount between preflight and commit. */
function discountConflict(): CmsError {
  return new CmsError("validation", "This discount code already exists. Edit that promotion or choose another code.", { details: { field: "code" } });
}

/** Stored files waiting for the next live publish (`CmsDataStore.queueFileDeletions`). */
const FILE_DELETIONS_TABLE = "cms_file_deletions";
// About 5 KB of query string with Supabase storage URLs, well inside common URL limits.
const DROP_BATCH = 20;

/** A PostgREST filter value in double quotes, so its commas, dots and colons don't end it. */
function postgrestQuoted(value: string): string {
  return `"${value.replace(/["\\]/g, (character) => `\\${character}`)}"`;
}

function resolveSortColumn(collection: CmsCollection, key: string): string {
  const sys = systemColumnsFor(collection);

  switch (key) {
    case "id":
      return sys.id;
    case "publishStatus":
      return sys.publishStatus;
    case "createdAt":
      return sys.createdAt;
    case "modifiedAt":
      return sys.modifiedAt;
    default: {
      const field = collection.fields.find((item) => item.key === key);
      return field ? columnForField(collection, field) : sys.modifiedAt;
    }
  }
}

/**
 * A "contains" pattern for one `.or()` filter. ILIKE's wildcards are escaped so
 * the text matches literally, then the whole value is quoted so its commas,
 * brackets and quotes can't end it.
 */
function containsPattern(term: string): string {
  return postgrestQuoted(`%${term.replace(/[\\%_]/g, (character) => `\\${character}`)}%`);
}

function toRecordValue(field: CmsField, raw: unknown): CmsRecordValue {
  if (raw === null || raw === undefined) {
    if (field.type === "boolean") return false;
    if (field.type === "number") return 0;
    return "";
  }

  if (field.type === "number") {
    return typeof raw === "number" ? raw : Number(raw);
  }

  if (field.type === "boolean") {
    return Boolean(raw);
  }

  // Datetimes come back from Supabase already as ISO strings; everything else
  // (text/textarea/slug/select/asset/image/image-gallery/readonly) is stored as plain text.
  return String(raw);
}

function toIsoString(raw: unknown): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (raw instanceof Date) {
    return raw.toISOString();
  }
  return new Date().toISOString();
}

/** The private PDF column is fetched only by getSubmissionBrief, never as part of a CMS row. */
function recordColumns(collection: CmsCollection): string {
  if (collection.id !== "form-submissions") return "*";
  const sys = systemColumnsFor(collection);
  return [sys.id, sys.publishStatus, sys.createdAt, sys.modifiedAt,
    ...collection.fields.map((field) => columnForField(collection, field))].join(",");
}

function mapRowToRecord(collection: CmsCollection, row: Record<string, unknown>): CmsRecord {
  const sys = systemColumnsFor(collection);
  const values: Record<string, CmsRecordValue> = {};

  for (const field of collection.fields) {
    const column = columnForField(collection, field);
    values[field.key] = collection.id === "form-submissions" && field.key === "consent" && row[column] == null
      ? null
      : toRecordValue(field, row[column]);
  }

  return {
    id: String(row[sys.id]),
    publishStatus: (row[sys.publishStatus] as PublishStatus | undefined) ?? "not_published",
    createdAt: toIsoString(row[sys.createdAt]),
    modifiedAt: toIsoString(row[sys.modifiedAt]),
    values,
    liveValues: hasPublishWorkflow(collection) ? snapshotValues(collection, row[sys.liveValues]) : null
  };
}

function snapshotValues(collection: CmsCollection, raw: unknown): Record<string, CmsRecordValue> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  return Object.fromEntries(collection.fields.map((field) => {
    const value = input[field.key];
    if (field.type === "number" && field.commerce && typeof value !== "number") return [field.key, null];
    return [field.key, toRecordValue(field, value)];
  }));
}

/** Kept deterministic to match scripts/schema/sql.ts without importing build tooling. */
export function publishFunctionName(tableName: string): string {
  return `cms_publish_${tableName}`;
}

/** Settings added after a site's database was created. Everything else keeps saving until their migration is applied. */
const addedSettings = [
  { collectionId: "site-settings", key: "allowStagingIndexing", column: "allow_staging_indexing", migration: "staging indexing" },
  { collectionId: "page-settings", key: "noindex", column: "noindex", migration: "page noindex" }
];

function isAddedSetting(collection: CmsCollection, key: string) {
  return addedSettings.some((setting) => setting.collectionId === collection.id && setting.key === key);
}

/** PostgREST names a column the database doesn't have. Only the new setting is unavailable then. */
function requireAddedColumns(collection: CmsCollection, error: { code?: string; message?: string } | null) {
  if (error?.code !== "PGRST204") return;
  const missing = addedSettings.find((setting) => setting.collectionId === collection.id && error.message?.includes(`'${setting.column}'`));
  if (missing) throw new CmsError("validation", `This website’s database needs an update before this can be turned on. Ask your developer to apply the ${missing.migration} migration.`);
}

function mapRecordToRow(collection: CmsCollection, values: Record<string, CmsRecordValue>, stored?: Record<string, CmsRecordValue>): Record<string, unknown> {
  const row: Record<string, unknown> = {};

  for (const field of collection.fields) {
    const column = columnForField(collection, field);
    const value = values[field.key];
    // Built-in form writes stay compatible with databases that have not applied the custom-forms migration.
    if (collection.id === "form-submissions" && field.key === "customFields" && !value) continue;
    // The same applies to newer settings. Turning one off again is still written.
    if (isAddedSetting(collection, field.key) && !value && !stored?.[field.key]) continue;
    // Only the payment functions set this. Order edits stay compatible with databases without the column.
    if (collection.id === "orders" && field.key === "testPayment" && !value) continue;
    row[column] = value === undefined || ((field.type === "datetime" || field.storageType === "uuid") && value === "") ? null : value;
  }

  return row;
}

/** `CmsDataStore` backed by a Supabase/Postgres table per collection (see scripts/print-schema.ts). */
export class SupabaseDataStore implements CmsDataStore {
  readonly name = "supabase";

  constructor(private readonly getClient: () => SupabaseClient = requireClient) {}

  /** Read before either table. The database compares this token under lock at commit. */
  private async checkedRoutes(collection: CmsCollection, changes: NewRecordRow[] | Set<string>) {
    if (collection.id !== "redirect-rules" &&
        (collection.id !== "articles" || (Array.isArray(changes) && !changes.some((row) => row.publishStatus === "queued_to_publish")))) return {};
    const { data, error } = await this.getClient().from("cms_publication").select("route_revision").eq("id", 1).single();
    if (error || !data?.route_revision) throw new CmsError("unavailable", "Check the site’s article redirects migration.");
    const read = (id: string) => this.listRecords(collectionRegistry.find((item) => item.id === id)!, {});
    const [articles, rules] = await Promise.all([read("articles"), read("redirect-rules")]);
    const candidates = changes instanceof Set
      ? articles.records.filter(({ id }) => changes.has(id)).map((row) => ({ ...row, publishStatus: "queued_to_publish" as const }))
      : changes;
    validateRouteChanges(collection.id, candidates, articles.records, rules.records, currentSite()?.siteUrl);
    return { checked_route_revision: data.route_revision };
  }

  private async queryRows(collection: CmsCollection, options: ListRecordsOptions, live: boolean): Promise<{ rows: Record<string, unknown>[]; total: number }> {
    const client = this.getClient();
    const sys = systemColumnsFor(collection);
    const rows: Record<string, unknown>[] = [];
    let offset = options.offset ?? 0;
    let total = 0;
    const requested = options.limit ?? Number.POSITIVE_INFINITY;
    const articleTimes = live && collection.id === "articles";

    // PostgREST caps each response (normally 1,000). The no-limit store
    // contract means all matching rows, notably for whole-queue preflight.
    // Advance by actual response size so a lower configured cap is safe too.
    while (rows.length < requested) {
      const columns = articleTimes ? "*,cms_article_publication_times(modified_at)" : recordColumns(collection);
      let query = client.from(collection.tableName).select<string, Record<string, unknown>>(columns, { count: "exact" });
      if (live) {
        query = query.not(sys.liveValues, "is", null).in(sys.publishStatus, ["published", "draft", "queued_to_publish"]);
      } else if (options.publishStatus) {
        query = query.eq(sys.publishStatus, options.publishStatus);
      }
      if (options.search) {
        const fields = collection.fields.filter((field) => SEARCHABLE_FIELD_TYPES.has(field.type));
        if (fields.length > 0) {
          const pattern = containsPattern(options.search);
          query = query.or(fields.map((field) => `${live ? `${sys.liveValues}->>${field.key}` : columnForField(collection, field)}.ilike.${pattern}`).join(","));
        }
      }
      // Draft saves and inventory updates must not move a live record
      // across page boundaries during a static build.
      const key = options.sort?.key ?? (live ? "createdAt" : "modifiedAt");
      const field = collection.fields.find((item) => item.key === key);
      const sortColumn = articleTimes && key === "modifiedAt" ? "cms_article_publication_times(modified_at)"
        : live && field ? `${sys.liveValues}->${field.key}` : resolveSortColumn(collection, key);
      query = query.order(sortColumn, { ascending: options.sort?.direction === "asc" });
      // Stable ties are essential when crossing response pages.
      if (sortColumn !== sys.id) query = query.order(sys.id, { ascending: true });
      const pageSize = Math.min(500, requested - rows.length);
      const { data, error, count } = await query.range(offset, offset + pageSize - 1);
      if (error) throw error;
      const page = (data ?? []) as Record<string, unknown>[];
      total = count ?? total;
      rows.push(...page);
      offset += page.length;
      if (page.length === 0 || (count !== null && offset >= count)) break;
    }
    return { rows, total };
  }

  async listShopperOrders(collection: CmsCollection, customerId: string | undefined, legacyEmail?: string, number?: string): Promise<CmsRecord[]> {
    const { data, error } = await this.getClient().rpc("shopper_orders", {
      owner_id: customerId ?? null, legacy_email: legacyEmail ?? null, requested_number: number ?? null
    });
    if (error) throw new CmsError("unavailable", "Order history is temporarily unavailable.");
    // RPC returns a single JSON array so a PostgREST row cap cannot truncate history.
    return (data ?? []).map((row: Record<string, unknown>) => mapRowToRecord(collection, row));
  }

  async listRecords(collection: CmsCollection, options: ListRecordsOptions): Promise<ListRecordsResult> {
    const { rows, total } = await this.queryRows(collection, options, false);
    return { records: rows.map((row) => mapRowToRecord(collection, row)), total };
  }

  async listLiveRecords(collection: CmsCollection, options: ListRecordsOptions): Promise<ListRecordsResult> {
    if (!hasPublishWorkflow(collection)) return { records: [], total: 0 };
    const { rows, total } = await this.queryRows(collection, options, true);
    return {
      records: rows.map((row) => {
        const record = mapRowToRecord(collection, row);
        if (collection.id === "articles") {
          const clock = row.cms_article_publication_times as { modified_at: string } | null;
          record.modifiedAt = clock?.modified_at ?? articlePublicationTime(record);
        }
        // Never fall back to working values for a public response.
        return publicSnapshot(collection, record);
      }),
      total
    };
  }

  async countRecords(collection: CmsCollection, filter?: { publishStatus?: PublishStatus; unread?: true }): Promise<number> {
    const client = this.getClient();
    const sys = systemColumnsFor(collection);
    let query = client.from(collection.tableName).select(sys.id, { count: "exact", head: true });
    if (filter?.unread) query = query.eq("unread", "yes");
    if (filter?.publishStatus) {
      query = query.eq(sys.publishStatus, filter.publishStatus);
    }
    const { count, error } = await query;
    if (error) {
      throw error;
    }
    return count ?? 0;
  }

  async getRecord(collection: CmsCollection, recordId: string): Promise<CmsRecord | null> {
    const client = this.getClient();
    const sys = systemColumnsFor(collection);
    const { data, error } = await client.from(collection.tableName).select<string, Record<string, unknown>>(recordColumns(collection)).eq(sys.id, recordId).maybeSingle();
    if (error) {
      // Not a UUID, so no record can have it.
      if (error.code === "22P02") return null;
      throw error;
    }
    return data ? mapRowToRecord(collection, data as Record<string, unknown>) : null;
  }

  async markSubmissionRead(collection: CmsCollection, recordId: string) {
    if (collection.id !== "form-submissions") return null;
    const { data, error } = await this.getClient().from(collection.tableName)
      .update({ unread: "" }).eq(systemColumnsFor(collection).id, recordId).eq("unread", "yes")
      .select<string, Record<string, unknown>>(recordColumns(collection)).maybeSingle();
    if (error) throw new CmsError("unavailable", "The submission could not be marked as read.");
    return data ? mapRowToRecord(collection, data) : this.getRecord(collection, recordId);
  }

  async getSubmissionBrief(collection: CmsCollection, recordId: string) {
    if (collection.id !== "form-submissions") return null;
    const { data, error } = await this.getClient().from(collection.tableName).select("brief_name,brief_data")
      .eq(systemColumnsFor(collection).id, recordId).eq("form", "inquiry").maybeSingle();
    if (error) throw new CmsError("unavailable", "The project brief could not be retrieved.");
    return data?.brief_name && data.brief_data ? { name: data.brief_name, data: data.brief_data } : null;
  }

  async recordsByIds(collection: CmsCollection, ids: string[]): Promise<CmsRecord[]> {
    const client = this.getClient();
    const records: CmsRecord[] = [];
    // Limit the length of the URL, including the UUID list.
    for (let index = 0; index < ids.length; index += 80) {
      const { data, error } = await client.from(collection.tableName).select<string, Record<string, unknown>>(recordColumns(collection)).in(systemColumnsFor(collection).id, ids.slice(index, index + 80));
      if (error) throw error;
      for (const row of data ?? []) records.push(mapRowToRecord(collection, row));
    }
    return records;
  }

  /** The history trigger captures old column values in the same transaction as the edit. */
  async listVersions(collection: CmsCollection, recordId: string, query: VersionQuery): Promise<RecordVersion[]> {
    let lookup = this.getClient().from("cms_record_versions").select("id, saved_at, snapshot")
      .eq("collection_table", collection.tableName).eq("record_id", recordId).order("sequence_id", { ascending: false });
    lookup = "versionId" in query
      ? lookup.eq("id", query.versionId).limit(1)
      : lookup.range(query.offset, query.offset + query.limit - 1);
    const { data, error } = await lookup;
    if (error) throw new CmsError("unavailable", "Version history is unavailable. Check the site database migration.");
    return (data ?? []).map(({ id, saved_at, snapshot }) => {
      const values: CmsRecord["values"] = {};
      for (const field of collection.fields) {
        const column = columnForField(collection, field);
        // Don't reset fields added to this schema after the version was saved.
        if (Object.hasOwn(snapshot, column)) values[field.key] = toRecordValue(field, snapshot[column]);
      }
      return { id, createdAt: saved_at, values };
    });
  }

  async insertRecords(
    collection: CmsCollection,
    rows: NewRecordRow[]
  ): Promise<CmsRecord[]> {
    const client = this.getClient();
    const sys = systemColumnsFor(collection);
    const now = new Date().toISOString();

    const check = await this.checkedRoutes(collection, rows);
    const payload = rows.map((row) => ({
      ...check,
      ...mapRecordToRow(collection, row.values),
      ...(row.briefData && { brief_data: row.briefData }),
      ...(row.id ? { [sys.id]: row.id } : {}),
      [sys.publishStatus]: row.publishStatus,
      ...(hasPublishWorkflow(collection) ? { [sys.liveValues]: row.publishStatus === "published" ? row.values : null } : {}),
      [sys.createdAt]: row.createdAt ?? now,
      [sys.modifiedAt]: now
    }));

    const { data, error } = await client.from(collection.tableName).insert(payload).select<string, Record<string, unknown>>(recordColumns(collection));
    requireAddedColumns(collection, error);
    if (error?.code === "PT409") throw new CmsError("conflict", error.message);
    if (error?.code === "23505" && collection.id === "discount-codes") throw discountConflict();
    if (error) {
      throw error;
    }

    return (data ?? []).map((row: Record<string, unknown>) => mapRowToRecord(collection, row));
  }

  async updateRecord(collection: CmsCollection, record: CmsRecord, expectedModifiedAt?: string, options?: UpdateRecordOptions): Promise<CmsRecord | "conflict" | null> {
    const client = this.getClient();
    const sys = systemColumnsFor(collection);
    const stored = await this.getRecord(collection, record.id);
    if (!stored) return null;
    if (expectedModifiedAt !== undefined && stored.modifiedAt !== expectedModifiedAt) return "conflict";

    const storedLive = stored.liveValues ?? null;
    const patchedLive = options?.liveValuesPatch && storedLive ? { ...storedLive, ...options.liveValuesPatch } : storedLive;
    const { publishStatus: status, liveValues } = resolveSavedStatus(collection, { publishStatus: stored.publishStatus, liveValues: patchedLive }, record.publishStatus, record.values);

    const row = mapRecordToRow(collection, record.values, stored.values);
    // A paid order's database guard refuses a rewrite of any other column, and
    // reading turns NULL into "", 0 or false. Only write what really changed.
    if (collection.id === "orders") {
      for (const field of collection.fields) {
        if (record.values[field.key] === stored.values[field.key]) delete row[columnForField(collection, field)];
      }
    }

    const payload: Record<string, unknown> = {
      ...await this.checkedRoutes(collection, [{ ...record, publishStatus: status }]),
      ...row,
      [sys.publishStatus]: status,
      [sys.modifiedAt]: new Date().toISOString(),
      // A normal article edit (including reverting to the live copy) must
      // not rewrite published_data and stamp a new publication time.
      ...(hasPublishWorkflow(collection) && (collection.id !== "articles" || !liveValues || options?.liveValuesPatch)
        ? { [sys.liveValues]: liveValues } : {})
    };
    // Always condition on the snapshot we read, including system writes.
    // A concurrent promotion/edit must not be overwritten by this request.
    const { data, error } = await client.from(collection.tableName).update(payload)
      .eq(sys.id, record.id).eq(sys.modifiedAt, stored.modifiedAt).select<string, Record<string, unknown>>(recordColumns(collection));
    requireAddedColumns(collection, error);
    if (error?.code === "PT409") throw new CmsError("conflict", error.message);
    if (error?.code === "23505" && collection.id === "discount-codes") throw discountConflict();
    if (error) throw error;
    if (data && data.length > 0) return mapRowToRecord(collection, data[0] as Record<string, unknown>);
    return await this.getRecord(collection, record.id) ? "conflict" : null;
  }

  async deleteRecord(collection: CmsCollection, recordId: string, expectedModifiedAt?: string): Promise<boolean> {
    const client = this.getClient();
    const sys = systemColumnsFor(collection);
    let deletion = client.from(collection.tableName).delete().eq(sys.id, recordId);
    if (expectedModifiedAt !== undefined) deletion = deletion.eq(sys.modifiedAt, expectedModifiedAt);
    const { data, error } = await deletion.select(sys.id);
    if (error?.code === "PT409") throw new CmsError("conflict", error.message);
    if (error?.code === "22P02") {
      if (!(await this.getRecord(collection, recordId))) return false;
      // The database's own reference check can't read a live copy from before its field became a list.
      throw new CmsError("conflict", "An item that can link here was published before its link field became a list. Choose the links in that field again and publish those items, then delete this one.");
    }
    if (error) throw error;
    if (expectedModifiedAt !== undefined && !data?.length && await this.getRecord(collection, recordId)) {
      throw new CmsError("conflict", "This record changed while it was being checked. Reload and try again.");
    }
    return (data?.length ?? 0) > 0;
  }

  async publishReviewed(queues: PublicationQueues, liveRevision?: string): Promise<{ published: number; revision: string }> {
    if (!liveRevision) throw new CmsError("unavailable", "Cannot verify the site's current publication.");
    const { data, error } = await this.getClient().rpc("cms_publish_reviewed_at", { queues, live_revision: liveRevision });
    if (error?.code === "PT423") throw new CmsError("conflict", "Cancel the schedule in Publish → Schedules before publishing these items now.");
    if (error?.code === "PT409") throw new CmsError("conflict", "The queue or published content changed. Review the current items before publishing.");
    if (error || !Number.isSafeInteger(data?.published) || data.published < 0 || typeof data.revision !== "string") {
      throw new CmsError("unavailable", "Could not confirm publication. Refresh the queue and check the site database.");
    }
    return { published: data.published, revision: data.revision };
  }

  async publishSelected(collections: CmsCollection[], queues: PublicationQueues, liveRevision?: string) {
    if (!liveRevision) throw new CmsError("unavailable", "Cannot verify the site's current publication.");
    // Resolve keys from the trusted site registry. The database reads the
    // actual columns under lock. The request cannot supply snapshot values.
    const columns = Object.fromEntries(collections.map(collection => [
      collection.tableName,
      Object.fromEntries(collection.fields.map(field => [field.key, columnForField(collection, field)]))
    ]));
    const { data, error } = await this.getClient().rpc("cms_apply_selection", {
      queues, live_revision: liveRevision, columns_by_table: columns
    });
    if (error?.code === "PT423") throw new CmsError("conflict", "Cancel the schedule in Publish → Schedules before publishing these items now.");
    if (error?.code === "PT409") throw new CmsError("conflict", "Selected or published content changed. Review the items again.");
    const expected = Object.values(queues).reduce((sum, items) => sum + items.length, 0);
    if (error || !expected || data?.published !== expected || typeof data.revision !== "string") {
      throw new CmsError("unavailable", "Could not confirm the selected publication. Check the site database migration.");
    }
    return { published: expected, revision: data.revision };
  }

  async publishQueued(collection: CmsCollection): Promise<number> {
    if (!hasPublishWorkflow(collection)) return 0;
    // A database statement captures working values and changes status
    // together; a fetch-then-update loop could promote a stale snapshot.
    const { data, error } = await this.getClient().rpc(publishFunctionName(collection.tableName));
    if (error) throw error;
    return Number(data ?? 0);
  }

  async setPublishStatus(collection: CmsCollection, recordIds: string[], status: PublishStatus): Promise<CmsRecord[]> {
    const client = this.getClient();
    const sys = systemColumnsFor(collection);
    const now = new Date().toISOString();

    const check = status === "queued_to_publish" ? await this.checkedRoutes(collection, new Set(recordIds)) : {};
    const { data, error } = await client
      .from(collection.tableName)
      .update({ ...check, [sys.publishStatus]: status, [sys.modifiedAt]: now, ...(hasPublishWorkflow(collection) && status === "not_published" ? { [sys.liveValues]: null } : {}) })
      .in(sys.id, recordIds)
      .select<string, Record<string, unknown>>(recordColumns(collection));
    if (error?.code === "PT409") throw new CmsError("conflict", error.message);
    if (error) {
      throw error;
    }

    const records = (data ?? []).map((row: Record<string, unknown>) => mapRowToRecord(collection, row));
    const byId = new Map(records.map((record) => [record.id, record]));
    return recordIds.map((id) => byId.get(id)).filter((record): record is CmsRecord => Boolean(record));
  }

  // The deletion queue lives in its own table (migration 20261209200000_file-deletions.sql), not the registry.
  async queueFileDeletions(urls: string[], requestedAt: string): Promise<void> {
    if (!urls.length) return;
    const { error } = await this.getClient()
      .from(FILE_DELETIONS_TABLE)
      .upsert([...new Set(urls)].map((url) => ({ url, requested_at: requestedAt, published_at: null })), { onConflict: "url" });
    if (error) throw error;
  }

  async markFileDeletionsPublished(publishedAt: string): Promise<void> {
    const { error } = await this.getClient().from(FILE_DELETIONS_TABLE).update({ published_at: publishedAt }).is("published_at", null).lte("requested_at", publishedAt);
    if (error) throw error;
  }

  async listFileDeletions({ limit = 1000, publishedBy, url, urls }: FileDeletionQuery = {}): Promise<QueuedFileDeletion[]> {
    if (urls?.length === 0) return [];
    let query = this.getClient().from(FILE_DELETIONS_TABLE).select("url, requested_at, published_at");
    if (publishedBy !== undefined) query = query.lte("published_at", publishedBy);
    if (url !== undefined) query = query.eq("url", url);
    if (urls) query = query.in("url", urls);
    const { data, error } = await query.order("published_at", { nullsFirst: false }).order("requested_at").limit(limit);
    if (error) throw error;
    return (data ?? []).map((row: { url: string; requested_at: string; published_at: string | null }) => ({
      url: row.url,
      requestedAt: new Date(row.requested_at).toISOString(),
      ...(row.published_at ? { publishedAt: new Date(row.published_at).toISOString() } : {})
    }));
  }

  // One request per 20 entries, each matched by its URL and request time.
  async dropFileDeletions(entries: QueuedFileDeletion[]): Promise<void> {
    for (let start = 0; start < entries.length; start += DROP_BATCH) {
      const match = entries.slice(start, start + DROP_BATCH).map(({ url, requestedAt }) => `and(url.eq.${postgrestQuoted(url)},requested_at.eq.${postgrestQuoted(requestedAt)})`);
      const { error } = await this.getClient().from(FILE_DELETIONS_TABLE).delete().or(match.join(","));
      if (error) throw error;
    }
  }
}

/** `CmsBlobStore` backed by Supabase Storage. */
export class SupabaseBlobStore implements CmsBlobStore {
  readonly name = "supabase";

  async upload(input: { bucket: string; path: string; contentType: string; data: Buffer }): Promise<{ path: string; url: string }> {
    const client = requireClient();
    const { error } = await client.storage.from(input.bucket).upload(input.path, input.data, {
      contentType: input.contentType,
      upsert: false
    });

    if (error) {
      throw error;
    }

    const { data } = client.storage.from(input.bucket).getPublicUrl(input.path);
    return { path: input.path, url: data.publicUrl };
  }

  locate(url: string): StoredBlob | null {
    const client = getServiceClient();
    if (!client) return null;
    for (const bucket of cmsBuckets()) {
      // The same public URL `upload` returns, minus the file: supabase-js owns its shape and encoding.
      const prefix = client.storage.from(bucket).getPublicUrl("_").data.publicUrl.slice(0, -1);
      if (!url.startsWith(prefix) || url.length === prefix.length) continue;
      try {
        return { bucket, path: decodeURI(url.slice(prefix.length)) };
      } catch {
        return null;
      }
    }
    return null;
  }

  async exists(blob: StoredBlob): Promise<boolean> {
    const { data } = await requireClient().storage.from(blob.bucket).exists(blob.path);
    return data;
  }

  async delete(blob: StoredBlob): Promise<void> {
    // Removing a path that isn't there isn't an error in Supabase Storage.
    const { error } = await requireClient().storage.from(blob.bucket).remove([blob.path]);
    if (error) throw error;
  }
}
