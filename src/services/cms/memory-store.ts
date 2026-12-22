import type { CmsCollection, CmsRecord, ListRecordsOptions, ListRecordsResult, PublishStatus } from "../../domains/cms-schema/index.js";
import type { SeedCollections } from "../../domains/cms-schema/seed/index.js";
import { cloneRecord, RecordCollectionEngine } from "./collection-engine.js";
import type { VersionQuery } from "./versions.js";
import { cmsBuckets, markPublished, selectFileDeletions, type CmsBlobStore, type CmsDataStore, type FileDeletionQuery, type NewRecordRow, type PublicationQueues, type QueuedFileDeletion, type StoredBlob, type UpdateRecordOptions } from "./store.js";

/**
 * In-process `CmsDataStore`/`CmsBlobStore` for local dev without Supabase.
 *
 * Dev-only: state lives in a module-level Map for the lifetime of this
 * process. On Vercel, each invocation may run in a fresh process/container
 * with no shared memory, so this store must never be selected in production —
 * `resolve-store.ts` only falls back to it when Supabase isn't configured,
 * which in practice means local/dev environments.
 *
 * Optionally starts from a seed (`resolve-store.ts` passes the shared
 * "Fynbos & Fire" dataset outside production). The seed loader is awaited
 * lazily by the first call, so the dataset is only evaluated when this store
 * is actually used.
 *
 * Unlike the Supabase store, this store tracks the `liveValues` snapshot:
 * saves keep it, `publishQueued` promotes values into it, `not_published`
 * clears it, and `listLiveRecords` serves it to the public content route.
 * The actual record logic (search/sort/paginate, the publish model,
 * id/timestamp stamping) lives in `RecordCollectionEngine`, shared with
 * `FileDataStore`.
 */
export class MemoryDataStore implements CmsDataStore {
  readonly name = "memory";
  private readonly collections = new Map<string, CmsRecord[]>();
  private readonly engines = new Map<string, RecordCollectionEngine>();
  private ready: Promise<void> | undefined;

  constructor(private readonly loadSeed?: () => Promise<SeedCollections> | SeedCollections) {}

  /** Loads the seed once, before the first read or write. */
  private init(): Promise<void> {
    if (!this.ready) {
      this.ready = (async () => {
        if (!this.loadSeed) return;
        const seed = await this.loadSeed();
        for (const [collectionId, records] of Object.entries(seed)) {
          this.collections.set(collectionId, records.map(cloneRecord));
        }
      })();
    }
    return this.ready;
  }

  private engineFor(collection: CmsCollection): RecordCollectionEngine {
    let engine = this.engines.get(collection.id);
    if (!engine) {
      let records = this.collections.get(collection.id);
      if (!records) {
        records = [];
        this.collections.set(collection.id, records);
      }
      engine = new RecordCollectionEngine(collection, records, undefined, (id) => this.collections.get(id));
      this.engines.set(collection.id, engine);
    }
    return engine;
  }

  async listRecords(collection: CmsCollection, options: ListRecordsOptions): Promise<ListRecordsResult> {
    await this.init();
    return this.engineFor(collection).list(options);
  }

  async listLiveRecords(collection: CmsCollection, options: ListRecordsOptions): Promise<ListRecordsResult> {
    await this.init();
    return this.engineFor(collection).listLive(options);
  }

  async countRecords(collection: CmsCollection, filter?: { publishStatus?: PublishStatus; unread?: true }): Promise<number> {
    await this.init();
    return this.engineFor(collection).count(filter);
  }

  async getRecord(collection: CmsCollection, recordId: string): Promise<CmsRecord | null> {
    await this.init();
    return this.engineFor(collection).get(recordId);
  }

  async markSubmissionRead(collection: CmsCollection, recordId: string) {
    await this.init();
    return this.engineFor(collection).markSubmissionRead(recordId);
  }

  async getSubmissionBrief(collection: CmsCollection, recordId: string) {
    await this.init();
    return this.engineFor(collection).getSubmissionBrief(recordId);
  }

  async listVersions(collection: CmsCollection, recordId: string, query: VersionQuery) {
    await this.init();
    return this.engineFor(collection).listVersions(recordId, query);
  }

  async insertRecords(
    collection: CmsCollection,
    rows: NewRecordRow[]
  ): Promise<CmsRecord[]> {
    await this.init();
    return this.engineFor(collection).insert(rows);
  }

  async updateRecord(
    collection: CmsCollection,
    record: CmsRecord,
    expectedModifiedAt?: string,
    options?: UpdateRecordOptions
  ): Promise<CmsRecord | "conflict" | null> {
    await this.init();
    return this.engineFor(collection).update(record, expectedModifiedAt, options?.liveValuesPatch);
  }

  async deleteRecord(collection: CmsCollection, recordId: string, expectedModifiedAt?: string): Promise<boolean> {
    await this.init();
    return this.engineFor(collection).delete(recordId, expectedModifiedAt);
  }

  async publishSelected(collections: CmsCollection[], queues: PublicationQueues) {
    await this.init();
    return RecordCollectionEngine.publishSelected(collections.map(collection => this.engineFor(collection)), queues);
  }

  async publishQueued(collection: CmsCollection): Promise<number> {
    await this.init();
    return this.engineFor(collection).publishQueued();
  }

  /** Local scheduler only. Read and commit in one JS turn, after validatedQueue has loaded the store. */
  releaseRows(collection: CmsCollection) {
    const engine = this.engineFor(collection);
    return { working: engine.list({}).records, live: engine.listLive({}).records };
  }

  publishSelection(selection: Map<CmsCollection, Set<string>>) {
    for (const [collection, ids] of selection) this.engineFor(collection).publishQueued(ids);
  }

  async setPublishStatus(collection: CmsCollection, recordIds: string[], status: PublishStatus): Promise<CmsRecord[]> {
    await this.init();
    return this.engineFor(collection).setPublishStatus(recordIds, status);
  }

  private fileDeletions: QueuedFileDeletion[] = [];

  async queueFileDeletions(urls: string[], requestedAt: string): Promise<void> {
    const queued = new Set(urls);
    this.fileDeletions = [...this.fileDeletions.filter(({ url }) => !queued.has(url)), ...[...queued].map((url) => ({ url, requestedAt }))];
  }

  async markFileDeletionsPublished(publishedAt: string): Promise<void> {
    this.fileDeletions = markPublished(this.fileDeletions, publishedAt);
  }

  async listFileDeletions(query?: FileDeletionQuery): Promise<QueuedFileDeletion[]> {
    return selectFileDeletions(this.fileDeletions, query);
  }

  async dropFileDeletions(entries: QueuedFileDeletion[]): Promise<void> {
    const times = new Map(entries.map(({ url, requestedAt }) => [url, requestedAt]));
    this.fileDeletions = this.fileDeletions.filter(({ url, requestedAt }) => times.get(url) !== requestedAt);
  }
}

const DEV_STORAGE = "/dev-storage/";

/**
 * In-process `CmsBlobStore` for local dev without Supabase Storage. Bytes are
 * never kept; the store remembers which URLs it handed out, so a delete can be
 * checked (`has`).
 */
export class MemoryBlobStore implements CmsBlobStore {
  readonly name = "memory";
  private readonly stored = new Set<string>();

  async upload(input: { bucket: string; path: string; contentType: string; data: Buffer }): Promise<{ path: string; url: string }> {
    void input.contentType;
    void input.data.length;
    const url = `${DEV_STORAGE}${input.bucket}/${input.path}`;
    this.stored.add(url);
    return { path: input.path, url };
  }

  has(url: string): boolean {
    return this.stored.has(url);
  }

  /** Every stored file's URL, for tests. */
  urls(): string[] {
    return [...this.stored];
  }

  locate(url: string): StoredBlob | null {
    if (!url.startsWith(DEV_STORAGE)) return null;
    const [bucket, ...rest] = url.slice(DEV_STORAGE.length).split("/");
    return cmsBuckets().has(bucket) && rest.length ? { bucket, path: rest.join("/") } : null;
  }

  async exists(blob: StoredBlob): Promise<boolean> {
    return this.stored.has(`${DEV_STORAGE}${blob.bucket}/${blob.path}`);
  }

  async delete(blob: StoredBlob): Promise<void> {
    this.stored.delete(`${DEV_STORAGE}${blob.bucket}/${blob.path}`);
  }
}
