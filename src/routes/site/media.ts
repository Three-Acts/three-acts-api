import { sharedStore } from "../../services/cms/shared-store.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";
import { sharedCms, siteKey } from "../../services/workspaces.js";

// Read-only batch lookup. Return only approved replacements for the exact
// object keys the website already knows, never a browsable media catalogue.
export default withApi(["POST"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  const paths = readJsonBody<{ paths: string[] }>(request)?.paths;
  if (!Array.isArray(paths) || !paths.length || paths.length > 100 ||
      paths.some(path => typeof path !== "string" || !path.startsWith("/") || path.length > 1024)) {
    throw new ApiError(400, "validation", "Provide up to 100 media paths.");
  }
  const { files, revision } = sharedCms() ? await sharedStore().replacements() : { files: {} as Record<string, string>, revision: undefined };
  ok(response, { site: siteKey(), revision, files: Object.fromEntries(paths.filter(path => Object.hasOwn(files, path)).map(path => [path, files[path]])) });
}, "required");
