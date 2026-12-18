import { requireAuth } from "../../services/auth.js";
import { ok, readJsonBody, withApi } from "../../services/http.js";
import { editSchedule, listSchedules, scheduleItems } from "../../services/publishing/schedules.js";

export default withApi(["GET", "POST"], async (request, response) => {
  const actor = requireAuth(request);
  if (request.method === "GET" && request.query.id !== undefined) {
    ok(response, await scheduleItems(request.query.id));
    return;
  }
  if (request.method === "POST") await editSchedule(actor, readJsonBody(request));
  ok(response, await listSchedules());
}, "required");
