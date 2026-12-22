import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { CheckoutRequest } from "../../contracts/commerce/api-contract.js";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { createHostedCheckout } from "../finance/checkout.js";
import { fakeSite, fakeWebsite, memoryAttempts } from "../finance/fake-website.js";
import { websiteProvider } from "../finance/website-provider.js";
import { checkout, prepareHostedCheckout, previewDiscount, quote } from "./checkout.js";

const lines = [{ slug: "book", quantity: 1 }];
const discounts = { GIVEAWAY: 100, SMALL: 9.51, LIMIT: 9.5, PAID: 2, PENCE: 9.71, SAVE: 9 };

async function shop(t: TestContext, currency = "USD", inventory = 2) {
  const website = await fakeWebsite(t);
  website.currencies = Object.fromEntries(Object.entries({ usd: 50, gbp: 30 }).map(([code, min]) => [code, { min, max: 99_999_999 }]));
  t.after(() => setDataStoreForTests(undefined));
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
  const set = (name: string, value: object | string) => {
    process.env[website.prefix + name] = typeof value === "string" ? value : JSON.stringify(value);
  };
  return { store, website, set };
}
type Website = Awaited<ReturnType<typeof fakeWebsite>>;

const preview = (website: Website, code: string, items = lines, country?: string) => website.onSite(() => previewDiscount(code, items, country));
const estimate = (website: Website, discountCode: string, country = "US") =>
  website.onSite(() => quote({ lines, discountCode, country, shippingMethod: "domestic" }));

// Exercise the real replay, pricing, website limits and reservation boundary, without a database.
function hosted(website: Website) {
  const { store, counts } = memoryAttempts();
  const checkout = createHostedCheckout({ scope: fakeSite, provider: websiteProvider, store });
  const key = randomUUID();
  function start(discountCode: string, country = "US") {
    const request: CheckoutRequest = {
      lines, discountCode, paymentMethod: "card",
      customer: { name: "Reader", email: "reader@example.test" },
      shipping: { name: "Reader", address: "Main", city: "Town", postalCode: "12345", method: "domestic", country }
    };
    return website.onSite(() => checkout.start(request, null, key, id => prepareHostedCheckout(request, null, id)));
  }
  return { counts, start };
}

test("zero and one cent below minimum fail before reservation, the minimum works once on retry", async t => {
  const { website, set } = await shop(t);
  const { counts, start } = hosted(website);
  for (const [discountCode, message] of [["GIVEAWAY", /free orders/], ["SMALL", /\$0\.49.*\$0\.50/]] as const) {
    const result = await preview(website, discountCode);
    assert.equal(result.valid, false);
    assert.match(result.reason!, /This code leaves/i);
    assert.match(result.reason!, discountCode === "GIVEAWAY" ? /nothing to pay.*Try another code/ : /\$0\.49 to pay.*\$0\.50/);
    await assert.rejects(estimate(website, discountCode), { code: "invalid_payment_amount", message });
    await assert.rejects(start(discountCode), { code: "invalid_payment_amount", message });
  }
  assert.equal(counts.reserved, 0);
  assert.deepEqual(website.payments, []);

  const allowed = await preview(website, "LIMIT");
  assert.equal(allowed.valid, true);
  assert.equal(allowed.breakdown?.total, 0.5);
  assert.deepEqual((await estimate(website, "LIMIT")).breakdown, allowed.breakdown);
  const checkout = await start("LIMIT");
  // A changed price policy would fail if a replay repriced the old basket.
  set("SHOP_PRICING", "unavailable");
  assert.deepEqual(await start("LIMIT"), checkout);
  assert.equal(counts.reserved, 1);
  assert.deepEqual(website.payments.map(({ amountMinor }) => amountMinor), [50]);
});

test("a stock shortage blocks pricing without rejecting a code that works on the corrected quantity", async t => {
  const { website } = await shop(t, "USD", 1);
  const blocked = await preview(website, "SAVE", [{ slug: "book", quantity: 2 }]);
  assert.equal(blocked.valid, false);
  assert.equal(blocked.cartBlocked, true);
  assert.match(blocked.reason!, /Only 1 left/);
  const corrected = await preview(website, "SAVE");
  assert.equal(corrected.valid, true);
  assert.equal(corrected.breakdown?.total, 1);
  const invalid = await preview(website, "MISSING");
  assert.equal(invalid.valid, false);
  assert.equal(invalid.cartBlocked, undefined);
});

test("the same remaining amount can clear a different currency’s minimum", async t => {
  const { website } = await shop(t, "GBP");
  const allowed = await preview(website, "SMALL", lines, "GB");
  assert.equal(allowed.valid, true);
  assert.equal(allowed.breakdown?.total, 0.49);
  await hosted(website).start("SMALL", "GB");
  assert.deepEqual(website.payments.map(({ amountMinor }) => amountMinor), [49]);
  const rejected = await preview(website, "PENCE", lines, "GB");
  assert.equal(rejected.valid, false);
  assert.match(rejected.reason!, /This code leaves £0\.29 to pay.*£0\.30/);
});

test("charged delivery can make a full discount payable, and changing destination can undo that", async t => {
  const { website, set } = await shop(t);
  set("SHOP_PRICING", {
    currency: "USD", vatRate: 0, pricesIncludeVat: true,
    shipping: { domesticCountry: "US", domestic: 0.49, international: 3, freeOverInclVat: 50 }
  });
  for (const [discountCode, total] of [["PAID", 11], ["GIVEAWAY", 3]] as const) {
    const result = await preview(website, discountCode, lines, "ZA");
    assert.equal(result.valid, true);
    assert.equal(result.breakdown?.total, total);
    assert.deepEqual((await estimate(website, discountCode, "ZA")).breakdown, result.breakdown);
    await hosted(website).start(discountCode, "ZA");
    assert.equal(website.payments.at(-1)?.amountMinor, total * 100);
  }
  assert.equal((await preview(website, "GIVEAWAY", lines, "US")).valid, false);
});

test("payment setup failures do not invalidate promotions, local mock and simulated preview still accept zero", async t => {
  const { store, website, set } = await shop(t);
  website.refuse = { describe: "payments_off" };
  await assert.rejects(preview(website, "PAID"), { code: "payment_unavailable", status: 503 });
  delete process.env[website.prefix + "PAYMENT_PROVIDER"];
  for (const mode of ["local", "preview"]) {
    if (mode === "preview") {
      set("PAYMENT_PROVIDER", "mock");
      set("PAYMENT_MODE", "demo");
      Object.assign(process.env, { VERCEL_ENV: "preview", CMS_WORKSPACES: process.env.CMS_WORKSPACES!.replace(website.origin, "https://shop.example.test") });
    }
    const result = await preview(website, "GIVEAWAY");
    assert.equal(result.valid, true);
    assert.equal(result.breakdown?.total, 0);
    assert.deepEqual((await estimate(website, "GIVEAWAY")).breakdown, result.breakdown);
  }
  const key = `simulated:${randomUUID()}`;
  const submit = () => website.onSite(() => checkout({
    lines, discountCode: "GIVEAWAY", paymentMethod: "card",
    customer: { name: "Reader", email: "reader@example.test" },
    shipping: { name: "Reader", address: "Main", city: "Town", postalCode: "12345", method: "domestic", country: "US" }
  }, null, key));
  const { order } = await submit();
  assert.equal(order.total, 0);
  assert.equal((await submit()).order.orderNumber, order.orderNumber);
  assert.equal(await store.countRecords(collectionRegistry.find(c => c.id === "orders")!), 1);
  const codes = collectionRegistry.find(c => c.id === "discount-codes")!;
  assert.equal((await store.getRecord(codes, "GIVEAWAY"))?.values.timesUsed, 1);
  const products = collectionRegistry.find(c => c.id === "products")!;
  assert.equal((await store.listLiveRecords(products, {})).records[0].values.inventory, 1);
  assert.equal((await preview(website, "GIVEAWAY")).valid, false);
});
