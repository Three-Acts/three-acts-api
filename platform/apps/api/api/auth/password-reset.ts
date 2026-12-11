import { ok, readJsonBody, withApi } from "../_lib/http";
import { setPasswordFromLink } from "../_lib/people/service";

/**
 * POST /api/auth/password-reset  body { token, password } -> { updated: true }
 * The token comes from a reset or invite email sent from the CMS's People area.
 */
export default withApi(["POST"], async (request, response) => {
  const body = readJsonBody<{ token?: unknown; password?: unknown }>(request);
  await setPasswordFromLink(body?.token, body?.password);
  ok(response, { updated: true });
}, "required", "auth");
