import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { parseOrderItems, priceCart, type ProductReview } from "../../domains/ecommerce/index.js";
import { ApiError, type ApiResponse } from "../../services/http.js";
import { MemoryIdentityStore, setIdentityStoreForTests } from "../../services/auth/identity-store.js";
import { issueSession } from "../../services/auth/sessions.js";
import reviews from "./products/[slug]/reviews.js";
import { MemoryDataStore } from "../../services/cms/memory-store.js";
import { setDataStoreForTests } from "../../services/cms/resolve-store.js";
import { createSystemRecord, findRecords } from "../../services/cms/service.js";
import { findDiscount, listApprovedReviews, listLiveProducts, submitReview } from "../../services/shop/catalogue.js";
import { checkout, quote, validateCheckout } from "../../services/shop/checkout.js";
import { getOrderForShopper, listOrdersForShopper } from "../../services/shop/orders.js";

/** Fresh, isolated store per test — a clone of the shared "Fynbos & Fire" seed so every test sees the same realistic catalogue/orders/customers without leaking mutations between tests. */
function freshStore(t: TestContext): void {
  setDataStoreForTests(new MemoryDataStore(async () => cloneSeedCollections()));
  t.after(() => setDataStoreForTests(undefined));
}

async function maxExistingOrderNumber(): Promise<number> {
  const orders = await findRecords("orders", () => true);
  return orders.reduce((max, record) => {
    const n = Number(String(record.values.orderNumber ?? "").replace(/^TA-/, ""));
    return Number.isFinite(n) && n > max ? n : max;
  }, 0);
}

async function purchasableProduct(minInventory = 1) {
  const products = await listLiveProducts();
  const product = products.find((p) => (p.availability === "in_stock" || p.availability === "low_stock") && p.inventory > minInventory);
  assert.ok(product, "expected at least one in-stock/low-stock product with spare inventory in the seed");
  return product!;
}

test("checkout: guest receives a priced order, stock and discount change, and no customer profile is created", async (t) => {
  freshStore(t);

  const product = await purchasableProduct(3);
  const maxBefore = await maxExistingOrderNumber();

  const discountLookup = await findDiscount("welcome10");
  assert.ok("discount" in discountLookup, "expected WELCOME10 to be a currently-redeemable seeded code");
  if (!("discount" in discountLookup)) return;
  const timesUsedBefore = Number(discountLookup.record.values.timesUsed ?? 0);

  const request = validateCheckout({
    lines: [{ slug: product.slug, quantity: 2 }],
    customer: { name: "Nomvula Test", email: "nomvula.test@example.com" },
    shipping: { name: "Nomvula Test", address: "12 Long St", city: "Cape Town", postalCode: "8001", country: "za", method: "domestic" },
    discountCode: "welcome10",
    paymentMethod: "card"
  });

  const { order } = await checkout(request, null);

  const expected = priceCart([{ product, quantity: 2 }], {
    discount: discountLookup.discount,
    shippingMethod: "domestic",
    country: "ZA"
  });

  assert.equal(order.subtotal, expected.subtotal);
  assert.equal(order.discountTotal, expected.discountTotal);
  assert.equal(order.taxTotal, expected.taxTotal);
  assert.equal(order.shippingTotal, expected.shippingTotal);
  assert.equal(order.total, expected.total);
  assert.equal(order.itemCount, 2);
  assert.equal(order.paymentStatus, "paid");
  assert.equal(order.status, "paid");
  assert.equal(order.orderNumber, `TA-${maxBefore + 1}`);
  assert.equal(order.items.length, 1);
  assert.equal(order.items[0]?.slug, product.slug);

  const updatedRecord = (await findRecords("products", (r) => r.values.slug === product.slug))[0];
  assert.equal(updatedRecord?.values.inventory, product.inventory - 2);
  assert.equal(updatedRecord?.liveValues?.inventory, product.inventory - 2);

  const customerRecords = await findRecords("customers", (r) => r.values.email === "nomvula.test@example.com");
  assert.equal(customerRecords.length, 0);

  const discountAfter = await findRecords("discount-codes", (r) => r.id === discountLookup.record.id);
  assert.equal(discountAfter[0]?.values.timesUsed, timesUsedBefore + 1);
});

test("quote uses checkout's live prices and stock rules without contacting the payment provider or changing records", async (t) => {
  freshStore(t);
  const product = await purchasableProduct(2);
  const orderBefore = await maxExistingOrderNumber();
  const discountBefore = await findDiscount("WELCOME10");
  assert.ok("record" in discountBefore);
  const stockBefore = (await findRecords("products", ({ id }) => id === product.id))[0]?.values.inventory;
  const customerCountBefore = (await findRecords("customers", () => true)).length;
  const paymentProvider = process.env.PAYMENT_PROVIDER;
  process.env.PAYMENT_PROVIDER = "unconfigured-test-provider";
  t.after(() => {
    if (paymentProvider === undefined) delete process.env.PAYMENT_PROVIDER;
    else process.env.PAYMENT_PROVIDER = paymentProvider;
  });

  const input = { lines: [{ slug: product.slug, quantity: 2 }], discountCode: " welcome10 ", country: "za", shippingMethod: "domestic" };
  await assert.rejects(quote(input), { code: "payment_unavailable", message: "Online payment is currently unavailable." });
  process.env.PAYMENT_PROVIDER = "mock";
  const actual = await quote(input);
  assert.match(actual.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(actual, {
    revision: actual.revision,
    pricedLines: [{ slug: product.slug, sku: product.sku, title: product.title, quantity: 2, unitPrice: product.price }],
    currency: product.currency,
    breakdown: priceCart([{ product, quantity: 2 }], { discount: discountBefore.discount, shippingMethod: "domestic", country: "ZA" })
  });
  await assert.rejects(
    quote({ ...input, lines: [{ slug: product.slug, quantity: 2 }, { slug: product.slug, quantity: 1 }] }),
    (error: unknown) => error instanceof ApiError && error.code === "validation_error" && /Duplicate line/.test(error.message)
  );
  const stocked = (await listLiveProducts()).find(({ inventory, availability }) => inventory > 0 && inventory < 99 && (availability === "in_stock" || availability === "low_stock"));
  assert.ok(stocked);
  await assert.rejects(
    quote({ ...input, lines: [{ slug: stocked.slug, quantity: stocked.inventory + 1 }] }),
    (error: unknown) => error instanceof ApiError && error.code === "validation_error" && /left/.test(error.message)
  );
  assert.equal(await maxExistingOrderNumber(), orderBefore);
  assert.equal((await findRecords("customers", () => true)).length, customerCountBefore);
  assert.equal((await findRecords("products", ({ id }) => id === product.id))[0]?.values.inventory, stockBefore);
  const discountAfter = await findDiscount("WELCOME10");
  assert.ok("record" in discountAfter);
  assert.equal(discountAfter.record.values.timesUsed, discountBefore.record.values.timesUsed);
});

test("checkout: rejects a line quantity above inventory", async (t) => {
  freshStore(t);
  const products = await listLiveProducts();
  // Needs inventory under 99 so `inventory + 1` still passes the 1..99
  // quantity-range check in validateCheckout and only the stock check fails.
  const product = products.find((p) => (p.availability === "in_stock" || p.availability === "low_stock") && p.inventory > 0 && p.inventory < 99);
  assert.ok(product, "expected a purchasable product with inventory under 99 in the seed");

  const request = validateCheckout({
    lines: [{ slug: product!.slug, quantity: product!.inventory + 1 }],
    customer: { name: "Over Order", email: "over.order@example.com" },
    shipping: { name: "Over Order", address: "1 Main Rd", city: "Cape Town", postalCode: "8001", country: "ZA", method: "domestic" },
    paymentMethod: "card"
  });

  await assert.rejects(
    () => checkout(request, null),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "validation_error");
      assert.match(error.message, /left/i);
      return true;
    }
  );
});

test("findDiscount: reports a reason for an unknown code instead of throwing", async (t) => {
  freshStore(t);
  const result = await findDiscount("NOT-A-REAL-CODE");
  assert.ok("reason" in result);
  if ("reason" in result) {
    assert.equal(result.reason, "That discount code doesn't exist.");
  }
});

test("submitReview: stores an unapproved, unverified review by default, and listApprovedReviews excludes it", async (t) => {
  freshStore(t);
  const product = await purchasableProduct(0);

  const before = await listApprovedReviews(product.slug);

  const review = await submitReview(product.slug, {
    title: "Solid everyday coffee",
    customerName: "Anonymous Shopper",
    customerEmail: "never-bought-anything@example.com",
    rating: 4,
    body: "Good balance, would buy again."
  });

  assert.equal(review.verifiedPurchase, false);

  const record = (await findRecords("product-reviews", (r) => r.id === review.id))[0];
  assert.equal(record?.values.approved, false);
  assert.equal(record?.values.source, "site");

  const after = await listApprovedReviews(product.slug);
  assert.equal(after.length, before.length, "an unapproved review must not appear in listApprovedReviews");
});

test("only an active shopper can verify their own purchase when submitting a review", async (t) => {
  freshStore(t);
  const identities = new MemoryIdentityStore();
  setIdentityStoreForTests(identities);
  t.after(() => setIdentityStoreForTests(undefined));

  const paidOrders = await findRecords("orders", (record) => record.values.paymentStatus === "paid");
  const order = paidOrders.find((record) => parseOrderItems(record.values.items).length);
  assert.ok(order);
  const productSlug = parseOrderItems(order.values.items)[0].slug;
  const buyerEmail = String(order.values.customerEmail);
  const [buyer] = await findRecords("customers", (record) => record.values.email === buyerEmail);
  assert.ok(buyer);
  const identity = await identities.create({ email: buyerEmail, passwordHash: "fixture-only", customerId: buyer.id });

  const { token } = issueSession({
    id: `customer:${buyer.id}`, email: buyerEmail, name: "Buyer", scope: "shop", customerId: buyer.id, sessionVersion: identity.sessionVersion
  });
  const otherEmail = "unrelated-reviewer@example.com";
  const otherId = "another-customer";
  const otherIdentity = await identities.create({ email: otherEmail, passwordHash: "fixture-only", customerId: otherId });
  const { token: otherToken } = issueSession({
    id: `customer:${otherId}`, email: otherEmail, name: "Other buyer", scope: "shop", customerId: otherId, sessionVersion: otherIdentity.sessionVersion
  });

  async function post(customerEmail: string, bearer?: string): Promise<ProductReview> {
    let status: number | undefined;
    let dto: ApiResponse<{ review: ProductReview }> | undefined;
    await reviews({
      method: "POST",
      query: { slug: productSlug },
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      body: {
        title: "Exactly what I expected", customerName: "A buyer", customerEmail, rating: 5,
        body: "Ordered before, ordering again."
      }
    } as unknown as VercelRequest, {
      setHeader() {},
      status(code: number) { status = code; return this; },
      json(value: ApiResponse<{ review: ProductReview }>) { dto = value; return this; }
    } as unknown as VercelResponse);
    assert.equal(status, 201, JSON.stringify(dto));
    assert.ok(dto?.ok);
    return dto.data.review;
  }

  assert.equal((await post(buyerEmail)).verifiedPurchase, false, "a supplied email provides no account proof");
  assert.equal((await post(buyerEmail, otherToken)).verifiedPurchase, false, "a different shopper's session provides no proof of another order");
  const verified = await post(otherEmail, token);
  assert.equal(verified.verifiedPurchase, true);
  assert.equal("customerEmail" in verified, false);
  const [savedReview] = await findRecords("product-reviews", ({ id }) => id === verified.id);
  assert.equal(savedReview?.values.customerEmail, buyerEmail);

  await identities.update(identity.id, { disabledAt: new Date().toISOString() });
  assert.equal((await post(buyerEmail, token)).verifiedPurchase, false, "a disabled shopper's old session provides no account proof");
});

test("orders preserve old isolated history while new guest orders cannot be claimed by email", async (t) => {
  freshStore(t);
  const product = await purchasableProduct(2);
  const customer = await createSystemRecord("customers", { name: "Order owner", email: "owner@example.com" });
  const owner = { id: `customer:${customer.id}`, customerId: customer.id, name: "Order owner", email: "owner@example.com", scope: "shop" as const };

  const legacy = await createSystemRecord("orders", {
    orderNumber: "LEGACY-ORDER", customerEmail: owner.email, status: "pending",
    paymentStatus: "awaiting", currency: "USD", placedAt: "2025-01-01T00:00:00Z"
  });

  const request = validateCheckout({
    lines: [{ slug: product.slug, quantity: 1 }],
    customer: { name: owner.name, email: owner.email },
    shipping: { name: owner.name, address: "5 Kloof St", city: "Cape Town", postalCode: "8001", country: "ZA", method: "collection" },
    paymentMethod: "eft"
  });
  const guest = await checkout(request, null);
  const signed = await checkout(request, owner);
  const stranger = { ...owner, id: "stranger", customerId: "another-customer", email: "stranger@example.com" };

  assert.deepEqual((await listOrdersForShopper(owner)).map((item) => item.orderNumber), [signed.order.orderNumber, legacy.values.orderNumber]);
  assert.equal(await getOrderForShopper(guest.order.orderNumber, owner), null);
  assert.equal((await getOrderForShopper(signed.order.orderNumber, owner))?.id, signed.order.id);
  assert.equal(await getOrderForShopper(signed.order.orderNumber, stranger), null);
  assert.deepEqual(await listOrdersForShopper(stranger), []);
});

test("submitReview refuses an over-long email and text that can't be stored", async (t) => {
  freshStore(t);
  const { slug } = await purchasableProduct(0);
  const review = { title: "Good", customerName: "Shopper", rating: 5, body: "Two lines.\nBoth fine." };
  for (const bad of [{ title: "A\u0000" }, { customerName: "A\udc00" }, { body: "A\u0000B" }, { customerEmail: "a\u0000@example.com" }]) {
    await assert.rejects(submitReview(slug, { ...review, ...bad }), { code: "validation_error", message: /characters that can't be used/ });
  }
  await assert.rejects(submitReview(slug, { ...review, customerEmail: "a".repeat(250) + "@example.com" }), { code: "validation_error" });
  const body = "O\u0092Brien\u000B\u000C\u0002 liked it.";
  assert.equal((await submitReview(slug, { ...review, body })).body, body);
});
