import { manageMembership } from "../../services/auth/membership.js";
import { ok, withApi } from "../../services/http.js";

export default withApi(["GET", "PUT"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  ok(response, await manageMembership(request, true));
}, "required", "auth");
