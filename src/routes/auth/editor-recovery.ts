import { hasEditorDelivery } from "../../services/auth/editor-mail.js";
import { requestEditorReset } from "../../services/auth/editor-recovery.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";
import { limitRequest } from "../../services/request-limit.js";
import { agencyEnabled } from "../../services/workspaces.js";

export default withApi(["POST"], async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  if (!agencyEnabled() || !hasEditorDelivery()) {
    throw new ApiError(503, "recovery_unavailable", "Contact your workspace administrator to reset your editor password.");
  }
  const email = readJsonBody<{ email?: unknown }>(request)?.email;
  await limitRequest(request, "editor-recovery", email, 5, { agency: true });
  await requestEditorReset(email);
  ok(response, { requested: true });
});
