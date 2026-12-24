import { z } from "zod";
import { isAgencyAdmin } from "../../domains/agency/index.js";
import { activity, retry } from "../../services/automation/service.js";
import { requireOperator } from "../../services/auth/operations.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";
import { currentAgency, sharedCms } from "../../services/workspaces.js";

export default withApi(["GET", "POST"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  const agency = currentAgency();
  if (!agency || !sharedCms()) throw new ApiError(404, "feature_disabled", "Website activity is unavailable.");
  const actor = requireOperator(request, "activity");
  if (request.method === "GET") return ok(response, await activity());
  if (!isAgencyAdmin(agency, actor.id)) throw new ApiError(403, "forbidden", "Only agency administrators can retry actions.");
  const parsed = z.strictObject({ id: z.uuid() }).safeParse(readJsonBody(request));
  if (!parsed.success) throw new ApiError(400, "validation_error", "Choose a failed action.");
  ok(response, await retry(parsed.data.id));
}, "required");
