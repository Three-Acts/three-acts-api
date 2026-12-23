import { recoverEverySite } from "../../services/finance/recovery.js";
import { ok, withApi } from "../../services/http.js";
import { checkCronSecret } from "../../services/publishing/schedules.js";

export default withApi(["GET"], async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  checkCronSecret(request.headers.authorization);
  ok(response, await recoverEverySite());
});
