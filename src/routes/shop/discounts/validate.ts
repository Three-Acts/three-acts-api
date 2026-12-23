import type { ValidateDiscountRequest } from "../../../domains/ecommerce/index.js";
import { ApiError, ok, readJsonBody, withApi } from "../../../services/http.js";
import { limitRequest } from "../../../services/request-limit.js";
import { previewDiscount } from "../../../services/shop/checkout.js";

/** Preview against domestic delivery until the shopper supplies a destination. */
export default withApi(["POST"], async (request, response) => {
  await limitRequest(request, "discount", undefined, 80, { siteWide: false });
  const body = readJsonBody<Partial<ValidateDiscountRequest>>(request);
  if (typeof body?.code !== "string" || !body.code.trim()) {
    throw new ApiError(400, "validation_error", "code is required.");
  }
  ok(response, await previewDiscount(body.code, body.lines, body.country, body.shippingMethod));
}, "required", "commerce");
