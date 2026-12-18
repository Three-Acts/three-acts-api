import { deploymentRevision, verifyDeployments } from "../services/publishing/revision.js";
import { parseTarget } from "../services/publishing/targets.js";
import { requireEnvironment } from "../services/publishing/service.js";
import { readStaging } from "../services/publishing/staging.js";
import { ApiError, ok, readJsonBody, withApi } from "../services/http.js";
import { requireAuth } from "../services/auth.js";
import { deployHookConfigured, triggerDeploy } from "../services/vercel.js";

/**
 * POST /api/deploy — trigger a Vercel build to rebuild the static site
 * after content is published. Requires publish auth (see `requireAuth`).
 * Returns the initial job/state plus a baseline deployment id and trigger
 * timestamp; poll /api/deploy-status?after=<baselineDeploymentId>&since=<triggeredAt>
 * for progress on the deployment this call started specifically.
 */
export default withApi(["POST"], async (request, response) => {
  requireAuth(request);
  const body = readJsonBody<{ target?: unknown; revision?: unknown; version?: unknown }>(request);
  const target = parseTarget(body?.target);
  const destination = target ? await requireEnvironment(target, body.version) : null;
  if (target === "staging") {
    const { revision } = await readStaging();
    if (body.revision !== undefined && body.revision !== revision) {
      throw new ApiError(409, "publication_changed", "Staging changed. Review the latest queue before publishing.");
    }
    ok(response, { ...await triggerDeploy(target, destination?.git), revision });
    return;
  }
  const revision = verifyDeployments() && (destination || deployHookConfigured()) ? await deploymentRevision(body?.revision, destination?.address) : undefined;
  ok(response, { ...await triggerDeploy(target, destination?.git), ...(revision ? { revision } : {}) });
}, "required");
