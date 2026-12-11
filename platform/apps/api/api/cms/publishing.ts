import { ok, withApi } from "../_lib/http";
import { requireAuth } from "../_lib/auth";
import { getPublishing } from "../_lib/publishing/service";

/** GET /api/cms/publishing -> SitePublishing (staging address, custom domains, latest build) */
export default withApi(["GET"], async (request, response) => {
  requireAuth(request);
  ok(response, await getPublishing());
}, "required");
