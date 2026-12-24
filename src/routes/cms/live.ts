import { ok, withApi } from "../../services/http.js";
import { manageLiveData } from "../../services/live-data.js";

export default withApi(["GET", "PUT", "PATCH", "POST"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  ok(response, await manageLiveData(request));
}, "required");
