import type { SaveRecordBody } from "../../../../../domains/cms-schema/index.js";
import { ApiError, ok, readJsonBody, withApi } from "../../../../../services/http.js";
import { requireCollectionAccess, requireSubmissionReader } from "../../../../../services/auth/operations.js";
import { assertInputFields, deleteRecord, getRecord, markSubmissionRead, saveRecord } from "../../../../../services/cms/service.js";
import { journalWrite } from "../../../../../services/cms/journal-rebuild.js";

const readStringParam = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * GET    /api/cms/collections/:collectionId/records/:recordId -> CmsRecord
 * PUT    /api/cms/collections/:collectionId/records/:recordId  body SaveRecordBody -> CmsRecord (409 on conflict)
 * DELETE /api/cms/collections/:collectionId/records/:recordId -> { deleted: true }
 */
export default withApi(["GET", "PUT", "DELETE", "POST"], async (request, response) => {
  const markingRead = request.method === "POST" && request.query.collectionId === "form-submissions";
  if (markingRead) requireSubmissionReader(request);
  else requireCollectionAccess(request);
  const collectionId = readStringParam(request.query.collectionId);
  const recordId = readStringParam(request.query.recordId);
  if (!collectionId || !recordId) {
    throw new ApiError(400, "invalid_query", "collectionId and recordId are required.");
  }

  if (collectionId === "form-submissions") response.setHeader("Cache-Control", "no-store");
  if (request.method === "POST") {
    if (!markingRead || readJsonBody<{ action?: unknown }>(request)?.action !== "mark-read") {
      throw new ApiError(400, "validation", "Unknown record action.");
    }
    ok(response, await markSubmissionRead(recordId));
    return;
  }

  if (request.method === "GET") {
    ok(response, await getRecord(collectionId, recordId));
    return;
  }

  if (request.method === "DELETE") {
    if (request.query.expectedModifiedAt !== undefined &&
      (await getRecord(collectionId, recordId)).modifiedAt !== request.query.expectedModifiedAt) {
      throw new ApiError(409, "conflict", "Reload the item before deleting it.");
    }
    ok(response, await journalWrite(request.query.journalDelivery, async (report) => {
      await deleteRecord(collectionId, recordId, report, { refuseReferenced: request.query.referenceCheck === "1" });
      return { deleted: true };
    }));
    return;
  }

  const body = readJsonBody<SaveRecordBody>(request);
  if (request.query.strictFields === "1") assertInputFields(collectionId, [body.record?.values]);
  if (!body.record) {
    throw new ApiError(400, "validation", "record is required.");
  }

  ok(response, await journalWrite(request.query.journalDelivery, (report) =>
    saveRecord(collectionId, recordId, body.record, body.expectedModifiedAt, report)));
}, "required");
