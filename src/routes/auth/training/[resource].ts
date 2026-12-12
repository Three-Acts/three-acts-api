import { withActiveShopAuth } from "../../../services/auth/sessions.js";
import { readTraining, trainingSite } from "../../../services/auth/training.js";
import { ApiError, ok, withApi } from "../../../services/http.js";

export default withApi(["GET"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  const resource = request.query.resource;
  if (resource !== "lesson" && resource !== "guide") {
    throw new ApiError(404, "not_found", "Training resource not found.");
  }

  // Active identity resolution can enter a shared shop's owner site.
  // The requested site's grants always govern access to its own training.
  const site = trainingSite();
  await withActiveShopAuth(request, async ({ customerId }) => {
    ok(response, await readTraining(site, customerId, resource));
  });
}, "required", "auth");
