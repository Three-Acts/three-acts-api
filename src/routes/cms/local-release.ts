import type { LocalReleaseAction } from "../../domains/cms-schema/index.js";
import { requireAuth } from "../../services/auth.js";
import { ok, readJsonBody, withApi } from "../../services/http.js";
import { localScheduler } from "../../services/publishing/local-release.js";

export default withApi(["GET", "POST"], async (request, response) => {
  const actor = requireAuth(request);
  const command = request.method === "POST" ? readJsonBody<LocalReleaseAction>(request) : undefined;
  ok(response, await localScheduler(actor).request(actor, command));
}, "required");
