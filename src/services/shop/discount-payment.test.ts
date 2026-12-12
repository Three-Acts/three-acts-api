import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { CheckoutRequest } from "../../contracts/commerce/api-contract.js";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { createHostedCheckout } from "../finance/checkout.js";
import { hostedProviders } from "../finance/registry.js";
import type { AttemptStore, CheckoutAttempt } from "../finance/store.js";
import { checkout, prepareHostedCheckout, previewDiscount, quote } from "./checkout.js";

const lines = [{ slug: "book", quantity: 1 }];
const discounts = { GIVEAWAY: 100, SMALL: 9.51, LIMIT: 9.5, PAID: 2, PENCE: 9.71, SAVE: 9 };

async function shop(t: TestContext, currency = "USD", inventory = 2) {
  const env = process.env;
  process.env = {
    NODE_ENV: "test", PAYMENT_PROVIDER: "stripe", PAYMENT_RETURN_ORIGIN: "https://shop.example.test",
    SUPABASE_URL: "https://database.example.test", SUPABASE_SERVICE_ROLE_KEY: "fixture-only",
    STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: "whsec_fixture"
  };
  t.after(() => {
    process.env = env;
    setDataStoreForTests(undefined);
  });
  const store = new MemoryDataStore();
  setDataStoreForTests(store);
  const products = collectionRegistry.find(c => c.id === "products")!;
  await store.insertRecords(products, [{
    publishStatus: "queued_to_publish",
    values: { title: "Book", slug: "book", sku: "BK", price: 10, currency, inventory, availability: "in_stock" }
  }]);
  await store.publishQueued(products);
  await store.insertRecords(collectionRegistry.find(c => c.id === "discount-codes")!,
    Object.entries(discounts).map(([code, amount]) => ({
      id: code, publishStatus: "published",
      values: { code, amount, discountType: code === "GIVEAWAY" ? "percentage" : "fixed_amount", active: true, timesUsed: 0, usageLimit: 1 }
    })));
  return store;
}

// Exercise the real replay, pricing, provider limits and reservation boundary, without I/O.
function hosted() {
  const holds: (string | undefined)[] = [];
  let attempt: CheckoutAttempt | null = null;
  const store: AttemptStore = {
    async getByKey(_, digest) { return attempt?.key_hash === digest ? attempt : null; },
    async reserve(input) {
      holds.push(input.discountId);
      attempt = {
        id: input.id, site_key: input.siteKey, provider: input.provider, key_hash: input.keyHash,
        request_hash: input.requestHash, principal: input.principal, amount_minor: input.amountMinor,
        currency: input.currency, status: "reserved", provider_reference: null, redirect_url: null,
        order_number: input.orderNumber, checkout_payload: input.snapshot, created_at: new Date().toISOString()
      };
      return attempt;
    },
    async recordSession(session) {
      assert.ok(attempt);
      attempt = { ...attempt, status: "pending", provider_reference: session.reference, redirect_url: session.redirectUrl ?? null };
      return attempt;
    },
    async getById() { throw new Error("Unexpected lookup"); },
    async settle() { throw new Error("Unexpected settlement"); },
    async releaseUncreated() { throw new Error("Unexpected release"); }
  };
  const provider = hostedProviders.resolve("stripe");
  const payments: number[] = [];
  provider.start = async input => {
    payments.push(input.amountMinor);
    return { ...input, status: "pending", reference: "cs_test_fixture", redirectUrl: "https://checkout.example.test" };
  };
  const checkout = createHostedCheckout({ scope: "fixture/main", provider, store });
  const key = randomUUID();
  function start(discountCode: string, country = "US") {
    const request: CheckoutRequest = {
      lines, discountCode, paymentMethod: "card",
      customer: { name: "Reader", email: "reader@example.test" },
      shipping: { name: "Reader", address: "Main", city: "Town", postalCode: "12345", method: "domestic", country }
    };
    return checkout.start(request, null, key, id => prepareHostedCheckout(request, null, id));
  }
  return { holds, payments, start };
}

test("zero and one cent below minimum fail before reservation, the minimum works once on retry", async t => {
  await shop(t);
  const { holds, payments, start } = hosted();
  for (const [discountCode, message] of [["GIVEAWAY", /free orders/], ["SMALL", /\$0\.49.*\$0\.50/]] as const) {
    const preview = await previewDiscount(discountCode, lines);
    assert.equal(preview.valid, false);
    assert.match(preview.reason!, /This code leaves/i);
    assert.match(preview.reason!, discountCode === "GIVEAWAY" ? /nothing to pay.*Try another code/ : /\$0\.49 to pay.*\$0\.50/);
    await assert.rejects(quote({ lines, discountCode, country: "US", shippingMethod: "domestic" }), { code: "invalid_payment_amount", message });
    await assert.rejects(start(discountCode), { code: "invalid_payment_amount", message });
  }
  assert.deepEqual(holds, []);
  assert.deepEqual(payments, []);

  const preview = await previewDiscount("LIMIT", lines);
  assert.equal(preview.valid, true);
  assert.equal(preview.breakdown?.total, 0.5);
  const result = await quote({ lines, discountCode: "LIMIT", country: "US", shippingMethod: "domestic" });
  assert.deepEqual(result.breakdown, preview.breakdown);
  const checkout = await start("LIMIT");
  // A changed price policy would fail if a replay repriced the old basket.
  process.env.SHOP_PRICING = "unavailable";
  assert.deepEqual(await start("LIMIT"), checkout);
  assert.deepEqual(holds, ["LIMIT"]);
  assert.deepEqual(payments, [50]);
});

test("a stock shortage blocks pricing without rejecting a code that works on the corrected quantity", async t => {
  await shop(t, "USD", 1);
  const blocked = await previewDiscount("SAVE", [{ slug: "book", quantity: 2 }]);
  assert.equal(blocked.valid, false);
  assert.equal(blocked.cartBlocked, true);
  assert.match(blocked.reason!, /Only 1 left/);
  const corrected = await previewDiscount("SAVE", lines);
  assert.equal(corrected.valid, true);
  assert.equal(corrected.breakdown?.total, 1);
  const invalid = await previewDiscount("MISSING", lines);
  assert.equal(invalid.valid, false);
  assert.equal(invalid.cartBlocked, undefined);
});

test("the same remaining amount can clear a different currency’s minimum", async t => {
  await shop(t, "GBP");
  const preview = await previewDiscount("SMALL", lines, "GB");
  assert.equal(preview.valid, true);
  assert.equal(preview.breakdown?.total, 0.49);
  const payment = hosted();
  await payment.start("SMALL", "GB");
  assert.deepEqual(payment.payments, [49]);
  const rejected = await previewDiscount("PENCE", lines, "GB");
  assert.equal(rejected.valid, false);
  assert.match(rejected.reason!, /This code leaves £0\.29 to pay.*£0\.30/);
});

test("charged delivery can make a full discount payable, and changing destination can undo that", async t => {
  await shop(t);
  process.env.SHOP_PRICING = JSON.stringify({
    currency: "USD", vatRate: 0, pricesIncludeVat: true,
    shipping: { domesticCountry: "US", domestic: 0.49, international: 3, freeOverInclVat: 50 }
  });
  for (const [discountCode, total] of [["PAID", 11], ["GIVEAWAY", 3]] as const) {
    const preview = await previewDiscount(discountCode, lines, "ZA");
    assert.equal(preview.valid, true);
    assert.equal(preview.breakdown?.total, total);
    const result = await quote({ lines, discountCode, country: "ZA", shippingMethod: "domestic" });
    assert.deepEqual(result.breakdown, preview.breakdown);
    const checkout = hosted();
    await checkout.start(discountCode, "ZA");
    assert.deepEqual(checkout.payments, [total * 100]);
  }
  assert.equal((await previewDiscount("GIVEAWAY", lines, "US")).valid, false);
});

test("payment setup failures do not invalidate promotions, local mock and simulated preview still accept zero", async t => {
  const store = await shop(t);
  delete process.env.STRIPE_WEBHOOK_SECRET;
  await assert.rejects(previewDiscount("PAID", lines), { code: "payment_unavailable", status: 503 });
  delete process.env.PAYMENT_PROVIDER;
  for (const mode of ["local", "preview"]) {
    if (mode === "preview") Object.assign(process.env, { VERCEL_ENV: "preview", PAYMENT_MODE: "demo", PAYMENT_PROVIDER: "mock" });
    const preview = await previewDiscount("GIVEAWAY", lines);
    assert.equal(preview.valid, true);
    assert.equal(preview.breakdown?.total, 0);
    const result = await quote({ lines, discountCode: "GIVEAWAY", country: "US", shippingMethod: "domestic" });
    assert.deepEqual(result.breakdown, preview.breakdown);
  }
  const key = `simulated:${randomUUID()}`;
  const submit = () => checkout({
    lines, discountCode: "GIVEAWAY", paymentMethod: "card",
    customer: { name: "Reader", email: "reader@example.test" },
    shipping: { name: "Reader", address: "Main", city: "Town", postalCode: "12345", method: "domestic", country: "US" }
  }, null, key);
  const { order } = await submit();
  assert.equal(order.total, 0);
  assert.equal((await submit()).order.orderNumber, order.orderNumber);
  assert.equal(await store.countRecords(collectionRegistry.find(c => c.id === "orders")!), 1);
  const codes = collectionRegistry.find(c => c.id === "discount-codes")!;
  assert.equal((await store.getRecord(codes, "GIVEAWAY"))?.values.timesUsed, 1);
  const products = collectionRegistry.find(c => c.id === "products")!;
  assert.equal((await store.listLiveRecords(products, {})).records[0].values.inventory, 1);
  assert.equal((await previewDiscount("GIVEAWAY", lines)).valid, false);
});
