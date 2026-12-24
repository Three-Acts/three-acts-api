import { readMemberAccess } from "../../../services/auth/membership.js";
import { ok, withApi } from "../../../services/http.js";

export default withApi(["GET"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  ok(response, await readMemberAccess(request, true));
}, "required", "auth");
