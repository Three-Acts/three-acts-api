import { publishedCollectionQuery } from "../../../../_lib/cms/public-content";
import { listProjectPublishedRecords } from "../../../../_lib/cms/project-content";
import { ok, withApi } from "../../../../_lib/http";

/** Published-only records from an explicitly configured site in the requested project. */
export default withApi(["GET"], async (request, response) => {
  const { collectionId, options } = publishedCollectionQuery(request);
  ok(response, await listProjectPublishedRecords(collectionId, options));
}, "required");
