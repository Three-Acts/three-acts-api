import type { ImportRecordsBody } from "../../../../domains/cms-schema/index.js";
import { ApiError, ok, readJsonBody, withApi } from "../../../../services/http.js";
import { requireCollectionAccess } from "../../../../services/auth/operations.js";
import { assertInputFields, importRecords, importUpdates } from "../../../../services/cms/service.js";

const readStringParam = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * POST /api/cms/collections/:collectionId/import  body ImportRecordsBody -> CmsRecord[]
 * With `match`, the rows update the records they match instead -> ImportUpdateResult.
 */
export default withApi(["POST"], async (request, response) => {
  requireCollectionAccess(request);

  const collectionId = readStringParam(request.query.collectionId);
  if (!collectionId) {
    throw new ApiError(400, "invalid_query", "collectionId is required.");
  }

  const body = readJsonBody<ImportRecordsBody>(request);
  if (request.query.strictFields === "1") assertInputFields(collectionId, Array.isArray(body.rows) ? body.rows : []);
  if (body.match !== undefined) {
    if (body.restore !== undefined) throw new ApiError(400, "invalid_body", "A restore cannot update existing records.");
    if (typeof body.match !== "string" || !body.match) throw new ApiError(400, "invalid_body", "match must name a field.");
    ok(response, await importUpdates(collectionId, body.match, body.rows ?? []));
    return;
  }
  ok(response, await importRecords(collectionId, body.rows ?? [], {
    ...(body.restore !== undefined ? { restore: body.restore } : {}),
    ...(body.onExisting === "skip" ? { onExisting: "skip" } : {}),
    ...(body.downloadImages === true ? { downloadImages: true } : {})
  }));
}, "required");
