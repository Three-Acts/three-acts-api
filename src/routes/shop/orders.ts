import { ok, withApi } from "../../services/http.js";
import { withActiveShopAuth } from "../../services/auth/sessions.js";
import { listOrdersForShopper } from "../../services/shop/orders.js";

/** GET /api/shop/orders -> { orders: Order[] } — the signed-in customer's own orders, newest first. Requires a shop session. */
export default withApi(["GET"], async (request, response) => {
  await withActiveShopAuth(request, async (user) => {
    ok(response, { orders: await listOrdersForShopper(user) });
  });
}, "required", "order-history");
