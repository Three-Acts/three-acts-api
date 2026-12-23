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
  // 5 emails to one person from one address every 10 minutes, so a stranger there can't use up
  // the owner's, and 10 from all addresses together, so nobody can flood their inbox.
  await limitRequest(request, "editor-recovery", email, 5, { agency: true, subjectCeiling: 10 });
  await requestEditorReset(email);
  ok(response, { requested: true });
});
