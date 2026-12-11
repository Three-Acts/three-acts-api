import { ApiError, ok, withApi } from "../../../services/http.js";
import { withActiveShopAuth } from "../../../services/auth/sessions.js";
import { getOrderForShopper } from "../../../services/shop/orders.js";

const readStringParam = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * GET /api/shop/orders/:orderNumber -> { order: Order }
 *
 * Requires a shop session. 404 `not_found` both when the order doesn't exist
 * and when it belongs to a different customer — `getOrderForShopper` doesn't
 * distinguish the two, so this route can't leak which order numbers exist.
 */
export default withApi(["GET"], async (request, response) => {
  await withActiveShopAuth(request, async (user) => {
    const orderNumber = readStringParam(request.query.orderNumber);
    if (!orderNumber) {
      throw new ApiError(400, "invalid_query", "orderNumber is required.");
    }

    const order = await getOrderForShopper(orderNumber, user);
    if (!order) {
      throw new ApiError(404, "not_found", `No order found for "${orderNumber}".`);
    }

    ok(response, { order });
  });
}, "required", "order-history");
