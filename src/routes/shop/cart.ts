import { withActiveShopAuth } from "../../services/auth/sessions.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";
import { requireShopWriteOwner } from "../../services/shop/project-shop.js";
import { memberCart } from "../../services/shop/saved-cart.js";
import { workspaceEnv } from "../../services/workspaces.js";

export default withApi(["GET", "POST"], async (request, response) => {
  if (workspaceEnv("SHOP_SAVED_CART") !== "true") {
    throw new ApiError(404, "feature_disabled", "Saved carts are not enabled.");
  }
  requireShopWriteOwner();
  await withActiveShopAuth(request, async ({ customerId }) => {
    if (!customerId) throw new ApiError(401, "unauthorized", "Sign in required.");
    const input = request.method === "POST" ? readJsonBody<unknown>(request) : undefined;
    ok(response, await memberCart(customerId, input));
  });
}, "required", "commerce");
