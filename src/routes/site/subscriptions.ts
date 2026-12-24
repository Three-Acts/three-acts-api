import { isUtf8 } from "node:buffer";
import { z } from "zod";
import { maxPaymentMessageBytes, paymentSignatureHeader, verifyPaymentMessage } from "../../contracts/commerce/website-payments.js";
import { recordSubscription } from "../../services/finance/member-billing.js";
import { ApiError, ok, withApi } from "../../services/http.js";
import { requireShopWriteOwner } from "../../services/shop/project-shop.js";
import { siteKey, workspaceEnv } from "../../services/workspaces.js";

const token = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const common = {
  mode: z.literal("live"),
  subscriptionId: token,
  identityId: z.uuid(),
  eventId: token,
  revision: z.int().positive()
};
const notice = z.discriminatedUnion("status", [
  z.strictObject({ ...common, status: z.literal("active"), plan: token, paidUntil: z.iso.datetime() }),
  z.strictObject({ ...common, status: z.literal("revoked") })
]);

function parseNotice(body: string) {
  const invalid = () => new ApiError(400, "invalid_subscription", "Invalid subscription notice.");
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw invalid();
  }
  const parsed = notice.safeParse(value);
  if (!parsed.success) throw invalid();
  return parsed.data;
}

/** Only the website adapter verifies provider state and binds it to an account.
 * Sign the original bytes for this site, with a dedicated subscription key. */
export default withApi(["POST"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  requireShopWriteOwner();
  const signature = request.headers[paymentSignatureHeader];
  const secret = workspaceEnv("SUBSCRIPTION_SITE_SECRET")?.trim() ?? "";
  const bytes = request.body;
  if (!Buffer.isBuffer(bytes) || bytes.length > maxPaymentMessageBytes || !isUtf8(bytes)) {
    throw new ApiError(400, "invalid_subscription", "Invalid subscription notice.");
  }
  const body = bytes.toString("utf8");
  if (secret.length < 32 || typeof signature !== "string" ||
      !await verifyPaymentMessage(secret, { kind: "website", path: "/api/site/subscriptions", site: siteKey(), body }, signature)) {
    throw new ApiError(401, "invalid_signature", "Subscription notice signature invalid.");
  }
  ok(response, await recordSubscription(parseNotice(body)));
}, "required", "auth");
