import type { SignUpRequest } from "../../domains/auth/index.js";
import { ok, readJsonBody, withApi } from "../../services/http.js";
import { signUp } from "../../services/auth/service.js";

/** POST /api/auth/sign-up  body SignUpRequest -> Session (scope "shop") */
export default withApi(["POST"], async (request, response) => {
  const body = readJsonBody<SignUpRequest>(request);
  ok(response, await signUp(body));
}, "required", "auth");
