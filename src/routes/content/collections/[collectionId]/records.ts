import { ok, withApi } from "../../../../services/http.js";
import { listPublishedRecords } from "../../../../services/cms/service.js";
import { publishedCollectionQuery } from "../../../../services/cms/public-content.js";
import { hasSiteFeatureConfiguration } from "../../../../services/features.js";
import { workspacesEnabled } from "../../../../services/workspaces.js";

/** Published site snapshots are public and exclude operational collections. */
export default withApi(["GET"], async (request, response) => {
  const { collectionId, options } = publishedCollectionQuery(request);
  const data = await listPublishedRecords(collectionId, options);
  if (!workspacesEnabled() && !hasSiteFeatureConfiguration()) {
    response.setHeader("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
  }
  ok(response, data);
}, "required");
