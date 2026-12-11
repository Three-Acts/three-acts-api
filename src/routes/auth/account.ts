import type { UpdateAccountRequest } from "../../domains/auth/index.js";
import { ok, readJsonBody, withApi } from "../../services/http.js";
import { withActiveShopAuth } from "../../services/auth/sessions.js";
import { getAccount, updateAccount } from "../../services/auth/service.js";

/**
 * GET /api/auth/account -> { customer: Customer }  (shop session required)
 * PUT /api/auth/account  body UpdateAccountRequest -> { customer: Customer }
 */
export default withApi(["GET", "PUT"], async (request, response) => {
  await withActiveShopAuth(request, async (user) => {
    if (request.method === "GET") {
      ok(response, await getAccount(user));
      return;
    }

    const body = readJsonBody<UpdateAccountRequest>(request);
    ok(response, await updateAccount(user, body));
  });
}, "required", "auth");
