import { timingSafeEqual } from "node:crypto";
import { readBearer, requireCmsAuth } from "../../services/auth/sessions.js";
import { checkoutAttemptId, hostedCheckout } from "../../services/finance/checkout.js";
import { ApiError, ok, readJsonBody, withApi } from "../../services/http.js";
import { workspaceEnv } from "../../services/workspaces.js";

export default withApi(["POST"], async (request, response) => {
  const configured = workspaceEnv("FINANCE_RECONCILE_TOKEN");
  const supplied = readBearer(request) ?? "";
  const expected = Buffer.from(configured ?? "");
  const actual = Buffer.from(supplied);
  const authorizedService = expected.length >= 32 && actual.length === expected.length && timingSafeEqual(expected, actual);
  if (!authorizedService && requireCmsAuth(request).role !== "admin") {
    throw new ApiError(403, "forbidden", "Finance reconciliation requires an authorised administrator.");
  }
  const body = readJsonBody<{ attemptId?: unknown; providerReference?: unknown }>(request);
  const providerReference = body?.providerReference;
  if (providerReference !== undefined && (typeof providerReference !== "string" || !/^cs_[a-zA-Z0-9_]{1,246}$/.test(providerReference))) {
    throw new ApiError(400, "invalid_payment_reference", "The Checkout Session reference was not valid.");
  }
  ok(response, await hostedCheckout().reconcile(checkoutAttemptId(body?.attemptId), providerReference));
}, "required");
