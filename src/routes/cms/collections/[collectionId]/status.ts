import type { SetPublishStatusBody } from "../../../../domains/cms-schema/index.js";
import { ApiError, ok, readJsonBody, withApi } from "../../../../services/http.js";
import { requireCollectionAccess } from "../../../../services/auth/operations.js";
import { setPublishStatus } from "../../../../services/cms/service.js";
import { journalWrite } from "../../../../services/cms/journal-rebuild.js";

const readStringParam = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** POST /api/cms/collections/:collectionId/status  body SetPublishStatusBody -> CmsRecord[] */
export default withApi(["POST"], async (request, response) => {
  requireCollectionAccess(request);

  const collectionId = readStringParam(request.query.collectionId);
  if (!collectionId) {
    throw new ApiError(400, "invalid_query", "collectionId is required.");
  }

  const body = readJsonBody<SetPublishStatusBody>(request);
  ok(response, await journalWrite(request.query.journalDelivery, (report) =>
    setPublishStatus(collectionId, body.recordIds, body.publishStatus, report)));
}, "required");
