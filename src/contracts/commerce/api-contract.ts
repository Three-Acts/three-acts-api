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
  savedCart: (): `/${string}` => "/shop/cart",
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

/** Member carts contain shopping intent only. Prices, availability and discounts are checked again at checkout. */
export type CartSnapshot = { cart: import("./models.js").Cart; lineRevisions: Record<string, string> };
export type SavedCart = CartSnapshot & { revision: number };
export type CartMergePreview = {
  id: string;
  items: {
    slug: string;
    title: string;
    saved: number;
    guest: number;
    combined: number;
    alreadyAdded?: boolean;
  }[];
  discountCode?: string;
  omittedCodes: string[];
  blocked?: string;
};
export type SavedCartRequest =
  | { action: "save"; revision: number; snapshot: CartSnapshot }
  | { action: "preview"; guest: CartSnapshot }
  | { action: "combine"; guest: CartSnapshot; previewId: string };
export type SavedCartResponse = { saved: SavedCart; preview?: CartMergePreview; combined?: true };

export type CheckoutRequest = {
  lines: CartLine[];
  /** Supply the quote shown to the shopper. Omission is for legacy clients. */
  acceptedQuote?: AcceptedQuote;
  customer: { name: string; email: string; phone?: string };
  shipping: { name: string; address: string; city: string; postalCode: string; country: string; method: ShippingMethod };
  /** Required only for delivery orders, even if identical to shipping. The recipient determines the quote. */
  billing?: Order["billing"];
  discountCode?: string;
  paymentMethod: PaymentMethod;
  marketingOptIn?: boolean;
  /** Send true with a boolean marketingOptIn only when the signed-in buyer edited the checkbox. */
  marketingOptInChanged?: boolean;
  notes?: string;
};

export type QuoteRequest = {
  lines: CartLine[];
  discountCode?: string;
  country: string;
  shippingMethod: ShippingMethod;
};

/** Public GET /shop/quote. A null default defers pricing until a destination is chosen. */
export type QuoteDestination = {
  defaultCountry: string | null;
  delivery: boolean;
};

export type AcceptedQuote = {
  revision: string;
  currency: string;
  /** Integer hundredths, e.g. 1250 for a displayed total of 12.50. */
  totalMinor: number;
};

export type QuoteResponse = {
  revision: string;
  /** Display prices in major units, matching the breakdown. */
  pricedLines: { slug: string; sku: string; title: string; quantity: number; unitPrice: number }[];
  breakdown: PriceBreakdown;
  currency: string;
  /** The site selects the provider. Pass one offered method back to checkout.
   * Older deployments may omit the public provider identifier. */
  payment?: {
    mode: "hosted";
    provider?: string;
    methods: PaymentMethod[];
    /** No money is taken. Say so at checkout. */
    testMode?: true;
  };
};

/** Details of a 409 quote_changed response. Confirm again before checkout. */
export type QuoteChangeDetails = {
  quote: QuoteResponse;
  discountRemoved: boolean;
};

export type CheckoutResponse = { order: Order };

export type HostedCheckoutResponse = {
  payment: {
    attemptId: string;
    status: "pending" | "paid" | "failed" | "expired";
    /** Made in the provider’s test mode. No money was taken. */
    testPayment?: true;
    redirectUrl?: string;
    orderNumber?: string;
    /** The checkout succeeded originally. A later refund changes the net paid. */
    refund?: { currency: string; total: number; refundedTotal: number };
    /** Only a bound paid guest status read can include this. Null means retry the breakdown. */
    receipt?: {
      items: { title: string; quantity: number; lineTotal: number }[];
      currency: string;
      subtotal: number;
      discountTotal: number;
      taxTotal: number;
      shippingTotal: number;
      total: number;
    } | null;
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
  /** Cart availability or pricing prevented a decision. Keep an existing code for the corrected basket. */
  cartBlocked?: boolean;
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
