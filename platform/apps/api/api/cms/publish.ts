import type { PublishBody } from "@three-acts/cms-schema";
import { ok, readJsonBody, withApi } from "../_lib/http";
import { requireAuth } from "../_lib/auth";
import { publishQueued } from "../_lib/cms/service";
import { agencyEnabled } from "../_lib/workspaces";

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
    const { recordSitePublish } = await import("../_lib/agency/service");
    await recordSitePublish(user.id);
  }
  ok(response, result);
}, "required");
