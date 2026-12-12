import { authenticate, requireCmsAuth } from "../../services/auth/sessions.js";
import { renderDraftPreview } from "../../services/cms/draft-preview.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";

/** A signed-in editor can preview saved changes. Automation tokens cannot export drafts. */
export default withApi(["POST"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("X-Robots-Tag", "noindex, nofollow");
  response.setHeader("X-Content-Type-Options", "nosniff");
  if (authenticate(request)?.scope !== "cms") {
    throw new ApiError(401, "unauthorized", "Sign in to preview this website.");
  }
  const editor = requireCmsAuth(request);
  ok(response, await renderDraftPreview(request, editor, readJsonBody<unknown>(request)));
}, "required");
