import { ok, withApi } from "../../services/http.js";
import { readStaging, requireStagingSecret } from "../../services/publishing/staging.js";

/** Server-to-server build only. A CMS session cannot read the snapshot. */
export default withApi(["GET"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  requireStagingSecret(request.headers["x-staging-secret"]);
  ok(response, await readStaging());
}, "required");
