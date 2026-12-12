import type { PrepareAssetUploadBody, UploadAssetBody } from "../../../../../domains/cms-schema/index.js";
import { ApiError, ok, readJsonBody, withApi } from "../../../../../services/http.js";
import { requireCollectionAccess } from "../../../../../services/auth/operations.js";
import { prepareAssetUpload, uploadAsset } from "../../../../../services/cms/service.js";

const readStringParam = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** POST /api/cms/collections/:collectionId/assets/:fieldKey reserves a direct upload or accepts legacy base64. */
export default withApi(["POST"], async (request, response) => {
  requireCollectionAccess(request);

  const collectionId = readStringParam(request.query.collectionId);
  const fieldKey = readStringParam(request.query.fieldKey);
  if (!collectionId || !fieldKey) {
    throw new ApiError(400, "invalid_query", "collectionId and fieldKey are required.");
  }

  const body = readJsonBody<UploadAssetBody | PrepareAssetUploadBody>(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_json", "Provide an asset upload object.");
  }
  if ("mode" in body) {
    if (body.mode !== "prepare") throw new ApiError(400, "invalid_json", "Unknown asset upload mode.");
    ok(response, await prepareAssetUpload(collectionId, fieldKey, body));
    return;
  }
  ok(response, await uploadAsset(collectionId, fieldKey, body));
}, "required");
