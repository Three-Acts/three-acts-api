import type { CartLine, Discount, Order, PaymentMethod, PriceBreakdown, Product, ProductReview, ShippingMethod } from "./models.js";

/**
 * Path builders for the shop routes served by the API (mounted at
 * `/api/shop/*`; these paths omit the `/api` prefix, matching
 * `shopApiPaths.products()` -> `/shop/products`). Every builder is annotated
 * `` `/${string}` `` (matching `authApiPaths`) so the
 * return type is narrow enough to pass straight into `apiFetch`'s
 * `` path: `/${string}` `` parameter without a cast at every call site —
 * without it, a plain arrow function's string-literal body widens to
 * `string`.
 */
export const shopApiPaths = {
  products: (): `/${string}` => "/shop/products",
  product: (slug: string): `/${string}` => `/shop/products/${encodeURIComponent(slug)}`,
  reviews: (slug: string): `/${string}` => `/shop/products/${encodeURIComponent(slug)}/reviews`,
  validateDiscount: (): `/${string}` => "/shop/discounts/validate",
  quote: (): `/${string}` => "/shop/quote",
  checkout: (): `/${string}` => "/shop/checkout",
  checkoutStatus: (attemptId: string): `/${string}` => `/shop/checkout/status?${new URLSearchParams({ attempt: attemptId })}`,
  orders: (): `/${string}` => "/shop/orders",
  order: (orderNumber: string): `/${string}` => `/shop/orders/${encodeURIComponent(orderNumber)}`
};

export type CheckoutRequest = {
  lines: CartLine[];
  customer: { name: string; email: string; phone?: string };
  shipping: { name: string; address: string; city: string; postalCode: string; country: string; method: ShippingMethod };
  discountCode?: string;
  paymentMethod: PaymentMethod;
  marketingOptIn?: boolean;
  notes?: string;
};

export type QuoteRequest = {
  lines: CartLine[];
  discountCode?: string;
  country: string;
  shippingMethod: ShippingMethod;
};

export type QuoteResponse = {
  breakdown: PriceBreakdown;
  currency: string;
  /** The site selects the provider. Pass one offered method back to checkout.
   * Older deployments may omit the public provider identifier. */
  payment?: { mode: "hosted"; provider?: string; methods: PaymentMethod[] };
};

export type CheckoutResponse = { order: Order };

export type HostedCheckoutResponse = {
  payment: {
    attemptId: string;
    status: "pending" | "paid" | "failed" | "expired";
    redirectUrl?: string;
    orderNumber?: string;
  };
};
export type CheckoutResult = CheckoutResponse | HostedCheckoutResponse;

export type ValidateDiscountRequest = {
  code: string;
  lines: CartLine[];
  /** Use the same destination as the quote. Omit for a domestic preview. */
  country?: string;
  shippingMethod?: ShippingMethod;
};

export type ValidateDiscountResponse = {
  valid: boolean;
  /** The code could reduce delivery fees elsewhere. Recheck if the destination changes. */
  destinationDependent?: boolean;
  discount?: Discount;
  reason?: string;
  breakdown?: PriceBreakdown;
};

export type SubmitReviewRequest = {
  title: string;
  customerName: string;
  customerEmail?: string;
  rating: 1 | 2 | 3 | 4 | 5;
  body: string;
};

export type ListOrdersResponse = { orders: Order[] };
export type OrderResponse = { order: Order };
export type ListProductsResponse = { products: Product[] };
export type ProductResponse = { product: Product };
export type ListProductReviewsResponse = { reviews: ProductReview[] };
export type ProductReviewResponse = { review: ProductReview };
