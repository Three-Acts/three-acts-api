import { activeShopUser } from "../../../_lib/auth/sessions";
import { ApiError, json, ok, readJsonBody, withApi } from "../../../_lib/http";
import { listApprovedReviews, submitReview } from "../../../_lib/shop/catalogue";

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
  const review = await submitReview(slug, body, await activeShopUser(request));
  json(response, 201, { ok: true, data: { review } });
}, "required", "commerce");
