import { ok, readJsonBody, withApi } from "../../services/http.js";
import { quote } from "../../services/shop/checkout.js";

export default withApi(["POST"], async (request, response) => {
  ok(response, await quote(readJsonBody<unknown>(request)));
}, "required", "commerce");
