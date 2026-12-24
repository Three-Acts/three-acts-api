import { manageMembership } from "../../services/auth/membership.js";
import { ok, withApi } from "../../services/http.js";

export default withApi(["GET", "PATCH"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  ok(response, await manageMembership(request, false));
}, "required", "auth");
