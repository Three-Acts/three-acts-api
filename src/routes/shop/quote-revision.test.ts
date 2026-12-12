import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { CheckoutRequest, QuoteChangeDetails, QuoteResponse } from "../../contracts/commerce/api-contract.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { MemoryDataStore } from "../../services/cms/memory-store.js";
import { setDataStoreForTests } from "../../services/cms/resolve-store.js";
import { createSystemRecord, findRecords, updateSystemRecord } from "../../services/cms/service.js";
import { createHostedCheckout } from "../../services/finance/checkout.js";
import type { CheckoutAttempt } from "../../services/finance/store.js";
import { ApiError } from "../../services/http.js";
import { checkout, prepareHostedCheckout, quote, quoteDestination, validateCheckout } from "../../services/shop/checkout.js";
import quoteRoute from "./quote.js";

function fixture(t: TestContext) {
  const original = process.env;
  process.env = { PAYMENT_PROVIDER: "mock", PAYMENT_RETURN_ORIGIN: "https://test.example" };
  const seed = cloneSeedCollections();
  const lines = ["web-app", "api-app"].map((slug) => ({ slug, quantity: 1 }));
  const ids = lines.map(({ slug }) => {
    const record = seed.products.find(({ values }) => values.slug === slug)!;
    record.values = { ...record.values, currency: "ZAR", price: 100 };
    record.liveValues = { ...record.values };
    return record.id;
  });
  setDataStoreForTests(new MemoryDataStore(() => seed));
  t.after(() => {
    setDataStoreForTests(undefined);
    process.env = original;
  });
  const input = validateCheckout({
    lines, customer: { name: "Shopper", email: "fixture@example.test" }, paymentMethod: "card",
    shipping: { name: "Shopper", address: "1 Example St", city: "Nairobi", postalCode: "00100", country: "KE", method: "domestic" }
  });
  return {
    input,
    estimate: () => quote({ lines, country: input.shipping.country, shippingMethod: "domestic", discountCode: input.discountCode }),
    price: (index: number, price: number) => updateSystemRecord("products", ids[index], { price }, { live: true })
  };
}

function accept(input: CheckoutRequest, previous: QuoteResponse) {
  const { revision, currency, breakdown } = previous;
  return validateCheckout({ ...input, acceptedQuote: { revision, currency, totalMinor: Math.round(breakdown.total * 100) } });
}

async function changes(promise: Promise<unknown>) {
  const failure: unknown = await promise.catch((error: unknown) => error);
  assert.ok(failure instanceof ApiError);
  assert.equal(failure.status, 409);
  assert.equal(failure.code, "quote_changed");
  return failure.details as QuoteChangeDetails;
}

test("public defaults inherit and override the site's domestic destination, including deferred estimates", async (t) => {
  const { input, estimate } = fixture(t);
  assert.deepEqual(quoteDestination(), { defaultCountry: "US", delivery: false });
  const policy = (settings: Record<string, unknown>) => {
    process.env.SHOP_PRICING = JSON.stringify({
      currency: "ZAR", vatRate: 0, pricesIncludeVat: false,
      shipping: { domesticCountry: "ZA", domestic: 50, international: 150, freeOverInclVat: 1000, ...settings }
    });
  };
  policy({ delivery: true });
  let response: unknown;
  await quoteRoute({ method: "GET", query: {}, headers: {} } as unknown as VercelRequest, {
    setHeader() {}, status() { return this; }, json(value: unknown) { response = value; }
  } as unknown as VercelResponse);
  assert.deepEqual(response, { ok: true, data: { defaultCountry: "ZA", delivery: true } });
  const international = await estimate();
  assert.equal(international.breakdown.shippingTotal, 150);
  input.shipping.country = "ZA";
  assert.equal((await estimate()).breakdown.shippingTotal, 50);
  input.shipping.country = "KE";
  const { order } = await checkout(accept({ ...input, billing: input.shipping }, international), null);
  assert.equal(order.shippingCountry, "KE");
  assert.equal(order.total, international.breakdown.total);
  policy({ defaultCountry: "US" });
  assert.equal(quoteDestination().defaultCountry, "US");
  policy({ defaultCountry: null });
  assert.equal(quoteDestination().defaultCountry, null);
  policy({ defaultCountry: "bad" });
  assert.throws(quoteDestination, { code: "pricing_unconfigured" });
  policy({ delivery: true, domestic: 0, international: 0 });
  await assert.rejects(quote({ lines: input.lines, country: "ZA", shippingMethod: "collection" }), /Collection is unavailable/);
});

test("integer minor units, revision and currency are independent guards", async (t) => {
  const { input, estimate } = fixture(t);
  const current = await estimate();
  const request = accept(input, current);
  for (const totalMinor of [1.5, -1, "20000", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validateCheckout({ ...input, acceptedQuote: { ...request.acceptedQuote, totalMinor } }), { code: "validation_error" });
  }
  for (const invalid of [{ totalMinor: 19999 }, { currency: "USD" }, { revision: "0".repeat(64) }]) {
    const rejected = validateCheckout({ ...request, acceptedQuote: { ...request.acceptedQuote, ...invalid } });
    const change = await changes(checkout(rejected, null));
    assert.deepEqual(change.quote, current);
    assert.equal(change.discountRemoved, false);
  }
});

test("equal totals still require review when tax and delivery offset each other", async (t) => {
  const { input, estimate } = fixture(t);
  input.shipping.country = "ZA";
  const rates = (vatRate: number, domestic: number) => {
    process.env.SHOP_PRICING = JSON.stringify({
      currency: "ZAR", vatRate, pricesIncludeVat: false,
      shipping: { domesticCountry: "ZA", domestic, international: 150, freeOverInclVat: 1000 }
    });
  };
  rates(0.1, 50);
  const previous = await estimate();
  rates(0.15, 40);
  const { quote } = await changes(checkout(accept(input, previous), null));
  assert.equal(quote.breakdown.total, previous.breakdown.total);
  assert.equal(quote.breakdown.taxTotal, 30);
  assert.equal(quote.breakdown.shippingTotal, 40);
  assert.notEqual(quote.revision, previous.revision);
});

test("expired discount prompts explicit review with the full new quote and no redemption", async (t) => {
  const { input, estimate } = fixture(t);
  input.discountCode = "REVIEW10";
  const discount = await createSystemRecord("discount-codes", {
    code: input.discountCode, discountType: "percentage", amount: 10, minimumSubtotal: 0, active: true, usageLimit: 1, timesUsed: 0
  });
  const accepted = accept(input, await estimate());
  assert.equal(accepted.acceptedQuote?.totalMinor, 18000);
  await updateSystemRecord("discount-codes", discount.id, { active: false });
  const count = (await findRecords("orders", () => true)).length;
  const change = await changes(checkout(accepted, null));
  assert.equal(change.discountRemoved, true);
  assert.equal(change.quote.breakdown.total, 200);
  assert.equal((await findRecords("orders", () => true)).length, count);
  delete input.discountCode;
  const result = await checkout(accept(input, change.quote), null);
  assert.equal(result.order.total, 200);
  assert.equal((await findRecords("discount-codes", ({ id }) => id === discount.id))[0].values.timesUsed, 0);
});

test("offsetting changes and a second increase create no session until accepted, then replay the original key", async (t) => {
  const { input, price, estimate } = fixture(t);
  const key = "b97977cb-bbfd-44fe-85a5-3502578fe69c";
  const calls: number[] = [];
  let attempt: CheckoutAttempt | null = null;
  let reserved = 0;
  const hosted = createHostedCheckout({
    scope: "fixture/site",
    store: {
      async getByKey() { return attempt; },
      async getById() { return attempt; },
      async reserve(plan) {
        reserved++;
        attempt = {
          id: plan.id, site_key: plan.siteKey, provider: plan.provider, key_hash: plan.keyHash, principal: plan.principal,
          request_hash: plan.requestHash, amount_minor: plan.amountMinor, currency: plan.currency, order_number: plan.orderNumber,
          provider_reference: null, redirect_url: null, status: "reserved", checkout_payload: plan.snapshot, created_at: new Date().toISOString()
        };
        return attempt;
      },
      async recordSession(session) {
        assert.ok(attempt);
        attempt = { ...attempt, status: "pending", provider_reference: session.reference, redirect_url: session.redirectUrl! };
        return attempt;
      },
      async releaseUncreated() { throw new Error("unexpected release"); },
      async settle() { throw new Error("unexpected settlement"); }
    },
    provider: {
      id: "fixture", methods: ["card"], mode: "demo", credentialFingerprint: "fixture",
      validReference: () => true, acceptsAmount: () => true, findSession: async () => null, verifyWebhook: () => null,
      async retrieve() { throw new Error("unexpected refresh"); },
      async start(request) {
        calls.push(request.amountMinor);
        return { ...request, status: "pending", reference: "fixture", redirectUrl: "https://example.test/payment" };
      }
    }
  });
  const start = (request: CheckoutRequest) => hosted.start(request, null, key, (id) => prepareHostedCheckout(request, null, id));
  const first = await estimate();
  await price(0, 105);
  await price(1, 95);
  const second = (await changes(start(accept(input, first)))).quote;
  assert.deepEqual(second.breakdown, first.breakdown);
  assert.notEqual(second.revision, first.revision);
  assert.deepEqual(second.pricedLines.map((line) => line.unitPrice), [105, 95]);
  await price(0, 107.29);
  const third = (await changes(start(accept(input, second)))).quote;
  assert.equal(third.breakdown.total, 202.29);
  assert.equal(reserved, 0);
  assert.equal(calls.length, 0);
  const confirmed = accept(input, third);
  const result = await start(confirmed);
  await price(0, 111);
  assert.deepEqual(await start(confirmed), result);
  process.env.SHOP_PRICING = JSON.stringify({
    currency: "ZAR", vatRate: 0, pricesIncludeVat: false,
    shipping: { delivery: true, domesticCountry: "ZA", domestic: 0, international: 0, freeOverInclVat: 0 }
  });
  assert.deepEqual(await start(validateCheckout(confirmed)), result);
  assert.deepEqual(calls, [20229]);
  assert.equal(reserved, 1);
});
