import { CmsError, type CmsCollection, type CmsRecord, type ListRecordsOptions, type PublishStatus } from "../../domains/cms-schema/index.js";
import { sharedSubmissions } from "../forms/shared-submissions.js";
import type { sharedStore } from "./shared-store.js";
import { shopError } from "../shop/shared-shop.js";
import { isShopCollection } from "./site-registry.js";
import { SupabaseDataStore } from "./supabase-store.js";
import { currentSite } from "../workspaces.js";
import type { CmsDataStore, FileDeletionQuery, NewRecordRow, PublicationQueues, QueuedFileDeletion, UpdateRecordOptions } from "./store.js";
import type { VersionQuery } from "./versions.js";

type ContentStore = ReturnType<typeof sharedStore>;

const isSubmissions = (collection: CmsCollection) => collection.id === "form-submissions";

function readonly(): never {
  throw new CmsError("readonly", "Submissions are created by the website and can't be edited or published.");
}

/** The same code as a dedicated site. Its client only reaches the current website's own shop, and it throws without one. */
const shopRecords = new SupabaseDataStore();

async function inShop<T>(work: (store: SupabaseDataStore) => Promise<T>): Promise<T> {
  try {
    return await work(shopRecords);
  } catch (error) {
    throw shopError(error);
  }
}

/**
 * A shared website's whole store. Submissions live in their own table,
 * products, orders and customers in the website's own shop, and everything
 * else in the content snapshot. No submission or order ever reaches that
 * snapshot, so receiving one cannot affect editing or publishing.
 */
class SharedSiteStore implements CmsDataStore {
  readonly name = "shared";
  constructor(private readonly content: ContentStore) {}

  async listRecords(c: CmsCollection, options: ListRecordsOptions) {
    if (isShopCollection(c)) return inShop(store => store.listRecords(c, options));
    return isSubmissions(c) ? sharedSubmissions.list(c, options) : this.content.listRecords(c, options);
  }
  async listLiveRecords(c: CmsCollection, options: ListRecordsOptions) {
    if (isShopCollection(c)) return inShop(store => store.listLiveRecords(c, options));
    return isSubmissions(c) ? { records: [], total: 0 } : this.content.listLiveRecords(c, options);
  }
  async countRecords(c: CmsCollection, filter?: { publishStatus?: PublishStatus; unread?: true }) {
    // A site that never had a shop has no orders or customers. Every other shop operation refuses.
    if (isShopCollection(c)) return currentSite()?.shop ? inShop(store => store.countRecords(c, filter)) : 0;
    return isSubmissions(c) ? sharedSubmissions.count(filter) : this.content.countRecords(c, filter);
  }
  async getRecord(c: CmsCollection, id: string) {
    if (isShopCollection(c)) return inShop(store => store.getRecord(c, id));
    return isSubmissions(c) ? sharedSubmissions.get(id) : this.content.getRecord(c, id);
  }
  async recordsByIds(c: CmsCollection, ids: string[]) {
    if (isShopCollection(c)) return inShop(store => store.recordsByIds(c, ids));
    if (isSubmissions(c)) return sharedSubmissions.byIds(ids);
    const records = await Promise.all(ids.map(id => this.content.getRecord(c, id)));
    return records.filter(record => record !== null);
  }
  async getSubmissionBrief(c: CmsCollection, id: string) {
    return isSubmissions(c) ? sharedSubmissions.brief(id) : null;
  }
  async markSubmissionRead(c: CmsCollection, id: string) {
    return isSubmissions(c) ? sharedSubmissions.markRead(id) : null;
  }
  async listVersions(c: CmsCollection, id: string, query: VersionQuery) {
    if (isShopCollection(c)) return inShop(store => store.listVersions(c, id, query));
    if (isSubmissions(c)) throw new CmsError("not_found", "Version history is unavailable for this collection.");
    return this.content.listVersions(c, id, query);
  }
  async insertRecords(c: CmsCollection, rows: NewRecordRow[]) {
    if (isShopCollection(c)) return inShop(store => store.insertRecords(c, rows));
    return isSubmissions(c) ? sharedSubmissions.insert(rows) : this.content.insertRecords(c, rows);
  }
  async updateRecord(c: CmsCollection, record: CmsRecord, expected?: string, options?: UpdateRecordOptions) {
    if (isShopCollection(c)) return inShop(store => store.updateRecord(c, record, expected, options));
    return isSubmissions(c) ? readonly() : this.content.updateRecord(c, record, expected, options);
  }
  async deleteRecord(c: CmsCollection, id: string, expected?: string) {
    if (isShopCollection(c)) return inShop(store => store.deleteRecord(c, id, expected));
    return isSubmissions(c) ? sharedSubmissions.delete(id, expected) : this.content.deleteRecord(c, id, expected);
  }
  async setPublishStatus(c: CmsCollection, ids: string[], status: PublishStatus) {
    if (isShopCollection(c)) return inShop(store => store.setPublishStatus(c, ids, status));
    return isSubmissions(c) ? readonly() : this.content.setPublishStatus(c, ids, status);
  }
  async listShopperOrders(c: CmsCollection, customerId: string | undefined, legacyEmail?: string, number?: string) {
    return inShop(store => store.listShopperOrders(c, customerId, legacyEmail, number));
  }
  publishQueued() { return this.content.publishQueued(); }
  publishReviewed(queues: PublicationQueues, revision?: string) { return this.content.publishReviewed(queues, revision); }
  publishSelected(collections: CmsCollection[], queues: PublicationQueues, revision?: string) {
    return this.content.publishSelected(collections, queues, revision);
  }
  queueFileDeletions(urls: string[], at: string) { return this.content.queueFileDeletions(urls, at); }
  markFileDeletionsPublished(at: string) { return this.content.markFileDeletionsPublished(at); }
  listFileDeletions(query?: FileDeletionQuery) { return this.content.listFileDeletions(query); }
  dropFileDeletions(entries: QueuedFileDeletion[]) { return this.content.dropFileDeletions(entries); }
}

const stores = new WeakMap<ContentStore, SharedSiteStore>();

/** One instance per content store: reference checks lock on the store's identity. */
export function sharedSiteStore(content: ContentStore): CmsDataStore {
  let store = stores.get(content);
  if (!store) stores.set(content, store = new SharedSiteStore(content));
  return store;
}
