import type { AuthUser } from "../../domains/auth/index.js";
import { isSellingPrice } from "../../contracts/commerce/presentation.js";
import { discountCodeKey } from "../../domains/cms-schema/discounts.js";
import { MAX_CART_LINES, MAX_CART_QUANTITY } from "../../contracts/commerce/models.js";
import { columnForField, collectionRegistry, type CmsRecord } from "../../domains/cms-schema/index.js";
import type { QuoteChangeDetails, QuoteDestination, QuoteResponse } from "../../contracts/commerce/api-contract.js";
import { readShopPricing, validMoney } from "./pricing-settings.js";
import { quoteSnapshot, readAcceptedQuote } from "./quote-revision.js";
import {
  isPurchasable,
  money,
  discountApplies,
  priceCart,
  serializeOrderItems,
  shopConfig,
  type CartLine,
  type CheckoutRequest,
  type CheckoutResponse,
  type Discount,
  type OrderLineItem,
  type PaymentMethod,
  type Product,
  type ShopPricing,
  type ValidateDiscountResponse,
  type ShippingMethod
} from "../../domains/ecommerce/index.js";
import { ApiError } from "../http.js";
import { typedTextProblem } from "../typed-text.js";
import { workspaceEnv } from "../workspaces.js";
import { assertHostedTotal, hostedReturnUrls, PaymentBelowMinimum, publicPaymentOptions } from "../finance/checkout.js";
import type { CheckoutPlan } from "../finance/store.js";
import { simulatedCheckout } from "./simulated-checkout.js";
import { findDiscount, listLiveProducts } from "./catalogue.js";
import { getPaymentProvider } from "./payments.js";
import { checkoutPreference } from "./checkout-preference.js";

const paymentMethods: readonly PaymentMethod[] = ["card", "eft", "paypal", "apple_pay", "gift_card"];
const shippingMethods: readonly ShippingMethod[] = ["domestic", "international", "collection"];

function fail(message: string): never {
  throw new ApiError(400, "validation_error", message);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

/** Generous for real names and addresses, and small enough to store. */
function readText(value: string, field: string, maximum: number): string {
  const text = value.trim();
  const problem = typedTextProblem(text, maximum);
  if (problem === "long") fail(`${field} must be ${maximum} characters or fewer.`);
  if (problem) fail(`${field} has characters that can't be used. Type it again.`);
  return text;
}

/**
 * Deployed websites have no input to mark for these two, and only show the
 * message of a code other than `validation_error`.
 */
function readOptionalText(value: unknown, label: string, maximum: number): string | undefined {
  if (!isNonEmptyString(value)) return undefined;
  const text = value.trim();
  const problem = typedTextProblem(text, maximum);
  if (problem) {
    throw new ApiError(400, "invalid_text", problem === "long"
      ? `Shorten the ${label} to ${maximum} characters or fewer.`
      : `Retype the ${label}, without pasting. Some characters can't be saved.`);
  }
  return text;
}

function validateLines(rawLines: unknown): CartLine[] {
  if (!Array.isArray(rawLines) || rawLines.length === 0) fail("At least one cart line is required.");
  if (rawLines.length > MAX_CART_LINES) fail(`A checkout can contain at most ${MAX_CART_LINES} lines.`);

  const seenSlugs = new Set<string>();
  return rawLines.map((raw, index) => {
    if (!raw || typeof raw !== "object") fail(`Line ${index + 1} is invalid.`);
    const line = raw as Record<string, unknown>;
    if (!isNonEmptyString(line.slug)) fail(`Line ${index + 1} is missing a product slug.`);
    const slug = line.slug.trim();
    if (seenSlugs.has(slug)) fail(`Duplicate line for "${slug}".`);
    seenSlugs.add(slug);
    const quantity = Number(line.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CART_QUANTITY) {
      fail(`"${slug}" quantity must be a whole number between 1 and ${MAX_CART_QUANTITY}.`);
    }
    if (line.sku !== undefined || line.productId !== undefined) {
      if (!isNonEmptyString(line.sku) || !isNonEmptyString(line.productId)) {
        fail(`The selection for "${slug}" is incomplete. Remove it and choose again.`);
      }
      return { slug, quantity, sku: line.sku, productId: line.productId };
    }
    return { slug, quantity };
  });
}

function readAddress(value: unknown, field: "shipping" | "billing"): NonNullable<CheckoutRequest["billing"]> {
  if (!value || typeof value !== "object") fail(`${field} is required.`);
  const input = value as Record<string, unknown>;
  if (!isNonEmptyString(input.name)) fail(`${field}.name is required.`);
  if (!isNonEmptyString(input.address)) fail(`${field}.address is required.`);
  if (!isNonEmptyString(input.city)) fail(`${field}.city is required.`);
  if (!isNonEmptyString(input.postalCode)) fail(`${field}.postalCode is required.`);
  const country = isNonEmptyString(input.country) ? input.country.trim().toUpperCase() : "";
  if (!/^[A-Z]{2}$/.test(country)) fail(`${field}.country must be a 2-letter ISO country code.`);
  return {
    name: readText(input.name, `${field}.name`, 200), address: readText(input.address, `${field}.address`, 500),
    city: readText(input.city, `${field}.city`, 200), postalCode: readText(input.postalCode, `${field}.postalCode`, 32), country
  };
}

/**
 * Parses and validates an unknown request body into a `CheckoutRequest`,
 * normalizing whitespace/casing along the way (email lowercased, country and
 * discount code uppercased). Throws `ApiError(400, "validation_error", ...)`
 * on the first problem found — checkout is all-or-nothing, so there's no
 * value in collecting every error before failing.
 */
export function validateCheckout(body: unknown): CheckoutRequest {
  if (!body || typeof body !== "object") fail("Request body must be an object.");
  const input = body as Record<string, unknown>;

  const lines = validateLines(input.lines);

  if (!input.customer || typeof input.customer !== "object") fail("customer is required.");
  const customerInput = input.customer as Record<string, unknown>;
  if (!isNonEmptyString(customerInput.name)) fail("customer.name is required.");
  if (!isNonEmptyString(customerInput.email) || !isValidEmail(customerInput.email.trim())) {
    fail("customer.email must be a valid email address.");
  }
  const customer: CheckoutRequest["customer"] = {
    name: readText(customerInput.name, "customer.name", 200),
    email: readText(customerInput.email, "customer.email", 254).toLowerCase()
  };
  const phone = readOptionalText(customerInput.phone, "phone number", 64);
  if (phone) customer.phone = phone;

  const address = readAddress(input.shipping, "shipping");
  const methodRaw = (input.shipping as Record<string, unknown>).method;
  if (typeof methodRaw !== "string" || !shippingMethods.includes(methodRaw as ShippingMethod)) {
    fail(`shipping.method must be one of ${shippingMethods.join(", ")}.`);
  }

  const shipping = { ...address, method: methodRaw as ShippingMethod };

  const paymentMethodRaw = input.paymentMethod;
  if (typeof paymentMethodRaw !== "string" || !paymentMethods.includes(paymentMethodRaw as PaymentMethod)) {
    fail(`paymentMethod must be one of ${paymentMethods.join(", ")}.`);
  }

  const request: CheckoutRequest = {
    lines,
    customer,
    shipping,
    ...(input.billing === undefined ? {} : { billing: readAddress(input.billing, "billing") }),
    paymentMethod: paymentMethodRaw as PaymentMethod
  };

  if (isNonEmptyString(input.discountCode)) request.discountCode = discountCodeKey(input.discountCode);
  if (typeof input.marketingOptIn === "boolean") request.marketingOptIn = input.marketingOptIn;
  if ((input.marketingOptInChanged !== undefined && typeof input.marketingOptInChanged !== "boolean") ||
      (input.marketingOptInChanged === true && request.marketingOptIn === undefined)) {
    fail("Choose whether to receive marketing emails.");
  }
  if (input.marketingOptInChanged === true) request.marketingOptInChanged = true;
  const notes = readOptionalText(input.notes, "order notes", 5000);
  if (notes) request.notes = notes;
  if (input.acceptedQuote !== undefined) request.acceptedQuote = readAcceptedQuote(input.acceptedQuote);

  return request;
}

type ResolvedLine = { product: Product; quantity: number; selectedSku?: string };

/** Loads every line's live product, rejecting unknown/unpurchasable slugs and quantities the stock can't cover (preorder lines skip the stock check). */
async function resolveLines(lines: CartLine[]): Promise<ResolvedLine[]> {
  const catalogue = await listLiveProducts();
  const products = new Map(catalogue.map((product) => [product.slug, product]));
  const resolved: ResolvedLine[] = [];
  for (const line of lines) {
    const product = products.get(line.slug);
    if (!product) fail(`"${line.slug}" is no longer available.`);
    if (line.sku !== undefined || line.productId !== undefined) {
      // Slugs and SKUs are both editable. Reject replacements and ambiguous
      // published snapshots before pricing the selection or applying a code.
      if (product.id !== line.productId || product.sku !== line.sku ||
          catalogue.some((other) => other !== product && (other.slug === line.slug || other.sku === line.sku))) {
        fail(`The selection for "${line.sku}" has changed. Remove it from your cart and choose again.`);
      }
    }
    if (!isSellingPrice(product.price)) fail("A product price is invalid.");
    if (!isPurchasable(product)) fail(`"${product.title}" is not available for purchase.`);
    if (product.availability !== "preorder" && line.quantity > product.inventory) {
      fail(`Only ${product.inventory} left of "${product.title}".`);
    }
    resolved.push({ product, quantity: line.quantity, selectedSku: line.sku });
  }
  return resolved;
}

/** Every line must be priced in the same currency — mixed-currency carts can't be summed into one order total. */
function assertSingleCurrency(lines: ResolvedLine[]): string {
  const currencies = new Set(lines.map((line) => line.product.currency));
  if (currencies.size > 1) fail("All items in an order must use the same currency.");
  return lines[0]!.product.currency;
}

function readQuoteDestination(rawCountry: unknown, method: unknown): { country: string; shippingMethod: ShippingMethod } {
  const country = isNonEmptyString(rawCountry) ? rawCountry.trim().toUpperCase() : "";
  if (!/^[A-Z]{2}$/.test(country)) fail("country must be a 2-letter ISO country code.");
  if (typeof method !== "string" || !shippingMethods.includes(method as ShippingMethod)) {
    fail(`shippingMethod must be one of ${shippingMethods.join(", ")}.`);
  }
  return { country, shippingMethod: method as ShippingMethod };
}

/** Rejects malformed input before reading the same live prices and stock used by checkout. */
export async function quote(input: unknown): Promise<QuoteResponse> {
  if (!input || typeof input !== "object") fail("Request body must be an object.");
  const body = input as Record<string, unknown>;
  const lines = validateLines(body.lines);
  const { country, shippingMethod } = readQuoteDestination(body.country, body.shippingMethod);
  const discountCode = isNonEmptyString(body.discountCode) ? discountCodeKey(body.discountCode) : undefined;
  const priced = await resolvePricedCart(lines, { discountCode, shippingMethod, country });
  return withPayment(quoteSnapshot(priced, { country, shippingMethod }));
}

async function withPayment(snapshot: QuoteResponse): Promise<QuoteResponse> {
  const { currency, breakdown } = snapshot;
  const payment = await publicPaymentOptions(currency, breakdown.total);
  return payment ? { ...snapshot, payment } : snapshot;
}

type ResolvedDiscount = { discount: Discount; record: CmsRecord };

class DiscountRejected extends ApiError {
  constructor(reason: string, details?: { destinationDependent: boolean }) {
    super(400, "validation_error", reason, details);
  }
}

async function resolveDiscount(code: string | undefined): Promise<ResolvedDiscount | undefined> {
  if (!code) return undefined;
  const result = await findDiscount(code);
  if ("reason" in result) throw new DiscountRejected(result.reason);
  return result;
}

/** Site configuration is authoritative and is never supplied by the shopper. */
export function sitePricing(): ShopPricing | undefined {
  const raw = workspaceEnv("SHOP_PRICING");
  if (raw === undefined) return undefined;
  const pricing = readShopPricing(raw);
  // Malformed or incomplete settings must never fall back to default prices.
  if (!pricing) throw new ApiError(503, "pricing_unconfigured", "Check the pricing settings for this website.");
  return pricing;
}

export function quoteDestination(): QuoteDestination {
  const shipping = sitePricing()?.shipping;
  const defaultCountry = shipping?.defaultCountry === undefined
    ? shipping?.domesticCountry ?? shopConfig.shipping.domesticCountry
    : shipping.defaultCountry;
  return { defaultCountry, delivery: shipping?.delivery === true };
}

async function resolvePricedCart(
  lines: CartLine[],
  options: { discountCode?: string; shippingMethod: ShippingMethod; country: string },
  pricing = sitePricing()
) {
  const resolvedLines = await resolveLines(lines);
  const currency = assertSingleCurrency(resolvedLines);
  if (pricing && currency !== pricing.currency) fail("This currency is unavailable for the website.");
  const discount = await resolveDiscount(options.discountCode);
  // For a site with configured delivery rates, the destination determines
  // which rate is charged. A client cannot select the cheaper of the two.
  let shippingMethod = options.shippingMethod;
  if (pricing) {
    if (shippingMethod === "collection") {
      if (pricing.shipping.delivery || pricing.shipping.domestic || pricing.shipping.international) fail("Collection is unavailable for this website.");
    } else {
      shippingMethod = options.country === pricing.shipping.domesticCountry ? "domestic" : "international";
    }
  }
  const destination = { shippingMethod, country: options.country, pricing };
  const breakdown = priceCart(resolvedLines, { ...destination, discount: discount?.discount });
  if (discount) {
    const code = discount.discount;
    if (!validMoney(code.minimumSubtotal) || !validMoney(code.amount) || (code.kind === "percentage" && code.amount > 100)) {
      throw new DiscountRejected("That discount code is unavailable.");
    }
    if (!discountApplies(breakdown.subtotal, code)) throw new DiscountRejected("The minimum subtotal for this code has not been reached.");
    if (breakdown.total >= priceCart(resolvedLines, destination).total) {
      const alternate = shippingMethod === "domestic" ? "international" : "domestic";
      if (code.kind === "free_shipping" && priceCart(resolvedLines, { ...destination, shippingMethod: alternate }).shippingTotal > 0) {
        throw new DiscountRejected("Shipping is already free for this destination.", { destinationDependent: true });
      }
      throw new DiscountRejected("This code does not reduce the current order total.");
    }
  }
  return { resolvedLines, currency, discount, breakdown, delivery: pricing?.shipping.delivery === true };
}

/** Preview uses the same stock, currency and eligibility checks as both checkout paths. */
export async function previewDiscount(
  code: string, lines: unknown, country?: string, shippingMethod: ShippingMethod = "domestic"
): Promise<ValidateDiscountResponse> {
  const pricing = sitePricing();
  const cart = validateLines(lines);
  const destination = readQuoteDestination(
    country === undefined ? (pricing ?? shopConfig).shipping.domesticCountry : country, shippingMethod
  );
  try {
    const { currency, discount, breakdown } = await resolvePricedCart(cart, {
      discountCode: code, ...destination
    }, pricing);
    await publicPaymentOptions(currency, breakdown.total);
    return { valid: true, discount: discount?.discount, breakdown };
  } catch (error) {
    if (error instanceof PaymentBelowMinimum) {
      const reason = error.amounts
        ? `This code leaves ${error.amounts.total} to pay. The minimum payment is ${error.amounts.minimum}.`
        : "This code leaves nothing to pay. Try another code or continue without one.";
      return { valid: false, reason };
    }
    if (error instanceof ApiError && error.code === "invalid_payment_amount") {
      return { valid: false, reason: error.message };
    }
    if (error instanceof ApiError && error.code === "validation_error") {
      if (!(error instanceof DiscountRejected)) return { valid: false, cartBlocked: true, reason: error.message };
      const destinationDependent = (error.details as { destinationDependent?: boolean } | undefined)?.destinationDependent;
      return { valid: false, reason: error.message, ...(destinationDependent ? { destinationDependent } : {}) };
    }
    throw error;
  }
}

function buildOrderLineItems(lines: ResolvedLine[]): OrderLineItem[] {
  return lines.map(({ product, quantity }) => {
    const item: OrderLineItem = {
      slug: product.slug,
      sku: product.sku,
      title: product.title,
      quantity,
      unitPrice: product.price,
      lineTotal: money(product.price * quantity),
      currency: product.currency
    };
    const image = product.images[0]?.src;
    if (image) item.image = image;
    return item;
  });
}

function attributedCheckout(input: CheckoutRequest, user: AuthUser | null): CheckoutRequest {
  return user?.scope === "shop"
    ? { ...input, customer: { ...input.customer, email: user.email.trim().toLowerCase() } }
    : input;
}

async function priceCheckout(request: CheckoutRequest) {
  const { lines, discountCode, shipping, acceptedQuote } = request;
  // Both checkout paths look up an exact replay before preparing a new order.
  // Never reinterpret a historical billing address as a delivery instruction.
  const pricing = sitePricing();
  if ((pricing?.shipping.delivery === true) !== Boolean(request.billing)) {
    throw new ApiError(409, "fulfillment_changed", "The store’s delivery settings changed. Confirm your address again.");
  }
  const destination = { shippingMethod: shipping.method, country: shipping.country };
  let priced;
  let discountRemoved = false;
  try {
    priced = await resolvePricedCart(lines, { discountCode, ...destination }, pricing);
  } catch (error) {
    if (!acceptedQuote || !discountCode || !(error instanceof DiscountRejected)) throw error;
    // An expired promotion can be removed only after the buyer reviews a fresh quote.
    priced = await resolvePricedCart(lines, destination, pricing);
    discountRemoved = true;
  }
  if (acceptedQuote) {
    const snapshot = quoteSnapshot(priced, destination);
    if (discountRemoved || acceptedQuote.revision !== snapshot.revision || acceptedQuote.currency !== snapshot.currency ||
        acceptedQuote.totalMinor !== Math.round(snapshot.breakdown.total * 100)) {
      throw new ApiError(409, "quote_changed", "Review the updated prices before continuing.", {
        quote: await withPayment(snapshot), discountRemoved
      } satisfies QuoteChangeDetails);
    }
  }
  return priced;
}

type PricedCheckout = Awaited<ReturnType<typeof priceCheckout>>;

function orderValues(
  orderNumber: string,
  request: CheckoutRequest,
  priced: PricedCheckout,
  user: AuthUser | null
) {
  const { resolvedLines, currency, discount, breakdown } = priced;
  return {
    orderNumber,
    customerEmail: request.customer.email,
    customerName: request.customer.name,
    shopOwnershipRequired: true,
    ...(user?.scope === "shop" && user.customerId ? { shopCustomerId: user.customerId } : {}),
    paymentMethod: request.paymentMethod,
    itemCount: breakdown.itemCount,
    items: serializeOrderItems(buildOrderLineItems(resolvedLines)),
    subtotal: breakdown.subtotal,
    discountTotal: breakdown.discountTotal,
    discountCode: discount?.discount.code ?? "",
    taxTotal: breakdown.taxTotal,
    shippingTotal: breakdown.shippingTotal,
    total: breakdown.total,
    currency,
    shippingName: request.shipping.name,
    shippingAddress: request.shipping.address,
    shippingCity: request.shipping.city,
    shippingPostalCode: request.shipping.postalCode,
    shippingCountry: request.shipping.country,
    ...(request.billing ? {
      billingName: request.billing.name,
      billingAddress: request.billing.address,
      billingCity: request.billing.city,
      billingPostalCode: request.billing.postalCode,
      billingCountry: request.billing.country
    } : {}),
    customerPhone: request.customer.phone ?? "",
    trackingNumber: "",
    notes: request.notes ?? ""
  };
}

const ordersCollection = collectionRegistry.find(({ id }) => id === "orders")!;

function checkoutOrderRow(values: ReturnType<typeof orderValues>): CheckoutPlan["snapshot"]["order"] {
  return Object.fromEntries(ordersCollection.fields.flatMap((field) => {
    const value = values[field.key as keyof typeof values];
    return value === undefined ? [] : [[columnForField(ordersCollection, field), value]];
  }));
}

/** Quotes and snapshots the current cart. The database transaction rechecks
 * mutable product and promotion facts before accepting the reservation. */
export async function prepareHostedCheckout(
  input: CheckoutRequest,
  user: AuthUser | null,
  attemptId: string
): Promise<CheckoutPlan> {
  const urls = hostedReturnUrls(attemptId);
  const request = attributedCheckout(input, user);
  const priced = await priceCheckout(request);
  const { resolvedLines, discount, breakdown } = priced;
  const currency = priced.currency.toLowerCase();
  const amountMinor = Math.round(breakdown.total * 100);
  assertHostedTotal(amountMinor);
  const orderNumber = `${shopConfig.orderNumberPrefix}-${attemptId}`;
  const preference = checkoutPreference(request, user);
  return {
    amountMinor,
    currency,
    orderNumber,
    snapshot: {
      order: checkoutOrderRow(orderValues(orderNumber, request, priced, user)),
      customer: {
        updateProfile: Boolean(user?.scope === "shop" && user.customerId),
        marketingOptIn: preference.marketingOptIn ?? false,
        ...(preference.marketingOptIn !== undefined ? { marketingOptInChanged: true } : {})
      },
      provider: { ...urls, email: request.customer.email },
      ...(discount ? { discount: discount.discount } : {}),
      lowStockThreshold: shopConfig.lowStockThreshold
    },
    products: resolvedLines.map(({ product, quantity, selectedSku }) => ({
      id: product.id,
      slug: product.slug,
      ...(selectedSku ? { sku: selectedSku } : {}),
      quantity,
      unitAmountMinor: Math.round(product.price * 100),
      currency: product.currency.toLowerCase(),
      preorder: product.availability === "preorder"
    })),
    discountId: discount?.record.id
  };
}

/** Standalone and project shops have the same guest ownership boundary. */
export async function checkout(
  input: CheckoutRequest, user: AuthUser | null, idempotencyKey?: unknown,
  /** Runs only when this would make a new order, never for a retry of one. */
  admit?: () => Promise<void>
): Promise<CheckoutResponse> {
  const request = attributedCheckout(input, user);
  const provider = getPaymentProvider();
  return simulatedCheckout(request, user, idempotencyKey, async (orderNumber) => {
    await admit?.();
    const priced = await priceCheckout(request);
    const { resolvedLines, currency, discount, breakdown } = priced;
    const { paymentStatus } = await provider.charge({
      amount: breakdown.total, currency, method: request.paymentMethod, orderNumber, customerEmail: request.customer.email
    });
    const values = {
      ...orderValues(orderNumber, request, priced, user),
      status: paymentStatus === "paid" ? "paid" : "pending", paymentStatus, placedAt: new Date().toISOString()
    };
    return {
      values, row: checkoutOrderRow(values), discount, ...checkoutPreference(request, user),
      lowStockThreshold: shopConfig.lowStockThreshold,
      products: resolvedLines.map(({ product, quantity, selectedSku }) => ({
        id: product.id, slug: product.slug, quantity, price: product.price, currency: product.currency,
        preorder: product.availability === "preorder", ...(selectedSku ? { sku: selectedSku } : {})
      }))
    };
  });
}
