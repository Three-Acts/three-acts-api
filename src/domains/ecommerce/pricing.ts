import { availabilityLabel as describeAvailability } from "../../contracts/commerce/index.js";
import { shopConfig, type ShopPricing } from "./config.js";
import type { Discount, PriceBreakdown, Product, ShippingMethod } from "./models.js";

/** Rounds a raw money value to the cent. */
export function money(amount: number): number {
  return Math.round(amount * 100) / 100;
}

export function discountApplies(subtotal: number, discount: Discount | undefined): discount is Discount {
  return discount !== undefined && subtotal >= discount.minimumSubtotal;
}

/**
 * Raw (unrounded) discount amount off a raw (unrounded) subtotal.
 * `percentage` takes a percentage of the subtotal; `fixed_amount` is capped
 * at the subtotal (a discount can never make the merchandise total negative);
 * `free_shipping` discounts nothing off merchandise — see `shippingFor`.
 * Returns 0 when there is no discount or the cart is under its `minimumSubtotal`.
 */
export function applyDiscount(subtotal: number, discount: Discount | undefined): number {
  if (!discountApplies(subtotal, discount)) {
    return 0;
  }
  if (discount.kind === "percentage") {
    return subtotal * (discount.amount / 100);
  }
  if (discount.kind === "fixed_amount") {
    return Math.min(discount.amount, subtotal);
  }
  return 0;
}

/**
 * Raw (unrounded) shipping cost. Collection is always free. Otherwise
 * shipping is free once the discounted merchandise total (VAT-inclusive)
 * reaches `shopConfig.shipping.freeOverInclVat`, or when a `free_shipping`
 * discount applies; otherwise it's the flat domestic/international rate.
 */
export function shippingFor(options: {
  shippingMethod: ShippingMethod;
  /** (subtotal − discount) × (1 + vatRate) — the merchandise total the customer actually pays VAT on. */
  discountedMerchandiseInclVat: number;
  freeShippingDiscount: boolean;
}, shipping: ShopPricing["shipping"] = shopConfig.shipping): number {
  const { shippingMethod, discountedMerchandiseInclVat, freeShippingDiscount } = options;
  if (shippingMethod === "collection") {
    return shipping.collection;
  }
  if (freeShippingDiscount || (shipping.freeOverInclVat !== null && discountedMerchandiseInclVat >= shipping.freeOverInclVat)) {
    return 0;
  }
  return shippingMethod === "domestic" ? shipping.domestic : shipping.international;
}

/**
 * Compare minimums against the exact subtotal shown on the quote. Account
 * for discounts in cents before calculating tax, so a half-cent saving
 * cannot round up on the discount line and disappear from the payment.
 */
export function priceCart(
  lines: Array<{ product: Product; quantity: number }>,
  options: { discount?: Discount; shippingMethod: ShippingMethod; country: string; pricing?: ShopPricing }
): PriceBreakdown {
  const pricing = options.pricing ?? shopConfig;
  const currency = lines[0]?.product.currency ?? pricing.currency;
  const itemCount = lines.reduce((sum, line) => sum + line.quantity, 0);
  const merchandiseMinor = lines.reduce((sum, line) => sum + Math.round(line.product.price * 100) * line.quantity, 0);
  const vatBasisPoints = Math.round(pricing.vatRate * 10_000);
  const subtotalMinor = pricing.pricesIncludeVat ? Math.round(merchandiseMinor * 10_000 / (10_000 + vatBasisPoints)) : merchandiseMinor;
  const subtotal = subtotalMinor / 100;
  const discount = discountApplies(subtotal, options.discount) ? options.discount : undefined;
  const discountMinor = discount?.kind === "percentage"
    ? Math.round(subtotalMinor * Math.round(discount.amount * 100) / 10_000)
    : Math.round(applyDiscount(subtotal, discount) * 100);
  const taxableMinor = subtotalMinor - discountMinor;
  // An inclusive price stays intact when undiscounted. Reconstructing it
  // from the rounded ex-VAT subtotal could otherwise change it by a cent.
  const vatMinor = pricing.pricesIncludeVat && discountMinor === 0
    ? merchandiseMinor - subtotalMinor : Math.round(vatBasisPoints * taxableMinor / 10_000);
  const taxMinor = options.country === pricing.shipping.domesticCountry ? vatMinor : 0;
  const freeShippingDiscount = discount?.kind === "free_shipping";
  const shippingTotal = shippingFor({
    shippingMethod: options.shippingMethod,
    discountedMerchandiseInclVat: (taxableMinor + vatMinor) / 100,
    freeShippingDiscount
  }, pricing.shipping);

  return {
    currency,
    itemCount,
    merchandiseInclVat: merchandiseMinor / 100,
    subtotal,
    discountTotal: discountMinor / 100,
    taxTotal: taxMinor / 100,
    shippingTotal,
    total: (taxableMinor + taxMinor + Math.round(shippingTotal * 100)) / 100,
    freeShipping: shippingTotal === 0
  };
}

/** Formats a money amount for display, e.g. `formatMoney(1234, "USD")` -> "$1,234.00" (exact grouping/decimal glyphs depend on the ICU data available). */
export { formatMoney, isPurchasable } from "../../contracts/commerce/index.js";
export function availabilityLabel(product: Product): string {
  return describeAvailability(product, shopConfig.lowStockThreshold);
}
