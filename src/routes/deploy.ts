import { deploymentRevision, verifyDeployments } from "../services/publishing/revision.js";
import { parseTarget } from "../services/publishing/targets.js";
import { requireEnvironment } from "../services/publishing/service.js";
import { readStaging } from "../services/publishing/staging.js";
import { ApiError, ok, readJsonBody, withApi } from "../services/http.js";
import { requireAuth } from "../services/auth.js";
import { deployHookConfigured, triggerDeploy } from "../services/vercel.js";

/**
 * GET /api/deploy?target=... — read the server time and expected revision
 * before sending a trigger, so a lost response can be checked by time.
 * POST /api/deploy — trigger a Vercel deployment to rebuild the static site
 * after content is published. Requires publish auth (see `requireAuth`).
 * Returns the initial job/state plus a baseline deployment id and trigger
 * timestamp; poll /api/deploy-status?after=<baselineDeploymentId>&since=<triggeredAt>
 * for progress on the deployment this call started specifically.
 */
export default withApi(["GET", "POST"], async (request, response) => {
  requireAuth(request);
  const prepare = request.method === "GET";
  const body = prepare ? request.query : readJsonBody<{ target?: unknown; revision?: unknown; version?: unknown }>(request);
  const target = parseTarget(body?.target);
  // A legacy prepare request only needs a timestamp if verification is off.
  const destination = target && (!prepare || verifyDeployments() || body.version !== undefined)
    ? await requireEnvironment(target, body.version) : null;
  let revision: string | undefined;
  if (target === "staging") {
    revision = (await readStaging()).revision;
    if (body.revision !== undefined && body.revision !== revision) {
      throw new ApiError(409, "publication_changed", "Staging changed. Review the latest queue before publishing.");
    }
  } else if (verifyDeployments() && (destination || deployHookConfigured())) {
    revision = await deploymentRevision(body?.revision, destination?.address);
  }
  const result = prepare ? { triggeredAt: new Date().toISOString() } : await triggerDeploy(target, destination?.git, revision);
  ok(response, { ...result, ...(revision ? { revision } : {}) });
}, "required");
