import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import type { CheckoutRequest } from "../../contracts/commerce/api-contract.js";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { SupabaseDataStore } from "../cms/supabase-store.js";
import { ApiError } from "../http.js";
import { hasVerifiedPurchase } from "../shop/catalogue.js";
import { listOrdersForShopper } from "../shop/orders.js";
import { createHostedCheckout } from "./checkout.js";
import type { HostedPaymentProvider, HostedSession } from "./provider.js";
import { createProviderRegistry } from "./registry.js";
import type { AttemptStore, CheckoutAttempt } from "./store.js";

const key = "19f144f0-a30f-49dc-a5b9-37b4771b4390";
const order: CheckoutRequest = {
  lines: [{ slug: "starter", quantity: 1 }],
  customer: { email: "client@example.test", name: "Client" },
  shipping: { name: "Client", address: "Example", city: "Town", postalCode: "1000", country: "ZA", method: "domestic" },
  paymentMethod: "card"
};

function shop(mode: "live" | "demo") {
  let attempt: CheckoutAttempt | null = null;
  let session: HostedSession;
  let blocked = false;
  const provider: HostedPaymentProvider = {
    id: "fixture", mode, methods: ["card"], credentialFingerprint: "fixture",
    acceptsAmount: () => true, validReference: () => true,
    async findSession() { return null; },
    async start(input) { return (session = { ...input, status: "pending", reference: "ref", redirectUrl: "https://pay.example.test" }); },
    async retrieve() { return session; },
    verifyWebhook: () => ({ ...session, status: "paid" })
  };
  const store: AttemptStore = {
    async getByKey() { return attempt; },
    async getById() { return attempt; },
    async reserve(input) {
      return (attempt = {
        id: input.id, site_key: input.siteKey, provider: input.provider, mode: input.snapshot.mode, key_hash: input.keyHash,
        request_hash: input.requestHash, principal: input.principal, amount_minor: input.amountMinor, currency: input.currency,
        status: "reserved", provider_reference: null, redirect_url: null, order_number: input.orderNumber,
        checkout_payload: input.snapshot, created_at: new Date().toISOString()
      });
    },
    async recordSession(value) {
      return (attempt = { ...attempt!, status: "pending", provider_reference: value.reference, redirect_url: value.redirectUrl ?? null });
    },
    async releaseUncreated() { throw new Error("Not used"); },
    async settle(value) { return (attempt = { ...attempt!, status: value.status }); }
  };
  const checkout = createHostedCheckout({
    scope: "tenant/shop", store, provider,
    async admit() { if (blocked) throw new ApiError(503, "payment_paused", "Paused"); }
  });
  const start = (idempotencyKey = key) => checkout.start(order, null, idempotencyKey, async (id) => ({
    amountMinor: 1200, currency: "zar", orderNumber: `TA-${id}`, products: [],
    snapshot: {
      order: {}, customer: { updateProfile: false, marketingOptIn: false }, lowStockThreshold: 5,
      provider: { email: "client@example.test", successUrl: "https://shop.example.test/done", cancelUrl: "https://shop.example.test" }
    }
  }));
  return { checkout, provider, start, pause: () => { blocked = true; }, attempt: () => attempt, forget: () => { attempt = null; } };
}

test("the provider mode is reserved with the attempt and shown until and after settlement", async () => {
  const f = shop("demo");
  assert.equal((await f.start()).payment.testPayment, true);
  assert.equal(f.attempt()?.checkout_payload?.mode, "demo");
  await f.checkout.verify(Buffer.from(""), "");
  const { payment } = await f.start();
  assert.equal(payment.status, "paid");
  assert.equal(payment.testPayment, true);
  assert.equal("testPayment" in (await shop("live").start()).payment, false);
});

test("a payment verified in another mode cannot settle the attempt", async () => {
  const f = shop("demo");
  await f.start();
  Object.assign(f.provider, { mode: "live" });
  await assert.rejects(f.checkout.verify(Buffer.from(""), ""), { code: "payment_mismatch" });
  assert.equal(f.attempt()?.status, "pending");
});

test("a pause refuses a new attempt before reservation while an open one still resumes and settles", async () => {
  const f = shop("live");
  await f.start();
  f.pause();
  assert.equal((await f.start()).payment.redirectUrl, "https://pay.example.test");
  await f.checkout.verify(Buffer.from(""), "");
  assert.equal(f.attempt()?.status, "paid");
  f.forget();
  await assert.rejects(f.start(), { code: "payment_paused" });
  assert.equal(f.attempt(), null);
});

test("a provider without sandbox acceptance is refused live", () => {
  const registry = (mode: "live" | "demo") => createProviderRegistry([
    { id: "fixture", status: "sandbox-only", credentialKeys: [], create: () => shop(mode).provider }
  ]);
  assert.equal(registry("demo").resolve("fixture", (name) => name === "PAYMENT_MODE" ? "demo" : undefined).mode, "demo");
  assert.throws(() => registry("live").resolve("fixture", (name) => name === "PAYMENT_MODE" ? "live" : undefined), { code: "payment_mode_invalid" });
});

test("a test order is marked in history and cannot verify a review", async (t) => {
  const shopper = { scope: "shop" as const, name: "Owner", email: "owner@example.test", customerId: "owner", id: "person" };
  t.after(() => setDataStoreForTests(undefined));
  for (const testPayment of [true, false]) {
    setDataStoreForTests(new MemoryDataStore(async () => {
      const snapshot = cloneSeedCollections();
      snapshot.orders = snapshot.orders.slice(0, 1);
      Object.assign(snapshot.orders[0].values, {
        paymentAttemptId: key, shopCustomerId: shopper.customerId, status: "paid", paymentStatus: "paid", testPayment,
        items: JSON.stringify([{ slug: "service", title: "Service", quantity: 1, unitPrice: 12 }])
      });
      return snapshot;
    }));
    assert.equal((await listOrdersForShopper(shopper))[0].testPayment, testPayment || undefined);
    assert.equal(await hasVerifiedPurchase("service", shopper), !testPayment);
  }
});

test("orders can be read and written before the test payments migration", async () => {
  const orders = collectionRegistry.find(({ id }) => id === "orders")!;
  const timestamp = "2026-12-22T09:30:00.000Z";
  const client = createClient("https://orders-db.invalid", "fixture-only", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      assert.doesNotMatch(String(input) + String(init?.body ?? ""), /test_payment/);
      return Response.json([{ id: "order-1", order_number: "TA-1", created_at: timestamp, updated_at: timestamp }], { headers: { "content-range": "0-0/1" } });
    } }
  });
  const store = new SupabaseDataStore(() => client);
  await store.insertRecords(orders, [{ publishStatus: "not_published", values: { orderNumber: "TA-1", testPayment: false } }]);
  assert.equal((await store.listRecords(orders, { search: "TA" })).total, 1);
});
