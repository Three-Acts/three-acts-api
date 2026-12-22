import { requireFinanceOperator } from "../../services/finance/recovery-auth.js";
import { checkoutAttemptId, hostedCheckout } from "../../services/finance/checkout.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";

export default withApi(["POST"], async (request, response) => {
  requireFinanceOperator(request);
  const body = readJsonBody<{ attemptId?: unknown; providerReference?: unknown }>(request);
  const providerReference = body?.providerReference;
  if (providerReference !== undefined && typeof providerReference !== "string") {
    throw new ApiError(400, "invalid_payment_reference", "The payment reference was not valid.");
  }
  ok(response, await hostedCheckout().reconcile(checkoutAttemptId(body?.attemptId), providerReference));
}, "required");
