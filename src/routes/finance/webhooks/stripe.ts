import { hostedCheckout } from "../../../services/finance/checkout.js";
import { ApiError, ok, withApi } from "../../../services/http.js";
import { withWorkspace } from "../../../services/workspaces.js";

export default withApi(["POST"], async (request, response) => {
  const { workspace, site } = request.query;
  const signature = request.headers["stripe-signature"];
  response.setHeader("Cache-Control", "no-store");
  if (typeof workspace !== "string" || typeof site !== "string" ||
      typeof signature !== "string" || !Buffer.isBuffer(request.body) || request.body.length > 256 * 1024) {
    throw new ApiError(400, "invalid_payment_webhook", "The payment webhook was not valid.");
  }

  // Only the configured callback path selects credentials. Neither caller
  // scope headers nor unverified event metadata select a tenant.
  await withWorkspace({ headers: { "x-workspace": workspace, "x-site": site } }, true, async () => {
    await hostedCheckout("stripe").verify(request.body as Buffer, signature);
    ok(response, { received: true });
  });
});
