import { ok, withApi } from "../../../services/http.js";
import { websiteLiveData } from "../../../services/live-data.js";

export default withApi(["GET", "POST"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  ok(response, await websiteLiveData(request));
}, "required");
