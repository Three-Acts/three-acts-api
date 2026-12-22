import type { RestoreVersionBody } from "../../../../../../domains/cms-schema/index.js";
import { requireCollectionAccess } from "../../../../../../services/auth/operations.js";
import { listRecordVersions, restoreRecordVersion } from "../../../../../../services/cms/history.js";
import { ApiError, ok, readJsonBody, withApi } from "../../../../../../services/http.js";

/** GET prior versions, or POST an existing version ID to restore it as an edit. */
export default withApi(["GET", "POST"], async (request, response) => {
  requireCollectionAccess(request);
  const { collectionId, recordId, offset } = request.query;
  if (typeof collectionId !== "string" || typeof recordId !== "string" || !collectionId || !recordId) {
    throw new ApiError(400, "invalid_query", "Choose a collection and record.");
  }
  response.setHeader("Cache-Control", "private, no-store");
  if (request.method === "GET") {
    if (offset !== undefined && (typeof offset !== "string" || !/^\d+$/.test(offset))) {
      throw new ApiError(400, "invalid_query", "Use a valid history offset.");
    }
    ok(response, await listRecordVersions(collectionId, recordId, Number(offset ?? 0)));
    return;
  }
  const body = readJsonBody<RestoreVersionBody>(request);
  const record = await restoreRecordVersion(collectionId, recordId, body?.versionId, body?.expectedModifiedAt);
  ok(response, { record });
}, "required");
