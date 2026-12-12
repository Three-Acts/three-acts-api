import { deploymentRevision, verifyDeployments } from "../services/publishing/revision.js";
import { ok, readJsonBody, withApi } from "../services/http.js";
import { requireAuth } from "../services/auth.js";
import { deployHookConfigured, triggerDeploy } from "../services/vercel.js";

/**
 * POST /api/deploy — trigger a Vercel deploy hook to rebuild the static site
 * after content is published. Requires publish auth (see `requireAuth`).
 * Returns the initial job/state plus a baseline deployment id and trigger
 * timestamp; poll /api/deploy-status?after=<baselineDeploymentId>&since=<triggeredAt>
 * for progress on the deployment this call started specifically.
 */
export default withApi(["POST"], async (request, response) => {
  requireAuth(request);
  const body = readJsonBody<{ revision?: unknown }>(request);
  const revision = verifyDeployments() && deployHookConfigured() ? await deploymentRevision(body?.revision) : undefined;
  ok(response, { ...await triggerDeploy(), ...(revision ? { revision } : {}) });
}, "required");
