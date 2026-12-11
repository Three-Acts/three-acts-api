import type { SignInRequest } from "../../domains/auth/index.js";
import { ok, readJsonBody, withApi } from "../../services/http.js";
import { signIn } from "../../services/auth/service.js";

/** POST /api/auth/sign-in  body SignInRequest ({ email, password, scope? }) -> Session */
export default withApi(["POST"], async (request, response) => {
  const body = readJsonBody<SignInRequest>(request);
  ok(response, await signIn(body));
}, "optional");
