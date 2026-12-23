import { resetEditorPassword } from "../../services/auth/editor-recovery.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";
import { limitRequest } from "../../services/request-limit.js";
import { agencyEnabled } from "../../services/workspaces.js";

export default withApi(["POST"], async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  if (!agencyEnabled()) throw new ApiError(400, "invalid_link", "Contact your workspace administrator.");
  const body = readJsonBody<{ token?: unknown; password?: unknown }>(request);
  await limitRequest(request, "editor-password", body?.token, 10, { agency: true, siteWide: false });
  ok(response, await resetEditorPassword(body?.token, body?.password));
});
