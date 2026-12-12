import { ok, withApi } from "../../services/http.js";
import { mayOperate } from "../../services/auth/operations.js";
import { requireAuth } from "../../services/auth.js";
import { localScheduleAvailable } from "../../services/publishing/local-release.js";
import { getPublishing } from "../../services/publishing/service.js";
import { domainSettings } from "../../services/publishing/domain-address.js";

/** GET /api/cms/publishing -> SitePublishing (staging address, custom domains, latest build) */
export default withApi(["GET"], async (request, response) => {
  const actor = requireAuth(request);
  const info = await getPublishing();
  ok(response, {
    ...info,
    ...(localScheduleAvailable(actor) ? { localSchedule: true } : {}),
    ...(!mayOperate(actor) ? { managesDomains: false } : info.connected ? { domainSettings: domainSettings() } : {})
  });
}, "required");
