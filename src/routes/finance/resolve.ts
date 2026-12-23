import type { ResolvePaymentRequest, ResolvePaymentResponse } from "../../contracts/site-contract.js";
import { checkoutAttemptId, hostedCheckout } from "../../services/finance/checkout.js";
import { requireFinanceAdministrator } from "../../services/finance/recovery-auth.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";

/** The two decisions about a payment that only a person can make, so no service credential can. */
export default withApi(["POST"], async (request, response) => {
  const actor = requireFinanceAdministrator(request);
  const body = readJsonBody<Partial<Record<keyof ResolvePaymentRequest, unknown>>>(request);
  const attemptId = checkoutAttemptId(body?.attemptId);
  const checkout = hostedCheckout();
  let result: ResolvePaymentResponse;
  if (body.action === "close_unpaid") result = await checkout.close(attemptId, actor);
  else if (body.action === "late_payment_handled") result = await checkout.handleLatePayment(attemptId, actor);
  else throw new ApiError(400, "invalid_payment_action", "Choose close_unpaid or late_payment_handled.");
  ok(response, result);
}, "required");
