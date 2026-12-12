import { createHash } from "node:crypto";
import type { AcceptedQuote, QuoteRequest, QuoteResponse } from "../../contracts/commerce/api-contract.js";
import type { Discount, PriceBreakdown, Product } from "../../domains/ecommerce/index.js";
import { ApiError } from "../http.js";

export function readAcceptedQuote(raw: unknown): AcceptedQuote {
  const { revision, currency, totalMinor } = (raw ?? {}) as Partial<AcceptedQuote>;
  if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision) ||
      typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) ||
      typeof totalMinor !== "number" || !Number.isSafeInteger(totalMinor) || totalMinor < 0) {
    throw new ApiError(400, "validation_error", "Check the accepted quote revision, currency and total in minor units.");
  }
  return { revision, currency, totalMinor };
}

/** Bind consent to the displayed prices. Titles can be corrected without changing a price. */
export function quoteSnapshot(
  priced: {
    resolvedLines: { product: Product; quantity: number }[];
    currency: string;
    delivery: boolean;
    breakdown: PriceBreakdown;
    discount?: { discount: Discount };
  },
  destination: Pick<QuoteRequest, "country" | "shippingMethod">
): QuoteResponse {
  const { currency, breakdown, resolvedLines, discount } = priced;
  const pricedLines = resolvedLines.map(({ product, quantity }) => ({
    slug: product.slug, sku: product.sku, title: product.title, quantity, unitPrice: product.price
  }));
  const revision = createHash("sha256").update(JSON.stringify({
    country: destination.country,
    delivery: priced.delivery,
    shippingMethod: destination.shippingMethod,
    lines: resolvedLines.map(({ product, quantity }) => [product.id, product.slug, product.sku, quantity, product.price]),
    code: discount?.discount.code,
    currency,
    breakdown
  })).digest("hex");
  return { revision, pricedLines, currency, breakdown };
}
