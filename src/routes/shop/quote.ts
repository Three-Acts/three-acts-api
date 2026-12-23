import { ok, readJsonBody, withApi } from "../../services/http.js";
import { limitRequest } from "../../services/request-limit.js";
import { quote, quoteDestination } from "../../services/shop/checkout.js";

export default withApi(["GET", "POST"], async (request, response) => {
  if (request.method === "GET") ok(response, quoteDestination());
  else {
    const body = readJsonBody<{ discountCode?: unknown } | undefined>(request);
    // A quote says whether a code exists, so one that names a code is limited. Totals never are.
    if (typeof body?.discountCode === "string" && body.discountCode.trim()) {
      await limitRequest(request, "quote-discount", undefined, 300, { siteWide: false, perAddress: 300,
        refusal: "Too many discount code checks. Remove the discount code to check out without it, or try again in a few minutes." });
    }
    ok(response, await quote(body));
  }
}, "required", "commerce");
