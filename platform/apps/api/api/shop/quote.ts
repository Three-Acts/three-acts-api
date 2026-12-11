import { ok, readJsonBody, withApi } from "../_lib/http";
import { quote } from "../_lib/shop/checkout";

export default withApi(["POST"], async (request, response) => {
  ok(response, await quote(readJsonBody<unknown>(request)));
}, "required", "commerce");
