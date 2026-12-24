import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { checkBuild } from "../../services/agency/providers.js";
import { currentSite, managedHosting } from "../../services/workspaces.js";
import { withApi } from "../../services/http.js";
import { readStaging, requireStagingSecret } from "../../services/publishing/staging.js";

// Keep the build contract and one immutable revision. Stream rows in batches
// so the HTTP layer doesn't allocate another site-sized string.
function* arrayJson(rows: readonly unknown[]) {
  let buffer = "[";
  for (const [index, row] of rows.entries()) {
    buffer += (index ? "," : "") + JSON.stringify(row);
    if (buffer.length >= 64 * 1024) {
      yield buffer;
      buffer = "";
    }
  }
  yield buffer + "]";
}

function* buildJson({ collections, redirects, ...metadata }: Awaited<ReturnType<typeof readStaging>> & { productionUrl?: string }) {
  yield '{"ok":true,"data":' + JSON.stringify(metadata).slice(0, -1) + ',"redirects":';
  yield* arrayJson(redirects);
  yield ',"collections":{';
  let separator = "";
  for (const [key, rows] of Object.entries(collections)) {
    yield separator + JSON.stringify(key) + ":";
    yield* arrayJson(rows);
    separator = ",";
  }
  yield "}}}";
}

/** Server-to-server build only. A CMS session cannot read the snapshot. */
export default withApi(["GET"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  requireStagingSecret(request.headers["x-staging-secret"]);
  const snapshot = await readStaging();
  const host = managedHosting();
  if (host) await checkBuild(host, request.headers["x-staging-deployment"], snapshot.revision);
  // Read now rather than stored, so a new domain reaches the next staging build.
  const productionUrl = currentSite()?.siteUrl ?? host?.productionUrl;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  await pipeline(Readable.from(buildJson({ ...snapshot, productionUrl })), response);
}, "required");
