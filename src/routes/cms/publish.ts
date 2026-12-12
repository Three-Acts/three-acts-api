import type { PublishBody } from "../../domains/cms-schema/index.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";
import { requireAuth } from "../../services/auth.js";
import { publishQueued } from "../../services/cms/service.js";
import { agencyEnabled, isHosted } from "../../services/workspaces.js";

/**
 * POST /api/cms/publish  body PublishBody -> { published: number, revision?: string }
 *
 * Publish step 1: flips every `queued_to_publish` record (optionally scoped
 * to one collection) to `published`. Triggering the site rebuild is a
 * separate step — see /api/deploy.
 */
export default withApi(["POST"], async (request, response) => {
  const user = requireAuth(request);
  const body = readJsonBody<PublishBody>(request);
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      (body.collectionId !== undefined && (typeof body.collectionId !== "string" || !body.collectionId.trim()))) {
    throw new ApiError(400, "validation", "Choose a collection or publish the whole reviewed queue.");
  }
  if (isHosted() && body.reviewed === undefined) {
    throw new ApiError(409, "conflict", "Review the current queue in the latest version of Source before publishing.");
  }
  const result = await publishQueued(body.collectionId, body.reviewed);
  if (agencyEnabled() && result.published > 0) {
    const { recordSitePublish } = await import("../../services/agency/service.js");
    await recordSitePublish(user.id);
  }
  ok(response, result);
}, "required");
