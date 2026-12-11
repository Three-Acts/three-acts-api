import type { PublishBody } from "../../domains/cms-schema/index.js";
import { ok, readJsonBody, withApi } from "../../services/http.js";
import { requireAuth } from "../../services/auth.js";
import { publishQueued } from "../../services/cms/service.js";
import { agencyEnabled } from "../../services/workspaces.js";

/**
 * POST /api/cms/publish  body PublishBody -> { published: number }
 *
 * Publish step 1: flips every `queued_to_publish` record (optionally scoped
 * to one collection) to `published`. Triggering the site rebuild is a
 * separate step — see /api/deploy.
 */
export default withApi(["POST"], async (request, response) => {
  const user = requireAuth(request);
  const body = readJsonBody<PublishBody>(request);
  const result = await publishQueued(body.collectionId);
  if (agencyEnabled() && result.published > 0) {
    const { recordSitePublish } = await import("../../services/agency/service.js");
    await recordSitePublish(user.id);
  }
  ok(response, result);
}, "required");
