import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { cloneSeedCollections } from "../../../domains/cms-schema/seed/index.js";
import type { ValidateDiscountResponse } from "../../../domains/ecommerce/index.js";
import { MemoryDataStore } from "../../../services/cms/memory-store.js";
import { setDataStoreForTests } from "../../../services/cms/resolve-store.js";
import { createSystemRecord, findRecords } from "../../../services/cms/service.js";
import type { ApiResponse } from "../../../services/http.js";
import { checkout, prepareHostedCheckout, quote, validateCheckout } from "../../../services/shop/checkout.js";
import validate from "./validate.js";

const attemptId = "9b39222d-9414-44a6-ab59-74c5ad1d71c0";

function cart(discountCode: string, slug = "web-app") {
  return validateCheckout({
    lines: [{ slug, quantity: 1 }],
    customer: { name: "Test Buyer", email: "discount-buyer@example.test" },
    shipping: { name: "Test Buyer", address: "1 Kloof St", city: "Cape Town", postalCode: "8001", country: "ZA", method: "domestic" },
    discountCode, paymentMethod: "card"
  });
}

function fixture(t: TestContext) {
  const previous = process.env;
  process.env = { ...previous, PAYMENT_PROVIDER: "mock", PAYMENT_RETURN_ORIGIN: "https://shop.example.test" };
  delete process.env.SHOP_PRICING;
  const seed = cloneSeedCollections();
  for (const [slug, price, currency] of [["web-app", 100, "ZAR"], ["api-app", 99.99, "ZAR"], ["cms-app", 0.35, "ZAR"]] as const) {
    const product = seed.products.find(({ values }) => values.slug === slug)!;
    product.values = { ...product.values, price, currency };
    product.liveValues = { ...product.values };
  }
  setDataStoreForTests(new MemoryDataStore(() => seed));
  t.after(() => {
    setDataStoreForTests(undefined);
    process.env = previous;
  });
}

async function preview(input: ReturnType<typeof cart>, destination: { country?: string; shippingMethod?: string } = {}) {
  let dto: ApiResponse<ValidateDiscountResponse> | undefined;
  await validate({
    method: "POST", query: {}, headers: {}, body: { code: input.discountCode, lines: input.lines, ...destination }
  } as unknown as VercelRequest, {
    setHeader() {},
    status() { return this; },
    json(value: ApiResponse<ValidateDiscountResponse>) { dto = value; return this; }
  } as unknown as VercelResponse);
  assert.ok(dto?.ok, JSON.stringify(dto));
  return dto.data;
}

async function promotion(code: string, amount: number, minimumSubtotal: number, discountType = "percentage") {
  const record = await createSystemRecord("discount-codes", {
    code, discountType, amount, minimumSubtotal, active: true, usageLimit: 1, timesUsed: 0
  });
  return async () => (await findRecords("discount-codes", ({ id }) => id === record.id))[0].values.timesUsed;
}

function quoteCart(input: ReturnType<typeof cart>) {
  return quote({ ...input, country: input.shipping.country, shippingMethod: input.shipping.method });
}

async function rejectEverywhere(input: ReturnType<typeof cart>, reason: RegExp) {
  const result = await preview(input);
  assert.equal(result.valid, false);
  assert.match(result.reason ?? "", reason);
  const failure = { code: "validation_error", message: result.reason };
  await assert.rejects(quoteCart(input), failure);
  await assert.rejects(prepareHostedCheckout(input, null, attemptId), failure);
  await assert.rejects(checkout(input, null), failure);
}

test("a one-use discount remains available below the minimum and is applied exactly at it", async (t) => {
  fixture(t);
  const used = await promotion("SAVE10", 10, 100);
  await rejectEverywhere(cart("SAVE10", "api-app"), /minimum subtotal/);
  assert.equal(await used(), 0);
  const input = cart("SAVE10");
  const result = await preview(input);
  assert.equal(result.valid, true);
  assert.equal(result.breakdown?.total, 90);
  assert.deepEqual((await quoteCart(input)).breakdown, result.breakdown);
  const plan = await prepareHostedCheckout(input, null, attemptId);
  assert.ok(plan.discountId);
  assert.equal(plan.amountMinor, 9000);
  assert.equal(plan.snapshot.discount?.minimumSubtotal, 100);
  assert.equal(await used(), 0);
  assert.equal((await checkout(input, null)).order.discountTotal, 10);
  assert.equal(await used(), 1);
  assert.equal((await preview(input)).valid, false);
});

test("rejects promotions with no savings and rounds a half-cent saving once", async (t) => {
  fixture(t);
  const freeShipping = await promotion("FREEDELIVERY", 0, 0, "free_shipping");
  await rejectEverywhere(cart("FREEDELIVERY"), /does not reduce/);
  assert.equal(await freeShipping(), 0);
  const tiny = await promotion("TINY", 1, 0);
  await rejectEverywhere(cart("TINY", "cms-app"), /does not reduce/);
  assert.equal(await tiny(), 0);
  await promotion("ROUND", 10, 0);
  const result = await preview(cart("ROUND", "cms-app"));
  assert.equal(result.breakdown?.discountTotal, 0.04);
  assert.equal(result.breakdown?.total, 0.31);
});

test("a site can opt in to local pricing while invalid settings and mixed currencies fail closed", async (t) => {
  fixture(t);
  const input = cart("DELIVERY");
  await promotion("DELIVERY", 0, 0, "free_shipping");
  process.env.SHOP_PRICING = JSON.stringify({
    currency: "ZAR", vatRate: 0.1, pricesIncludeVat: false,
    shipping: { domesticCountry: "ZA", domestic: 50, international: 100, freeOverInclVat: 200 }
  });
  const result = await preview(input);
  assert.equal(result.valid, true);
  assert.equal(result.breakdown?.taxTotal, 10);
  assert.equal(result.breakdown?.shippingTotal, 0);
  assert.equal(result.breakdown?.total, 110);
  assert.deepEqual((await quoteCart(input)).breakdown, result.breakdown);
  assert.equal((await prepareHostedCheckout(input, null, attemptId)).amountMinor, 11000);
  const foreign = await quote({ lines: input.lines, country: "GB", shippingMethod: "domestic" });
  assert.equal(foreign.breakdown.shippingTotal, 100);
  assert.equal(foreign.breakdown.taxTotal, 0);
  await assert.rejects(quote({ lines: input.lines, country: "ZA", shippingMethod: "collection" }), /Collection is unavailable/);
  await rejectEverywhere({ ...input, lines: [...input.lines, { slug: "content-package", quantity: 1 }] }, /same currency/);
  await rejectEverywhere(cart("DELIVERY", "content-package"), /currency is unavailable/);
  process.env.SHOP_PRICING = "{}";
  await assert.rejects(quoteCart(input), { code: "pricing_unconfigured" });
});

test("free delivery is rechecked against the actual destination without consuming an unused code", async (t) => {
  fixture(t);
  process.env.SHOP_PRICING = JSON.stringify({
    currency: "ZAR", vatRate: 0, pricesIncludeVat: false,
    shipping: { domesticCountry: "ZA", domestic: 0, international: 100, freeOverInclVat: 200 }
  });
  const used = await promotion("SHIP", 0, 0, "free_shipping");
  const input = cart("SHIP");
  const domestic = await preview(input);
  assert.equal(domestic.valid, false);
  assert.equal(domestic.destinationDependent, true);
  await assert.rejects(checkout(input, null), /already free/);
  assert.equal(await used(), 0);
  input.shipping.country = "GB";
  input.shipping.method = "international";
  const overseas = await preview(input, { country: "gb", shippingMethod: "international" });
  assert.equal(overseas.valid, true);
  assert.equal(overseas.breakdown?.shippingTotal, 0);
  assert.deepEqual((await quoteCart(input)).breakdown, overseas.breakdown);
  assert.equal((await checkout(input, null)).order.shippingTotal, 0);
  assert.equal(await used(), 1);
});
