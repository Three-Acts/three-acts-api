import { assetFileUrls, trackAssetReplacement } from "../../domains/cms-schema/asset-uses.js";
import { referencedAssetUrls } from "./asset-references.js";
import { randomUUID } from "node:crypto";
import { validateRedirectPaths, validateRouteChanges } from "../../domains/cms-schema/redirects.js";
import { validateReleaseRedirects } from "./redirects.js";
import { ApiError } from "../http.js";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { isCustomFormId, OTHER_FORMS_ID } from "../../contracts/forms/index.js";
import {
  CmsError,
  MAX_ASSET_UPLOAD_BYTES,
  MAX_DIRECT_ASSET_UPLOAD_BYTES,
  applyComputedFields,
  assertReferencesKept,
  assertTypedDeleteAllowed,
  canCreateRecords,
  createValidationCollector,
  hasPublishWorkflow,
  hasTypedReference,
  isCmsError,
  isReadOnlyField,
  defaultValueForField,
  discountCodeKey,
  validateFieldValue,
  validateIndexedLength,
  referencingFields,
  referenceUses,
  requireLoadableImages,
  validateCanonicalUrl,
  type ReferenceUse,
  validateSlugSegment,
  validateStockAvailability,
  validateUniqueFieldValues,
  validateReferences,
  preserveReadOnlyChildren,
  resolveFieldPath,
  isUniqueField,
  importUpdateStatus,
  matchImportRows,
  serializeImageGallery,
  serializeImageValue,
  withoutExistingUniqueValues,
  withTypedReferenceLock,
  type AssetUploadResult,
  type CmsCollection,
  type CmsCollectionSummary,
  type CmsField,
  type CmsRecord,
  type CmsRecordValue,
  type ImportRecordsOptions,
  type ImageValue,
  type ImportUpdateResult,
  type JournalRebuildFailure,
  type ReportJournalFailures,
  type ListRecordsOptions,
  type ListRecordsResult,
  type PrepareAssetUploadBody,
  type PreparedAssetUpload,
  type PublishStatus,
  type ReviewedRecord,
  type UploadAssetBody
} from "../../domains/cms-schema/index.js";
import { hasSiteFeatureConfiguration, isCollectionEnabled, requireCollectionFeature, siteFeatures } from "../features.js";
import { restoredPermissions } from "../../domains/forms/permissions.js";
import { requireOrderDeletionAllowed, requireOrderUpdateAllowed } from "../finance/order-policy.js";
import { deleteLocalOrder, hasOrderDatabase, saveLocalOrder } from "../shop/simulated-store.js";
import { normalizeAnswerSnapshot } from "../forms/answers.js";
import { hasSharedInbox } from "../forms/inbox-rules.js";
import { formsNotInstalled } from "../forms/shared-submissions.js";
import { requirePageRoute } from "./page-routes.js";
import { deployHookConfigured, vercelProject } from "../vercel.js";
import { currentSite, sharedCms, workspacesEnabled } from "../workspaces.js";
import { getBlobStore, getDataStore } from "./resolve-store.js";
import { siteWrite } from "./shared-store.js";
import { confirmAsset, createLibraryAsset, replacementReceipt, stageAsset } from "./staged-assets.js";
import { assetUses, fileUrl, requireAvailableFiles, requireUnusedAsset } from "./asset-uses.js";
import { validatePublicationProjection } from "./selected-publication.js";
import { isShopCollection, siteCollectionRegistry } from "./site-registry.js";
import { journalCollections } from "./project-content.js";
import { rebuildAfterWithdrawal, rebuildJournalReaders } from "./journal-rebuild.js";
import { submissionRestore } from "./submission-restore.js";
import { articleQuery } from "./article-page.js";
import type { CmsBlobStore, CmsDataStore, NewRecordRow, PublicationQueues, StoredBlob } from "./store.js";
import { isLinkedRedirect, linkedPaths } from "./redirect-policy.js";

/** How long a CDN may serve a content API answer outside workspaces: s-maxage=60 plus stale-while-revalidate=300. */
const CONTENT_CACHE_WINDOW_MS = 360_000;

const analyticsSettingFields = ["analyticsProvider", "analyticsId", "analyticsConsent", "analyticsPaused"] as const;
const analyticsSettingKeys = new Set<string>(analyticsSettingFields);

export function siteSettingsAnalyticsDisabled(collectionId: string): boolean {
  return collectionId === "site-settings" && hasSiteFeatureConfiguration() && !siteFeatures().includes("analytics");
}

export function withoutAnalyticsSettings(values: CmsRecord["values"]): CmsRecord["values"] {
  const visible = { ...values };
  for (const key of analyticsSettingFields) delete visible[key];
  return visible;
}

const MAX_IMPORT_ROWS = 1000;
const MAX_STATUS_RECORD_IDS = 1000;
const STATUS_TARGETS: ReadonlyArray<PublishStatus> = ["queued_to_publish", "draft", "not_published"];

export function getCollectionOrThrow(collectionId: string): CmsCollection {
  const collection = siteCollectionRegistry().find((item) => item.id === collectionId);
  if (!collection) {
    throw new CmsError("not_found", `Unknown collection: ${collectionId}`);
  }
  requireCollectionFeature(collectionId);
  return collection;
}

/** Enforces the collection contract: readonly collections reject editor writes (delete is exempt — see deleteRecord). */
function assertWritable(collection: CmsCollection): CmsCollection {
  if (collection.mode === "readonly") {
    throw new CmsError("readonly", `${collection.label} is read-only: records are created by the site, not editors.`);
  }
  return collection;
}

/**
 * Rejects editor-initiated creation (New / Import / asset upload) of records
 * in a collection the site itself creates (`recordSource: "site"`, e.g.
 * orders and customers): inventing one from the CMS would fabricate
 * operational data. `readonly`-mode collections are already rejected earlier
 * by `assertWritable` with the "readonly" error, so this only fires for
 * `recordSource: "site"` collections editors can otherwise edit and delete.
 */
function assertCanCreate(collection: CmsCollection): CmsCollection {
  if (!canCreateRecords(collection)) {
    throw new CmsError("forbidden", `${collection.label} records are created by the site, not editors.`);
  }
  return collection;
}

/** Each referenced collection's values, loaded once however many records name them. */
type SlugTargets = Map<string, Promise<Set<unknown>>>;

/**
 * An author or category chosen by slug must exist before it goes live. A value
 * that is live already stays publishable.
 */
async function requireSlugReferences(
  collection: CmsCollection, values: CmsRecord["values"], liveValues: CmsRecord["values"] | null | undefined, targets: SlugTargets = new Map()
): Promise<void> {
  for (const field of collection.fields) {
    const reference = "reference" in field ? field.reference : undefined;
    const value = values[field.key];
    if (!reference || !value || liveValues?.[field.key] === value) continue;
    const target = siteCollectionRegistry().find(({ id }) => id === reference.collectionId);
    if (!target || !isCollectionEnabled(target.id)) continue;
    let known = targets.get(target.id);
    if (!known) {
      // Under a rename that isn't published yet, the live name is still the one on the site.
      known = getDataStore().listRecords(target, {}).then(({ records }) =>
        new Set(records.flatMap((record) => [record.values[reference.valueField], record.liveValues?.[reference.valueField]])));
      targets.set(target.id, known);
    }
    if (!(await known).has(value)) {
      throw new CmsError("validation", `${field.label} “${String(value)}” doesn’t exist. Choose one that does, or create it first.`, { details: { field: field.key } });
    }
  }
}

/** Every publish entry point applies the same field rules before any batch mutation. */
async function validateForPublish(collection: CmsCollection, { values, liveValues }: CmsRecord, targets?: SlugTargets): Promise<void> {
  await buildRecordValues(collection, values, values, { enforceRequired: true, liveValues });
  await requireSlugReferences(collection, values, liveValues, targets);
}

async function validatePublishRecords(collection: CmsCollection, records: CmsRecord[], action: string): Promise<void> {
  const targets: SlugTargets = new Map();
  const outcomes = await Promise.allSettled(records.map((record) => validateForPublish(collection, record, targets)));
  const refusals = outcomes.flatMap((outcome, index) => {
    if (outcome.status !== "rejected" || !isCmsError(outcome.reason) || outcome.reason.code !== "validation") return [];
    const record = records[index];
    const title = String((collection.titleField ? record.values[collection.titleField] : "") || "Untitled");
    const details = outcome.reason.details as { field?: string; fields?: Array<{ field?: string; message?: string }> } | undefined;
    const fields = details?.fields?.filter((item) => typeof item.field === "string" && typeof item.message === "string") ?? (details?.field ? [{ field: details.field, message: outcome.reason.message }] : undefined);
    return [{ id: record.id, title, message: outcome.reason.message, ...(fields?.length ? { fields } : {}) }];
  });
  const unexpected = outcomes.find((outcome) => outcome.status === "rejected" && (!isCmsError(outcome.reason) || outcome.reason.code !== "validation"));
  if (unexpected?.status === "rejected") throw unexpected.reason;
  if (refusals.length) throw new CmsError("validation", `${refusals.length} ${refusals.length === 1 ? "item" : "items"} can't be ${action}. ${refusals.map((item) => `${item.title}: ${item.message.replace(/\.$/, "")}`).join("; ")}.`, { details: { records: refusals } });
}

/**
 * Builds a full, validated `values` map for a collection from client input,
 * falling back to `existingValues` (on save) or a type-appropriate default
 * (on create/import) for any field the client didn't send.
 *
 * Readonly fields (`isReadOnlyField`: `readOnly: true` or `type: "readonly"`)
 * are never accepted from an editor: their existing stored value is kept
 * as-is (or the field's default when there isn't one yet, e.g. on create).
 * Pass `allowReadOnlyInput: true` for the site's system write path
 * (`createSystemRecord`/`updateSystemRecord`), which is the only legitimate
 * way to set them.
 */
async function buildRecordValues(
  collection: CmsCollection,
  input: Partial<Record<string, CmsRecordValue>> | undefined,
  existingValues: Record<string, CmsRecordValue> | undefined,
  options: {
    enforceRequired?: boolean; allowReadOnlyInput?: boolean; liveValues?: Record<string, CmsRecordValue> | null;
    /** An import checks redirect paths itself, to report every refused row. */
    listPathProblems?: boolean;
  } = {}
): Promise<Record<string, CmsRecordValue>> {
  const { enforceRequired = false, allowReadOnlyInput = false, liveValues, listPathProblems = false } = options;
  const values: Record<string, CmsRecordValue> = {};
  const issues = createValidationCollector();
  const analyticsDisabled = siteSettingsAnalyticsDisabled(collection.id);

  if (!allowReadOnlyInput && existingValues && isLinkedRedirect(collection.id, existingValues) &&
    linkedPaths.some(key => input && Object.hasOwn(input, key) && input[key] !== existingValues[key])) {
    throw new CmsError("validation", "The item’s slug controls these paths. Delete this rule and add a manual redirect to change them.");
  }

  for (const field of collection.fields) {
    if ((isReadOnlyField(field) && !allowReadOnlyInput) || (analyticsDisabled && analyticsSettingKeys.has(field.key))) {
      values[field.key] = existingValues?.[field.key] ?? defaultValueForField(field);
      continue;
    }

    const provided = Boolean(input && Object.prototype.hasOwnProperty.call(input, field.key));
    let raw: CmsRecordValue;

    if (provided) {
      raw = input![field.key];
    } else if (existingValues && Object.prototype.hasOwnProperty.call(existingValues, field.key)) {
      raw = existingValues[field.key];
    } else {
      raw = defaultValueForField(field);
    }

    // Only legacy submissions carry the former checkbox. Never invent a
    // negative answer when importing, writing or acknowledging an enquiry.
    if (collection.id === FORM_SUBMISSIONS && field.key === "consent" && (raw == null || (!provided && !existingValues))) {
      values[field.key] = null;
      continue;
    }
    const protectedRaw = allowReadOnlyInput ? raw : preserveReadOnlyChildren(field, raw, existingValues?.[field.key]);
    const unchanged = existingValues !== undefined && raw === existingValues[field.key];
    values[field.key] = issues.attempt(() => validateFieldValue(field, protectedRaw, enforceRequired, unchanged), protectedRaw);
  }

  if (enforceRequired && !allowReadOnlyInput) {
    issues.attempt(() => validateStockAvailability(collection, values), undefined);
    issues.attempt(() => validateSlugSegment(collection, values, liveValues), undefined);
    if (hasPublishWorkflow(collection)) {
      for (const field of collection.fields) issues.attempt(() => requireLoadableImages(field, values[field.key], liveValues?.[field.key]), undefined);
    }
  }
  if (!allowReadOnlyInput) issues.attempt(() => validateCanonicalUrl(collection, values, existingValues), undefined);
  if (collection.id === "redirect-rules" && !allowReadOnlyInput && !listPathProblems) issues.attempt(() => validateRedirectPaths(values, existingValues), undefined);
  issues.attempt(() => validateIndexedLength(collection, values, existingValues), undefined);
  issues.throwIfAny();
  await checkReferences(getDataStore(), collection, values, liveValues);
  if (collection.id === MEDIA_LIBRARY && existingValues) trackAssetReplacement(existingValues, values);
  return applyComputedFields(collection, values, existingValues, liveValues);
}

function checkReferences(store: CmsDataStore, collection: CmsCollection, values: CmsRecord["values"], liveValues?: CmsRecord["values"] | null) {
  return validateReferences(collection.fields, values, async (targetCollectionId, id) => {
    const target = siteCollectionRegistry().find((item) => item.id === targetCollectionId);
    return target ? Boolean(await store.getRecord(target, id)) : false;
  }, liveValues);
}

/** Preliminary validation can precede a long import. Check again at commit, inside the deletion lock. */
function commitRows<T>(store: CmsDataStore, collection: CmsCollection, rows: NewRecordRow[], write: () => Promise<T>) {
  // Hosted writers can run in separate processes. Their final check runs in the database transaction.
  if (store.name === "supabase" || !collection.fields.some(hasTypedReference)) return write();
  return withTypedReferenceLock(store, siteCollectionRegistry(), collection, async () => {
    await Promise.all(rows.map(({ values }) => checkReferences(store, collection, values)));
    return write();
  });
}

function insertRecords(collection: CmsCollection, rows: NewRecordRow[]) {
  const store = getDataStore();
  return commitRows(store, collection, rows, () => store.insertRecords(collection, rows));
}

function isPublishStatus(value: unknown): value is PublishStatus {
  return value === "published" || value === "draft" || value === "not_published" || value === "queued_to_publish";
}

function sanitizeFileName(fileName: string): string {
  const cleaned = fileName.toLowerCase().replace(/[^a-z0-9.]+/g, "-");
  return cleaned || "file";
}

function matchesAcceptMetadata(fileName: string, contentType: string, accept?: string): boolean {
  const patterns = (accept ?? "")
    .split(",")
    .map((pattern) => pattern.trim().toLowerCase())
    .filter(Boolean);
  if (patterns.length === 0) return true;

  const lowerName = fileName.toLowerCase();
  const lowerType = contentType.toLowerCase();
  return patterns.some((pattern) => {
    if (pattern.startsWith(".")) return lowerName.endsWith(pattern);
    if (pattern.endsWith("/*")) return lowerType.startsWith(pattern.slice(0, -1));
    return lowerType === pattern;
  });
}

/** The inbox has storage of its own on shared websites. A missing table must not hide the rest of the CMS. */
async function submissionSummary(store: CmsDataStore, collection: CmsCollection): Promise<CmsCollectionSummary> {
  const summary = { ...collection, ...(sharedCms() && { versionHistory: false }) };
  try {
    return {
      ...summary,
      ...(hasSharedInbox() && { unreadSubmissions: await store.countRecords(collection, { unread: true }) }),
      count: await store.countRecords(collection),
      queuedCount: 0
    };
  } catch (error) {
    if (!formsNotInstalled(error)) throw error;
    return { ...summary, count: 0, queuedCount: 0, unavailable: (error as Error).message };
  }
}

export async function listCollections(visible: (id: string) => boolean = () => true): Promise<CmsCollectionSummary[]> {
  const store = getDataStore();
  return Promise.all(
    siteCollectionRegistry().filter(({ id }) => isCollectionEnabled(id) && visible(id)).map(async (collection) => collection.id === FORM_SUBMISSIONS ? submissionSummary(store, collection) : ({
      ...collection,
      ...(sharedCms() && !hasPublishWorkflow(collection) && !isShopCollection(collection) && { versionHistory: false }),
      count: await store.countRecords(collection),
      queuedCount: hasPublishWorkflow(collection) || (sharedCms() && collection.id === MEDIA_LIBRARY)
        ? await store.countRecords(collection, { publishStatus: "queued_to_publish" })
        : 0
    }))
  );
}

export async function listRecords(collectionId: string, options: ListRecordsOptions): Promise<ListRecordsResult> {
  const collection = getCollectionOrThrow(collectionId);
  const store = getDataStore();
  return store.listRecords(collection, options.articlePage ? await articleQuery(store, collection, options, getCollectionOrThrow) : options);
}

/**
 * Public read used by the static site build (`/api/content/*`): published
 * records of an editorial collection only. Collections without a publish
 * workflow (`data`, `readonly`) are reported as not found so operational and
 * system-generated records never leak through the unauthenticated route.
 */
export async function listPublishedRecords(
  collectionId: string,
  options: ListRecordsOptions,
  { omitAnalyticsSettings = false }: { omitAnalyticsSettings?: boolean } = {}
): Promise<ListRecordsResult> {
  const collection = getCollectionOrThrow(collectionId);
  if (!hasPublishWorkflow(collection)) {
    throw new CmsError("not_found", `Unknown collection: ${collectionId}`);
  }
  const store = getDataStore();
  // Stores that track live snapshots serve those (so an unpublished draft
  // edit never reaches the site); the rest serve `published` records as-is.
  const live = store.listLiveRecords
    ? await store.listLiveRecords(collection, { ...options, publishStatus: undefined })
    : await store.listRecords(collection, { ...options, publishStatus: "published" });
  const analyticsDisabled = collectionId === "site-settings" && (omitAnalyticsSettings || siteSettingsAnalyticsDisabled(collectionId));
  return {
    ...live,
    records: live.records.map((record) => {
      // The public view is the published version, even if a draft is waiting.
      const published: CmsRecord = { ...record, publishStatus: "published" };
      // Older site builds don't know the pause switch. Withhold the provider
      // and its ID from them too, based only on this published snapshot.
      if (!analyticsDisabled && !(collectionId === "site-settings" && published.values.analyticsPaused === true)) return published;
      return {
        ...published,
        values: withoutAnalyticsSettings(published.values),
        ...(published.liveValues && { liveValues: withoutAnalyticsSettings(published.liveValues) })
      };
    })
  };
}

/** Alias for `listPublishedRecords`: what the live site renders for a collection, by its public name. */
export const listLiveRecords = listPublishedRecords;

/**
 * Internal convenience for callers that need every record matching a
 * predicate (e.g. the redirects route, or a future order-number lookup) —
 * loads the whole collection via the store with no `limit`, then filters
 * in-process. Not for editor-facing paginated listing; use `listRecords`.
 */
export async function findRecords(collectionId: string, predicate: (record: CmsRecord) => boolean): Promise<CmsRecord[]> {
  const collection = getCollectionOrThrow(collectionId);
  const { records } = await getDataStore().listRecords(collection, {});
  return records.filter(predicate);
}

/** An acknowledgement does not resubmit historical answers against today's definition. */
export async function markSubmissionRead(recordId: string): Promise<CmsRecord> {
  const collection = getCollectionOrThrow(FORM_SUBMISSIONS);
  const record = await getDataStore().markSubmissionRead(collection, recordId);
  if (!record) throw new CmsError("not_found", "This submission no longer exists.");
  return record;
}

export async function getRecord(collectionId: string, recordId: string): Promise<CmsRecord> {
  const collection = getCollectionOrThrow(collectionId);
  const record = await getDataStore().getRecord(collection, recordId);
  if (!record) {
    throw new CmsError("not_found", `Unknown record: ${recordId}`);
  }
  return record;
}

/**
 * Singleton collections (e.g. site settings) hold at most one record: reject
 * a create/import that would push the count past one.
 */
async function assertSingletonCapacity(collection: CmsCollection, incoming: number): Promise<void> {
  if (!collection.singleton || incoming === 0) return;
  const existing = await getDataStore().countRecords(collection);
  if (existing + incoming > 1) {
    // "validation" (not "conflict") so the editor shows this message instead
    // of the generic "changed elsewhere, reload" copy reserved for conflicts.
    throw new CmsError(
      "validation",
      existing > 0
        ? `${collection.label} already has a record. Edit the existing record instead of creating another.`
        : `${collection.label} holds a single record; import at most one row.`,
      { details: { singleton: true } }
    );
  }
}

/** Database indexes remain the concurrent-write authority; preflight supplies consistent editor errors. */
async function assertUniqueValues(collection: CmsCollection, candidates: Array<{ id?: string; values: Record<string, CmsRecordValue> }>) {
  if (collection.id !== "faqs" && !collection.fields.some(isUniqueField)) return;
  const { records } = await getDataStore().listRecords(collection, {});
  validateUniqueFieldValues(collection, candidates, records);
}

/** Strict clients want a typo or a non-editable field to fail the whole request. */
export function assertInputFields(collectionId: string, rows: unknown[]) {
  const collection = getCollectionOrThrow(collectionId);
  const disabled = siteSettingsAnalyticsDisabled(collectionId);
  const fields = new Set(collection.fields.filter(f => !isReadOnlyField(f) && !(disabled && analyticsSettingKeys.has(f.key))).map(f => f.key));
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) || !Object.keys(row).length) {
      throw new CmsError("validation", "Supply an object of field values.");
    }
    for (const key of Object.keys(row)) {
      if (!fields.has(key)) throw new CmsError("validation", `Unknown or non-editable field: ${key}`);
    }
  }
}

/** Anything else would be read as no fields at all, and save a blank or unchanged record. */
function requireValuesObject(values: unknown): void {
  if (values !== undefined && (!values || typeof values !== "object" || Array.isArray(values))) {
    throw new CmsError("validation", "Supply an object of field values.");
  }
}

export function createRecord(collectionId: string, values?: Partial<Record<string, CmsRecordValue>>): Promise<CmsRecord> {
  return siteWrite(() => createOnce(collectionId, values));
}

async function createOnce(collectionId: string, values?: Partial<Record<string, CmsRecordValue>>): Promise<CmsRecord> {
  const collection = assertCanCreate(assertWritable(getCollectionOrThrow(collectionId)));
  requireValuesObject(values);
  if (collection.id === "page-settings") await requirePageRoute(values?.pagePath);
  await assertSingletonCapacity(collection, 1);
  const normalizedValues = await buildRecordValues(collection, { ...collection.createDefaults, ...values }, undefined);
  // An empty code can be filled in later. A named one could be tried at checkout.
  if (collection.id === "discount-codes" && normalizedValues.code && !normalizedValues.discountType) {
    throw new CmsError("validation", "Choose a discount type: percentage, fixed amount or free shipping.", { details: { field: "discountType" } });
  }
  await assertUniqueValues(collection, [{ values: normalizedValues }]);
  if (collection.id === MEDIA_LIBRARY) return createLibraryAsset(collection, normalizedValues);
  await requireAvailableFiles([normalizedValues]);
  const [record] = await insertRecords(collection, [{ publishStatus: "not_published", values: normalizedValues }]);
  return record;
}

/**
 * The site's own write path (checkout, sign-up, form submissions): creates a
 * record bypassing `recordSource`/`readOnly` gating entirely — those gates
 * exist to stop editors from fabricating operational data, not to stop the
 * site from writing the data it owns. Field values are still validated, with
 * required fields enforced (a system create is always a complete record, not
 * an editor's in-progress draft).
 */
export function createSystemRecord(
  collectionId: string,
  values: Partial<Record<string, CmsRecordValue>>,
  publishStatus: PublishStatus = "not_published",
  id?: string,
  briefData?: string
): Promise<CmsRecord> {
  return siteWrite(() => createSystemOnce(collectionId, values, publishStatus, id, briefData));
}

async function createSystemOnce(
  collectionId: string,
  values: Partial<Record<string, CmsRecordValue>>,
  publishStatus: PublishStatus,
  id?: string,
  briefData?: string
): Promise<CmsRecord> {
  let collection = getCollectionOrThrow(collectionId);
  if (collection.id === FORM_SUBMISSIONS && sharedCms()) collection = withFormOption(collection, values.form);
  await assertSingletonCapacity(collection, 1);
  const normalizedValues = await buildRecordValues(collection, values, undefined, { enforceRequired: true, allowReadOnlyInput: true });
  await assertUniqueValues(collection, [{ values: normalizedValues }]);
  if (briefData && (collection.id !== FORM_SUBMISSIONS || normalizedValues.form !== "inquiry" || !normalizedValues.briefName)) {
    throw new CmsError("validation", "A brief must belong to a project enquiry.");
  }
  const [record] = await insertRecords(collection, [{ id, publishStatus, values: normalizedValues, ...(briefData && { briefData }) }]);
  return record;
}

/** Only called after checking the reader's current site permissions. */
export function getSubmissionBrief(recordId: string) {
  return getDataStore().getSubmissionBrief(getCollectionOrThrow(FORM_SUBMISSIONS), recordId);
}

/** `createSystemRecord` for many records at once: every one is checked, then they're inserted together. */
export function createSystemRecords(
  collectionId: string,
  rows: Array<Partial<Record<string, CmsRecordValue>>>,
  publishStatus: PublishStatus = "not_published"
): Promise<CmsRecord[]> {
  return siteWrite(() => createManyOnce(collectionId, rows, publishStatus));
}

async function createManyOnce(
  collectionId: string,
  rows: Array<Partial<Record<string, CmsRecordValue>>>,
  publishStatus: PublishStatus
): Promise<CmsRecord[]> {
  if (rows.length === 0) return [];
  const collection = getCollectionOrThrow(collectionId);
  await assertSingletonCapacity(collection, rows.length);
  const normalized = await Promise.all(rows.map((values) => buildRecordValues(collection, values, undefined, { enforceRequired: true, allowReadOnlyInput: true })));
  await assertUniqueValues(collection, normalized.map((values) => ({ values })));
  return insertRecords(collection, normalized.map((values) => ({ publishStatus, values })));
}

/**
 * The site's own write path for updating a record it already created (e.g.
 * decrementing inventory, aggregating a customer's order totals). Merges
 * `patch` over the record's stored values — untouched fields keep their
 * current value — bypassing `recordSource`/`readOnly` gating like
 * `createSystemRecord`, and leaves `publishStatus` untouched. Pass
 * `{ live: true }` for operational changes to a published record (inventory,
 * availability) so they land in the live snapshot too instead of creating a
 * draft the editor would have to publish.
 */
export function updateSystemRecord(
  collectionId: string,
  recordId: string,
  patch: Partial<Record<string, CmsRecordValue>>,
  options: { live?: boolean; expectedModifiedAt?: string } = {}
): Promise<CmsRecord> {
  return siteWrite(() => updateSystemOnce(collectionId, recordId, patch, options));
}

async function updateSystemOnce(
  collectionId: string,
  recordId: string,
  patch: Partial<Record<string, CmsRecordValue>>,
  options: { live?: boolean; expectedModifiedAt?: string }
): Promise<CmsRecord> {
  const collection = getCollectionOrThrow(collectionId);
  const store = getDataStore();
  const existing = await store.getRecord(collection, recordId);
  if (!existing) {
    throw new CmsError("not_found", `Unknown record: ${recordId}`);
  }

  const customer = collection.id === "customers";
  async function save(current: CmsRecord) {
    const values = await buildRecordValues(collection, patch, current.values, { enforceRequired: true, allowReadOnlyInput: true });
    const nextRecord = { ...current, values };
    // Operational changes must reach the live snapshot without promoting drafts.
    const liveValuesPatch =
      options.live && hasPublishWorkflow(collection)
        ? Object.fromEntries(Object.keys(patch).filter((key) => key in values).map((key) => [key, values[key]]))
        : undefined;
    await assertUniqueValues(collection, [nextRecord]);
    return commitRows(store, collection, [nextRecord], () =>
      store.updateRecord(collection, nextRecord, options.expectedModifiedAt ?? (customer ? current.modifiedAt : undefined), liveValuesPatch ? { liveValuesPatch } : undefined));
  }

  // Checkout and Profile can update the same customer concurrently. Retry
  // once against the latest row only if the submitted fields are unchanged.
  let result = await save(existing);
  if (customer && options.expectedModifiedAt === undefined && result === "conflict") {
    const latest = await store.getRecord(collection, recordId);
    if (!latest) result = null;
    else if (Object.keys(patch).every((key) => latest.values[key] === existing.values[key])) result = await save(latest);
  }
  if (result === "conflict") {
    throw new CmsError("conflict", "The record changed while saving. Review your changes and try again.");
  }
  if (result === null) {
    throw new CmsError("not_found", `Unknown record: ${recordId}`);
  }
  return result;
}

export async function saveRecord(
  collectionId: string,
  recordId: string,
  record: CmsRecord,
  expectedModifiedAt?: string,
  report?: ReportJournalFailures
): Promise<CmsRecord> {
  const { result, receipt, withdrawn } = await siteWrite(() => saveOnce(collectionId, recordId, record, expectedModifiedAt));
  if (receipt) await confirmAsset(receipt);
  if (withdrawn) await rebuildAfterWithdrawal(collectionId, report);
  return result;
}

/** Everything a save does up to and including its commit. */
async function saveOnce(collectionId: string, recordId: string, record: CmsRecord, expectedModifiedAt?: string) {
  const collection = assertWritable(getCollectionOrThrow(collectionId));

  if (record.id !== undefined && record.id !== recordId) {
    throw new CmsError("validation", "record.id does not match the URL record id.");
  }
  requireValuesObject(record.values);

  const store = getDataStore();
  const existing = await store.getRecord(collection, recordId);
  if (!existing) {
    throw new CmsError("not_found", `Unknown record: ${recordId}`);
  }

  const publishStatus = isPublishStatus(record.publishStatus) ? record.publishStatus : existing.publishStatus;
  // Editorial drafts may be incomplete; data-mode records are live as soon as
  // they are saved, so their required fields must be complete on every save.
  const enforceRequired = !hasPublishWorkflow(collection) || publishStatus === "published" || publishStatus === "queued_to_publish";
  const normalizedValues = await buildRecordValues(collection, record.values, existing.values, { enforceRequired, liveValues: existing.liveValues });
  if (collection.id === "page-settings" && normalizedValues.pagePath !== existing.values.pagePath) {
    throw new CmsError("validation", "The website sets this page’s path. Refresh Pages to check for new routes.");
  }
  if (collection.id === "orders") requireOrderUpdateAllowed(existing.values, normalizedValues);
  if (hasPublishWorkflow(collection) && enforceRequired) await requireSlugReferences(collection, normalizedValues, existing.liveValues);

  const nextRecord: CmsRecord = {
    id: existing.id,
    publishStatus,
    createdAt: existing.createdAt,
    modifiedAt: existing.modifiedAt,
    values: normalizedValues
  };

  await assertUniqueValues(collection, [nextRecord]);
  await assertReferencesKept(collection, existing.values, normalizedValues, async (referencing) => (await store.listRecords(referencing, {})).records);
  // Preserve concurrent inventory changes and the server-maintained file history even for older clients.
  const guarded = collection.id === "products" || collection.id === MEDIA_LIBRARY || isLinkedRedirect(collection.id, existing.values);
  const revision = expectedModifiedAt ?? (guarded ? record.modifiedAt || existing.modifiedAt : undefined);
  const receipt = collection.id === MEDIA_LIBRARY && normalizedValues.file !== existing.values.file
    ? await replacementReceipt(normalizedValues.file)
    : undefined;
  // Managed replacements retain earlier file URLs for published snapshots.
  // Reject an external replacement when a site still uses the original.
  if (!receipt) {
    if (collection.id === MEDIA_LIBRARY && normalizedValues.file !== existing.values.file &&
        (typeof normalizedValues.file !== "string" || !optionalBlobStore()?.locate(fileUrl(normalizedValues.file)))) {
      await requireUnusedAsset(existing);
    }
    await requireAvailableFiles([normalizedValues], existing.values);
  }
  const result = collection.id === "orders" && !hasOrderDatabase(store)
    ? await saveLocalOrder(store, nextRecord, revision)
    : await commitRows(store, collection, [nextRecord], () => store.updateRecord(collection, nextRecord, revision));

  if (result === "conflict") {
    throw new CmsError("conflict", "This record was changed elsewhere. Reload and try again.");
  }
  if (result === null) {
    throw new CmsError("not_found", `Unknown record: ${recordId}`);
  }
  return { result, receipt, withdrawn: Boolean(existing.liveValues) && result.publishStatus === "not_published" };
}

/** Slug references are stored by value, so deleting their target leaves them pointing at nothing. */
async function assertUnreferenced(store: CmsDataStore, collection: CmsCollection, recordId: string) {
  const record = await store.getRecord(collection, recordId);
  if (!record) return;
  const uses: ReferenceUse[] = [];
  const registry = siteCollectionRegistry().filter(({ id }) => isCollectionEnabled(id));
  for (const reference of referencingFields(collection.id, registry)) {
    const named = new Set([record.values, record.liveValues].map((values) => String(values?.[reference.valueField] ?? "")).filter(Boolean));
    if (!named.size) continue;
    const { records } = await store.listRecords(reference.collection, {});
    for (const value of named) uses.push(...referenceUses(reference.collection, records, reference.field.key, value));
  }
  const unique = [...new Map(uses.map((use) => [`${use.collectionId}/${use.id}`, use])).values()];
  if (!unique.length) return;
  const title = String((collection.titleField ? record.values[collection.titleField] : "") || "Untitled");
  const names = unique.slice(0, 5).map((use) => `${use.collectionLabel} “${use.title}”`).join(", ") + (unique.length > 5 ? ` and ${unique.length - 5} more` : "");
  throw new CmsError(
    "validation",
    `“${title}” is used by ${unique.length} ${unique.length === 1 ? "record" : "records"}: ${names}. Change them first, or set deleteReferenced to delete it anyway.`,
    { details: { references: unique } }
  );
}

type DeleteOptions = {
  /** Refuses the delete when the item changed since this time. */
  expectedModifiedAt?: unknown;
  /** Refuses the delete while other items use this one. */
  refuseReferenced?: boolean;
};

export async function deleteRecord(
  collectionId: string, recordId: string, report?: ReportJournalFailures, options: DeleteOptions = {}
): Promise<void> {
  const { liveJournal, asset } = await siteWrite(() => deleteOnce(collectionId, recordId, options));
  if (liveJournal) await rebuildAfterWithdrawal(collectionId, report);
  if (asset) {
    // The asset is gone either way; a file that isn't queued is only a stray in storage.
    await queueAssetFile(asset).catch((error: unknown) => console.error(`[cms] couldn’t queue the file of asset ${asset.id} for deletion`, error));
  }
}

async function deleteOnce(collectionId: string, recordId: string, { expectedModifiedAt, refuseReferenced }: DeleteOptions) {
  const collection = getCollectionOrThrow(collectionId);
  if (expectedModifiedAt !== undefined && (await getRecord(collectionId, recordId)).modifiedAt !== expectedModifiedAt) {
    throw new CmsError("conflict", "Reload the item before deleting it.");
  }
  const store = getDataStore();
  // Postgres finds an ID in capitals too, but the checks below look for it as it is stored.
  if ((await store.getRecord(collection, recordId))?.id !== recordId) throw new CmsError("not_found", `Unknown record: ${recordId}`);
  if (refuseReferenced) await assertUnreferenced(store, collection, recordId);
  const liveJournal = journalCollections.includes(collection.id) && (await store.getRecord(collection, recordId))?.liveValues;
  // An asset leaves the library at once; its stored file waits for the next live publish.
  const asset = collection.id === MEDIA_LIBRARY ? await store.getRecord(collection, recordId) : null;
  if (asset) await requireUnusedAsset(asset);
  if (asset && (await referencedAssetUrls(assetFileUrls(asset.values), { skipLibrary: true })).size) {
    throw new CmsError("validation", "This asset or a previous file is still in use. Update the affected records and publish any live changes before deleting it.");
  }
  if (collection.id === "orders") {
    const order = await store.getRecord(collection, recordId);
    if (order) requireOrderDeletionAllowed(order.values);
  }
  // Intentionally not gated by assertWritable: readonly collections still
  // allow delete ("view, export, delete only" — see CollectionMode in types.ts).
  const registry = siteCollectionRegistry();
  const deleted = await withTypedReferenceLock(store, registry, collection, async () => {
    await assertTypedDeleteAllowed(registry, collectionId, recordId, async (source) => (await store.listRecords(source, {})).records);
    return collection.id === "orders" && !hasOrderDatabase(store)
      ? deleteLocalOrder(store, recordId)
      : store.deleteRecord(collection, recordId, asset?.modifiedAt);
  });
  if (!deleted) {
    throw new CmsError("not_found", `Unknown record: ${recordId}`);
  }
  return { liveJournal, asset };
}

/** The blob store, or null where none is configured: then there's no stored file of ours to delete. */
function optionalBlobStore(): CmsBlobStore | null {
  try {
    return getBlobStore();
  } catch {
    return null;
  }
}

/** A stored file's place. Null for outside links. */
function locateFile(blobs: CmsBlobStore, url: string): StoredBlob | null {
  return blobs.locate(fileUrl(url));
}

const blobKey = ({ bucket, path }: StoredBlob) => `${bucket}\n${path}`;

/** The stored files the library uses, by place. One that an asset still uses is never deleted. */
async function libraryFileKeys(blobs: CmsBlobStore): Promise<Set<string>> {
  if (!siteCollectionRegistry().some(({ id }) => id === MEDIA_LIBRARY)) return new Set();
  const { records, total } = await getDataStore().listRecords(getCollectionOrThrow(MEDIA_LIBRARY), {});
  if (records.length < total) throw new CmsError("unavailable", "Some assets could not be checked. Try again.");
  return new Set(records.flatMap(({ values }) => assetFileUrls(values).flatMap(url => {
    const blob = locateFile(blobs, url);
    return blob ? [blobKey(blob)] : [];
  })));
}

/** Release each distinct owned object only after its last library row has gone. */
async function queueAssetFile(asset: CmsRecord): Promise<void> {
  const blobs = optionalBlobStore();
  if (!blobs) return;
  const held = await libraryFileKeys(blobs);
  const urls: string[] = [];
  for (const url of assetFileUrls(asset.values)) {
    const blob = locateFile(blobs, url);
    if (!blob || held.has(blobKey(blob))) continue;
    held.add(blobKey(blob));
    urls.push(fileUrl(url));
  }
  if (urls.length) await getDataStore().queueFileDeletions(urls, new Date().toISOString());
}

export type CollectedFiles = { deleted: number; kept: number; failed: number };

/** At most this many files per run, this many at once: a run fits in the request that makes it. */
const MAX_FILES_PER_COLLECTION = 120;
const FILE_DELETE_CONCURRENCY = 8;

/**
 * Deletes the stored files of assets whose first publish after the delete
 * started by `liveSince`, the time the content now live was read. Until then
 * the live site keeps showing them. A rebuild or deploy with no publish
 * since the delete leaves them. A file in use again stays.
 *
 * Oldest first and bounded per run (the rest wait for the next one); each
 * batch leaves the queue as soon as it's done. A delete that fails goes back
 * in the queue with the current time, so it waits for the next publish and
 * never holds up newer ones.
 */
export async function collectDeletedFiles(liveSince: string): Promise<CollectedFiles> {
  const result: CollectedFiles = { deleted: 0, kept: 0, failed: 0 };
  if (Number.isNaN(Date.parse(liveSince))) return result;
  const store = getDataStore();
  const due = await store.listFileDeletions({ publishedBy: liveSince, limit: MAX_FILES_PER_COLLECTION });
  if (due.length && workspacesEnabled()) {
    const { sharedReadersReady } = await import("./project-content.js");
    if (!await sharedReadersReady()) return { ...result, kept: due.length };
  }
  const blobs = due.length ? optionalBlobStore() : null;
  if (!blobs) return { ...result, failed: due.length };

  const used = await libraryFileKeys(blobs);
  const referenced = await referencedAssetUrls(due.map(({ url }) => url), { skipLibrary: true });
  for (const { assetUrl } of await assetUses(due.map(entry => entry.url))) {
    const blob = locateFile(blobs, assetUrl);
    if (blob) used.add(blobKey(blob));
  }
  for (let start = 0; start < due.length; start += FILE_DELETE_CONCURRENCY) {
    const batch = due.slice(start, start + FILE_DELETE_CONCURRENCY);
    const failed: string[] = [];
    await Promise.all(batch.map(async ({ url }) => {
      const blob = locateFile(blobs, url);
      if (!blob || used.has(blobKey(blob)) || referenced.has(url)) {
        result.kept += 1;
        return;
      }
      try {
        await blobs.delete(blob);
        result.deleted += 1;
      } catch (error) {
        result.failed += 1;
        failed.push(url);
        console.error(`[cms] couldn’t delete ${url}; it’s tried again after the next publish`, error);
      }
    }));
    if (failed.length) await store.queueFileDeletions(failed, new Date().toISOString());
    await store.dropFileDeletions(batch.filter(({ url }) => !failed.includes(url)));
  }
  return result;
}

/** For the publish and deploy-status steps: collecting never fails them. */
export async function collectDeletedFilesQuietly(liveSince: string): Promise<void> {
  try {
    await collectDeletedFiles(liveSince);
  } catch (error) {
    console.error("[cms] collecting deleted asset files failed; they stay queued", error);
  }
}

/** Files a failed request stored and nothing uses yet: deleted now, or queued when that fails. */
async function discardStoredFiles(urls: string[]): Promise<void> {
  const blobs = urls.length ? optionalBlobStore() : null;
  if (!blobs) return;
  const failed: string[] = [];
  await Promise.all(urls.map(async (url) => {
    const blob = blobs.locate(url);
    if (!blob) return;
    try {
      await blobs.delete(blob);
    } catch {
      failed.push(url);
    }
  }));
  if (failed.length) await getDataStore().queueFileDeletions(failed.map(fileUrl), new Date().toISOString()).catch(() => undefined);
}

/** Editors import into collections they can create in, and into `importable` ones the site fills (form submissions). */
function assertCanImport(collection: CmsCollection): CmsCollection {
  return collection.importable ? collection : assertCanCreate(assertWritable(collection));
}

function assertImportRows(rows: unknown): asserts rows is Array<Record<string, CmsRecordValue>> {
  if (!Array.isArray(rows)) {
    throw new CmsError("validation", "rows must be an array.");
  }
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new CmsError("validation", `Import is limited to ${MAX_IMPORT_ROWS} rows per request.`);
  }
  const bad = rows.findIndex((row) => !row || typeof row !== "object" || Array.isArray(row));
  if (bad >= 0) throw new CmsError("validation", `Import row ${bad + 1}: Give each column a name and a value.`, { details: { row: bad + 1 } });
}

/** Names the row so a long import can be fixed without guessing. */
function rowError(error: unknown, index: number): unknown {
  if (isCmsError(error) && error.code === "validation") {
    return new CmsError("validation", `Import row ${index + 1}: ${error.message}`, { details: { ...(error.details as object | undefined), row: index + 1 } });
  }
  return error;
}

/** Accept a form the website uses that has no current definition. */
function withFormOption(collection: CmsCollection, form: unknown): CmsCollection {
  if (!isCustomFormId(form)) return collection;
  return {
    ...collection,
    fields: collection.fields.map((field) => field.key === "form" && field.type === "select" && !field.options.some(({ value }) => value === form)
      ? { ...field, options: [...field.options, { label: form, value: form }] }
      : field)
  };
}

async function restoreFormSubmission(collection: CmsCollection, row: Record<string, CmsRecordValue>): Promise<Record<string, CmsRecordValue>> {
  row = { ...row, ...restoredPermissions(row), unread: "" };
  const form = row.form;
  const providedSnapshot = row.customFields;
  if (!isCustomFormId(form)) {
    if (providedSnapshot !== "" && providedSnapshot !== null && providedSnapshot !== undefined) {
      throw new CmsError("validation", "Only a custom form can have configured answers.");
    }
    return buildRecordValues(collection, row, undefined, { enforceRequired: true });
  }

  const customFields = normalizeAnswerSnapshot(providedSnapshot);
  // A backup can retain a form removed from the site's current configuration.
  const values = await buildRecordValues(withFormOption(collection, form), row, undefined, { enforceRequired: true });
  const originalForm = form === OTHER_FORMS_ID && isCustomFormId(row.originalForm) ? row.originalForm : undefined;
  return { ...values, customFields, ...(originalForm && { originalForm }) };
}

export async function importRecords(
  collectionId: string,
  rows: Array<Record<string, CmsRecordValue>>,
  options: ImportRecordsOptions = {}
): Promise<CmsRecord[]> {
  const collection = assertCanImport(getCollectionOrThrow(collectionId));
  if (collection.id === "page-settings") {
    throw new CmsError("validation", "Import updates by page URL. Add settings for new routes in Pages.");
  }
  assertImportRows(rows);
  const restore = submissionRestore(getDataStore(), collection, rows, options, MAX_IMPORT_ROWS);
  const previous = await restore?.previous();
  if (previous) return previous;

  const build = (source: Array<Record<string, CmsRecordValue>>) => Promise.all(source.map(async (row, index) => {
    try {
      const input = { ...collection.createDefaults, ...row };
      const values = collection.id === FORM_SUBMISSIONS
        ? await restoreFormSubmission(collection, input)
        : await buildRecordValues(collection, input, undefined, { enforceRequired: !hasPublishWorkflow(collection), listPathProblems: true });
      return { publishStatus: "not_published" as const, values };
    } catch (error) {
      throw rowError(error, index);
    }
  }));

  // Every row is checked (linked images left out) before anything is fetched or written.
  const links = options.downloadImages ? imageLinks(collection, rows) : [];
  const prepared = await build(links.length ? rows.map((row, index) => withoutImageLinks(row, links, index)) : rows);

  // Rows whose unique values are already taken are left out rather than refused, when asked.
  const keep = options.onExisting === "skip" && collection.fields.some(isUniqueField)
    ? new Set(withoutExistingUniqueValues(collection, prepared, (await getDataStore().listRecords(collection, {})).records).kept)
    : null;
  // A redirect that could never apply is left out, and every such row is named after the others are saved.
  const refused: Array<{ row: number; message: string }> = [];
  const keptIndexes = prepared.flatMap((item, index) => {
    if (keep && !keep.has(item)) return [];
    if (collection.id !== "redirect-rules") return [index];
    try {
      validateRedirectPaths(item.values);
      return [index];
    } catch (error) {
      refused.push({ row: index + 1, message: (error as Error).message });
      return [];
    }
  });
  let kept = keptIndexes.map((index) => prepared[index]);

  await assertSingletonCapacity(collection, kept.length);
  await assertUniqueValues(collection, kept);

  let libraryRecords: CmsRecord[] = [];
  let storedFiles: string[] = [];
  let images: Map<string, ImageValue> | undefined;
  const insert = async (attempt: number) => {
    // After images were stored, or another write, every row is checked again on the content as it is now.
    if (attempt > 0 || images) {
      const rebuilt = await build(images ? rows.map((row, index) => withStoredImages(row, images!, links, index)) : rows);
      kept = keptIndexes.map((index) => rebuilt[index]);
    }
    if (attempt > 0) {
      if (options.onExisting === "skip" && collection.fields.some(isUniqueField)) {
        kept = withoutExistingUniqueValues(collection, kept, (await getDataStore().listRecords(collection, {})).records).kept;
      }
      await assertSingletonCapacity(collection, kept.length);
      await assertUniqueValues(collection, kept);
    }

    // A restored submission gets the id the site gives every submission, set before the insert so a
    // committed import is complete, and keeps its original date as its creation date.
    const rowsToInsert = collection.id === FORM_SUBMISSIONS
      ? kept.map((row, index) => ({
          ...row,
          id: restore?.positions[index].id,
          createdAt: importedDate(row.values.submittedAt),
          values: { ...row.values, submissionId: restore?.positions[index].submissionId ?? `sub_${randomUUID()}` }
        }))
      : kept;
    await requireAvailableFiles(rowsToInsert.map(row => row.values));
    return rowsToInsert.length ? await insertRecords(collection, rowsToInsert) : [];
  };
  let imported: CmsRecord[];
  try {
    if (links.length) {
      const wanted = new Set(keptIndexes);
      const stored = await storeImageLinks(collection, links.filter((link) => wanted.has(link.row)));
      libraryRecords = stored.libraryRecords;
      storedFiles = [...stored.images.values()].map(({ src }) => src);
      images = stored.images;
    }
    imported = await siteWrite(insert);
  } catch (error) {
    // A racing insert or a connection lost after commit can have completed this batch.
    const committed = await restore?.previous();
    if (committed) return committed;
    // The images go with the failed import, entries and files, so Assets and storage don't fill with strays.
    // A file whose Assets entry couldn't be removed stays with it.
    // A failure that may have saved the rows is not cleaned up after another write: they may use these images.
    const removed = await removeLibraryRecords(libraryRecords, isRefusal(error));
    const kept = new Set(libraryRecords.filter(({ id }) => !removed.has(id)).map(({ values }) => values.file));
    await discardStoredFiles(storedFiles.filter((url) => !kept.has(url)));
    if (collection.id === FORM_SUBMISSIONS && !isCmsError(error)) {
      throw new CmsError("unavailable", "The form submissions could not be restored.");
    }
    throw error;
  }
  if (refused.length) refuseRows(refused, imported.length);
  return imported;
}

/** One message naming every refused row, rows with the same problem together. */
function refuseRows(refused: Array<{ row: number; message: string }>, imported: number): never {
  const problems = new Map<string, number[]>();
  for (const { row, message } of refused) problems.set(message, [...problems.get(message) ?? [], row]);
  const list = [...problems].map(([message, rows]) => `${rows.length === 1 ? "Row" : "Rows"} ${rows.join(", ")}: ${message}`).join(" ");
  const count = `${refused.length} ${refused.length === 1 ? "row wasn’t" : "rows weren’t"} imported`;
  if (!imported) throw new CmsError("validation", `${count}. ${list}`, { details: { refused } });
  throw new ApiError(422, "partial_import", `${imported} ${imported === 1 ? "row was" : "rows were"} imported and ${count}. ${list} Correct those rows and import only them.`, { imported, refused });
}

/** An imported date as an ISO timestamp, or undefined (now) when empty, unreadable or in the future. */
function importedDate(value: CmsRecordValue | undefined): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) && time <= Date.now() ? new Date(time).toISOString() : undefined;
}

/** An image cell that's a bare web address, to fetch into Assets. */
type ImageLink = { row: number; field: CmsField; url: string };

function imageLinks(collection: CmsCollection, rows: Array<Record<string, CmsRecordValue>>): ImageLink[] {
  const fields = collection.fields.filter((field) => field.type === "image" || field.type === "image-gallery");
  return rows.flatMap((row, index) => fields.flatMap((field) => {
    const value = row[field.key];
    return typeof value === "string" && /^https?:\/\//i.test(value.trim()) ? [{ row: index, field, url: value.trim() }] : [];
  }));
}

function withoutImageLinks(row: Record<string, CmsRecordValue>, links: ImageLink[], index: number): Record<string, CmsRecordValue> {
  const next = { ...row };
  for (const link of links) if (link.row === index) delete next[link.field.key];
  return next;
}

function withStoredImages(
  row: Record<string, CmsRecordValue>,
  stored: Map<string, ImageValue>,
  links: ImageLink[],
  index: number
): Record<string, CmsRecordValue> {
  const next = withoutImageLinks(row, links, index);
  for (const link of links) {
    const image = link.row === index ? stored.get(link.url) : undefined;
    if (image) next[link.field.key] = link.field.type === "image-gallery" ? serializeImageGallery([image]) : serializeImageValue(image);
  }
  return next;
}

const MEDIA_LIBRARY = "media-library";
const IMAGE_FETCH_TIMEOUT_MS = 15_000;
const IMAGE_IMPORT_DEADLINE_MS = 120_000;
const IMAGE_FETCH_CONCURRENCY = 6;
const MAX_IMPORT_IMAGES = 500;

type StoredImageLinks = { images: Map<string, ImageValue>; libraryRecords: CmsRecord[] };

/**
 * Fetches each linked image once and stores it like an upload, a few at a
 * time and within an overall deadline. Their media library entries (so they
 * show in Assets) are added only once every image has arrived. A link that
 * can't be fetched refuses the import with its row.
 */
async function storeImageLinks(collection: CmsCollection, links: ImageLink[]): Promise<StoredImageLinks> {
  const unique = [...new Map(links.map((link) => [link.url, link])).values()];
  if (unique.length > MAX_IMPORT_IMAGES) {
    throw new CmsError("validation", `An import downloads at most ${MAX_IMPORT_IMAGES} images. Split the file and import it in parts.`);
  }
  const deadline = AbortSignal.timeout(IMAGE_IMPORT_DEADLINE_MS);
  const uploaded: string[] = [];
  try {
    return await downloadImageLinks(collection, unique, deadline, uploaded);
  } catch (error) {
    // Images that arrived before the failure aren't used by anything.
    await discardStoredFiles(uploaded);
    throw error;
  }
}

async function downloadImageLinks(collection: CmsCollection, unique: ImageLink[], deadline: AbortSignal, uploaded: string[]): Promise<StoredImageLinks> {
  const files = await mapWithConcurrency(unique, IMAGE_FETCH_CONCURRENCY, async (link) => {
    let file: { data: Buffer; contentType: string; fileName: string };
    let location: ReturnType<typeof assetLocation>;
    try {
      file = await fetchImage(link.url, deadline);
      location = assetLocation(collection.id, link.field.key, { mode: "prepare", fileName: file.fileName, contentType: file.contentType, size: file.data.length }, MAX_ASSET_UPLOAD_BYTES);
    } catch (error) {
      if (deadline.aborted) {
        throw new CmsError("validation", `Downloading the images took longer than ${IMAGE_IMPORT_DEADLINE_MS / 60_000} minutes. Import fewer rows at a time.`);
      }
      const reason = error instanceof Error ? error.message : "";
      throw new CmsError("validation", `Import row ${link.row + 1}: ${link.field.label} couldn’t be downloaded from ${link.url}. ${reason}`.trim(), {
        details: { row: link.row + 1, field: link.field.key }
      });
    }
    const stored = await getBlobStore().upload({ ...location, data: file.data });
    uploaded.push(stored.url);
    return { link, url: stored.url, fileName: file.fileName, contentType: file.contentType, size: file.data.length };
  });

  const images = new Map(files.map((file) => [file.link.url, { src: file.url, fileName: file.fileName, size: file.size } satisfies ImageValue]));
  const libraryRecords = siteCollectionRegistry().some(({ id }) => id === MEDIA_LIBRARY)
    ? await createSystemRecords(MEDIA_LIBRARY, files.map((file) => ({
      assetName: file.fileName,
      altText: "",
      license: "owned",
      sensitive: false,
      file: file.url,
      fileType: file.contentType,
      fileSize: file.size,
      uploadedAt: new Date().toISOString()
    })))
    : [];
  return { images, libraryRecords };
}

/** The site or the editor's access to it went away. The database refuses before changing anything. */
function isAccessLost(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status === 403 || error.status === 404);
}

/** Whether a failure certainly saved nothing. */
function isRefusal(error: unknown): boolean {
  return (isCmsError(error) && (error.code === "validation" || error.code === "conflict")) || (error as { code?: unknown } | null)?.code === "busy";
}

/** Removes the entries it can; returns the ids it removed. */
async function removeLibraryRecords(records: CmsRecord[], retry: boolean): Promise<Set<string>> {
  const removed = new Set<string>();
  if (records.length === 0) return removed;
  const library = getCollectionOrThrow(MEDIA_LIBRARY);
  // One at a time: each delete is a save of its own.
  for (const { id } of records) {
    const remove = () => getDataStore().deleteRecord(library, id);
    await (retry ? siteWrite(remove) : remove()).then(() => removed.add(id), () => undefined);
  }
  return removed;
}

/** Runs `task` over `items`, at most `limit` at once; the first failure stops new work and is thrown once the rest settle. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (!failure && next < items.length) {
      const index = next++;
      try {
        results[index] = await task(items[index]);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw (failure as { error: unknown }).error;
  return results;
}

/**
 * Address ranges an import never fetches from: this machine, private networks,
 * and ranges that wrap or translate them. One list per family: a single
 * BlockList also matches IPv4 addresses against IPv4-mapped IPv6 rules.
 */
const privateIpv4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]
] as const) privateIpv4.addSubnet(network, prefix, "ipv4");
const privateIpv6 = new BlockList();
for (const [network, prefix] of [
  ["::", 127], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2001:db8::", 32], ["2002::", 16],
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]
] as const) privateIpv6.addSubnet(network, prefix, "ipv6");

/** Whether an IP address is one an import must not reach. Anything that isn't an address counts as private. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return privateIpv4.check(address, "ipv4");
  if (family !== 6) return true;
  // IPv4-mapped (::ffff:a.b.c.d, or in hex) reaches an IPv4 host: refused rather than unpacked.
  if (/^::ffff:|^(0{1,4}:){5}ffff:/i.test(address)) return true;
  return privateIpv6.check(address, "ipv6");
}

/** Host names an import never fetches from, judged by the name alone. Every resolved address is checked again on connect. */
export function isPrivateImageHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (isIP(host)) return isPrivateAddress(host);
  return host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa") || !host.includes(".");
}

class PrivateAddressError extends Error {
  readonly code = "EPRIVATEADDRESS";
  constructor() {
    super("That address isn’t on the public web.");
  }
}

/**
 * dns.lookup that refuses a name resolving to any private address. Used as the
 * connection's own lookup, so the address checked is the address connected to
 * (a name can't switch to a private address between the check and the fetch).
 */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    const list = addresses as LookupAddress[];
    if (list.length === 0 || list.some((entry) => isPrivateAddress(entry.address))) return callback(new PrivateAddressError(), "", 0);
    if (options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
};

/** What an image request answered: its status, type, declared size and body. */
export type ImageResponse = { status: number; contentType: string; contentLength: number | null; body: AsyncIterable<Uint8Array> & { destroy?: () => void } };
export type ImageRequester = (url: URL, signal: AbortSignal) => Promise<ImageResponse>;

/** A GET over https with the public-only lookup. Redirects aren't followed: one could point at a private address. */
const requestPublicImage: ImageRequester = (url, signal) => new Promise((resolve, reject) => {
  const request = httpsRequest(url, { method: "GET", lookup: publicLookup, signal, headers: { accept: "image/*" } }, (response) => {
    const declared = response.headers["content-length"];
    resolve({
      status: response.statusCode ?? 0,
      contentType: String(response.headers["content-type"] ?? ""),
      contentLength: declared !== undefined && Number.isFinite(Number(declared)) ? Number(declared) : null,
      body: response
    });
  });
  request.on("error", reject);
  request.end();
});

let requestImage: ImageRequester = requestPublicImage;

/** Tests swap the network for a stub; call without an argument to restore it. */
export function setImageRequesterForTests(requester?: ImageRequester): void {
  requestImage = requester ?? requestPublicImage;
}

async function fetchImage(url: string, deadline: AbortSignal): Promise<{ data: Buffer; contentType: string; fileName: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("It isn’t a web address.");
  }
  if (parsed.protocol !== "https:") throw new Error("Only https addresses are fetched.");
  if (isPrivateImageHost(parsed.hostname)) throw new PrivateAddressError();

  const signal = AbortSignal.any([AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS), deadline]);
  let response: ImageResponse;
  try {
    response = await requestImage(parsed, signal);
  } catch (error) {
    if (error instanceof PrivateAddressError) throw error;
    throw new Error(signal.aborted ? "It took too long to answer." : "It couldn’t be reached.");
  }

  const limit = `It’s over the ${MAX_ASSET_UPLOAD_BYTES / (1024 * 1024)} MiB limit.`;
  try {
    if (response.status >= 300 && response.status < 400) throw new Error("It redirects elsewhere, and redirects aren’t followed.");
    if (response.status < 200 || response.status >= 300) throw new Error(`The server answered ${response.status}.`);
    const contentType = response.contentType.split(";")[0].trim().toLowerCase();
    if (!contentType.startsWith("image/")) throw new Error("It isn’t an image.");
    if (response.contentLength !== null && response.contentLength > MAX_ASSET_UPLOAD_BYTES) throw new Error(limit);
    // Read with a cap: a body without a length (or with a false one) stops at the limit.
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_ASSET_UPLOAD_BYTES) throw new Error(limit);
      chunks.push(Buffer.from(chunk));
    }
    return { data: Buffer.concat(chunks), contentType, fileName: imageFileName(parsed) };
  } catch (error) {
    response.body.destroy?.();
    if (signal.aborted && !(error instanceof Error && error.message === limit)) throw new Error("It took too long to download.");
    throw error;
  }
}

/** The file name in an image link, readable and short enough to store. */
function imageFileName(url: URL): string {
  const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
  let name: string;
  try {
    name = decodeURIComponent(last);
  } catch {
    name = last;
  }
  name = name.trim() || "image";
  if (name.length <= 200) return name;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : "";
  return name.slice(0, 200 - extension.length) + extension;
}

const FORM_SUBMISSIONS = "form-submissions";


/**
 * An import that updates: each row updates the record whose `matchField`
 * value (a page's URL) matches; rows that match none are counted, not
 * created. Only the columns a row carries change. Every row is checked before
 * anything is written; the records then save one by one (see saveImportUpdates).
 */
export async function importUpdates(collectionId: string, matchField: string, rows: Array<Record<string, CmsRecordValue>>): Promise<ImportUpdateResult> {
  const collection = assertWritable(getCollectionOrThrow(collectionId));
  assertImportRows(rows);
  const match = collection.fields.find((field) => field.key === matchField);
  if (!match) {
    throw new CmsError("validation", `${collection.label} has no ${matchField} field to match rows by.`);
  }
  // A unique field names one record per row, so an update can't fan out.
  if (!isUniqueField(match)) {
    throw new CmsError("validation", `${collection.label} can’t match rows by ${match.label}: it isn’t unique.`);
  }

  const store = getDataStore();
  const { records } = await store.listRecords(collection, {});
  const matches = matchImportRows(records, matchField, rows, match.type === "text" && match.commerce === "discount-code" ? discountCodeKey : undefined);
  const updates = new Map<string, { record: CmsRecord; values: Record<string, CmsRecordValue>; rows: number[] }>();
  let unmatched = 0;
  for (const [index, row] of rows.entries()) {
    const record = matches[index];
    if (!record) {
      unmatched += 1;
      continue;
    }
    // The URL identifies the page; an import never changes it.
    const changes = Object.fromEntries(Object.entries(row).filter(([key]) => key !== matchField));
    const current = updates.get(record.id)?.values ?? record.values;
    const publishStatus = hasPublishWorkflow(collection) ? importUpdateStatus(record.publishStatus) : record.publishStatus;
    try {
      // The same checks the save below makes, so a bad row stops the import before anything is written.
      const enforceRequired = !hasPublishWorkflow(collection) || publishStatus === "published" || publishStatus === "queued_to_publish";
      const values = await buildRecordValues(collection, { ...current, ...changes }, record.values, { enforceRequired, liveValues: record.liveValues });
      updates.set(record.id, { record, values, rows: [...updates.get(record.id)?.rows ?? [], index + 1] });
    } catch (error) {
      throw rowError(error, index);
    }
  }

  const planned = [...updates.values()].map(({ record, values }) => ({ ...record, values }));
  await assertUniqueValues(collection, planned);
  if (collectionId === "redirect-rules") {
    const articles = sharedCms() ? { records: [] } : await store.listRecords(getCollectionOrThrow("articles"), {});
    validateRouteChanges(collectionId, planned, articles.records, records, currentSite()?.siteUrl);
  }
  for (const { record, values } of updates.values()) {
    await assertReferencesKept(collection, record.values, values, async (referencing) => (await store.listRecords(referencing, {})).records);
  }

  return { records: await saveImportUpdates(collection, [...updates.values()]), unmatched };
}

/**
 * The records save one by one, so a failure part way leaves some saved. The
 * error then names every row that was saved and every row that wasn't.
 */
async function saveImportUpdates(collection: CmsCollection, updates: Array<{ record: CmsRecord; values: Record<string, CmsRecordValue>; rows: number[] }>): Promise<CmsRecord[]> {
  const updated: CmsRecord[] = [];
  const saved: Array<{ row: number; id: string }> = [];
  const unsaved: Array<{ row: number; id: string; message?: string }> = [];
  let failure: unknown;
  let uncertain: number | undefined;
  let stopped = false;
  for (const { record, values, rows } of updates) {
    const entries = rows.map((row) => ({ row, id: record.id }));
    if (stopped) {
      unsaved.push(...entries);
      continue;
    }
    try {
      const publishStatus = hasPublishWorkflow(collection) ? importUpdateStatus(record.publishStatus) : record.publishStatus;
      updated.push(await saveRecord(collection.id, record.id, { ...record, publishStatus, values }, record.modifiedAt));
      saved.push(...entries);
    } catch (error) {
      failure ??= error;
      // A refused row says nothing about the next one. An outage, a busy site or lost access does.
      const refused = isCmsError(error) && ["validation", "conflict", "not_found"].includes(error.code);
      if (!refused) {
        stopped = true;
        if (!isRefusal(error) && !isAccessLost(error)) uncertain = rows[0];
      }
      unsaved.push(...entries.map((entry) => ({ ...entry, ...(refused && { message: (error as Error).message }) })));
    }
  }
  if (!failure) return updated;
  if (!saved.length) throw failure;
  saved.sort((a, b) => a.row - b.row);
  unsaved.sort((a, b) => a.row - b.row);
  const named = unsaved.slice(0, 10).map(({ row, message }) => message ? `row ${row} (${message.replace(/\.$/, "")})` : `${row}`);
  const list = unsaved.some(({ message }) => message) ? named.map((item) => item.startsWith("row ") ? item : `row ${item}`).join(", ")
    : `${unsaved.length === 1 ? "row" : "rows"} ${named.join(", ")}`;
  const more = unsaved.length > 10 ? ` and ${unsaved.length - 10} more` : "";
  const doubt = uncertain === undefined ? "" : ` Row ${uncertain} may have been saved, so check it.`;
  // Source shows its own words for the usual codes, which would hide this list.
  const [status, code] = isAccessLost(failure) ? [failure.status, failure.code] : [422, "partial_import"];
  throw new ApiError(status, code,
    `${saved.length} of ${saved.length + unsaved.length} items were updated. Not updated: ${list}${more}.${doubt} Import the file again to update the rest.`,
    { saved, unsaved });
}

function assetLocation(
  collectionId: string,
  fieldKey: string,
  body: UploadAssetBody | PrepareAssetUploadBody,
  byteLimit: number
) {
  const collection = assertCanCreate(assertWritable(getCollectionOrThrow(collectionId)));
  const field = resolveFieldPath(collection.fields, fieldKey);

  // Uploads serve generic files (`asset`) as well as typed singles:
  // `image`, `video`, `file`, and opted-in link fields, plus per-item gallery uploads
  // (`image-gallery`). The stored record value stays a URL/JSON string the
  // caller composes — no blob deletes happen here.
  if (!field || (field.type !== "asset" && field.type !== "image" && field.type !== "image-gallery" && field.type !== "video" && field.type !== "file" && (field.type !== "link" || !field.bucket))) {
    throw new CmsError("not_found", `Unknown asset field: ${fieldKey}`);
  }
  const bucket = (field as { bucket: string }).bucket;

  if (!body || typeof body.fileName !== "string" || !body.fileName.trim() || body.fileName.length > 255) {
    throw new CmsError("validation", "fileName is required.");
  }
  if (!Number.isSafeInteger(body.size) || body.size <= 0) {
    throw new CmsError("validation", "size must be a positive whole number.");
  }
  const contentType = typeof body.contentType === "string" && body.contentType
    ? body.contentType.trim().toLowerCase()
    : "application/octet-stream";
  if (!/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(contentType)) {
    throw new CmsError("validation", "contentType must be a media type.");
  }
  if (
    (field.type === "image" || field.type === "image-gallery") &&
    !contentType.startsWith("image/")
  ) {
    throw new CmsError("validation", `${field.label} only accepts images.`);
  }
  if (field.type === "video" && !contentType.startsWith("video/")) {
    throw new CmsError("validation", `${field.label} only accepts videos.`);
  }
  if (!matchesAcceptMetadata(body.fileName, contentType, field.accept)) {
    throw new CmsError("validation", `${field.label} does not accept this file type.`);
  }
  if (body.size > byteLimit) {
    throw new CmsError("validation", `File exceeds the ${byteLimit / (1024 * 1024)} MiB upload limit.`);
  }

  const safeName = sanitizeFileName(body.fileName);
  const safeField = fieldKey.replace(/[^a-zA-Z0-9._-]/g, "_");
  // Library uploads keep the issued UUID separate from the full filename.
  const path = collectionId === MEDIA_LIBRARY && fieldKey === "file"
    ? `${collection.tableName}/file/${randomUUID()}/${/^\.+$/.test(safeName) ? "file" : safeName}`
    : `${collection.tableName}/${safeField}/${randomUUID()}-${safeName}`;
  return { bucket, path, contentType };
}

export async function prepareAssetUpload(collectionId: string, fieldKey: string, body: PrepareAssetUploadBody): Promise<PreparedAssetUpload> {
  const store = getBlobStore();
  const byteLimit = store.prepareUpload ? MAX_DIRECT_ASSET_UPLOAD_BYTES : MAX_ASSET_UPLOAD_BYTES;
  const location = assetLocation(collectionId, fieldKey, body, byteLimit);
  if (!store.prepareUpload) return { mode: "bridge" };

  const { path, url, uploadUrl, headers } = await store.prepareUpload({ ...location, size: body.size });
  if (collectionId === MEDIA_LIBRARY && fieldKey === "file") await stageAsset(url);
  return { mode: "direct", uploadUrl, headers, asset: { path, url, fileName: body.fileName, size: body.size } };
}

export async function uploadAsset(collectionId: string, fieldKey: string, body: UploadAssetBody): Promise<AssetUploadResult> {
  const location = assetLocation(collectionId, fieldKey, body, MAX_ASSET_UPLOAD_BYTES);
  if (typeof body.data !== "string" || !body.data) {
    throw new CmsError("validation", "data is required.");
  }

  let buffer: Buffer;
  try {
    buffer = Buffer.from(body.data, "base64");
  } catch {
    throw new CmsError("validation", "data must be base64-encoded.");
  }

  if (buffer.length !== body.size) {
    throw new CmsError("validation", "File data does not match the declared size.");
  }

  const uploaded = await getBlobStore().upload({ ...location, data: buffer });
  if (collectionId === MEDIA_LIBRARY && fieldKey === "file") {
    try {
      await stageAsset(uploaded.url);
    } catch (error) {
      await discardStoredFiles([uploaded.url]);
      throw error;
    }
  }

  return { path: uploaded.path, url: uploaded.url, fileName: body.fileName, size: buffer.length };
}

/** What the live site holds: published pages (page settings) and every other published record, site settings aside. */
export async function countPublishedContent(): Promise<{ records: number; pages: number }> {
  const store = getDataStore();
  let records = 0;
  let pages = 0;
  for (const collection of siteCollectionRegistry()) {
    if (!hasPublishWorkflow(collection) || collection.settingsView === "site" || !isCollectionEnabled(collection.id)) continue;
    // Live means what the site renders: published records, plus published
    // records since re-queued or moved to draft (their live snapshot still serves).
    const count = store.listLiveRecords
      ? (await store.listLiveRecords(collection, { limit: 1 })).total
      : await store.countRecords(collection, { publishStatus: "published" });
    if (collection.settingsView === "pages") pages += count;
    else records += count;
  }
  return { records, pages };
}

function reviewedVersions(reviewed: ReviewedRecord[]): Set<string> {
  if (!Array.isArray(reviewed) || reviewed.some((row) => !row || typeof row.collectionId !== "string" ||
    typeof row.id !== "string" || typeof row.modifiedAt !== "string")) {
    throw new CmsError("validation", "Send the collection, record ID and modification time of each reviewed item.");
  }
  const versions = new Set(reviewed.map(({ collectionId, id, modifiedAt }) => JSON.stringify([collectionId, id, modifiedAt])));
  if (versions.size !== reviewed.length) throw new CmsError("validation", "Each reviewed item must appear exactly once.");
  return versions;
}

/** Staging and production must approve the exact same collection, version and field checks. */
export async function validatedQueue(collectionId?: string, reviewed?: ReviewedRecord[], scope?: "selected") {
  if (scope === "selected" && (!Array.isArray(reviewed) || !reviewed.length)) {
    throw new CmsError("validation", "Review at least one saved change before publishing.");
  }
  const collections = publishedCollections(collectionId);
  const store = getDataStore();
  const remaining = reviewed === undefined ? undefined : reviewedVersions(reviewed);
  const queues: PublicationQueues = {};
  const queued = new Map<string, CmsRecord[]>();
  const stale = () => new CmsError("conflict", "The queue changed. Review the current items before publishing.");

  // Full reviews match in both directions, including newly queued rows.
  // Selected reviews name exact versions and ignore every unrelated row.
  const selection = scope === "selected" ? new Set(reviewed!.map(row => row.collectionId)) : undefined;
  for (const collection of collections) {
    if (selection && !selection.has(collection.id)) continue;
    const { records: rows } = await store.listRecords(collection, selection ? {} : { publishStatus: "queued_to_publish" });
    const key = (row: CmsRecord) => JSON.stringify([collection.id, row.id, row.modifiedAt]);
    const records = selection ? rows.filter(row => remaining!.has(key(row)) &&
      (row.publishStatus === "draft" || row.publishStatus === "queued_to_publish")) : rows;
    queued.set(collection.id, records);
    queues[collection.tableName] = records.map(row => {
      if (remaining && !remaining.delete(key(row))) throw stale();
      return { id: row.id, modifiedAt: row.modifiedAt };
    });
    await validatePublishRecords(collection, records, "published");
    if (records.length) {
      if (selection) validateUniqueFieldValues(collection, records, rows);
      else await assertUniqueValues(collection, records);
    }
  }
  if (remaining?.size) throw stale();
  await validateRelease(collections, queued);
  return { collections, queues, queued };
}

function publishedCollections(collectionId?: string) {
  return (collectionId
    ? [getCollectionOrThrow(collectionId)]
    : siteCollectionRegistry().filter(({ id }) => isCollectionEnabled(id))).filter(c => hasPublishWorkflow(c) || (sharedCms() && c.id === MEDIA_LIBRARY));
}

/**
 * A preview holds the whole current queue plus at most one more saved record,
 * with the same checks as publishing. `queues` names only the real queue, so
 * the database can confirm that it hasn't changed. Other drafts stay out.
 */
export async function previewQueue(reviewed: ReviewedRecord[]) {
  reviewedVersions(reviewed);
  if (reviewed.length > 1) throw new CmsError("validation", "Preview one saved item at a time.");
  const [chosen] = reviewed;
  const collections = publishedCollections();
  if (chosen && !collections.some(c => c.id === chosen.collectionId && hasPublishWorkflow(c))) {
    throw new CmsError("validation", "This item has no website preview.");
  }
  const store = getDataStore();
  const queues: PublicationQueues = {};
  const queued = new Map<string, CmsRecord[]>();
  for (const collection of collections) {
    const { records } = await store.listRecords(collection, { publishStatus: "queued_to_publish" });
    queues[collection.tableName] = records.map(({ id, modifiedAt }) => ({ id, modifiedAt }));
    const included = [...records];
    if (chosen?.collectionId === collection.id) {
      const record = await store.getRecord(collection, chosen.id);
      if (!record || record.modifiedAt !== chosen.modifiedAt) {
        throw new CmsError("conflict", "This item changed. Refresh it before previewing.");
      }
      // The live version already stands for an unchanged published record.
      if (record.publishStatus !== "published" && !records.some(({ id }) => id === record.id)) included.push(record);
    }
    queued.set(collection.id, included);
    await validatePublishRecords(collection, included, "previewed");
    if (included.length) await assertUniqueValues(collection, included);
  }
  await validateRelease(collections, queued);
  return { collections, queues, queued };
}

/** Redirects, references and live slugs must still work once these records join the live content. */
async function validateRelease(collections: CmsCollection[], queued: Map<string, CmsRecord[]>) {
  const store = getDataStore();
  const [live, rules] = await Promise.all([
    sharedCms() ? { records: [] } : listPublishedRecords("articles", {}),
    store.listRecords(getCollectionOrThrow("redirect-rules"), {})
  ]);
  const articles = new Map(live.records.map((row) => [row.id, row]));
  for (const row of queued.get("articles") ?? []) articles.set(row.id, row);
  validateReleaseRedirects([...articles.values()], rules.records);
  await validatePublicationProjection(collections, queued, async id => {
    const collection = getCollectionOrThrow(id);
    // Operational product reviews point at live slugs but have no snapshots.
    return hasPublishWorkflow(collection)
      ? (await listPublishedRecords(id, {})).records
      : (await store.listRecords(collection, {})).records;
  }, (id, recordId) => store.getRecord(getCollectionOrThrow(id), recordId));
}

export async function publishQueued(collectionId?: string, reviewed?: ReviewedRecord[], scope?: "selected"): Promise<{ published: number; revision?: string; journalRebuildFailures?: JournalRebuildFailure[] }> {
  const { result, changed } = await siteWrite(() => publishOnce(collectionId, reviewed, scope));
  const journalRebuildFailures = await finishPublish(changed);
  return journalRebuildFailures.length ? { ...result, journalRebuildFailures } : result;
}

async function publishOnce(collectionId?: string, reviewed?: ReviewedRecord[], scope?: "selected") {
  const store = getDataStore();
  // Pin the live data used for dependency and uniqueness checks. The SQL
  // transaction compares this marker and all selected modification times.
  const liveRevision = store.publishReviewed
    ? await (await import("../publishing/revision.js")).readRevision() : undefined;
  const { collections, queues, queued } = await validatedQueue(collectionId, reviewed, scope);

  let result: { published: number; revision?: string };
  if (scope === "selected") {
    if (!store.publishSelected) throw new CmsError("unavailable", "This store cannot publish individual items.");
    result = await store.publishSelected(collections.filter(c => queues[c.tableName]?.length), queues, liveRevision);
  } else if (store.publishReviewed) {
    result = await store.publishReviewed(queues, liveRevision);
  } else {
    // Single-process development stores have no cross-table transaction.
    let published = 0;
    for (const collection of collections) published += await store.publishQueued(collection);
    result = { published };
  }

  const changed = result.published ? collections.filter(({ id }) => queued.get(id)?.length).map(({ id }) => id) : [];
  return { result, changed };
}

/** What follows once these collections went live: deleted files, and the websites that read this journal. */
export async function finishPublish(changed: string[]): Promise<JournalRebuildFailure[]> {
  // Files deleted before this publish are due once content read after it is
  // live. Stamped once the records are promoted, so a deployment that started
  // reading during the promotions doesn't count.
  const publishedAt = new Date().toISOString();
  await getDataStore().markFileDeletionsPublished(publishedAt).catch((error: unknown) => console.error("[cms] couldn’t mark deleted asset files as published; the next publish will", error));
  // With no site to rebuild, the content API serves the new snapshot now. In
  // workspaces its answers aren't cached, so this publish's deletes can go.
  // Elsewhere a CDN may serve an answer read up to s-maxage + stale-while-
  // revalidate ago, so only deletes published that long before can. With a
  // site, /api/deploy-status collects them once the rebuild is live.
  if (!deployHookConfigured() && !vercelProject()) {
    const cacheWindow = workspacesEnabled() ? 0 : CONTENT_CACHE_WINDOW_MS;
    await collectDeletedFilesQuietly(new Date(Date.parse(publishedAt) - cacheWindow).toISOString());
  }

  return rebuildJournalReaders(changed);
}

/**
 * Bulk status override for the selection toolbar ("Update items"). Only
 * `queued_to_publish`, `draft` and `not_published` are valid targets — `published` is
 * reached solely through `publishQueued` + a site deploy — and only
 * collections with a publish workflow can be queued at all.
 */
export async function setPublishStatus(collectionId: string, recordIds: string[], status: PublishStatus, report?: ReportJournalFailures): Promise<CmsRecord[]> {
  const { updated, withdrawn } = await siteWrite(() => setStatusOnce(collectionId, recordIds, status));
  if (withdrawn) await rebuildAfterWithdrawal(collectionId, report);
  return updated;
}

async function setStatusOnce(collectionId: string, recordIds: string[], status: PublishStatus) {
  const collection = assertWritable(getCollectionOrThrow(collectionId));

  if (!Array.isArray(recordIds) || recordIds.length === 0 || !recordIds.every((id) => typeof id === "string")) {
    throw new CmsError("validation", "recordIds must be a non-empty array of strings.");
  }
  if (recordIds.length > MAX_STATUS_RECORD_IDS) {
    throw new CmsError("validation", `Status updates are limited to ${MAX_STATUS_RECORD_IDS} records per request.`);
  }

  if (status === "published") {
    throw new CmsError(
      "validation",
      "Records are published by running publishQueued and deploying the site, not by setting status directly. Use 'queued_to_publish' to queue them first."
    );
  }
  if (!STATUS_TARGETS.includes(status)) {
    throw new CmsError("validation", "publishStatus must be 'queued_to_publish', 'draft', or 'not_published'.");
  }

  if (!hasPublishWorkflow(collection)) {
    throw new CmsError("validation", `${collection.label} has no publish workflow.`);
  }

  const store = getDataStore();
  const selectedRecords: CmsRecord[] = [];
  // Resolve every requested id before mutating any selection, including draft/unpublish actions.
  for (const recordId of new Set(recordIds)) {
    const record = await store.getRecord(collection, recordId);
    if (!record) throw new CmsError("not_found", `Unknown record: ${recordId}`);
    selectedRecords.push(record);
  }
  if (status === "queued_to_publish") {
    await validatePublishRecords(collection, selectedRecords, "queued");
    await assertUniqueValues(collection, selectedRecords);
  }

  const updated = await store.setPublishStatus(collection, recordIds, status);
  return { updated, withdrawn: status === "not_published" && selectedRecords.some(({ liveValues }) => liveValues) };
}
