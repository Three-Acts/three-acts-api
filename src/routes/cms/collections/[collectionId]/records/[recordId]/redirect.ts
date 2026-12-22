import type { SlugRedirectBody } from "../../../../../../domains/cms-schema/index.js";
import { requireCollectionAccess } from "../../../../../../services/auth/operations.js";
import { createSlugRedirect } from "../../../../../../services/cms/redirects.js";
import { ApiError, ok, readJsonBody, withApi } from "../../../../../../services/http.js";

export default withApi(["POST"], async (request, response) => {
  requireCollectionAccess(request);
  const { collectionId, recordId } = request.query;
  if (typeof collectionId !== "string" || typeof recordId !== "string" || !recordId) {
    throw new ApiError(400, "validation", "Choose a record first.");
  }
  ok(response, await createSlugRedirect(collectionId, recordId, readJsonBody<SlugRedirectBody>(request)));
}, "required");
