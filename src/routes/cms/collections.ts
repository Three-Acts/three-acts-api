import { ok, withApi } from "../../services/http.js";
import { mayViewCollection } from "../../services/auth/operations.js";
import { requireAuth } from "../../services/auth.js";
import { listCollections } from "../../services/cms/service.js";

/** GET /api/cms/collections -> CmsCollectionSummary[] */
export default withApi(["GET"], async (request, response) => {
  const actor = requireAuth(request);
  ok(response, (await listCollections()).filter(({ id }) => mayViewCollection(id, actor)));
}, "required");
