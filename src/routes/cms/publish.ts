import type { PublishBody } from "../../domains/cms-schema/index.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";
import { requireAuth } from "../../services/auth.js";
import { publishQueued } from "../../services/cms/service.js";
import { reconcileLocalSchedule } from "../../services/publishing/local-release.js";
import { requireDestination } from "../../services/publishing/service.js";
import { stagePreview, stageReviewed } from "../../services/publishing/staging.js";
import { parseTarget } from "../../services/publishing/targets.js";
import { agencyEnabled, isHosted } from "../../services/workspaces.js";

/**
 * POST /api/cms/publish  body PublishBody -> { published: number, revision?: string }
 *
 * By default the review must match the whole queue. An explicit selected
 * review names only the saved drafts or queued versions to promote.
 * `preview: true` puts the queue and one chosen record on staging only.
 * The matching site rebuild is a separate step in /api/deploy.
 */
export default withApi(["POST"], async (request, response) => {
  const user = requireAuth(request);
  const body = readJsonBody<PublishBody>(request);
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      (body.collectionId !== undefined && (typeof body.collectionId !== "string" || !body.collectionId.trim()))) {
    throw new ApiError(400, "validation", "Choose a collection or publish the whole reviewed queue.");
  }
  if (body.scope !== undefined && body.scope !== "selected") {
    throw new ApiError(400, "validation", "Choose a valid publishing scope.");
  }
  const target = parseTarget(body.target);
  if (body.preview !== undefined) {
    if (body.preview !== true || target !== "staging" || body.scope !== undefined || body.collectionId !== undefined ||
        !Array.isArray(body.reviewed) || typeof body.version !== "string" || !body.version) {
      throw new ApiError(400, "validation", "A preview needs the staging destination, its version and up to one reviewed item.");
    }
    await requireDestination(target, body.version);
    ok(response, await stagePreview(body.reviewed));
    return;
  }
  if (body.scope === "selected" && (!target || typeof body.version !== "string" || !body.version)) {
    throw new ApiError(400, "validation", "Review the destination before publishing selected items.");
  }
  if ((target || isHosted()) && body.reviewed === undefined) {
    throw new ApiError(409, "conflict", "Review the current queue in the latest version of Source before publishing.");
  }
  if (target) await requireDestination(target, body.version);
  if (target === "staging") {
    if (body.collectionId || !Array.isArray(body.reviewed)) throw new ApiError(400, "validation", "Review all queued items before staging.");
    ok(response, await stageReviewed(body.reviewed, body.scope));
    return;
  }
  const result = await publishQueued(body.collectionId, body.reviewed, body.scope);
  if (!target && result.published) reconcileLocalSchedule();
  if (agencyEnabled() && result.published > 0) {
    const { recordSitePublish } = await import("../../services/agency/service.js");
    await recordSitePublish(user.id);
  }
  ok(response, result);
}, "required");
