import { ok, withApi } from "../../../_lib/http";
import { listPublishedRecords } from "../../../_lib/cms/service";
import { publishedCollectionQuery } from "../../../_lib/cms/public-content";
import { hasSiteFeatureConfiguration } from "../../../_lib/features";
import { workspacesEnabled } from "../../../_lib/workspaces";

/** Published site snapshots are public and exclude operational collections. */
export default withApi(["GET"], async (request, response) => {
  const { collectionId, options } = publishedCollectionQuery(request);
  const data = await listPublishedRecords(collectionId, options);
  if (!workspacesEnabled() && !hasSiteFeatureConfiguration()) {
    response.setHeader("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
  }
  ok(response, data);
}, "required");
