import {
  paymentNoticePath, paymentSignatureHeader, verifyPaymentMessage, type PaymentNotice
} from "../../../contracts/commerce/website-payments.js";
import { checkoutAttemptId, hostedCheckout } from "../../../services/finance/checkout.js";
import { isPaymentReference } from "../../../services/finance/website-provider.js";
import { ApiError, ok, withApi } from "../../../services/http.js";
import { siteKey, workspaceEnv } from "../../../services/workspaces.js";

function readNotice(body: string): PaymentNotice {
  const invalid = () => new ApiError(400, "invalid_payment_notice", "The payment notice was not valid.");
  let value: Partial<Record<keyof PaymentNotice, unknown>> | null;
  try {
    value = JSON.parse(body);
  } catch {
    throw invalid();
  }
  const { attemptId, reference, refundReference } = value ?? {};
  if (!isPaymentReference(reference) || (refundReference !== undefined && !isPaymentReference(refundReference))) throw invalid();
  return { attemptId: checkoutAttemptId(attemptId), reference, ...(refundReference === undefined ? {} : { refundReference }) };
}

/**
 * The website asks the API to look at a payment. Anything but a 2xx makes the
 * provider send it again, so success means the result is stored. Works while
 * the shop is switched off, because a payment may already be on its way.
 */
export default withApi(["POST"], async (request, response) => {
  const signature = request.headers[paymentSignatureHeader];
  const secret = workspaceEnv("PAYMENT_SITE_SECRET")?.trim() ?? "";
  // The signature covers the exact bytes, so the dispatcher leaves them unparsed.
  const body = Buffer.isBuffer(request.body) ? request.body.toString("utf8") : "";
  if (secret.length < 32 || typeof signature !== "string" ||
      !await verifyPaymentMessage(secret, { kind: "website", path: paymentNoticePath, site: siteKey(), body }, signature)) {
    throw new ApiError(401, "invalid_signature", "The payment notice was not signed by this website.");
  }
  const notice = readNotice(body);
  try {
    await hostedCheckout().notice(notice);
  } catch (error) {
    // Nobody reads the provider's copy of this answer, so leave a trace here.
    if (error instanceof ApiError) console.warn(`[payments] ${siteKey()} notice for ${notice.attemptId}: ${error.code}`);
    throw error;
  }
  ok(response, { received: true });
}, "required");
