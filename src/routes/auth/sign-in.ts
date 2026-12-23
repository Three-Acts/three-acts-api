import { limitRequest } from "../../services/request-limit.js";
import type { SignInRequest } from "../../domains/auth/index.js";
import { ok, readJsonBody, withApi } from "../../services/http.js";
import { signIn } from "../../services/auth/service.js";

/** POST /api/auth/sign-in  body SignInRequest ({ email, password, scope? }) -> Session */
export default withApi(["POST"], async (request, response) => {
  const body = readJsonBody<SignInRequest>(request);
  // 15 guesses at an account from one address every 10 minutes, 150 from all addresses together.
  await limitRequest(request, "sign-in", body?.email, 15, { agency: body?.scope === "cms", subjectCeiling: 150, siteWide: false });
  ok(response, await signIn(body));
}, "optional");
