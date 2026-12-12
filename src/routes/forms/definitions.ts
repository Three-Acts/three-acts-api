import { resolveFormDefinition } from "../../services/forms/publication.js";
import { ok, withApi } from "../../services/http.js";

export default withApi(["GET"], async (request, response) => {
  ok(response, await resolveFormDefinition(request.query?.form));
}, "required", "forms");
