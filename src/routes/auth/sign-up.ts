import { limitRequest } from "../../services/request-limit.js";
import type { SignUpRequest } from "../../domains/auth/index.js";
import { ok, readJsonBody, withApi } from "../../services/http.js";
import { signUp } from "../../services/auth/service.js";

/** POST /api/auth/sign-up  body SignUpRequest -> Session (scope "shop") */
export default withApi(["POST"], async (request, response) => {
  const body = readJsonBody<SignUpRequest>(request);
  await limitRequest(request, "sign-up", body?.email, 8, { subjectCeiling: 80 });
  ok(response, await signUp(body));
}, "required", "auth");
