import { ok, withApi } from "../../services/http.js";
import { checkCronSecret } from "../../services/publishing/schedules.js";
import { runPublicationSchedules } from "../../services/publishing/schedule-worker.js";

export default withApi(["GET"], async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  checkCronSecret(request.headers.authorization);
  ok(response, await runPublicationSchedules());
});
