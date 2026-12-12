import type { PublishBody } from "../../domains/cms-schema/index.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";
import { requireAuth } from "../../services/auth.js";
import { publishQueued } from "../../services/cms/service.js";
import { reconcileLocalSchedule } from "../../services/publishing/local-release.js";
import { requireDestination } from "../../services/publishing/service.js";
import { stageReviewed } from "../../services/publishing/staging.js";
import { parseTarget } from "../../services/publishing/targets.js";
import { agencyEnabled, isHosted } from "../../services/workspaces.js";

/**
 * POST /api/cms/publish  body PublishBody -> { published: number, revision?: string }
 *
 * Staging copies the reviewed queue into its own snapshot. Production promotes
 * the queue. The matching site rebuild is a separate step in /api/deploy.
 */
export default withApi(["POST"], async (request, response) => {
  const user = requireAuth(request);
  const body = readJsonBody<PublishBody>(request);
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      (body.collectionId !== undefined && (typeof body.collectionId !== "string" || !body.collectionId.trim()))) {
    throw new ApiError(400, "validation", "Choose a collection or publish the whole reviewed queue.");
  }
  const target = parseTarget(body.target);
  if ((target || isHosted()) && body.reviewed === undefined) {
    throw new ApiError(409, "conflict", "Review the current queue in the latest version of Source before publishing.");
  }
  if (target) await requireDestination(target);
  if (target === "staging") {
    if (body.collectionId || !Array.isArray(body.reviewed)) throw new ApiError(400, "validation", "Review all queued items before staging.");
    ok(response, await stageReviewed(body.reviewed));
    return;
  }
  const result = await publishQueued(body.collectionId, body.reviewed);
  if (!target && result.published) reconcileLocalSchedule();
  if (agencyEnabled() && result.published > 0) {
    const { recordSitePublish } = await import("../../services/agency/service.js");
    await recordSitePublish(user.id);
  }
  ok(response, result);
}, "required");
