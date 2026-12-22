import { approvedImage, imageAliases, queueImage } from "./image-replacements.js";
import { isDeepStrictEqual } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { CmsError, type CmsCollection, type CmsRecord, type ListRecordsOptions, type PublishStatus } from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { requestScope, type Scope } from "../workspaces.js";
import { RecordCollectionEngine, type StoredRecord } from "./collection-engine.js";
import { siteCollectionRegistry } from "./site-registry.js";
import {
  markPublished, selectFileDeletions, type CmsDataStore, type FileDeletionQuery, type NewRecordRow,
  type PublicationQueues, type QueuedFileDeletion, type UpdateRecordOptions
} from "./store.js";

type Snapshot = {
  generation: number;
  revision: string;
  records: Record<string, StoredRecord[]>;
  deletions: QueuedFileDeletion[];
};

function conflict(): never {
  throw new CmsError("conflict", "The website changed during this operation. Refresh and try again.");
}

function unavailable(): never {
  throw new CmsError("unavailable", "The shared website database is unavailable.");
}

// Never accept actor, site or workspace from a mutation body. Only
// requireAgencySiteAuth can attach a verified editor to this request.
async function rpc<T>(operation: string, input: object = {}): Promise<T> {
  const { workspace, site, editor } = requestScope();
  const url = process.env.AGENCY_SUPABASE_URL;
  const key = process.env.AGENCY_SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) unavailable();
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const procedure = operation === "history" ? "source_history" :
    operation === "stage" || operation === "read_staging" ? "source_staging" : "source_cms";
  const { data, error } = await db.rpc(procedure, {
    ws: workspace.key, website: site.slug, actor_id: editor?.id ?? null,
    session_nonce: editor?.sessionVersion ?? null, operation,
    input: { ...input, collections: site.collections ?? [] }
  }).abortSignal(AbortSignal.timeout(8000));
  if (error?.code === "PT404") throw new ApiError(404, "not_found", "Site or version unavailable.");
  if (error?.code === "PT409") conflict();
  if (error?.code === "PT403") throw new ApiError(403, "forbidden", "Site access was revoked.");
  if (error?.code === "PT413") throw new ApiError(413, "site_full", "The shared site reached its content limit.");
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

  async images(reviewed?: ReadonlySet<string>) {
    const snapshot = await this.read();
    return { revision: snapshot.revision, files: imageAliases(snapshot.records["media-library"] ?? [], reviewed) };
  }

  async stage(snapshot: { revision: string }) {
    const { generation } = await this.read();
    const saved = await rpc<string>("stage", { generation, snapshot });
    if (saved !== snapshot.revision) conflict();
  }

  async staging<T>() {
    return (await rpc<{ snapshot: T | null }>("read_staging")).snapshot;
  }

  private engine(state: Snapshot, collection: CmsCollection) {
    return new RecordCollectionEngine(collection, state.records[collection.id] ??= [], undefined, id => state.records[id]);
  }

  private mutate<T>(change: (state: Snapshot) => T, publish = false) {
    const run = this.pending.then(async () => {
      if (!this.actor) throw new ApiError(403, "forbidden", "Sign in to edit this website.");
      const before = await this.read();
      const after = structuredClone(before);
      const result = change(after);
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
      if (remove.length || put.length || !isDeepStrictEqual(before.deletions, after.deletions) || publish) {
        const saved = await rpc<Pick<Snapshot, "generation" | "revision">>("commit", {
          generation: before.generation, put, remove, deletions: after.deletions, publish
        });
        if (saved.generation !== before.generation + 1 || !saved.revision) unavailable();
        this.snapshot = Promise.resolve({ ...after, generation: saved.generation, revision: saved.revision });
        return { result, revision: saved.revision };
      }
      return { result, revision: before.revision };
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
  async getSubmissionBrief(c: CmsCollection, id: string) {
    return this.engine(await this.read(), c).getSubmissionBrief(id);
  }
  markSubmissionRead(c: CmsCollection, id: string) {
    return this.edit(c, engine => engine.markSubmissionRead(id));
  }
  insertRecords(c: CmsCollection, rows: NewRecordRow[]) {
    return this.edit(c, engine => engine.insert(rows));
  }
  updateRecord(c: CmsCollection, record: CmsRecord, expected?: string, options?: UpdateRecordOptions) {
    if (c.id !== "media-library") return this.edit(c, engine => engine.update(record, expected, options?.liveValuesPatch));
    return this.mutate(state => {
      const engine = this.engine(state, c);
      const previous = engine.get(record.id);
      const saved = engine.update(record, expected);
      if (!previous || !saved || saved === "conflict") return saved;
      const row = state.records[c.id].find(item => item.id === record.id)!;
      queueImage(previous, row);
      return engine.get(row.id);
    }).then(({ result }) => result);
  }
  deleteRecord(c: CmsCollection, id: string) {
    return this.edit(c, engine => engine.delete(id));
  }
  setPublishStatus(c: CmsCollection, ids: string[], status: PublishStatus) {
    return this.edit(c, engine => engine.setPublishStatus(ids, status));
  }
  async publishQueued(): Promise<number> {
    throw new CmsError("validation", "Review the queue before publishing.");
  }
  async publishReviewed(queues: PublicationQueues) {
    const registry = siteCollectionRegistry();
    const { result, revision } = await this.mutate(state => {
      let published = 0;
      for (const [table, expected] of Object.entries(queues)) {
        const c = registry.find(item => item.tableName === table);
        if (!c) conflict();
        const engine = this.engine(state, c);
        const actual = engine.list({ publishStatus: "queued_to_publish" }).records;
        const reviewed = new Map(expected.map(row => [row.id, row.modifiedAt]));
        if (actual.length !== expected.length || actual.some(row => reviewed.get(row.id) !== row.modifiedAt)) conflict();
        published += engine.publishQueued();
        if (c.id === "media-library" && actual.length) {
          const ids = new Set(actual.map(row => row.id));
          for (const row of state.records[c.id]) {
            if (ids.has(row.id)) row.liveValues = approvedImage(row.values);
          }
        }
      }
      return published;
    }, true);
    return { published: result, revision };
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
