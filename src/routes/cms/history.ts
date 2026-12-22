import { hasPublishWorkflow } from "../../domains/cms-schema/index.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";
import { requireOperator } from "../../services/auth/operations.js";
import { sharedCms } from "../../services/workspaces.js";
import { sharedHistory } from "../../services/cms/shared-store.js";
import { getDataStore } from "../../services/cms/resolve-store.js";
import { fieldContract, parseSharedCollections, siteCollectionRegistry } from "../../services/cms/site-registry.js";
import { createRecord, saveRecord } from "../../services/cms/service.js";
import { restoreSite } from "../../services/cms/site-restore.js";

function invalid(): never {
  throw new ApiError(400, "validation", "Specify a valid publication, item and page range.");
}

const isRevision = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);

function identifier(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) invalid();
  return value;
}

function page(value: unknown, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value) || Number(value) < min || Number(value) > max) invalid();
  return Number(value);
}

/**
 * Lists published versions and what is in them. A POST for one item saves its
 * old values as a draft, through the usual validation and concurrency check.
 * A POST without an item publishes the whole version again.
 */
export default withApi(["GET", "POST"], async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  const actor = requireOperator(request, "history");
  if (!sharedCms()) throw new ApiError(404, "feature_disabled", "History requires the shared CMS.");
  const read = request.method === "GET";
  const input = read ? request.query : readJsonBody<Record<string, unknown>>(request);
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid();
  const { revision, expectedModifiedAt, confirm } = input;
  if (revision !== undefined && !isRevision(revision)) invalid();
  const collectionId = identifier(input.collectionId);
  const recordId = identifier(input.recordId);
  if ((recordId && !collectionId) || (collectionId && !revision)) invalid();
  const filter = { revision, collectionId, recordId };
  if (read) {
    ok(response, await sharedHistory({ ...filter, limit: page(input.limit, 25, 1, 100), offset: page(input.offset, 0, 0, 1000000) }));
    return;
  }
  if (!collectionId) {
    // Null when the website never went live.
    const { expectedRevision } = input;
    if (!revision || confirm !== true || !(expectedRevision === null || isRevision(expectedRevision))) invalid();
    const restored = await restoreSite(revision, expectedRevision);
    const { recordSitePublish } = await import("../../services/agency/service.js");
    await recordSitePublish(actor.id);
    ok(response, restored);
    return;
  }
  if (!revision || !collectionId || !recordId || confirm !== true ||
    !(expectedModifiedAt === null || (typeof expectedModifiedAt === "string" && expectedModifiedAt))) invalid();
  const collection = siteCollectionRegistry().find(c => c.id === collectionId);
  if (!collection || !hasPublishWorkflow(collection)) {
    throw new ApiError(400, "validation", "Restore only to an existing editorial collection.");
  }
  const snapshot = await sharedHistory({ ...filter, limit: 1, offset: 0 });
  const item = snapshot.records?.find(r => r.collection === collectionId && r.id === recordId);
  if (!item) throw new ApiError(404, "not_found", "Item not found in this publication.");
  if (collectionId.startsWith("custom-")) {
    const original = parseSharedCollections(JSON.stringify(snapshot.collections)).find(c => c.id === collectionId);
    const contracts = (fields: typeof collection.fields) => JSON.stringify(fields.map(fieldContract));
    if (!original || contracts(original.fields) !== contracts(collection.fields)) {
      throw new ApiError(409, "schema_changed", "The collection changed. Review the old values and copy compatible fields manually.");
    }
  }
  const existing = await getDataStore().getRecord(collection, recordId);
  if (expectedModifiedAt === null && !existing) {
    ok(response, await createRecord(collectionId, item.values));
    return;
  }
  if (!existing || expectedModifiedAt !== existing.modifiedAt) {
    throw new ApiError(409, "conflict", "Reload the current item before restoring.");
  }
  ok(response, await saveRecord(collectionId, recordId, { ...existing, values: item.values, publishStatus: "draft" }, expectedModifiedAt));
}, "required");
