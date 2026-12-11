import { requireFormDefinition } from "../../services/forms/definitions.js";
import { ok, withApi } from "../../services/http.js";

export default withApi(["GET"], async (request, response) => {
  ok(response, requireFormDefinition(request.query?.form));
}, "required", "forms");
