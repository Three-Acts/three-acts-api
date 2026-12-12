import { limitRequest } from "../../../../services/request-limit.js";
import { activeShopUser } from "../../../../services/auth/sessions.js";
import { ApiError, json, ok, readJsonBody, withApi } from "../../../../services/http.js";
import { listApprovedReviews, submitReview } from "../../../../services/shop/catalogue.js";

const readStringParam = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * GET  /api/shop/products/:slug/reviews -> { reviews: ProductReview[] } (approved only, newest first)
 * POST /api/shop/products/:slug/reviews  body SubmitReviewRequest -> { review } 201
 *   (approved: false, source: "site"; verifiedPurchase requires the active
 *   shopper's own matching paid order)
 */
export default withApi(["GET", "POST"], async (request, response) => {
  const slug = readStringParam(request.query.slug);
  if (!slug) {
    throw new ApiError(400, "invalid_query", "slug is required.");
  }

  if (request.method === "GET") {
    ok(response, { reviews: await listApprovedReviews(slug) });
    return;
  }

  const body = readJsonBody<unknown>(request);
  const shopper = await activeShopUser(request);
  await limitRequest(request, "review", shopper?.id ?? (body as { customerEmail?: string })?.customerEmail, 5);
  const review = await submitReview(slug, body, shopper);
  json(response, 201, { ok: true, data: { review } });
}, "required", "commerce");
