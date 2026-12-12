import { ok, withApi } from "../../services/http.js";
import { findRecords } from "../../services/cms/service.js";
import { workspacesEnabled } from "../../services/workspaces.js";
import { publicRedirects } from "../../services/cms/redirects.js";

/**
 * GET /api/content/redirects -> { redirects: RedirectRule[] }
 *
 * Public (no bearer token): the web build loads this into Astro's redirect
 * config. `redirect-rules` is a `data`-mode collection (no publish workflow),
 * so every record is live the moment an editor saves it — this returns all
 * of them, not just "published" ones (that status doesn't apply here).
 */
export default withApi(["GET"], async (_request, response) => {
  const records = await findRecords("redirect-rules", () => true);
  const redirects = publicRedirects(records);

  if (!workspacesEnabled()) response.setHeader("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
  ok(response, { redirects });
}, "required");
