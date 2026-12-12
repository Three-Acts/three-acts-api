import type { AssetUploadResult, CmsRecord, CmsRecordValue, ListRecordsOptions, PublishStatus, SiteDomainAction, SitePersonAction, SitePersonImport } from "./types.js";

/**
 * Wire contract for the CMS REST bridge (`/api/cms/*`), consumed by
 * the CMS `RestCmsBackend`. Every response uses the API envelope
 * `{ ok: true, data } | { ok: false, error: { code: CmsErrorCode, message } }`.
 *
 *   GET    /api/cms/collections                                   -> CmsCollectionSummary[]
 *   GET    /api/cms/collections/:collectionId/records?search&sortKey&sortDirection&limit&offset -> ListRecordsResult
 *   POST   /api/cms/collections/:collectionId/records             body CreateRecordBody   -> CmsRecord
 *   GET    /api/cms/collections/:collectionId/records/:recordId   -> CmsRecord
 *   POST   /api/cms/collections/form-submissions/records/:recordId  body { action: "mark-read" } -> CmsRecord
 *   PUT    /api/cms/collections/:collectionId/records/:recordId   body SaveRecordBody     -> CmsRecord (409 on conflict)
 *   DELETE /api/cms/collections/:collectionId/records/:recordId   -> { deleted: true }
 *   POST   /api/cms/collections/:collectionId/import              body ImportRecordsBody  -> CmsRecord[]
 *          (with `match`: updates the records each row matches     -> ImportUpdateResult)
 *   POST   /api/cms/collections/:collectionId/assets/:fieldKey    body UploadAssetBody    -> AssetUploadResult
 *   POST   /api/cms/collections/:collectionId/assets/:fieldKey    body PrepareAssetUploadBody -> PreparedAssetUpload
 *   POST   /api/cms/collections/:collectionId/status              body SetPublishStatusBody -> CmsRecord[]
 *   POST   /api/cms/publish                                       body PublishBody        -> { published: number }
 *   GET    /api/cms/people                                        -> SitePerson[]
 *   GET    /api/cms/people/:personId                              -> SitePerson
 *   DELETE /api/cms/people/:personId                              -> { deleted: true }
 *   POST   /api/cms/people/import                                 body ImportPeopleBody   -> ImportPeopleResult
 *   POST   /api/cms/people/invite                                 body InvitePeopleBody   -> InvitePeopleResult
 *   POST   /api/cms/people/data-review                            body CustomerReviewQuery -> CustomerDataReview
 *   POST   /api/cms/people/:personId/(disable|enable|password-reset|invite) -> SitePersonActionResult
 *   GET    /api/cms/publishing                                    -> SitePublishing
 *   POST   /api/cms/publishing/domains                            body AddDomainBody      -> SitePublishing
 *   POST   /api/cms/publishing/domains/:name/(primary|verify)     -> SitePublishing
 *   DELETE /api/cms/publishing/domains/:name                      -> SitePublishing
 *   POST   /api/cms/publishing/domains/:name/reconcile            -> SitePublishing
 *   GET    /api/deploy?target&revision                             -> { triggeredAt, revision? }
 *   POST   /api/deploy                                            -> SiteDeployTrigger
 *   GET    /api/deploy-status?id|after&since                      -> SiteDeployStatus
 *
 * All routes require the same bearer auth as /api/deploy.
 * PUT/DELETE record and POST status accept ?journalDelivery=1 for a JournalWriteResult<T>.
 * Only a committed write with an unconfirmed reader rebuild has the extended shape.
 */
export const cmsApiPaths = {
  collections: () => "/cms/collections" as const,
  records: (collectionId: string) => `/cms/collections/${encodeURIComponent(collectionId)}/records` as const,
  record: (collectionId: string, recordId: string) =>
    `/cms/collections/${encodeURIComponent(collectionId)}/records/${encodeURIComponent(recordId)}` as const,
  import: (collectionId: string) => `/cms/collections/${encodeURIComponent(collectionId)}/import` as const,
  asset: (collectionId: string, fieldKey: string) =>
    `/cms/collections/${encodeURIComponent(collectionId)}/assets/${encodeURIComponent(fieldKey)}` as const,
  status: (collectionId: string) => `/cms/collections/${encodeURIComponent(collectionId)}/status` as const,
  publish: () => "/cms/publish" as const,
  localRelease: () => "/cms/local-release" as const,
  people: () => "/cms/people" as const,
  person: (personId: string) => `/cms/people/${encodeURIComponent(personId)}` as const,
  personAction: (personId: string, action: SitePersonAction) => `/cms/people/${encodeURIComponent(personId)}/${action}` as const,
  importPeople: () => "/cms/people/import" as const,
  invitePeople: () => "/cms/people/invite" as const,
  reviewCustomerData: () => "/cms/people/data-review" as const,
  publishing: () => "/cms/publishing" as const,
  domains: () => "/cms/publishing/domains" as const,
  domain: (name: string) => `/cms/publishing/domains/${encodeURIComponent(name)}` as const,
  domainAction: (name: string, action: SiteDomainAction) => `/cms/publishing/domains/${encodeURIComponent(name)}/${action}` as const,
  deploy: () => "/deploy" as const,
  deployStatus: () => "/deploy-status" as const
};

export const SITE_DOMAIN_ACTIONS: readonly SiteDomainAction[] = ["primary", "verify"];
export type AddDomainBody = { name: string };

export const SITE_PERSON_ACTIONS: readonly SitePersonAction[] = ["disable", "enable", "password-reset", "invite"];

export type CreateRecordBody = { values?: Partial<Record<string, CmsRecordValue>> };
export type SaveRecordBody = { record: CmsRecord; expectedModifiedAt?: string };
/**
 * `onExisting: "skip"` leaves out rows whose unique values (a redirect's
 * source path, a slug) already belong to a record, instead of refusing the
 * import. `match` turns the import into an update: each row updates the record
 * whose `match` field has the same value, and rows that match none are skipped.
 * `downloadImages` stores linked images in Assets (see ImportRecordsOptions).
 */
export type ImportRecordsBody = import("./types.js").ImportRecordsOptions & { rows: Array<Record<string, CmsRecordValue>>; match?: string };
export type ImportPeopleBody = { people: SitePersonImport[] };
export type InvitePeopleBody = { ids: string[] };
export type PublishBody = { target?: import("./types.js").PublishTarget; collectionId?: string; reviewed?: import("./types.js").ReviewedRecord[] };
export type SetPublishStatusBody = { recordIds: string[]; publishStatus: Exclude<PublishStatus, "published"> };
type AssetUploadMetadata = { fileName: string; contentType: string; size: number };
export type UploadAssetBody = AssetUploadMetadata & { data: string };
export type PrepareAssetUploadBody = AssetUploadMetadata & { mode: "prepare" };
export type PreparedAssetUpload =
  | { mode: "bridge" }
  | { mode: "direct"; uploadUrl: string; headers: Record<string, string>; asset: AssetUploadResult };

export const MAX_ASSET_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_DIRECT_ASSET_UPLOAD_BYTES = 100 * 1024 * 1024;

export function listRecordsQuery(options?: ListRecordsOptions): string {
  const params = new URLSearchParams();
  if (options?.pageRoutes) params.set("pageRoutes", "1");
  if (options?.purpose) params.set("purpose", options.purpose);
  if (options?.search) params.set("search", options.search);
  if (options?.publishStatus) params.set("publishStatus", options.publishStatus);
  if (options?.articlePage) params.set("articlePage", "1");
  if (options?.sort) {
    params.set("sortKey", options.sort.key);
    params.set("sortDirection", options.sort.direction);
  }
  if (options?.limit !== undefined) params.set("limit", String(options.limit));
  if (options?.offset !== undefined) params.set("offset", String(options.offset));
  const query = params.toString();
  return query ? `?${query}` : "";
}

/**
 * Public, unauthenticated read contract for published content, consumed by
 * the standalone website build. Only collections with a publish
 * workflow are served, and only their `published` records.
 *
 *   GET /api/content/collections/:collectionId/records?sortKey&sortDirection&limit&offset -> ListRecordsResult
 */
export { contentApiPaths } from "../../contracts/cms/index.js";
