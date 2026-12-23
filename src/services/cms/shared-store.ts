import { approvedFile, fileAliases, queueReplacement } from "./media-replacements.js";
import { isDeepStrictEqual } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { CmsError, columnForField, hasPublishWorkflow, type CmsCollection, type CmsRecord, type ListRecordsOptions, type PublishStatus } from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { requestScope, type Scope } from "../workspaces.js";
import { RecordCollectionEngine, type StoredRecord } from "./collection-engine.js";
import { isShopCollection, siteCollectionRegistry } from "./site-registry.js";
import { shopError } from "../shop/shared-shop.js";
import type { RecordVersion, VersionQuery } from "./versions.js";
import {
  markPublished, selectFileDeletions, type CmsDataStore, type FileDeletionQuery, type NewRecordRow,
  type PublicationQueues, type QueuedFileDeletion, type UpdateRecordOptions
} from "./store.js";

export type SharedRecord = StoredRecord & { editHistory?: RecordVersion[] };

/** What publishing or staging also changes in the site's shop, in the same database transaction. */
type ShopRelease = { queues: PublicationQueues; liveRevision: string; selected: boolean; columns?: Record<string, Record<string, string>> };

/** `latest` is the newest version that went live. Staging versions don't count. */
export type PublishedVersion = {
  publishedAt: string;
  collections: unknown[];
  records: { collection: string; id: string; values: CmsRecord["values"] }[];
  latest: string | null;
};

/** What a commit publishes. `event` is what the version is called, when no person simply published it. */
type Release = { shop?: ShopRelease; event?: "automatic" | "restored"; restoredFrom?: string };

type Snapshot = {
  generation: number;
  revision: string;
  records: Record<string, SharedRecord[]>;
  deletions: QueuedFileDeletion[];
};

// Keep up to 20 changes per record and 2 MiB across this site. Leave room
// for the current records and deletion queue under source_cms's 8 MiB cap.
// PostgreSQL measures payload::text with spaces between properties. Include
// whitespace in the estimate. Its transactional size check is final.
function trimEditHistory(state: Snapshot) {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value, null, 1));
  let available = 8 * 1024 * 1024 - bytes(state.deletions);
  const changes: { record: SharedRecord; version: RecordVersion }[] = [];
  for (const rows of Object.values(state.records)) {
    for (const record of rows) {
      const { editHistory, ...content } = record;
      available -= bytes(content);
      if (editHistory) {
        for (const version of editHistory.slice(0, 20)) changes.push({ record, version });
        delete record.editHistory;
      }
    }
  }
  available = Math.min(available, 2 * 1024 * 1024);
  changes.sort((a, b) => b.version.createdAt.localeCompare(a.version.createdAt));
  for (const { record, version } of changes) {
    const size = bytes(version) + 64;
    if (size > available) continue;
    available -= size;
    (record.editHistory ??= []).push(version);
  }
}

function conflict(): never {
  throw new CmsError("conflict", "The website changed during this operation. Refresh and try again.");
}

function unavailable(): never {
  throw new CmsError("unavailable", "The shared website database is unavailable.");
}

/** Separates the shop's tables from the content. A site without a shop has no release, and publishes as it always has. */
function shopRelease(queues: PublicationQueues, liveRevision: string | undefined, selected: boolean): { content: PublicationQueues; shop?: ShopRelease } {
  if (!requestScope().site.shop) return { content: queues };
  if (!liveRevision) throw new CmsError("unavailable", "Cannot verify the site's current publication.");
  const collections = new Map(siteCollectionRegistry().filter(isShopCollection).map((collection) => [collection.tableName, collection]));
  const inShop = Object.entries(queues).filter(([table, rows]) => collections.has(table) && (!selected || rows.length));
  return {
    content: Object.fromEntries(Object.entries(queues).filter(([table]) => !collections.has(table))),
    shop: {
      queues: Object.fromEntries(inShop), liveRevision, selected,
      // The database reads the values itself. Only the trusted field names are sent.
      columns: Object.fromEntries(inShop.map(([table]) => {
        const collection = collections.get(table)!;
        return [table, Object.fromEntries(collection.fields.map((field) => [field.key, columnForField(collection, field)]))];
      }))
    }
  };
}

const queueSize = (queues: PublicationQueues) => Object.values(queues).reduce((total, rows) => total + rows.length, 0);

// Never accept actor, site or workspace from a mutation body. Only
// requireAgencySiteAuth can attach a verified editor to this request.
async function rpc<T>(operation: string, input: object = {}, shop?: ShopRelease): Promise<T> {
  const { workspace, site, editor } = requestScope();
  const url = process.env.AGENCY_SUPABASE_URL;
  const key = process.env.AGENCY_SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) unavailable();
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const procedure = shop ? "source_shop_publish" : operation === "history" ? "source_history" :
    operation === "stage" || operation === "read_staging" ? "source_staging" : "source_cms";
  const { data, error } = await db.rpc(procedure, {
    ws: workspace.key, website: site.slug, actor_id: editor?.id ?? null,
    session_nonce: editor?.sessionVersion ?? null, operation: shop && operation === "commit" ? "publish" : operation,
    input: { ...input, ...shop, collections: site.collections ?? [] }
  }).abortSignal(AbortSignal.timeout(8000));
  if (error?.code === "PT404") throw new ApiError(404, "not_found", "Site or version unavailable.");
  if (error?.code === "PT409") conflict();
  if (error?.code === "PT403") throw new ApiError(403, "forbidden", "Site access was revoked.");
  if (error?.code === "PT413") throw new ApiError(413, "site_full", "The shared site reached its content limit.");
  if (shop && error) throw shopError(error) === error ? new CmsError("unavailable", "Could not confirm publication. Refresh the queue and check the site database.") : shopError(error);
  if (error || data == null) unavailable();
  return data;
}

export function sharedHistory(input: { revision?: string; collectionId?: string; recordId?: string; limit: number; offset: number }) {
  return rpc<{ versions?: unknown[]; collections?: unknown[]; records?: { collection: string; id: string; values: CmsRecord["values"] }[] }>("history", input);
}

export async function sharedRevision() {
  const revision = await rpc<string>("revision");
  if (typeof revision !== "string" || !revision) unavailable();
  return revision;
}

// One coherent, bounded snapshot per request, including validation reads across
// collections. Only changed rows cross the wire on commit. A concurrent edit to
// any collection invalidates the snapshot, including its reference checks.
class SharedStore implements CmsDataStore {
  readonly name = "shared";
  private snapshot?: Promise<Snapshot>;
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly scope: Scope, private readonly actor: string | undefined) {}

  private read() {
    if (this.scope !== requestScope() || this.actor !== this.scope.editor?.id) unavailable();
    return this.snapshot ??= rpc<Snapshot>("read");
  }

  async replacements(reviewed?: ReadonlySet<string>) {
    const snapshot = await this.read();
    return { revision: snapshot.revision, files: fileAliases(snapshot.records["media-library"] ?? [], reviewed) };
  }

  async stage(snapshot: { revision: string }, queues: PublicationQueues, liveRevision: string, selected: boolean) {
    const { generation } = await this.read();
    const saved = await rpc<string>("stage", { generation, snapshot }, shopRelease(queues, liveRevision, selected).shop);
    if (saved !== snapshot.revision) conflict();
  }

  async staging<T>() {
    return (await rpc<{ snapshot: T | null }>("read_staging")).snapshot;
  }

  private engine(state: Snapshot, collection: CmsCollection, history?: Map<string, RecordVersion[]>) {
    return new RecordCollectionEngine(collection, state.records[collection.id] ??= [], undefined, id => state.records[id], history);
  }

  private mutate<T>(change: (state: Snapshot) => T, release?: Release) {
    const run = this.pending.then(async () => {
      if (!this.actor) throw new ApiError(403, "forbidden", "Sign in to edit this website.");
      const before = await this.read();
      const after = structuredClone(before);
      const result = change(after);
      trimEditHistory(after);
      const remove: { collection: string; id: string }[] = [];
      const put: { collection: string; record: StoredRecord }[] = [];
      for (const [collection, rows] of Object.entries(after.records)) {
        const old = new Map((before.records[collection] ?? []).map(row => [row.id, row]));
        if (new Set(rows.map(row => row.id)).size !== rows.length) conflict();
        for (const record of rows) {
          if (!isDeepStrictEqual(old.get(record.id), record)) put.push({ collection, record });
          old.delete(record.id);
        }
        for (const id of old.keys()) remove.push({ collection, id });
      }
      if (remove.length || put.length || !isDeepStrictEqual(before.deletions, after.deletions) || release) {
        const { shop, event, restoredFrom } = release ?? {};
        const saved = await rpc<Pick<Snapshot, "generation" | "revision"> & { published?: number; publishedAt?: string }>("commit", {
          generation: before.generation, put, remove, deletions: after.deletions, publish: Boolean(release), event, restoredFrom
        }, shop);
        if (saved.generation !== before.generation + 1 || !saved.revision) unavailable();
        this.snapshot = Promise.resolve({ ...after, generation: saved.generation, revision: saved.revision });
        return { result, revision: saved.revision, publishedAt: saved.publishedAt, shopItems: saved.published ?? 0 };
      }
      return { result, revision: before.revision, shopItems: 0 };
    });
    this.pending = run.then(() => undefined, () => undefined);
    return run;
  }

  private async edit<T>(collection: CmsCollection, change: (engine: RecordCollectionEngine) => T) {
    return (await this.mutate((state) => change(this.engine(state, collection)))).result;
  }

  async listRecords(c: CmsCollection, options: ListRecordsOptions) {
    return this.engine(await this.read(), c).list(options);
  }
  async listLiveRecords(c: CmsCollection, options: ListRecordsOptions) {
    return this.engine(await this.read(), c).listLive(options);
  }
  async countRecords(c: CmsCollection, filter?: { publishStatus?: PublishStatus; unread?: true }) {
    return this.engine(await this.read(), c).count(filter);
  }
  async getRecord(c: CmsCollection, id: string) {
    return this.engine(await this.read(), c).get(id);
  }
  async listVersions(c: CmsCollection, id: string, query: VersionQuery) {
    if (!this.actor) throw new ApiError(403, "forbidden", "Sign in to review changes.");
    if (!hasPublishWorkflow(c)) throw new CmsError("not_found", "Version history is unavailable for this collection.");
    const state = await this.read();
    const versions = state.records[c.id]?.find(row => row.id === id)?.editHistory ?? [];
    return this.engine(state, c, new Map([[id, versions]])).listVersions(id, query);
  }
  async getSubmissionBrief(c: CmsCollection, id: string) {
    return this.engine(await this.read(), c).getSubmissionBrief(id);
  }
  markSubmissionRead(c: CmsCollection, id: string) {
    return this.edit(c, engine => engine.markSubmissionRead(id));
  }
  insertRecords(c: CmsCollection, rows: NewRecordRow[]) {
    // A row that starts live changes what the website serves, so it needs its own revision and checkpoint.
    // Only a new website's first settings do. Nobody chose to publish them.
    const live = hasPublishWorkflow(c) && rows.some(row => row.publishStatus === "published");
    return this.mutate(state => this.engine(state, c).insert(rows), live ? { event: "automatic" } : undefined).then(({ result }) => result);
  }
  updateRecord(c: CmsCollection, record: CmsRecord, expected?: string, options?: UpdateRecordOptions) {
    return this.mutate(state => {
      const previous = state.records[c.id]?.find(row => row.id === record.id);
      const history = new Map([[record.id, previous?.editHistory ?? []]]);
      const engine = this.engine(state, c, history);
      const saved = engine.update(record, expected, options?.liveValuesPatch);
      if (!previous || !saved || saved === "conflict") return saved;
      const row = state.records[c.id].find(item => item.id === record.id)!;
      // Public redirect reads return the entire rule. Keep history only on
      // editorial rows, whose public and checkpoint projections use liveValues.
      if (hasPublishWorkflow(c)) row.editHistory = history.get(record.id);
      if (c.id === "media-library") queueReplacement(previous, row);
      return engine.get(row.id);
    }).then(({ result }) => result);
  }
  deleteRecord(c: CmsCollection, id: string, expectedModifiedAt?: string) {
    return this.edit(c, engine => engine.delete(id, expectedModifiedAt));
  }
  setPublishStatus(c: CmsCollection, ids: string[], status: PublishStatus) {
    return this.edit(c, engine => engine.setPublishStatus(ids, status));
  }
  async publishQueued(): Promise<number> {
    throw new CmsError("validation", "Review the queue before publishing.");
  }
  publishReviewed(queues: PublicationQueues, liveRevision?: string) {
    return this.publish(queues, liveRevision, false);
  }
  publishSelected(_collections: CmsCollection[], queues: PublicationQueues, liveRevision?: string) {
    return this.publish(queues, liveRevision, true);
  }
  private async publish(queues: PublicationQueues, liveRevision: string | undefined, selected: boolean) {
    const registry = siteCollectionRegistry();
    const { content, shop } = shopRelease(queues, liveRevision, selected);
    const expectedShopItems = shop ? queueSize(shop.queues) : 0;
    const { result, revision, shopItems } = await this.mutate(state => {
      if (liveRevision !== undefined && state.revision !== liveRevision) conflict();
      let media: Set<string> | undefined;
      const engines = Object.entries(content).map(([table, expected]) => {
        const c = registry.find(item => item.tableName === table);
        if (!c || (!hasPublishWorkflow(c) && c.id !== "media-library")) conflict();
        const engine = this.engine(state, c);
        if (!selected) {
          const actual = new Set(state.records[c.id].filter(row => row.publishStatus === "queued_to_publish").map(row => row.id));
          if (actual.size !== expected.length || expected.some(({ id }) => !actual.has(id))) conflict();
        }
        if (c.id === "media-library" && expected.length) media = new Set(expected.map(row => row.id));
        return engine;
      });
      const { published } = RecordCollectionEngine.publishSelected(engines, content);
      if (selected && !published && !expectedShopItems) conflict();
      if (media) {
        for (const row of state.records["media-library"]) {
          if (media.has(row.id)) row.liveValues = approvedFile(row.values);
        }
      }
      return published;
    }, { shop });
    if (shopItems !== expectedShopItems) throw new CmsError("unavailable", "Could not confirm publication. Refresh the queue and check the site database.");
    return { published: result + shopItems, revision };
  }
  /**
   * One whole version, with the content it would replace. That content is read
   * first, so nothing can change unnoticed between this and `restoreVersion`.
   */
  async readVersion(revision: string) {
    const { records: current } = await this.read();
    const version = await rpc<PublishedVersion>("history", { revision, whole: true });
    // Without schema/shared/008_dashboard.sql this is only part of the version.
    if (version.latest === undefined) unavailable();
    return { ...version, current };
  }
  /** Publishes the changed content as a new version. Products stay as they are. */
  async restoreVersion<T>(revision: string, change: (records: Snapshot["records"]) => T) {
    const { shop } = shopRelease({}, (await this.read()).revision, true);
    const saved = await this.mutate(state => change(state.records), { shop, event: "restored", restoredFrom: revision });
    if (!saved.publishedAt) unavailable();
    return { result: saved.result, revision: saved.revision, publishedAt: saved.publishedAt };
  }
  async queueFileDeletions(urls: string[], requestedAt: string) {
    await this.mutate(state => {
      const unique = new Set(urls);
      state.deletions = [...state.deletions.filter(item => !unique.has(item.url)), ...Array.from(unique, url => ({ url, requestedAt }))];
    });
  }
  async markFileDeletionsPublished(at: string) {
    await this.mutate(state => { state.deletions = markPublished(state.deletions, at); });
  }
  async listFileDeletions(query?: FileDeletionQuery) {
    return selectFileDeletions((await this.read()).deletions, query);
  }
  async dropFileDeletions(entries: QueuedFileDeletion[]) {
    await this.mutate(state => {
      const times = new Map(entries.map(entry => [entry.url, entry.requestedAt]));
      state.deletions = state.deletions.filter(entry => times.get(entry.url) !== entry.requestedAt);
    });
  }
}

const stores = new WeakMap<Scope, { actor?: string; store: SharedStore }>();

export function sharedStore() {
  const scope = requestScope();
  const actor = scope.editor?.id;
  const cached = stores.get(scope);
  if (cached && cached.actor === actor) return cached.store;
  const store = new SharedStore(scope, actor);
  stores.set(scope, { actor, store });
  return store;
}
