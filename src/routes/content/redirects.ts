import { ok, withApi } from "../../services/http.js";
import { findRecords } from "../../services/cms/service.js";
import { workspacesEnabled } from "../../services/workspaces.js";
import { publicRedirects } from "../../services/cms/redirects.js";

/**
 * GET /api/content/redirects -> { redirects: RedirectRule[] }
 *
 * Independent rules are visible here on save. The static site applies them
 * on rebuild, along with aliases from its published article snapshots.
 */
export default withApi(["GET"], async (_request, response) => {
  const records = await findRecords("redirect-rules", () => true);
  const redirects = publicRedirects(records);

  if (!workspacesEnabled()) response.setHeader("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
  ok(response, { redirects });
}, "required");
