import assert from "node:assert/strict";
import test from "node:test";
import type { CheckoutRequest } from "../../contracts/commerce/api-contract.js";
import type { AuthUser } from "../../domains/auth/index.js";
import { createProviderRegistry, sitePaymentMethods } from "./registry.js";
import { createHostedCheckout, getHostedStatus } from "./checkout.js";
import type { HostedPaymentProvider, HostedSession, HostedSessionRequest, VerifiedEvent } from "./provider.js";
import type { AttemptStore, CheckoutAttempt, CheckoutPlan } from "./store.js";

const scope = "tenant/shop";
const key = "19f144f0-a30f-49dc-a5b9-37b4771b4390";
const otherKey = "012a91d9-41ed-4f04-8beb-124787ea2562";
const placed = Date.parse("2026-12-11T09:00:00Z");
const shopper: AuthUser = {
  id: "person", customerId: "customer", email: "client@example.test", name: "Client", scope: "shop"
};
const request: CheckoutRequest = {
  lines: [{ slug: "starter", quantity: 1 }],
  customer: { email: "client@example.test", name: "Client" },
  shipping: { name: "Client", address: "Example", city: "Town", postalCode: "1000", country: "ZA", method: "domestic" },
  paymentMethod: "card"
};

function plan(id: string): Promise<CheckoutPlan> {
  return Promise.resolve({
    amountMinor: 1200, currency: "zar", orderNumber: `TA-${id}`, products: [],
    snapshot: {
      order: {},
      customer: { updateProfile: false, marketingOptIn: false },
      provider: {
        email: "client@example.test",
        successUrl: `https://shop.example.test/checkout/complete?attempt=${id}`,
        cancelUrl: "https://shop.example.test/checkout"
      },
      lowStockThreshold: 5
    }
  });
}

function fixture({ loseResponse = false }: { loseResponse?: boolean } = {}) {
  let attempt: CheckoutAttempt | null = null;
  let event: VerifiedEvent | null = null;
  let providerResult: HostedSession | null = null;
  let time = placed;
  let fingerprint = "original-credential";
  let discovery: HostedSession | null | Error = null;
  let releaseCount = 0;
  const searches: Parameters<HostedPaymentProvider["findSession"]>[0][] = [];
  let settlements = 0;
  const calls: HostedSessionRequest[] = [];

  const store: AttemptStore = {
    async getByKey(site, digest) {
      return attempt && attempt.site_key === site && attempt.key_hash === digest ? attempt : null;
    },
    async getById(site, id) {
      return attempt && attempt.site_key === site && attempt.id === id ? attempt : null;
    },
    async reserve(input) {
      if (attempt) throw new Error("Checkout reserved twice.");
      attempt = {
        id: input.id, site_key: input.siteKey, provider: input.provider, key_hash: input.keyHash,
        request_hash: input.requestHash, principal: input.principal, amount_minor: input.amountMinor, currency: input.currency,
        status: "reserved", provider_reference: null, redirect_url: null, order_number: input.orderNumber,
        checkout_payload: input.snapshot, created_at: new Date(placed).toISOString()
      };
      return attempt;
    },
    async recordSession(session) {
      assert.ok(attempt);
      attempt = { ...attempt, status: "pending", provider_reference: session.reference, redirect_url: session.redirectUrl ?? null };
      return attempt;
    },
    async releaseUncreated() {
      assert.ok(attempt);
      assert.equal(attempt.provider_reference, null);
      attempt = { ...attempt, status: "expired", checkout_payload: null };
      releaseCount++;
      return attempt;
    },
    async settle(session) {
      assert.ok(attempt);
      if (attempt.status !== session.status) settlements++;
      attempt = { ...attempt, status: session.status, provider_reference: session.reference, redirect_url: null };
      return attempt;
    }
  };

  const provider: HostedPaymentProvider = {
    id: "stripe",
    mode: "demo",
    methods: ["card"],
    acceptsAmount: (currency, amount) => currency === "zar" && amount >= 50,
    validReference: (reference) => reference.startsWith("cs_"),
    get credentialFingerprint() { return fingerprint; },
    async findSession(input) {
      searches.push(input);
      if (discovery instanceof Error) throw discovery;
      return discovery;
    },
    async start(input) {
      calls.push(input);
      providerResult = {
        ...input, status: "pending", reference: "cs_test_fixture", redirectUrl: "https://checkout.stripe.com/c/pay/cs_test_fixture"
      };
      if (loseResponse && calls.length === 1) throw new Error("Provider response lost after creation.");
      return providerResult;
    },
    async retrieve() {
      assert.ok(providerResult);
      return providerResult;
    },
    verifyWebhook() {
      return event;
    }
  };
  const checkout = createHostedCheckout({ scope, store, provider, now: () => time });
  return {
    checkout, calls, store, provider, searches,
    releaseCount: () => releaseCount,
    credentials: (value: string) => { fingerprint = value; },
    discovery: (value: HostedSession | null | Error) => { discovery = value; },
    current: () => attempt,
    providerSession: () => {
      assert.ok(providerResult);
      return providerResult;
    },
    event: (value: VerifiedEvent | null) => { event = value; },
    timestamp: (value: number) => { time = value; },
    settlements: () => settlements,
    verifiedSession: (value: HostedSession) => { providerResult = value; }
  };
}

test("a lost Stripe response retries the reserved facts and uses the same expiry and provider key", async () => {
  const f = fixture({ loseResponse: true });
  await assert.rejects(f.checkout.start(request, null, key, plan), /Provider response lost/);
  f.timestamp(placed + 8 * 60_000);
  const result = await f.checkout.start(request, null, key, () => {
    throw new Error("A retry should never reprice an existing reservation.");
  });
  assert.deepEqual(f.calls[0], f.calls[1]);
  assert.equal(f.calls[0].expiresAt, placed / 1000 + 45 * 60);
  assert.equal(result.payment.attemptId, f.calls[0].attemptId);
  assert.equal(result.payment.redirectUrl, "https://checkout.stripe.com/c/pay/cs_test_fixture");
  await assert.rejects(f.checkout.start({ ...request, notes: "Changed checkout" }, null, key, plan), {
    code: "idempotency_conflict"
  });
  await assert.rejects(f.checkout.start(request, shopper, key, plan), { code: "idempotency_conflict" });
  assert.equal(f.calls.length, 2);
});

test("after a lost response the same key cannot silently replace an email choice", async () => {
  const f = fixture({ loseResponse: true });
  const optedOut = { ...request, marketingOptInChanged: true, marketingOptIn: false };
  await assert.rejects(f.checkout.start(optedOut, shopper, key, plan), /Provider response lost/);
  await assert.rejects(f.checkout.start({ ...optedOut, marketingOptIn: true }, shopper, key, plan), {
    code: "idempotency_conflict"
  });
  assert.equal(f.calls.length, 1);
  assert.equal(f.current()?.status, "reserved");
});

test("an abandoned reserved checkout cannot create a new Stripe session after the bounded window", async () => {
  const f = fixture({ loseResponse: true });
  await assert.rejects(f.checkout.start(request, null, key, plan), /Provider response lost/);
  f.timestamp(placed + 10 * 60_000);
  await assert.rejects(f.checkout.start(request, null, key, plan), {
    code: "payment_reconciliation_required", details: { attemptId: f.calls[0].attemptId }
  });
  await assert.rejects(f.checkout.start(request, shopper, key, plan), { code: "idempotency_conflict", details: undefined });
  await assert.rejects(f.checkout.start({ ...request, notes: "Changed" }, null, key, plan), { code: "idempotency_conflict", details: undefined });
  const status = await getHostedStatus(f.store, scope, f.calls[0].attemptId, null, key);
  assert.deepEqual(status.payment, { attemptId: f.calls[0].attemptId, status: "pending" });
  assert.equal(f.calls.length, 1);
});

test("webhook settles one matching reserved checkout, and strict caller binding protects status", async () => {
  const f = fixture({ loseResponse: true });
  await assert.rejects(f.checkout.start(request, shopper, key, plan), /Provider response lost/);
  const session = f.providerSession();
  f.event({ ...session, siteKey: "other/shop", status: "paid" });
  await f.checkout.verify(Buffer.alloc(0), "fixture");
  assert.equal(f.current()?.status, "reserved");
  f.event({ ...session, amountMinor: 1, status: "paid" });
  await assert.rejects(f.checkout.verify(Buffer.alloc(0), "fixture"), { code: "payment_mismatch" });
  f.event({ ...session, status: "paid" });
  await f.checkout.verify(Buffer.alloc(0), "fixture");
  await f.checkout.verify(Buffer.alloc(0), "fixture");
  assert.equal(f.settlements(), 1);
  await assert.rejects(getHostedStatus(f.store, scope, session.attemptId, null, key), { code: "checkout_not_found" });
  await assert.rejects(getHostedStatus(f.store, scope, session.attemptId, shopper, otherKey), { code: "checkout_not_found" });
  await assert.rejects(getHostedStatus(f.store, "other/shop", session.attemptId, shopper, key), { code: "checkout_not_found" });
  assert.deepEqual(await getHostedStatus(f.store, scope, session.attemptId, shopper, key), {
    payment: { attemptId: session.attemptId, status: "paid", orderNumber: `TA-${session.attemptId}` }
  });
  assert.equal(f.calls.length, 1);
});

test("recovery verifies a supplied Stripe reference and never creates a new Checkout Session", async () => {
  const f = fixture({ loseResponse: true });
  await assert.rejects(f.checkout.start(request, null, key, plan), /Provider response lost/);
  const session = f.providerSession();
  await assert.rejects(f.checkout.reconcile(session.attemptId), { code: "payment_reference_required" });
  f.verifiedSession({ ...session, currency: "usd", status: "paid" });
  await assert.rejects(f.checkout.reconcile(session.attemptId, session.reference), { code: "payment_mismatch" });
  f.verifiedSession({ ...session, status: "expired", redirectUrl: undefined });
  assert.deepEqual(await f.checkout.reconcile(session.attemptId, session.reference), {
    payment: { attemptId: session.attemptId, status: "expired" }
  });
  assert.equal(f.calls.length, 1);
});

test("hosted checkout validates idempotency and accepted payment methods before reservation", async () => {
  const f = fixture();
  await assert.rejects(f.checkout.start(request, null, undefined, plan), { code: "idempotency_key_required" });
  await assert.rejects(f.checkout.start({ ...request, paymentMethod: "eft" }, null, key, plan), {
    code: "unsupported_payment_method"
  });
  assert.equal(f.current(), null);
  assert.equal(f.calls.length, 0);
});

test("credential rotation permits status recovery only for an exact retry by the original buyer", async () => {
  const f = fixture({ loseResponse: true });
  await assert.rejects(f.checkout.start(request, shopper, key, plan), /Provider response lost/);
  const { attemptId } = f.providerSession();
  f.credentials("replacement");
  await assert.rejects(f.checkout.start(request, null, key, plan), { code: "idempotency_conflict", details: undefined });
  await assert.rejects(f.checkout.start({ ...request, notes: "edited" }, shopper, key, plan), {
    code: "idempotency_conflict", details: undefined
  });
  await assert.rejects(f.checkout.start(request, shopper, key, plan), {
    code: "payment_credentials_changed", details: { attemptId }, message: "Check this payment before trying again."
  });
  assert.deepEqual(await getHostedStatus(f.store, scope, attemptId, shopper, key), { payment: { attemptId, status: "pending" } });
  assert.equal(f.calls.length, 1);
});

test("old reservations release only after complete provider discovery proves no original session", async () => {
  const f = fixture({ loseResponse: true });
  await assert.rejects(f.checkout.start(request, null, key, plan), /Provider response lost/);
  const { attemptId } = f.providerSession();
  f.timestamp(placed + 60 * 60_000);

  f.credentials("different-account");
  await assert.rejects(f.checkout.reconcile(attemptId), { code: "payment_credentials_changed" });
  assert.equal(f.searches.length, 0);
  f.credentials("original-credential");
  f.discovery(new Error("Provider listing incomplete."));
  await assert.rejects(f.checkout.reconcile(attemptId), /Provider listing incomplete/);
  assert.equal(f.releaseCount(), 0);

  f.discovery(null);
  assert.deepEqual(await f.checkout.reconcile(attemptId), { payment: { attemptId, status: "expired" } });
  assert.deepEqual(f.searches.at(-1), {
    attemptId, siteKey: scope, createdAfter: placed / 1000 - 60, createdBefore: placed / 1000 + 46 * 60
  });
  assert.deepEqual(await f.checkout.reconcile(attemptId), { payment: { attemptId, status: "expired" } });
  assert.equal(f.releaseCount(), 1);
  assert.equal(f.calls.length, 1);
});

test("discovery of a paid session after an ambiguous reservation settles it and keeps the inventory claim", async () => {
  const f = fixture({ loseResponse: true });
  await assert.rejects(f.checkout.start(request, null, key, plan), /Provider response lost/);
  const session = f.providerSession();
  f.timestamp(placed + 60 * 60_000);
  f.discovery({ ...session, status: "paid" });
  assert.deepEqual(await f.checkout.reconcile(session.attemptId), {
    payment: { attemptId: session.attemptId, status: "paid", orderNumber: `TA-${session.attemptId}` }
  });
  assert.equal(f.releaseCount(), 0);
  assert.equal(f.settlements(), 1);
});

test("a site-selected EFT adapter uses the same checkout, reference checks and settlement after a provider switch", async () => {
  const f = fixture();
  const calls: HostedSessionRequest[] = [];
  let verified: HostedSession;
  const bank: HostedPaymentProvider = {
    ...f.provider,
    id: "bank-fixture",
    methods: ["eft", "card"],
    validReference: (reference) => /^bank-[0-9]+$/.test(reference),
    async start(input) {
      calls.push(input);
      verified = { ...input, status: "paid", reference: "bank-123" };
      return { ...verified, status: "pending", redirectUrl: "https://bank.example.test/payment" };
    },
    async retrieve() { return verified; }
  };
  const registry = createProviderRegistry([
    { id: "bank-fixture", credentialKeys: [], create: () => bank },
    { id: "stripe", credentialKeys: [], create: () => f.provider }
  ]);
  const read = (key: string) => key === "PAYMENT_MODE" ? "demo" : undefined;
  const provider = registry.resolve("bank-fixture", read);
  assert.deepEqual(sitePaymentMethods(provider, "eft"), ["eft"]);
  assert.throws(() => sitePaymentMethods(provider, "gift_card"), { code: "payment_methods_invalid" });
  assert.throws(() => registry.resolve("unknown", read), { code: "payment_unconfigured" });

  const checkout = createHostedCheckout({ scope, store: f.store, provider, now: () => placed });
  const input = { ...request, paymentMethod: "eft" as const };
  await assert.rejects(checkout.start(input, shopper, key, async (id) => ({ ...await plan(id), currency: "usd" })),
    { code: "invalid_payment_amount" });
  assert.equal(f.current(), null);
  const { payment } = await checkout.start(input, shopper, key, plan);
  assert.equal(f.current()?.provider, "bank-fixture");
  assert.equal(calls[0].paymentMethod, "eft");
  assert.equal(payment.redirectUrl, "https://bank.example.test/payment");
  await assert.rejects(f.checkout.start(input, shopper, key, plan), { code: "payment_mode_changed" });
  await assert.rejects(f.checkout.reconcile(payment.attemptId), { code: "payment_mode_changed" });
  await assert.rejects(checkout.reconcile(payment.attemptId, "cs_test_wrong"), { code: "invalid_payment_reference" });
  assert.equal(f.calls.length, 0);
  assert.equal(f.settlements(), 0);

  const original = registry.resolve(f.current()?.provider, read);
  const recovery = createHostedCheckout({ scope, store: f.store, provider: original, now: () => placed });
  assert.equal((await recovery.reconcile(payment.attemptId)).payment.status, "paid");
  assert.equal((await recovery.reconcile(payment.attemptId)).payment.status, "paid");
  assert.equal(f.settlements(), 1);
  assert.equal(calls.length, 1);
});

test("a provider switch cannot discover or release another adapter's reserved hold", async () => {
  const f = fixture({ loseResponse: true });
  await assert.rejects(f.checkout.start(request, null, key, plan), /response lost/);
  const provider = { ...f.provider, id: "second-fixture" };
  const switched = createHostedCheckout({ scope, store: f.store, provider, now: () => placed + 70 * 60_000 });
  await assert.rejects(switched.reconcile(f.providerSession().attemptId), { code: "payment_mode_changed" });
  assert.equal(f.searches.length, 0);
  assert.equal(f.releaseCount(), 0);
});

test("guest status projects only paid order lines and current refund facts after binding checks", async () => {
  const f = fixture();
  const { payment: { attemptId } } = await f.checkout.start(request, null, key, plan);
  const status = () => getHostedStatus(f.store, scope, attemptId, null, key, true);
  const items = [
    { title: "Brand", quantity: 2, lineTotal: 10 },
    { title: "Setup", quantity: 1, lineTotal: 4 }
  ];
  let reads = 0;
  f.store.receipt = async () => {
    reads++;
    return {
      customer_email: "private@example.test", shipping_name: "Private",
      currency: "ZAR", total: 12, subtotal: 14, discount_total: 2, shipping_total: 0, tax_total: 0, item_count: 3,
      items: JSON.stringify(items.map((line, i) => ({
        ...line, currency: "ZAR", unitPrice: line.lineTotal / line.quantity, slug: "private-" + i, sku: "PRIVATE"
      })))
    };
  };
  assert.equal((await status()).payment.receipt, undefined);
  const session = f.providerSession();
  const paid = { ...session, status: "paid" as const };
  const refund = { reference: "re_one", amountMinor: 300, status: "succeeded" as const };
  const verify = () => f.checkout.verify(Buffer.alloc(0), "fixture");
  let writes = 0;
  f.store.recordRefund = async (original, provider, evidence) => {
    assert.equal(original.reference, session.reference);
    assert.equal(provider, "stripe");
    const current = f.current();
    assert.ok(current);
    current.refunded_minor = evidence.amountMinor;
    writes++;
    return current;
  };
  f.event({ ...paid, refund });
  await assert.rejects(verify(), { code: "payment_mismatch" });
  assert.equal(f.settlements(), 0);
  // No browser read or return is needed to settle and replay one original payment.
  f.event(paid);
  await verify();
  await verify();
  assert.equal(f.settlements(), 1);
  assert.equal((await getHostedStatus(f.store, scope, attemptId, null, key, false)).payment.receipt, undefined);
  await assert.rejects(getHostedStatus(f.store, scope, attemptId, shopper, key, true), { code: "checkout_not_found" });
  await assert.rejects(getHostedStatus(f.store, scope, attemptId, null, otherKey, true), { code: "checkout_not_found" });
  await assert.rejects(getHostedStatus(f.store, "another/site", attemptId, null, key, true), { code: "checkout_not_found" });
  assert.equal(reads, 0);
  const before = (await status()).payment;
  assert.deepEqual(before.receipt, {
    items, currency: "ZAR", total: 12, subtotal: 14, discountTotal: 2, shippingTotal: 0, taxTotal: 0
  });
  assert.equal(before.refund, undefined);
  f.event({ ...paid, reference: "cs_another", refund });
  await assert.rejects(verify(), { code: "payment_mismatch" });
  f.event({ ...paid, siteKey: "other/shop", refund });
  await verify();
  assert.equal(writes, 0);
  f.event({ ...paid, refund });
  await verify();
  assert.equal(writes, 1);
  assert.deepEqual((await status()).payment, { ...before, refund: { currency: "ZAR", total: 12, refundedTotal: 3 } });
  assert.equal(f.settlements(), 1);
  f.store.receipt = async () => { throw new Error("Receipt lookup unavailable"); };
  assert.equal((await status()).payment.orderNumber, before.orderNumber);
  assert.equal((await status()).payment.receipt, null);
});

test("a failed payment and a paid member never get the guest receipt", async () => {
  for (const user of [null, shopper]) {
    const f = fixture();
    const { payment: { attemptId } } = await f.checkout.start(request, user, key, plan);
    f.event({ ...f.providerSession(), status: user ? "paid" : "failed" });
    await f.checkout.verify(Buffer.alloc(0), "fixture");
    let reads = 0;
    f.store.receipt = async () => { reads++; return null; };
    const { payment } = await getHostedStatus(f.store, scope, attemptId, user, key, true);
    assert.equal(payment.receipt, undefined);
    assert.equal(reads, 0);
    if (!user) assert.equal(payment.orderNumber, undefined);
  }
});
