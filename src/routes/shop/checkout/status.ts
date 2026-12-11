import { activeShopUser } from "../../../services/auth/sessions.js";
import { checkoutAttemptId, hostedCheckoutStatus } from "../../../services/finance/checkout.js";
import { ApiError, ok, withApi } from "../../../services/http.js";

export default withApi(["GET"], async (request, response) => {
  const user = await activeShopUser(request);
  if (!user && request.headers.authorization) {
    throw new ApiError(401, "unauthorized", "Sign in again to view this checkout.");
  }
  ok(response, await hostedCheckoutStatus(checkoutAttemptId(request.query.attempt), user, request.headers["idempotency-key"]));
}, "required");
