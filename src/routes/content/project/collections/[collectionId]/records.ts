import { publishedCollectionQuery } from "../../../../../services/cms/public-content.js";
import { listProjectPublishedRecords } from "../../../../../services/cms/project-content.js";
import { ok, withApi } from "../../../../../services/http.js";

/** Published-only records from an explicitly configured site in the requested project. */
export default withApi(["GET"], async (request, response) => {
  const { collectionId, options } = publishedCollectionQuery(request);
  ok(response, await listProjectPublishedRecords(collectionId, options));
}, "required");
