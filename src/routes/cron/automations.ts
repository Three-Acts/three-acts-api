import { runAutomations } from "../../services/automation/service.js";
import { ok, withApi } from "../../services/http.js";
import { checkCronSecret } from "../../services/publishing/schedules.js";

export default withApi(["GET"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  checkCronSecret(request.headers.authorization);
  ok(response, await runAutomations());
});
