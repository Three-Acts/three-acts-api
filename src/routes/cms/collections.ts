import { ok, withApi } from "../../services/http.js";
import { requireAuth } from "../../services/auth.js";
import { listCollections } from "../../services/cms/service.js";

/** GET /api/cms/collections -> CmsCollectionSummary[] */
export default withApi(["GET"], async (request, response) => {
  requireAuth(request);
  ok(response, await listCollections());
}, "required");
