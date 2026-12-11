import { requireShopWriteOwner } from "../../services/shop/project-shop.js";
import { ok, readJsonBody, withApi } from "../../services/http.js";
import { setPasswordFromLink } from "../../services/people/service.js";

/**
 * POST /api/auth/password-reset  body { token, password } -> { updated: true }
 * The token comes from a reset or invite email sent from the CMS's People area.
 */
export default withApi(["POST"], async (request, response) => {
  requireShopWriteOwner();
  const body = readJsonBody<{ token?: unknown; password?: unknown }>(request);
  await setPasswordFromLink(body?.token, body?.password);
  ok(response, { updated: true });
}, "required", "auth");
