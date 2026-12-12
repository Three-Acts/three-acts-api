import type { AuthUser } from "../../domains/auth/index.js";
import { columnForField, collectionRegistry, type CmsRecord, type CmsRecordValue } from "../../domains/cms-schema/index.js";
import type { QuoteResponse } from "../../contracts/commerce/api-contract.js";
import {
  isPurchasable,
  money,
  discountApplies,
  priceCart,
  serializeOrderItems,
  shopConfig,
  toOrder,
  type CartLine,
  type CheckoutRequest,
  type CheckoutResponse,
  type Discount,
  type OrderLineItem,
  type OrderPaymentStatus,
  type PaymentMethod,
  type PriceBreakdown,
  type Product,
  type ProductAvailability,
  type ShopPricing,
  type ValidateDiscountResponse,
  type ShippingMethod
} from "../../domains/ecommerce/index.js";
import { ApiError } from "../http.js";
import { workspaceEnv } from "../workspaces.js";
import { hostedPaymentOptions, hostedReturnUrls } from "../finance/checkout.js";
import type { CheckoutPlan } from "../finance/store.js";
import { createSystemRecord, findRecords, updateSystemRecord } from "../cms/service.js";
import { findDiscount, listLiveProducts } from "./catalogue.js";
import { getPaymentProvider } from "./payments.js";

const paymentMethods: readonly PaymentMethod[] = ["card", "eft", "paypal", "apple_pay", "gift_card"];
const shippingMethods: readonly ShippingMethod[] = ["domestic", "international", "collection"];
const MAX_LINES = 50;

function fail(message: string): never {
  throw new ApiError(400, "validation_error", message);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function validateLines(rawLines: unknown): CartLine[] {
  if (!Array.isArray(rawLines) || rawLines.length === 0) fail("At least one cart line is required.");
  if (rawLines.length > MAX_LINES) fail(`A checkout can contain at most ${MAX_LINES} lines.`);

  const seenSlugs = new Set<string>();
  return rawLines.map((raw, index) => {
    if (!raw || typeof raw !== "object") fail(`Line ${index + 1} is invalid.`);
    const line = raw as Record<string, unknown>;
    if (!isNonEmptyString(line.slug)) fail(`Line ${index + 1} is missing a product slug.`);
    const slug = line.slug.trim();
    if (seenSlugs.has(slug)) fail(`Duplicate line for "${slug}".`);
    seenSlugs.add(slug);
    const quantity = Number(line.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      fail(`"${slug}" quantity must be a whole number between 1 and 99.`);
    }
    return { slug, quantity };
  });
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
  const customer: CheckoutRequest["customer"] = { name: customerInput.name.trim(), email: customerInput.email.trim().toLowerCase() };
  if (isNonEmptyString(customerInput.phone)) customer.phone = customerInput.phone.trim();

  if (!input.shipping || typeof input.shipping !== "object") fail("shipping is required.");
  const shippingInput = input.shipping as Record<string, unknown>;
  if (!isNonEmptyString(shippingInput.name)) fail("shipping.name is required.");
  if (!isNonEmptyString(shippingInput.address)) fail("shipping.address is required.");
  if (!isNonEmptyString(shippingInput.city)) fail("shipping.city is required.");
  if (!isNonEmptyString(shippingInput.postalCode)) fail("shipping.postalCode is required.");
  const country = isNonEmptyString(shippingInput.country) ? shippingInput.country.trim().toUpperCase() : "";
  if (!/^[A-Z]{2}$/.test(country)) fail("shipping.country must be a 2-letter ISO country code.");
  const methodRaw = shippingInput.method;
  if (typeof methodRaw !== "string" || !shippingMethods.includes(methodRaw as ShippingMethod)) {
    fail(`shipping.method must be one of ${shippingMethods.join(", ")}.`);
  }

  const shipping: CheckoutRequest["shipping"] = {
    name: shippingInput.name.trim(),
    address: shippingInput.address.trim(),
    city: shippingInput.city.trim(),
    postalCode: shippingInput.postalCode.trim(),
    country,
    method: methodRaw as ShippingMethod
  };

  const paymentMethodRaw = input.paymentMethod;
  if (typeof paymentMethodRaw !== "string" || !paymentMethods.includes(paymentMethodRaw as PaymentMethod)) {
    fail(`paymentMethod must be one of ${paymentMethods.join(", ")}.`);
  }

  const request: CheckoutRequest = {
    lines,
    customer,
    shipping,
    paymentMethod: paymentMethodRaw as PaymentMethod
  };

  if (isNonEmptyString(input.discountCode)) request.discountCode = input.discountCode.trim().toUpperCase();
  if (typeof input.marketingOptIn === "boolean") request.marketingOptIn = input.marketingOptIn;
  if (isNonEmptyString(input.notes)) request.notes = String(input.notes).trim();

  return request;
}

type ResolvedLine = { product: Product; quantity: number };

/** Loads every line's live product, rejecting unknown/unpurchasable slugs and quantities the stock can't cover (preorder lines skip the stock check). */
async function resolveLines(lines: CartLine[]): Promise<ResolvedLine[]> {
  const products = new Map((await listLiveProducts()).map((product) => [product.slug, product]));
  const resolved: ResolvedLine[] = [];
  for (const line of lines) {
    const product = products.get(line.slug);
    if (!product) fail(`"${line.slug}" is no longer available.`);
    if (!validMoney(product.price) || product.price > 999_999.99) fail("A product price is invalid.");
    if (!isPurchasable(product)) fail(`"${product.title}" is not available for purchase.`);
    if (product.availability !== "preorder" && line.quantity > product.inventory) {
      fail(`Only ${product.inventory} left of "${product.title}".`);
    }
    resolved.push({ product, quantity: line.quantity });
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
  const discountCode = isNonEmptyString(body.discountCode) ? body.discountCode.trim().toUpperCase() : undefined;
  const { currency, breakdown } = await resolvePricedCart(lines, {
    discountCode,
    shippingMethod,
    country
  });
  const payment = hostedPaymentOptions(currency, breakdown.total);
  return { currency, breakdown, ...(payment ? { payment } : {}) };
}

type ResolvedDiscount = { discount: Discount; record: CmsRecord };

async function resolveDiscount(code: string | undefined): Promise<ResolvedDiscount | undefined> {
  if (!code) return undefined;
  const result = await findDiscount(code);
  if ("reason" in result) fail(result.reason);
  return result;
}

function validMoney(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(Math.round(value * 100)) && value >= 0 && value === money(value);
}

/** Site configuration is authoritative and is never supplied by the shopper. */
export function sitePricing(): ShopPricing | undefined {
  const raw = workspaceEnv("SHOP_PRICING");
  if (raw === undefined) return undefined;
  try {
    const policy = JSON.parse(raw);
    const { currency, vatRate, pricesIncludeVat, shipping } = policy;
    if (typeof currency === "string" && /^[A-Z]{3}$/.test(currency) &&
        typeof vatRate === "number" && vatRate >= 0 && vatRate <= 1 && Math.round(vatRate * 10_000) / 10_000 === vatRate &&
        typeof pricesIncludeVat === "boolean" &&
        typeof shipping.domesticCountry === "string" && /^[A-Z]{2}$/.test(shipping.domesticCountry) &&
        [shipping.domestic, shipping.international, shipping.freeOverInclVat].every(validMoney) &&
        (shipping.collection === undefined || shipping.collection === 0)) {
      const { domesticCountry, domestic, international, freeOverInclVat } = shipping;
      return { currency, vatRate, pricesIncludeVat, shipping: { domesticCountry, domestic, international, freeOverInclVat, collection: 0 } };
    }
  } catch {
    // Malformed or incomplete settings must never fall back to default prices.
  }
  throw new ApiError(503, "pricing_unconfigured", "Check the pricing settings for this website.");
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
      if (pricing.shipping.domestic || pricing.shipping.international) fail("Collection is unavailable for this website.");
    } else {
      shippingMethod = options.country === pricing.shipping.domesticCountry ? "domestic" : "international";
    }
  }
  const destination = { shippingMethod, country: options.country, pricing };
  const breakdown = priceCart(resolvedLines, { ...destination, discount: discount?.discount });
  if (discount) {
    const code = discount.discount;
    if (!validMoney(code.minimumSubtotal) || !validMoney(code.amount) || (code.kind === "percentage" && code.amount > 100)) {
      fail("That discount code is unavailable.");
    }
    if (!discountApplies(breakdown.subtotal, code)) fail("The minimum subtotal for this code has not been reached.");
    if (breakdown.total >= priceCart(resolvedLines, destination).total) {
      const alternate = shippingMethod === "domestic" ? "international" : "domestic";
      if (code.kind === "free_shipping" && priceCart(resolvedLines, { ...destination, shippingMethod: alternate }).shippingTotal > 0) {
        throw new ApiError(400, "validation_error", "Shipping is already free for this destination.", { destinationDependent: true });
      }
      fail("This code does not reduce the current order total.");
    }
  }
  return { resolvedLines, currency, discount, breakdown };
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
    const { discount, breakdown } = await resolvePricedCart(cart, {
      discountCode: code, ...destination
    }, pricing);
    return { valid: true, discount: discount?.discount, breakdown };
  } catch (error) {
    if (error instanceof ApiError && error.code === "validation_error") {
      const destinationDependent = (error.details as { destinationDependent?: boolean } | undefined)?.destinationDependent;
      return { valid: false, reason: error.message, ...(destinationDependent ? { destinationDependent } : {}) };
    }
    throw error;
  }
}

/** Next order number: `prefix-(max existing numeric suffix + 1)`, falling back to `prefix-10001` when there are no existing orders yet. */
async function nextOrderNumber(): Promise<string> {
  const prefix = shopConfig.orderNumberPrefix;
  const existing = await findRecords("orders", () => true);
  let max = 10000;
  for (const record of existing) {
    const orderNumber = String(record.values.orderNumber ?? "");
    if (!orderNumber.startsWith(`${prefix}-`)) continue;
    const suffix = Number(orderNumber.slice(prefix.length + 1));
    if (Number.isFinite(suffix) && suffix > max) max = suffix;
  }
  return `${prefix}-${max + 1}`;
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

/**
 * Decrements each purchased product's inventory and recomputes its
 * `availability` from the new count. Preorder lines are skipped entirely —
 * `resolveLines` never checked their inventory against quantity, so an
 * inventory count doesn't track a preorder's stock the same way.
 */
async function applyInventory(lines: ResolvedLine[]): Promise<void> {
  for (const { product, quantity } of lines) {
    if (product.availability === "preorder") continue;
    const inventory = Math.max(0, product.inventory - quantity);
    const availability: ProductAvailability = inventory === 0 ? "out_of_stock" : inventory <= shopConfig.lowStockThreshold ? "low_stock" : "in_stock";
    await updateSystemRecord("products", product.id, { inventory, availability }, { live: true });
  }
}

/** Creates the customer on first order, or updates their aggregates/blank contact fields on a repeat order. */
async function upsertCustomer(request: CheckoutRequest, breakdown: PriceBreakdown, paymentStatus: OrderPaymentStatus, placedAt: string, customerId?: string): Promise<void> {
  const email = request.customer.email;
  const existing = (await findRecords("customers", (record) =>
    customerId ? record.id === customerId : String(record.values.email ?? "").trim().toLowerCase() === email))[0];

  if (!existing) {
    await createSystemRecord("customers", {
      name: request.customer.name,
      email,
      phone: request.customer.phone ?? "",
      address: request.shipping.address,
      city: request.shipping.city,
      postalCode: request.shipping.postalCode,
      country: request.shipping.country,
      marketingOptIn: request.marketingOptIn ?? false,
      totalOrders: 1,
      lifetimeValue: paymentStatus === "paid" ? breakdown.total : 0,
      firstOrderAt: placedAt,
      lastOrderAt: placedAt
    });
    return;
  }

  const patch: Partial<Record<string, CmsRecordValue>> = {
    totalOrders: Number(existing.values.totalOrders ?? 0) + 1,
    lastOrderAt: placedAt
  };
  if (paymentStatus === "paid") {
    patch.lifetimeValue = Number(existing.values.lifetimeValue ?? 0) + breakdown.total;
  }
  if (!String(existing.values.firstOrderAt ?? "").trim()) {
    patch.firstOrderAt = placedAt;
  }
  if (!String(existing.values.phone ?? "").trim() && request.customer.phone) patch.phone = request.customer.phone;
  if (!String(existing.values.address ?? "").trim() && request.shipping.address) patch.address = request.shipping.address;
  if (!String(existing.values.city ?? "").trim() && request.shipping.city) patch.city = request.shipping.city;
  if (!String(existing.values.postalCode ?? "").trim() && request.shipping.postalCode) patch.postalCode = request.shipping.postalCode;
  if (!String(existing.values.country ?? "").trim() && request.shipping.country) patch.country = request.shipping.country;

  await updateSystemRecord("customers", existing.id, patch);
}

async function incrementDiscountUsage(discount: ResolvedDiscount | undefined): Promise<void> {
  if (!discount) return;
  await updateSystemRecord("discount-codes", discount.record.id, { timesUsed: Number(discount.record.values.timesUsed ?? 0) + 1 });
}

function attributedCheckout(input: CheckoutRequest, user: AuthUser | null): CheckoutRequest {
  return user?.scope === "shop"
    ? { ...input, customer: { ...input.customer, email: user.email.trim().toLowerCase() } }
    : input;
}

async function priceCheckout(request: CheckoutRequest) {
  return resolvePricedCart(request.lines, {
    discountCode: request.discountCode,
    shippingMethod: request.shipping.method,
    country: request.shipping.country
  });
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
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 1) {
    throw new ApiError(400, "invalid_payment_amount", "Hosted checkout requires a positive total in minor units.");
  }
  const orderNumber = `${shopConfig.orderNumberPrefix}-${attemptId}`;
  return {
    amountMinor,
    currency,
    orderNumber,
    snapshot: {
      order: checkoutOrderRow(orderValues(orderNumber, request, priced, user)),
      customer: {
        updateProfile: Boolean(user?.scope === "shop" && user.customerId),
        marketingOptIn: request.marketingOptIn ?? false
      },
      provider: { ...urls, email: request.customer.email },
      ...(discount ? { discount: discount.discount } : {}),
      lowStockThreshold: shopConfig.lowStockThreshold
    },
    products: resolvedLines.map(({ product, quantity }) => ({
      id: product.id,
      slug: product.slug,
      quantity,
      unitAmountMinor: Math.round(product.price * 100),
      currency: product.currency.toLowerCase(),
      preorder: product.availability === "preorder"
    })),
    discountId: discount?.record.id
  };
}

/** Retains the existing mock checkout response and record effects. */
export async function checkout(input: CheckoutRequest, user: AuthUser | null, shared = false): Promise<CheckoutResponse> {
  const request = attributedCheckout(input, user);
  const priced = await priceCheckout(request);
  const { resolvedLines, currency, discount, breakdown } = priced;

  const orderNumber = await nextOrderNumber();
  const charge = await getPaymentProvider().charge({
    amount: breakdown.total,
    currency,
    method: request.paymentMethod,
    orderNumber,
    customerEmail: request.customer.email
  });

  const placedAt = new Date().toISOString();
  const record = await createSystemRecord("orders", {
    ...orderValues(orderNumber, request, priced, user),
    status: charge.paymentStatus === "paid" ? "paid" : "pending",
    paymentStatus: charge.paymentStatus,
    placedAt
  });

  await applyInventory(resolvedLines);
  if (!shared || user?.customerId) {
    await upsertCustomer(request, breakdown, charge.paymentStatus, placedAt, user?.customerId);
  }
  await incrementDiscountUsage(discount);

  return { order: toOrder(record) };
}
