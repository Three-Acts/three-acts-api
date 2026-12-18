import { CmsError } from "../../../domains/cms-schema/index.js";
import { requireCmsAuth } from "../../../services/auth/sessions.js";
import { assetUses } from "../../../services/cms/asset-uses.js";
import { listRecords } from "../../../services/cms/service.js";
import { ok, readJsonBody, withApi } from "../../../services/http.js";

/** Only accept IDs of files in this site's library. Never search for an arbitrary URL. */
export default withApi(["POST"], async (request, response) => {
  requireCmsAuth(request);
  response.setHeader("Cache-Control", "private, no-store");
  const body = readJsonBody<{ ids: string[] }>(request);
  if (!Array.isArray(body?.ids) || !body.ids.length || body.ids.length > 100 ||
      body.ids.some(id => typeof id !== "string" || !id)) {
    throw new CmsError("validation", "Choose up to 100 assets to check.");
  }
  const ids = new Set(body.ids);
  const { records } = await listRecords("media-library", {});
  const assets = records.filter(row => ids.has(row.id));
  if (assets.length !== ids.size) throw new CmsError("not_found", "An asset changed. Reload and check again.");
  const urls = assets.flatMap(row => typeof row.values.file === "string" ? [row.values.file] : []);
  ok(response, { uses: await assetUses(urls), complete: true });
}, "required");
