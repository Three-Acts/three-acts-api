import { getCmsEditors } from "../../services/auth/config.js";
import { requireSubmissionReader } from "../../services/auth/operations.js";
import { authenticate } from "../../services/auth/sessions.js";
import { getSubmissionBrief } from "../../services/cms/service.js";
import { briefAccessConfigured } from "../../services/forms/briefs.js";
import { ApiError, ok, withApi } from "../../services/http.js";
import { agencyEnabled } from "../../services/workspaces.js";

export default withApi(["GET"], async (request, response) => {
  // Never accept a publishing token or the anonymous local editor fallback.
  if (authenticate(request)?.scope !== "cms") throw new ApiError(401, "unauthorized", "Sign in to download a brief.");
  const actor = requireSubmissionReader(request);
  if (!briefAccessConfigured() || (!agencyEnabled() && !getCmsEditors().some(({ email }) => email === actor.email.toLowerCase()))) {
    throw new ApiError(403, "forbidden", "You no longer have access to this brief.");
  }
  const id = request.query.recordId;
  const brief = typeof id === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id)
    ? await getSubmissionBrief(id) : null;
  if (!brief) throw new ApiError(404, "brief_not_found", "This project brief is no longer available.");
  response.setHeader("Cache-Control", "private, no-store");
  ok(response, brief);
}, "required", "forms");
