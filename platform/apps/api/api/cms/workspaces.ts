import { authenticate } from "../_lib/auth/sessions";
import { ApiError, ok, withApi } from "../_lib/http";
import { agencyEnabled, editorWorkspaces } from "../_lib/workspaces";

/**
 * GET /api/cms/workspaces -> the workspaces the signed-in person can open.
 * With the agency store on this is the agency directory (same shape plus
 * role, member count and capabilities); otherwise `CMS_WORKSPACES`.
 */
export default withApi(["GET"], async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  if (agencyEnabled()) {
    const [{ requireAgencyPerson }, { directoryView }] = await Promise.all([import("../_lib/agency/service"), import("@three-acts/agency")]);
    const { doc, person } = await requireAgencyPerson(request);
    ok(response, directoryView(doc, person.id));
    return;
  }
  const user = authenticate(request);
  if (user?.scope !== "cms") throw new ApiError(401, "unauthorized", "Sign in required.");
  ok(response, editorWorkspaces(user.email));
});
