import { ok, withApi } from "../../services/http.js";
import { mayOperate } from "../../services/auth/operations.js";
import { requireAuth } from "../../services/auth.js";
import { getPublishing } from "../../services/publishing/service.js";

/** GET /api/cms/publishing -> SitePublishing (staging address, custom domains, latest build) */
export default withApi(["GET"], async (request, response) => {
  const actor = requireAuth(request);
  ok(response, { ...await getPublishing(), ...(!mayOperate(actor) ? { managesDomains: false } : {}) });
}, "required");
