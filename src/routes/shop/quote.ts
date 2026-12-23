import { ok, readJsonBody, withApi } from "../../services/http.js";
import { limitDiscountGuesses } from "../../services/request-limit.js";
import { quote, quoteDestination } from "../../services/shop/checkout.js";

export default withApi(["GET", "POST"], async (request, response) => {
  if (request.method === "GET") ok(response, quoteDestination());
  else {
    const body = readJsonBody<{ discountCode?: unknown } | undefined>(request);
    await limitDiscountGuesses(request, body?.discountCode);
    ok(response, await quote(body));
  }
}, "required", "commerce");
