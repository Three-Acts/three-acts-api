import { activeShopUser } from "../../services/auth/sessions.js";
import { hostedCheckout, websitePaymentsSelected } from "../../services/finance/checkout.js";
import { ApiError, json, readJsonBody, withApi } from "../../services/http.js";
import { limitDiscountGuesses } from "../../services/request-limit.js";
import { checkout, prepareHostedCheckout, validateCheckout } from "../../services/shop/checkout.js";
import { requireShopWriteOwner } from "../../services/shop/project-shop.js";

export default withApi(["POST"], async (request, response) => {
  await requireShopWriteOwner();
  const input = validateCheckout(readJsonBody<unknown>(request));
  const hosted = websitePaymentsSelected();
  const idempotencyKey = request.headers["idempotency-key"];
  const simulation = typeof idempotencyKey === "string" && idempotencyKey.startsWith("simulated:");
  if (idempotencyKey !== undefined && (hosted ? simulation : !simulation)) {
    throw new ApiError(409, "payment_mode_changed", "The site’s payment mode changed. Refresh checkout before trying again.");
  }
  const user = await activeShopUser(request);
  if (!user && request.headers.authorization) {
    throw new ApiError(401, "unauthorized", "Sign in again to continue the checkout.");
  }

  // Only new attempts: refusing a retry would push the shopper into starting a second payment.
  // Removing the code would start another payment while this one may be starting.
  const admit = () => limitDiscountGuesses(request, input.discountCode,
    "Too many discount code checks. Try again. If this keeps happening, wait a few minutes or remove the code to check out without it.");
  if (hosted) {
    const result = await hostedCheckout().start(input, user, idempotencyKey,
      (id) => prepareHostedCheckout(input, user, id), admit);
    json(response, 201, { ok: true, data: result });
    return;
  }
  json(response, 201, { ok: true, data: await checkout(input, user, idempotencyKey, admit) });
}, "required", "commerce");
