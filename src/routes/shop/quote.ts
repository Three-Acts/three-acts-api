import { ok, readJsonBody, withApi } from "../../services/http.js";
import { quote, quoteDestination } from "../../services/shop/checkout.js";

export default withApi(["GET", "POST"], async (request, response) => {
  if (request.method === "GET") ok(response, quoteDestination());
  else ok(response, await quote(readJsonBody<unknown>(request)));
}, "required", "commerce");
