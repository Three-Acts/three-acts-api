import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectionRegistry } from "../../domains/cms-schema/registry.js";
import { CmsError, type CmsCollection, type CmsRecord, type ListRecordsOptions, type ListRecordsResult, type PublishStatus } from "../../domains/cms-schema/index.js";
import type { SeedCollections } from "../../domains/cms-schema/seed/index.js";
import { cloneRecord, RecordCollectionEngine } from "./collection-engine.js";
import type { RecordVersion, VersionQuery } from "./versions.js";
import { cmsBuckets, markPublished, selectFileDeletions, type CmsBlobStore, type CmsDataStore, type FileDeletionQuery, type NewRecordRow, type PublicationQueues, type QueuedFileDeletion, type StoredBlob, type UpdateRecordOptions } from "./store.js";

/** Directory holding the API package.json, resolved from this module's own location (not `process.cwd()`). */
function resolvePackageDir(): string {
  const here = fileURLToPath(import.meta.url);
  // here = <pkg>/src/services/cms/file-store.ts -> up three levels (cms, services, src) -> <pkg>
  return path.resolve(path.dirname(here), "../../..");
}

/** `CMS_DATA_DIR` (default `./data`), resolved against the API root, never the process cwd. */
export function resolveDataDir(envValue: string | undefined = process.env.CMS_DATA_DIR): string {
  const raw = envValue && envValue.trim() ? envValue.trim() : "./data";
  return path.resolve(resolvePackageDir(), raw);
}

function isProduction(): boolean {
  return process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production";
}

type CollectionState = {
  records: CmsRecord[];
  engine: RecordCollectionEngine;
  metadata: CollectionMetadata;
};

type StoredFile = {
  collectionId: string;
  records: CmsRecord[];
  history?: Record<string, RecordVersion[]>;
  publicationTimes?: Record<string, string>;
};

type CollectionMetadata = { history: Map<string, RecordVersion[]>; publicationTimes: Map<string, string> };

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT");
}

/**
 * `CmsDataStore` backed by one JSON file per collection under `CMS_DATA_DIR`
 * (default `./data`, relative to the API root, not the cwd).
 *
 * On first access of a collection whose file is missing, the collection is
 * seeded from `cloneSeedCollections()` (when `loadSeed` is provided — dev
 * only, never in production) or starts empty. Once loaded, the collection's
 * records live in memory (one shared array per collection, held by both this
 * store's state map and the `RecordCollectionEngine` that mutates it); every
 * mutating call rewrites `<collectionId>.json` atomically (write `.tmp`, then
 * rename) before the store method that triggered it resolves. Concurrent
 * writes to the same collection are serialized through a per-collection
 * promise chain so two overlapping mutations never race on the same file.
 *
 * The record logic itself (search/sort/paginate, the publish/live-snapshot
 * model, id/timestamp stamping) lives in `RecordCollectionEngine`, shared
 * with `MemoryDataStore`.
 */
export class FileDataStore implements CmsDataStore {
  readonly name = "file";
  readonly dir: string;
  private readonly loadSeed: (() => Promise<SeedCollections> | SeedCollections) | undefined;
  private readonly seedIfMissing: boolean;
  private readonly states = new Map<string, Promise<CollectionState>>();
  private readonly routeRecords = new Map<string, CmsRecord[]>();
  private readonly writeQueues = new Map<string, Promise<void>>();

  constructor(options?: { dir?: string; loadSeed?: () => Promise<SeedCollections> | SeedCollections; seedIfMissing?: boolean }) {
    this.dir = options?.dir ?? resolveDataDir();
    this.loadSeed = options?.loadSeed;
    this.seedIfMissing = options?.seedIfMissing ?? !isProduction();
  }

  private filePathFor(collectionId: string): string {
    return path.join(this.dir, `${collectionId}.json`);
  }

  private loadState(collection: CmsCollection): Promise<CollectionState> {
    let promise = this.states.get(collection.id);
    if (!promise) {
      promise = this.readOrSeed(collection);
      this.states.set(collection.id, promise);
    }
    return promise;
  }

  private async readOrSeed(collection: CmsCollection): Promise<CollectionState> {
    let records: CmsRecord[] | undefined;
    const metadata: CollectionMetadata = { history: new Map(), publicationTimes: new Map() };
    let justSeeded = false;

    // A process may have stopped after staging a private file but before rename.
    // Only the final collection file counts as committed on restart.
    if (collection.id === "form-submissions") {
      await rm(this.filePathFor(collection.id) + ".tmp", { force: true });
    }

    try {
      const raw = await readFile(this.filePathFor(collection.id), "utf8");
      const parsed = JSON.parse(raw) as Partial<StoredFile>;
      // Retain private bytes for the protected read path when restoring the local store.
      const rows = Array.isArray(parsed.records) ? parsed.records : [];
      records = collection.id === "form-submissions" ? rows : rows.map(cloneRecord);
      metadata.history = new Map(Object.entries(parsed.history ?? {}));
      if (collection.id === "articles") metadata.publicationTimes = new Map(Object.entries(parsed.publicationTimes ?? {}));
    } catch (error) {
      if (!isEnoent(error)) {
        throw error;
      }
      records = undefined;
    }

    if (records === undefined) {
      if (this.seedIfMissing && this.loadSeed) {
        const seed = await this.loadSeed();
        records = (seed[collection.id] ?? []).map(cloneRecord);
        justSeeded = true;
      } else {
        records = [];
      }
    }

    const liveRecords = records;
    if (collection.id === "articles" || collection.id === "redirect-rules") this.routeRecords.set(collection.id, liveRecords);
    const state = this.stateFor(collection, liveRecords, metadata);

    // Write the freshly seeded file to disk right away (not only on the next
    // mutation), so a read-only session against a brand new CMS_DATA_DIR
    // still leaves `<collectionId>.json` on disk for the next process to
    // load. Awaited (not fire-and-forget) so the write has actually landed
    // before this collection's first access resolves.
    if (justSeeded) {
      await this.queuePersist(collection.id, liveRecords, metadata);
    }

    return state;
  }

  private stateFor(collection: CmsCollection, records: CmsRecord[], metadata: CollectionMetadata): CollectionState {
    const persist = () => this.queuePersist(collection.id, records, metadata);
    const engine = new RecordCollectionEngine(collection, records, persist, id => this.routeRecords.get(id),
      metadata.history, metadata.publicationTimes);
    return { records, engine, metadata };
  }

  /** Chains a persist of `records` onto this collection's write queue and returns that queue's promise. */
  private queuePersist(collectionId: string, records: CmsRecord[], metadata: CollectionMetadata): Promise<void> {
    const previous = this.writeQueues.get(collectionId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => this.writeFile(collectionId, records, metadata));
    this.writeQueues.set(collectionId, next);
    return next;
  }

  private async writeFile(collectionId: string, records: CmsRecord[], { history, publicationTimes }: CollectionMetadata): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const filePath = this.filePathFor(collectionId);
    const tmpPath = `${filePath}.tmp`;
    const payload: StoredFile = {
      collectionId, records, history: history.size ? Object.fromEntries(history) : undefined,
      publicationTimes: publicationTimes.size ? Object.fromEntries(publicationTimes) : undefined
    };
    if (collectionId === "form-submissions") {
      try {
        await writeFile(tmpPath, JSON.stringify(payload), { flag: "wx", mode: 0o600, flush: true });
        await rename(tmpPath, filePath);
      } finally {
        await rm(tmpPath, { force: true });
      }
      return;
    }
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    await rename(tmpPath, filePath);
  }

  /** Runs a mutation against the collection's engine, then waits for the resulting file write to land (or settle) before resolving. */
  private async mutate<TResult>(collection: CmsCollection, run: (engine: RecordCollectionEngine) => TResult): Promise<TResult> {
    const state = await this.loadState(collection);
    if (collection.id === "articles" || collection.id === "redirect-rules") {
      const other = collection.id === "articles" ? "redirect-rules" : "articles";
      await this.loadState(collectionRegistry.find(({ id }) => id === other)!);
    }
    if (["form-submissions", "orders", "products", "discount-codes", "customers", ".simulated-checkouts"].includes(collection.id)) {
      // Retry checks and downloads must see only committed writes. Keep a
      // failed file write out of the in-memory state as well, so simulation
      // can roll back the other collections without a phantom receipt.
      const previous = this.writeQueues.get(collection.id) ?? Promise.resolve();
      const next = previous.then(async () => {
        const records = state.records.map((record) => ({ ...record }));
        const metadata = structuredClone(state.metadata);
        const engine = new RecordCollectionEngine(collection, records, undefined, undefined, metadata.history, metadata.publicationTimes);
        const result = run(engine);
        await this.writeFile(collection.id, records, metadata);
        Object.assign(state, this.stateFor(collection, records, metadata));
        return result;
      });
      this.writeQueues.set(collection.id, next.then(() => {}, () => {}));
      return next;
    }
    const result = run(state.engine);
    await (this.writeQueues.get(collection.id) ?? Promise.resolve());
    return result;
  }

  async listRecords(collection: CmsCollection, options: ListRecordsOptions): Promise<ListRecordsResult> {
    const { engine } = await this.loadState(collection);
    return engine.list(options);
  }

  async listLiveRecords(collection: CmsCollection, options: ListRecordsOptions): Promise<ListRecordsResult> {
    const { engine } = await this.loadState(collection);
    return engine.listLive(options);
  }

  async countRecords(collection: CmsCollection, filter?: { publishStatus?: PublishStatus; unread?: true }): Promise<number> {
    const { engine } = await this.loadState(collection);
    return engine.count(filter);
  }

  async getRecord(collection: CmsCollection, recordId: string): Promise<CmsRecord | null> {
    const { engine } = await this.loadState(collection);
    return engine.get(recordId);
  }

  async markSubmissionRead(collection: CmsCollection, recordId: string) {
    return this.mutate(collection, (engine) => engine.markSubmissionRead(recordId));
  }

  async getSubmissionBrief(collection: CmsCollection, recordId: string) {
    const { engine } = await this.loadState(collection);
    return engine.getSubmissionBrief(recordId);
  }

  async listVersions(collection: CmsCollection, recordId: string, query: VersionQuery) {
    const { engine } = await this.loadState(collection);
    return engine.listVersions(recordId, query);
  }

  async insertRecords(
    collection: CmsCollection,
    rows: NewRecordRow[]
  ): Promise<CmsRecord[]> {
    return this.mutate(collection, (engine) => engine.insert(rows));
  }

  async updateRecord(
    collection: CmsCollection,
    record: CmsRecord,
    expectedModifiedAt?: string,
    options?: UpdateRecordOptions
  ): Promise<CmsRecord | "conflict" | null> {
    return this.mutate(collection, (engine) => engine.update(record, expectedModifiedAt, options?.liveValuesPatch));
  }

  async deleteRecord(collection: CmsCollection, recordId: string, expectedModifiedAt?: string): Promise<boolean> {
    return this.mutate(collection, (engine) => engine.delete(recordId, expectedModifiedAt));
  }

  async publishSelected(collections: CmsCollection[], queues: PublicationQueues) {
    const states = await Promise.all(collections.map(collection => this.loadState(collection)));
    // A concurrent checkout swaps the product engine only after its file
    // commit. Wait for pending writes before validating the reviewed versions.
    const pending = collections.map(collection => this.writeQueues.get(collection.id));
    await Promise.all(pending);
    if (collections.some((collection, i) => this.writeQueues.get(collection.id) !== pending[i])) {
      throw new CmsError("conflict", "Selected content changed. Review the items again.");
    }
    const result = RecordCollectionEngine.publishSelected(states.map(({ engine }) => engine), queues);
    await Promise.all(collections.map(collection => this.writeQueues.get(collection.id)));
    return result;
  }

  async publishQueued(collection: CmsCollection): Promise<number> {
    return this.mutate(collection, (engine) => engine.publishQueued());
  }

  async setPublishStatus(collection: CmsCollection, recordIds: string[], status: PublishStatus): Promise<CmsRecord[]> {
    return this.mutate(collection, (engine) => engine.setPublishStatus(recordIds, status));
  }

  /** Beside the collection files; the leading dot keeps it clear of any collection id. */
  private get fileDeletionsPath(): string {
    return path.join(this.dir, ".file-deletions.json");
  }

  private fileDeletionsWrite: Promise<void> = Promise.resolve();

  private async readFileDeletions(): Promise<QueuedFileDeletion[]> {
    try {
      const parsed = JSON.parse(await readFile(this.fileDeletionsPath, "utf8")) as { deletions?: unknown };
      if (!Array.isArray(parsed.deletions)) return [];
      return parsed.deletions.filter((entry): entry is QueuedFileDeletion => {
        const candidate = entry as Partial<QueuedFileDeletion> | null;
        return typeof candidate?.url === "string" && typeof candidate.requestedAt === "string" && (candidate.publishedAt === undefined || typeof candidate.publishedAt === "string");
      });
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }
  }

  /** Read, change and write the queue file, one change at a time. */
  private changeFileDeletions(change: (entries: QueuedFileDeletion[]) => QueuedFileDeletion[]): Promise<void> {
    const next = this.fileDeletionsWrite.catch(() => {}).then(async () => {
      const entries = change(await this.readFileDeletions());
      await mkdir(this.dir, { recursive: true });
      const tmpPath = `${this.fileDeletionsPath}.tmp`;
      await writeFile(tmpPath, JSON.stringify({ deletions: entries }, null, 2), "utf8");
      await rename(tmpPath, this.fileDeletionsPath);
    });
    this.fileDeletionsWrite = next;
    return next;
  }

  queueFileDeletions(urls: string[], requestedAt: string): Promise<void> {
    return this.changeFileDeletions((entries) => {
      const queued = new Set(urls);
      return [...entries.filter(({ url }) => !queued.has(url)), ...[...queued].map((url) => ({ url, requestedAt }))];
    });
  }

  markFileDeletionsPublished(publishedAt: string): Promise<void> {
    return this.changeFileDeletions((entries) => markPublished(entries, publishedAt));
  }

  async listFileDeletions(query?: FileDeletionQuery): Promise<QueuedFileDeletion[]> {
    await this.fileDeletionsWrite.catch(() => {});
    return selectFileDeletions(await this.readFileDeletions(), query);
  }

  dropFileDeletions(dropped: QueuedFileDeletion[]): Promise<void> {
    const times = new Map(dropped.map(({ url, requestedAt }) => [url, requestedAt]));
    return this.changeFileDeletions((entries) => entries.filter(({ url, requestedAt }) => times.get(url) !== requestedAt));
  }
}

/** `CmsBlobStore` that writes uploads under `CMS_DATA_DIR/uploads/<bucket>/<path>`, served by `GET /api/uploads/[...path]`. */
const FILE_UPLOADS = "/api/uploads/";

export class FileBlobStore implements CmsBlobStore {
  readonly name = "file";
  private readonly dir: string;

  constructor(options?: { dir?: string }) {
    this.dir = options?.dir ?? resolveDataDir();
  }

  async upload(input: { bucket: string; path: string; contentType: string; data: Buffer }): Promise<{ path: string; url: string }> {
    void input.contentType;
    const uploadsRoot = path.resolve(this.dir, "uploads", input.bucket);
    const target = path.resolve(uploadsRoot, input.path);

    // Defense in depth: `input.path` is server-generated (service.ts composes
    // it from the collection table name + a timestamp + a sanitized file
    // name), but refuse to write outside the bucket directory regardless.
    if (target !== uploadsRoot && !target.startsWith(uploadsRoot + path.sep)) {
      throw new Error(`Refusing to write upload outside its bucket directory: ${input.path}`);
    }

    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, input.data);

    return { path: input.path, url: `${FILE_UPLOADS}${input.bucket}/${input.path}` };
  }

  locate(url: string): StoredBlob | null {
    if (!url.startsWith(FILE_UPLOADS)) return null;
    const [bucket, ...rest] = url.slice(FILE_UPLOADS.length).split("/");
    return cmsBuckets().has(bucket) && rest.length ? { bucket, path: rest.join("/") } : null;
  }

  private filePath(blob: StoredBlob): string {
    const uploadsRoot = path.resolve(this.dir, "uploads", blob.bucket);
    const target = path.resolve(uploadsRoot, blob.path);
    // Never reach outside the bucket directory, whatever the URL said.
    if (!target.startsWith(uploadsRoot + path.sep)) {
      throw new Error(`Refusing to delete outside its bucket directory: ${blob.path}`);
    }
    return target;
  }

  async delete(blob: StoredBlob): Promise<void> {
    await rm(this.filePath(blob), { force: true });
  }

  async exists(blob: StoredBlob): Promise<boolean> {
    try {
      return (await stat(this.filePath(blob))).isFile();
    } catch (error) {
      if (isEnoent(error)) return false;
      throw error;
    }
  }
}
