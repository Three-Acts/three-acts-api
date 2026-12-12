import { ok, withApi } from "../../services/http.js";
import { listLiveProducts } from "../../services/shop/catalogue.js";

/**
 * GET /api/shop/products -> { products: Product[] }
 *
 * Public (no auth): every live product (published, not discontinued).
 * This is also the stock check immediately before adding to the cart.
 */
export default withApi(["GET"], async (_request, response) => {
  response.setHeader("Cache-Control", "no-store");
  ok(response, { products: await listLiveProducts() });
}, "required", "commerce");
