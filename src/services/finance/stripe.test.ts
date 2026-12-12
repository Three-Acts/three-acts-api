import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { createStripeProvider } from "./stripe.js";
import type { HostedSessionRequest } from "./provider.js";

const attemptId = "2aa65b98-e481-4c1d-b34c-4871f95af56e";
const otherAttempt = "3a6cd0b3-25c8-4797-bde9-ce4c04315722";
const siteKey = "workspace-example/main";
const reference = "cs_test_ThreeActsCheckout";
const redirectUrl = `https://checkout.stripe.com/c/pay/${reference}#fixture`;
const secretKey = "sk_test_fixture";
const webhookSecret = "whsec_fixture";
const timestamp = Math.floor(Date.parse("2026-12-11T00:00:00.000Z") / 1000);

const checkout: HostedSessionRequest = {
  attemptId,
  siteKey,
  paymentMethod: "card",
  email: "customer@example.test",
  currency: "USD",
  amountMinor: 1234,
  expiresAt: timestamp + 45 * 60,
  successUrl: "https://store.example.test/checkout/success?reference={CHECKOUT_SESSION_ID}",
  cancelUrl: "https://store.example.test/checkout"
};

function stripeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: reference,
    object: "checkout.session",
    mode: "payment",
    livemode: false,
    created: timestamp,
    status: "open",
    payment_status: "unpaid",
    metadata: {
      three_acts_attempt_id: attemptId,
      three_acts_site_key: siteKey
    },
    amount_total: checkout.amountMinor,
    currency: "usd",
    url: redirectUrl,
    ...overrides
  };
}

function stripeList(data: unknown[], hasMore: boolean) {
  return { object: "list", url: "/v1/checkout/sessions", data, has_more: hasMore };
}

function webhook(type: string, session: Record<string, unknown> = stripeSession()): Buffer {
  return Buffer.from(JSON.stringify({
    object: "event",
    livemode: false,
    type,
    data: { object: session }
  }, null, 2) + "\n");
}

function sign(raw: Buffer, seconds = timestamp): string {
  const signature = createHmac("sha256", webhookSecret).update(`${seconds}.`).update(raw).digest("hex");
  return `t=${seconds},v1=${signature}`;
}

test("Stripe starts and retries one Checkout Session request with the same provider key and price", async () => {
  const requests: RequestInit[] = [];
  const provider = createStripeProvider({
    secretKey,
    fetcher: async (input, options) => {
      assert.equal(input, "https://api.stripe.com/v1/checkout/sessions");
      assert.ok(options);
      requests.push(options);
      return Response.json(stripeSession());
    }
  });

  const result = await provider.start(checkout);
  assert.deepEqual(result, { attemptId, siteKey, reference, status: "pending", amountMinor: 1234, currency: "usd", redirectUrl });
  assert.deepEqual(await provider.start(checkout), result);

  assert.equal(requests.length, 2);
  assert.equal(requests[0].body?.toString(), requests[1].body?.toString());
  for (const request of requests) {
    const headers = new Headers(request.headers);
    assert.equal(headers.get("stripe-version"), "2026-11-18.endive");
    assert.equal(headers.get("authorization"), "Bearer sk_test_fixture");
    assert.equal(headers.get("idempotency-key"), `three-acts-checkout:${attemptId}`);
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.ok(request.signal instanceof AbortSignal);
    assert.ok(request.body instanceof URLSearchParams);
    assert.equal(request.body.get("ui_mode"), "hosted_page");
    assert.equal(request.body.get("mode"), "payment");
    assert.equal(request.body.get("expires_at"), String(checkout.expiresAt));
    assert.equal(request.body.get("payment_method_types[0]"), "card");
    assert.equal(request.body.get("adaptive_pricing[enabled]"), "false");
    assert.equal(request.body.get("line_items[0][price_data][unit_amount]"), "1234");
    assert.equal(request.body.get("line_items[0][price_data][currency]"), "usd");
    assert.equal(request.body.get("metadata[three_acts_attempt_id]"), attemptId);
    assert.equal(request.body.get("metadata[three_acts_site_key]"), siteKey);
    assert.equal(request.body.get("success_url"), checkout.successUrl);
  }
});

test("Stripe rejects invalid and millisecond expiries before making a provider request", async () => {
  const provider = createStripeProvider({
    secretKey,
    fetcher: async () => {
      assert.fail("unexpected provider request");
    }
  });
  for (const expiresAt of [0, -100, 1.5, checkout.expiresAt * 1000, Infinity]) {
    await assert.rejects(provider.start({ ...checkout, expiresAt }), { code: "payment_provider_unconfigured" });
  }
});

test("Stripe reads a canonical session by reference and waits for the provider to mark the payment paid", async () => {
  let paymentStatus = "unpaid";
  let calls = 0;
  const provider = createStripeProvider({
    secretKey,
    fetcher: async (input, options) => {
      ++calls;
      assert.equal(input, `https://api.stripe.com/v1/checkout/sessions/${reference}`);
      assert.equal(options?.method, "GET");
      assert.equal(new Headers(options?.headers).get("idempotency-key"), null);
      return Response.json(stripeSession({ status: "complete", payment_status: paymentStatus, url: null }));
    }
  });
  await assert.rejects(provider.retrieve("../other-session"), { code: "invalid_payment_reference" });
  assert.equal(calls, 0);
  assert.equal((await provider.retrieve(reference)).status, "pending");
  paymentStatus = "paid";
  assert.equal((await provider.retrieve(reference)).status, "paid");
});

const lookup = { attemptId, siteKey, createdAfter: timestamp - 60, createdBefore: timestamp + 600 };

test("Stripe recovery searches a fixed time range through the final page", async () => {
  const requests: URL[] = [];
  const external = stripeSession({ id: "cs_test_external", metadata: {} });
  const anotherSite = stripeSession({
    id: "cs_test_other_site",
    metadata: { three_acts_attempt_id: otherAttempt, three_acts_site_key: "other/main" }
  });
  const paid = stripeSession({ status: "complete", payment_status: "paid", url: null });
  const provider = createStripeProvider({
    secretKey,
    fetcher: async (input, options) => {
      const url = new URL(String(input));
      requests.push(url);
      assert.equal(url.origin + url.pathname, "https://api.stripe.com/v1/checkout/sessions");
      assert.equal(url.searchParams.get("limit"), "100");
      assert.equal(url.searchParams.get("created[gte]"), String(lookup.createdAfter));
      assert.equal(url.searchParams.get("created[lte]"), String(lookup.createdBefore));
      assert.equal(options?.method, "GET");
      assert.equal(new Headers(options?.headers).get("authorization"), "Bearer sk_test_fixture");
      assert.equal(new Headers(options?.headers).get("idempotency-key"), null);
      return Response.json(requests.length === 1 ? stripeList([external, anotherSite], true) : stripeList([paid], false));
    }
  });
  assert.deepEqual(await provider.findSession(lookup), { attemptId, siteKey, reference, status: "paid", amountMinor: 1234, currency: "usd" });
  assert.deepEqual(requests.map(url => url.searchParams.get("starting_after")), [null, "cs_test_other_site"]);
  assert.match(provider.credentialFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(provider.credentialFingerprint, createStripeProvider({ secretKey }).credentialFingerprint);
  assert.notEqual(provider.credentialFingerprint, createStripeProvider({ secretKey: "sk_test_rotated" }).credentialFingerprint);
});

test("Stripe recovery reports absence only after a complete valid search", async () => {
  const unrelated = stripeSession({ id: "cs_test_external", metadata: null });
  const provider = createStripeProvider({ secretKey, fetcher: async () => Response.json(stripeList([unrelated], false)) });
  assert.equal(await provider.findSession(lookup), null);

  const duplicateMatch = stripeSession({ id: "cs_test_second_match" });
  const repeated = stripeSession();
  const uncertain = [
    [{ object: "list", data: [] }],
    [stripeList([], true)],
    [stripeList([stripeSession({ metadata: { three_acts_site_key: siteKey } })], false)],
    [stripeList([stripeSession({ created: lookup.createdBefore + 1 })], false)],
    [stripeList([repeated], true), stripeList([repeated], false)],
    [stripeList([repeated], true), stripeList([duplicateMatch], false)],
    [stripeList([repeated], true), null]
  ];
  for (const pages of uncertain) {
    let pageIndex = 0;
    const unreliable = createStripeProvider({
      secretKey,
      fetcher: async () => {
        const page = pages[pageIndex++];
        if (page == null) throw new Error("private network details");
        return Response.json(page);
      }
    });
    await assert.rejects(unreliable.findSession(lookup), { code: "payment_provider_unavailable" });
  }

  let pageCount = 0;
  const incomplete = createStripeProvider({
    secretKey,
    fetcher: async () => Response.json(stripeList([stripeSession({ id: `cs_test_${++pageCount}`, metadata: {} })], true))
  });
  await assert.rejects(incomplete.findSession(lookup), { code: "payment_provider_unavailable" });
  assert.equal(pageCount, 10);
});

test("Stripe authenticates the original webhook bytes and accepts multiple signatures during rotation", () => {
  const provider = createStripeProvider({ secretKey, webhookSecret, now: () => timestamp * 1000 });
  const paid = webhook("checkout.session.completed", stripeSession({ status: "complete", payment_status: "paid", url: null }));
  const originalSignature = sign(paid);
  assert.deepEqual(provider.verifyWebhook(paid, `${originalSignature},v1=${"0".repeat(64)}`), {
    attemptId, siteKey, reference, status: "paid", amountMinor: 1234, currency: "usd"
  });
  assert.throws(() => provider.verifyWebhook(Buffer.from(paid.toString().trim()), originalSignature), { code: "invalid_payment_webhook" });
  assert.throws(() => provider.verifyWebhook(paid, sign(paid, timestamp - 301)), { code: "invalid_payment_webhook" });
  assert.throws(() => provider.verifyWebhook(paid, sign(paid, timestamp + 301)), { code: "invalid_payment_webhook" });
  assert.throws(() => provider.verifyWebhook(paid, `t=${timestamp},v1=${"1".repeat(64)}`), { code: "invalid_payment_webhook" });
});

test("Stripe distinguishes pending, paid, failed and expired webhook states", async () => {
  const provider = createStripeProvider({ secretKey, webhookSecret, now: () => timestamp * 1000 });
  function deliver(type: string, overrides: Record<string, unknown>) {
    const raw = webhook(type, stripeSession(overrides));
    return provider.verifyWebhook(raw, sign(raw));
  }

  assert.equal((await deliver("checkout.session.completed", { status: "complete" }))?.status, "pending");
  assert.equal((await deliver("checkout.session.async_payment_succeeded", { status: "complete", payment_status: "paid" }))?.status, "paid");
  assert.equal((await deliver("checkout.session.async_payment_failed", { status: "complete" }))?.status, "failed");
  assert.equal((await deliver("checkout.session.expired", { status: "expired" }))?.status, "expired");
  assert.equal(deliver("customer.created", {}), null);
  assert.equal(deliver("checkout.session.completed", { status: "complete", metadata: {} }), null);
  assert.throws(() => deliver("checkout.session.async_payment_succeeded", { status: "complete" }), { code: "invalid_payment_webhook" });
  assert.throws(() => deliver("checkout.session.completed", { status: "complete", livemode: true }), { code: "invalid_payment_webhook" });
});

test("Stripe keeps suspicious or uncertain upstream results from becoming completed payments", async () => {
  const variations = [
    stripeSession({ amount_total: 2000 }),
    stripeSession({ currency: "eur" }),
    stripeSession({ metadata: { three_acts_attempt_id: attemptId, three_acts_site_key: "other/main" } }),
    stripeSession({ url: "https://checkout.stripe.com.example.test/redirect" }),
    stripeSession({ url: "https://user@checkout.stripe.com/redirect" }),
    stripeSession({ url: null })
  ];
  for (const result of variations) {
    const provider = createStripeProvider({ secretKey, fetcher: async () => Response.json(result) });
    await assert.rejects(provider.start(checkout), { code: "payment_provider_unavailable" });
  }
  const unavailable = createStripeProvider({
    secretKey,
    fetcher: async () => new Response("do not disclose provider response", { status: 502 })
  });
  await assert.rejects(unavailable.start(checkout), {
    code: "payment_provider_unavailable",
    message: "Stripe payment could not be confirmed. Retry the same payment attempt."
  });
});

test("opted-in Stripe refunds need a signed final update and one matching paid PaymentIntent session", async () => {
  const refund = { object: "refund", id: "re_test", amount: 350, currency: "usd", payment_intent: "pi_test", status: "succeeded" };
  const paid = stripeSession({ status: "complete", payment_status: "paid", payment_intent: refund.payment_intent });
  let page = stripeList([paid], false);
  let requests = 0;
  const options = {
    secretKey, webhookSecret, now: () => timestamp * 1000,
    fetcher: async (url: RequestInfo | URL) => {
      requests++;
      assert.equal(String(url), "https://api.stripe.com/v1/checkout/sessions?payment_intent=pi_test&limit=2");
      return Response.json(page);
    }
  };
  const provider = createStripeProvider({ ...options, refunds: true });
  const raw = webhook("refund.created", refund);
  assert.throws(() => provider.verifyWebhook(raw, sign(webhook("other"))), { code: "invalid_payment_webhook" });
  assert.equal(await createStripeProvider(options).verifyWebhook(raw, sign(raw)), null);
  async function deliver(type: string, status: string) {
    const body = webhook(type, { ...refund, status });
    return provider.verifyWebhook(body, sign(body));
  }
  assert.equal(await deliver("refund.created", "pending"), null);
  await assert.rejects(deliver("refund.failed", "succeeded"), { code: "invalid_payment_webhook" });
  assert.equal(requests, 0);
  for (const [type, status] of [["refund.created", "succeeded"], ["refund.updated", "canceled"], ["refund.failed", "failed"]]) {
    assert.deepEqual(await deliver(type, status), {
      attemptId, siteKey, reference, status: "paid", amountMinor: 1234, currency: "usd",
      refund: { reference: "re_test", amountMinor: 350, status }
    });
  }
  for (page of [
    stripeList([paid, paid], false), stripeList([paid], true), stripeList([{ ...paid, currency: "eur" }], false),
    stripeList([{ ...paid, payment_intent: "pi_other" }], false), stripeList([{ ...paid, amount_total: 349 }], false),
    stripeList([{ ...paid, payment_status: "unpaid" }], false), stripeList([{ ...paid, livemode: true }], false)
  ]) await assert.rejects(deliver("refund.updated", "succeeded"), { code: "payment_provider_unavailable" });
  page = stripeList([{ ...paid, metadata: {} }], false);
  assert.equal(await deliver("refund.updated", "succeeded"), null);
});
