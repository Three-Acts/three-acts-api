import { parseTarget, stagingLive } from "../services/publishing/targets.js";
import { requireDestination } from "../services/publishing/service.js";
import { verifiedLiveSince, verifyDeployments } from "../services/publishing/revision.js";
import { ApiError, ok, withApi } from "../services/http.js";
import { requireAuth } from "../services/auth.js";
import { getDeploymentStatus, getLiveDeploymentCreatedAt } from "../services/vercel.js";
import { collectDeletedFilesQuietly } from "../services/cms/service.js";

const DEPLOYMENT_ID_PATTERN = /^dpl_[A-Za-z0-9]+$/;

const readStringParam = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/**
 * GET /api/deploy-status[?id=<deploymentId>] — return that deployment's state.
 * GET /api/deploy-status[?after=<deploymentId>][&since=<isoDate>] — return the
 * newest production deployment after the given baseline (see /api/deploy's
 * `baselineDeploymentId`/`triggeredAt`), or `{ state: "pending" }` if it
 * hasn't registered yet.
 * GET /api/deploy-status — the project's latest production deployment.
 *
 * Requires publish auth (see `requireAuth`).
 *
 * Once a lookup reports READY (the end of a publish or rebuild, whichever
 * way it's asked), stored files of deleted assets are deleted when a publish
 * after the delete started before the deployment every production domain
 * serves now was made (`collectDeletedFiles`).
 */
export default withApi(["GET"], async (request, response) => {
  requireAuth(request);

  const id = readStringParam(request.query.id);
  const after = readStringParam(request.query.after);
  const since = readStringParam(request.query.since);

  if (after !== undefined && !DEPLOYMENT_ID_PATTERN.test(after)) {
    throw new ApiError(400, "invalid_query", "after must look like a Vercel deployment id (dpl_...).");
  }

  if (since !== undefined && Number.isNaN(Date.parse(since))) {
    throw new ApiError(400, "invalid_query", "since must be a valid date.");
  }

  const target = request.query.target === undefined ? undefined : parseTarget(request.query.target);
  const status = await getDeploymentStatus({ id, after, since, target });
  if (target === "staging") {
    if (status.state === "READY" && !await stagingLive(status.id, request.query.revision, await requireDestination(target))) {
      ok(response, { state: "pending", id: status.id, message: "Waiting for this version on staging." });
      return;
    }
    // Staging must never acknowledge a live release or collect any live assets.
    ok(response, status);
    return;
  }
  if (status.state === "READY") {
    const verify = verifyDeployments();
    const liveSince = verify
      ? await verifiedLiveSince(status.id, readStringParam(request.query.revision), {
          address: target ? await requireDestination(target) : undefined
        })
      : await getLiveDeploymentCreatedAt();
    if (verify && !liveSince) {
      ok(response, { state: "pending", id: status.id, message: "Waiting to confirm the published revision on the live site." });
      return;
    }
    if (liveSince) await collectDeletedFilesQuietly(liveSince);
  }
  ok(response, status);
}, "required");
