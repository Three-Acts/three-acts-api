import { ok, withApi } from "../../services/http.js";
import { requireAuth } from "../../services/auth.js";
import { getPublishing } from "../../services/publishing/service.js";

/** GET /api/cms/publishing -> SitePublishing (staging address, custom domains, latest build) */
export default withApi(["GET"], async (request, response) => {
  requireAuth(request);
  ok(response, await getPublishing());
}, "required");
