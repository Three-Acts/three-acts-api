import { mayManageSubmissions } from "../../services/auth/operations.js";
import { requireCmsAuth } from "../../services/auth/sessions.js";
import { formBuilderId, publishChoice, resolveFormDefinition } from "../../services/forms/publication.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";

export default withApi(["GET", "POST"], async (request, response) => {
  if (!mayManageSubmissions(requireCmsAuth(request))) {
    throw new ApiError(403, "forbidden", "A site administrator is required.");
  }
  const id = formBuilderId();
  if (!id) throw new ApiError(404, "form_not_found", "Form editing is unavailable.");
  ok(response, request.method === "GET" ? await resolveFormDefinition(id) : await publishChoice(readJsonBody(request)));
}, "required", "forms");
