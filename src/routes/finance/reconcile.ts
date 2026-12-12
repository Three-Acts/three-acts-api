import { requireFinanceOperator } from "../../services/finance/recovery-auth.js";
import { checkoutAttemptId, reconcileHostedCheckout } from "../../services/finance/checkout.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";

export default withApi(["POST"], async (request, response) => {
  requireFinanceOperator(request);
  const body = readJsonBody<{ attemptId?: unknown; providerReference?: unknown }>(request);
  const providerReference = body?.providerReference;
  if (providerReference !== undefined && (typeof providerReference !== "string" || !providerReference || providerReference.length > 255)) {
    throw new ApiError(400, "invalid_payment_reference", "The payment reference was not valid.");
  }
  ok(response, await reconcileHostedCheckout(checkoutAttemptId(body?.attemptId), providerReference));
}, "required");
