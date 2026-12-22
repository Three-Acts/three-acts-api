import { checkBuild } from "../../services/agency/providers.js";
import { currentSite, managedHosting } from "../../services/workspaces.js";
import { ok, withApi } from "../../services/http.js";
import { readStaging, requireStagingSecret } from "../../services/publishing/staging.js";

/** Server-to-server build only. A CMS session cannot read the snapshot. */
export default withApi(["GET"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  requireStagingSecret(request.headers["x-staging-secret"]);
  const snapshot = await readStaging();
  const host = managedHosting();
  if (host) await checkBuild(host, request.headers["x-staging-deployment"], snapshot.revision);
  // Read now rather than stored, so a new domain reaches the next staging build.
  const productionUrl = currentSite()?.siteUrl ?? host?.productionUrl;
  ok(response, { ...snapshot, ...(productionUrl && { productionUrl }) });
}, "required");
