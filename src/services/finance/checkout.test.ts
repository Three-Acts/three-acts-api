import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { CheckoutRequest } from "../../contracts/commerce/api-contract.js";
import type { FindPaymentRequest, PaymentNotice, StartPaymentRequest } from "../../contracts/commerce/website-payments.js";
import type { AuthUser } from "../../domains/auth/index.js";
import { ApiError } from "../http.js";
import { createHostedCheckout, getHostedStatus } from "./checkout.js";
import { fakeSite as scope, fakeWebsite, memoryAttempts } from "./fake-website.js";
import type { CheckoutPlan } from "./store.js";
import { websiteProvider } from "./website-provider.js";

const key = "19f144f0-a30f-49dc-a5b9-37b4771b4390";
const otherKey = "012a91d9-41ed-4f04-8beb-124787ea2562";
const placed = Date.parse("2026-12-11T09:00:00Z");
const minutes = (count: number) => count * 60_000;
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
const neverPrice = () => { throw new Error("A replay must not price the cart again."); };

/** The engine, the real website provider and a website, with only the database and the clock replaced. */
async function fixture(t: TestContext) {
  const website = await fakeWebsite(t);
  let time = placed;
  const attempts = memoryAttempts(() => new Date(placed).toISOString());
  const engine = createHostedCheckout({ scope, store: attempts.store, provider: websiteProvider, now: () => time });
  return {
    website, ...attempts,
    at: (value: number) => { time = value; },
    start: (input = request, user: AuthUser | null = null, idempotencyKey: unknown = key, prepare = plan) =>
      website.onSite(() => engine.start(input, user, idempotencyKey, prepare)),
    notice: (notice: PaymentNotice) => website.onSite(() => engine.notice(notice)),
    close: () => website.onSite(() => engine.close(attempts.current().id, "admin@example.test")),
    handle: () => website.onSite(() => engine.handleLatePayment(attempts.current().id, "admin@example.test")),
    reconcile: (id = attempts.current().id, reference?: string) => website.onSite(() => engine.reconcile(id, reference)),
    status: (user: AuthUser | null = null, idempotencyKey: unknown = key, site = scope) =>
      getHostedStatus(attempts.store, site, attempts.current().id, user, idempotencyKey),
    /** A start whose reply never arrived, although the website created the payment. */
    async lostStart(input = request, user: AuthUser | null = null) {
      website.lose.add("start");
      await assert.rejects(this.start(input, user), { status: 503, code: "payment_unavailable" });
      website.lose.delete("start");
    }
  };
}

test("a lost reply retries the reserved facts with the same expiry and creates one payment", async (t) => {
  const f = await fixture(t);
  await f.lostStart();
  f.at(placed + minutes(8));
  const result = await f.start(request, null, key, neverPrice);
  const [first, second] = f.website.inputs<StartPaymentRequest>("start");
  assert.deepEqual(first, second);
  assert.deepEqual(first, {
    attemptId: f.current().id, amountMinor: 1200, currency: "zar", paymentMethod: "card", email: "client@example.test",
    successUrl: `https://shop.example.test/checkout/complete?attempt=${f.current().id}`, cancelUrl: "https://shop.example.test/checkout",
    expiresAt: placed / 1000 + 45 * 60, account: f.website.account
  });
  assert.deepEqual(result.payment, {
    attemptId: first.attemptId, status: "pending", testPayment: true, redirectUrl: `https://pay.example.test/${first.attemptId}`
  });
  assert.equal(f.website.payments.length, 1);
  await assert.rejects(f.start({ ...request, notes: "Changed checkout" }), { code: "idempotency_conflict" });
  await assert.rejects(f.start(request, shopper), { code: "idempotency_conflict" });
  assert.equal(f.website.inputs("start").length, 2);
});

test("an existing attempt replays without asking what the website accepts", async (t) => {
  const f = await fixture(t);
  await f.start();
  f.website.refuse = { describe: "payments_off" };
  assert.equal((await f.start(request, null, key, neverPrice)).payment.status, "pending");
  assert.equal(f.website.inputs("describe").length, 1);
  // Past the time to pay, the replay asks what became of the payment.
  f.website.payments[0].status = "paid";
  delete f.website.payments[0].redirectUrl;
  f.at(placed + minutes(45));
  const { payment } = await f.start(request, null, key, neverPrice);
  assert.deepEqual(payment, { attemptId: f.current().id, status: "paid", testPayment: true, orderNumber: `TA-${f.current().id}` });
  await assert.rejects(f.start(request, null, otherKey), { status: 503, code: "payment_unavailable" });
  assert.equal(f.counts.reserved, 1);
});

test("after a lost response the same key cannot silently replace an email choice", async (t) => {
  const f = await fixture(t);
  const optedOut = { ...request, marketingOptInChanged: true, marketingOptIn: false };
  await f.lostStart(optedOut, shopper);
  await assert.rejects(f.start({ ...optedOut, marketingOptIn: true }, shopper), { code: "idempotency_conflict" });
  assert.equal(f.website.inputs("start").length, 1);
  assert.equal(f.current().status, "reserved");
});

test("an abandoned reservation cannot create a payment after the retry window", async (t) => {
  const f = await fixture(t);
  await f.lostStart();
  f.at(placed + minutes(10));
  const { id } = f.current();
  await assert.rejects(f.start(), { code: "payment_reconciliation_required", details: { attemptId: id } });
  await assert.rejects(f.start(request, shopper), { code: "idempotency_conflict", details: undefined });
  await assert.rejects(f.start({ ...request, notes: "Changed" }), { code: "idempotency_conflict", details: undefined });
  assert.deepEqual((await f.status()).payment, { attemptId: id, status: "pending", testPayment: true });
  assert.equal(f.website.inputs("start").length, 1);
});

test("a payment settles once, only for the right amount and currency, and status needs the original caller", async (t) => {
  const f = await fixture(t);
  await f.start(request, shopper);
  const [payment] = f.website.payments;
  const { id } = f.current();
  delete payment.redirectUrl;
  for (const wrong of [{ amountMinor: 1 }, { amountMinor: 120_000 }, { currency: "usd" }]) {
    f.website.payments[0] = { ...payment, ...wrong, status: "paid" };
    await assert.rejects(f.reconcile(), { status: 409, code: "payment_mismatch" });
  }
  assert.equal(f.current().status, "pending");
  f.website.payments[0] = { ...payment, status: "paid" };
  const paid = { payment: { attemptId: id, status: "paid", testPayment: true, orderNumber: `TA-${id}` } };
  assert.deepEqual(await f.reconcile(), paid);
  assert.deepEqual(await f.reconcile(), paid);
  assert.equal(f.counts.settled, 1);
  await assert.rejects(f.status(null), { code: "checkout_not_found" });
  await assert.rejects(f.status(shopper, otherKey), { code: "checkout_not_found" });
  await assert.rejects(f.status(shopper, key, "other/shop"), { code: "checkout_not_found" });
  assert.deepEqual(await f.status(shopper), paid);
});

test("a reply about another attempt or another payment settles nothing", async (t) => {
  const f = await fixture(t);
  await f.start();
  const [payment] = f.website.payments;
  const swap = (change: Partial<typeof payment>) => {
    f.website.payments.find = () => ({ ...payment, status: "paid" as const, redirectUrl: undefined, ...change });
  };
  swap({ attemptId: "8f1b6f0e-2f52-4c57-9a0c-1c9c40c6b7aa" });
  await assert.rejects(f.reconcile(), { code: "payment_mismatch" });
  swap({ reference: "pay_99" });
  await assert.rejects(f.reconcile(), { code: "payment_mismatch" });
  swap({});
  await assert.rejects(f.reconcile(f.current().id, "pay_99"), { code: "payment_mismatch" });
  await assert.rejects(f.reconcile(f.current().id, "pay 1"), { status: 400, code: "invalid_payment_reference" });
  assert.equal(f.current().status, "pending");
  assert.equal((await f.reconcile(f.current().id, "pay_1")).payment.status, "paid");
});

test("recovery checks a supplied reference and never starts another payment", async (t) => {
  const f = await fixture(t);
  await f.lostStart();
  await assert.rejects(f.reconcile(), { code: "payment_reference_required" });
  const [payment] = f.website.payments;
  delete payment.redirectUrl;
  Object.assign(payment, { currency: "usd", status: "paid" });
  await assert.rejects(f.reconcile(f.current().id, "pay_1"), { code: "payment_mismatch" });
  Object.assign(payment, { currency: "zar", status: "expired" });
  assert.deepEqual(await f.reconcile(f.current().id, "pay_1"), {
    payment: { attemptId: f.current().id, status: "expired", testPayment: true }
  });
  assert.equal(f.website.inputs("start").length, 1);
});

test("the key, method, amount and currency are checked before stock is held", async (t) => {
  const f = await fixture(t);
  for (const invalid of [null, "not-a-key"]) await assert.rejects(f.start(request, null, invalid), { code: "idempotency_key_required" });
  await assert.rejects(f.start({ ...request, paymentMethod: "eft" }, null, key, neverPrice), { code: "unsupported_payment_method" });
  const priced = (change: Partial<CheckoutPlan>) => async (id: string) => ({ ...await plan(id), ...change });
  await assert.rejects(f.start(request, null, key, priced({ amountMinor: 49 })), { code: "invalid_payment_amount", message: /0\.49.*0\.50/ });
  f.website.currencies = { zar: { min: 50, max: 1000 }, jpy: { min: 1, max: 99_999_999 } };
  for (const change of [{}, { currency: "usd" }, { currency: "jpy" }]) {
    // Yen has no cents, so its amount in hundredths would be a hundred times too much.
    await assert.rejects(f.start(request, null, key, priced(change)), { code: "invalid_payment_amount" });
  }
  assert.equal(f.counts.reserved, 0);
  assert.equal(f.website.inputs("start").length, 0);
});

test("a site that takes EFT uses the same checkout", async (t) => {
  const f = await fixture(t);
  Object.assign(f.website, { methods: ["eft", "card"], account: { ...f.website.account, provider: "bank-fixture" } });
  await f.start({ ...request, paymentMethod: "eft" }, shopper);
  assert.equal(f.website.inputs<StartPaymentRequest>("start")[0].paymentMethod, "eft");
  assert.equal(f.current().provider, "bank-fixture");
});

test("an account that changed after the quote is used for the new attempt, never the one in the quote", async (t) => {
  const f = await fixture(t);
  await f.website.onSite(() => websiteProvider.describe());
  f.website.account = { provider: "fixture", mode: "live", fingerprint: "live-key" };
  assert.equal((await f.website.onSite(() => websiteProvider.describe())).mode, "test", "a quote may be a minute old");
  assert.equal((await f.start()).payment.testPayment, undefined);
  assert.equal(f.current().mode, "live");
  assert.deepEqual(f.website.inputs<StartPaymentRequest>("start")[0].account, f.website.account);
});

test("an account that changes between the reservation and the start takes no payment", async (t) => {
  const f = await fixture(t);
  const swap = async (id: string) => {
    f.website.account = { ...f.website.account, fingerprint: "replacement-key" };
    return plan(id);
  };
  await assert.rejects(f.start(request, shopper, key, swap), (error: { code: string; details: unknown }) => {
    assert.equal(error.code, "payment_credentials_changed");
    assert.deepEqual(error.details, { attemptId: f.current().id });
    return true;
  });
  assert.equal(f.website.payments.length, 0);
  // The buyer can still find the attempt, and nobody else can.
  await assert.rejects(f.start(request, null), { code: "idempotency_conflict", details: undefined });
  assert.deepEqual((await f.status(shopper)).payment, { attemptId: f.current().id, status: "pending", testPayment: true });
});

test("a new key of the same account still settles a payment that has a reference", async (t) => {
  const f = await fixture(t);
  await f.start();
  f.website.account.fingerprint = "rolled-key";
  Object.assign(f.website.payments[0], { status: "paid", redirectUrl: undefined });
  assert.equal((await f.reconcile()).payment.status, "paid");
});

test("test and live never settle each other, and neither does another provider", async (t) => {
  for (const mode of ["live", "test"] as const) {
    await t.test(`reserved as ${mode}`, async (t) => {
      const f = await fixture(t);
      const original = { provider: "fixture", mode, fingerprint: "original-key" };
      f.website.account = original;
      await f.start();
      Object.assign(f.website.payments[0], { status: "paid", redirectUrl: undefined });
      for (const other of [{ mode: mode === "live" ? "test" as const : "live" as const }, { provider: "second-fixture" }]) {
        f.website.account = { ...original, ...other };
        await assert.rejects(f.reconcile(), { status: 409, code: "payment_credentials_changed" });
      }
      assert.equal(f.current().status, "pending");
      f.website.account = original;
      assert.equal((await f.reconcile()).payment.status, "paid");
    });
  }
});

test("a start answered by another account is not recorded", async (t) => {
  const f = await fixture(t);
  f.website.beforeReply = async () => {
    // The website checked the request against one key and answered with another.
    if (f.website.payments.length) f.website.account.mode = "live";
  };
  await assert.rejects(f.start(), { code: "payment_credentials_changed" });
  assert.equal(f.current().status, "reserved");
  assert.equal(f.current().provider_reference, null);
});

test("an old reservation is released only when its own account proves there is no payment", async (t) => {
  const f = await fixture(t);
  f.website.refuse = { start: "provider_unavailable" };
  await assert.rejects(f.start(), { code: "payment_unavailable" });
  f.website.refuse = {};
  f.at(placed + minutes(59));
  await assert.rejects(f.reconcile(), { code: "payment_reference_required" });
  f.at(placed + minutes(60));
  const { account } = f.website;
  for (const change of [{ fingerprint: "another-key" }, { mode: "live" as const }, { provider: "second-fixture" }]) {
    f.website.account = { ...account, ...change };
    await assert.rejects(f.reconcile(), { code: "payment_credentials_changed" });
  }
  f.website.account = account;
  f.website.refuse = { find: "provider_unavailable" };
  await assert.rejects(f.reconcile(), { code: "payment_unavailable" });
  assert.equal(f.counts.released, 0);
  f.website.refuse = {};
  const expired = { payment: { attemptId: f.current().id, status: "expired", testPayment: true } };
  assert.deepEqual(await f.reconcile(), expired);
  assert.deepEqual(f.website.inputs<FindPaymentRequest>("find").at(-1), {
    attemptId: f.current().id, createdAfter: placed / 1000 - 60, createdBefore: placed / 1000 + 46 * 60
  });
  assert.deepEqual(await f.reconcile(), expired);
  assert.equal(f.counts.released, 1);
});

test("a paid payment found after a lost reply settles and keeps its stock", async (t) => {
  const f = await fixture(t);
  await f.lostStart();
  f.at(placed + minutes(60));
  Object.assign(f.website.payments[0], { status: "paid", redirectUrl: undefined });
  assert.equal((await f.reconcile()).payment.status, "paid");
  assert.deepEqual({ settled: f.counts.settled, released: f.counts.released }, { settled: 1, released: 0 });
});

test("an open test payment is released once its website takes live payments and its time is over", async (t) => {
  for (const lost of [true, false]) {
    await t.test(lost ? "without a reference" : "with a reference", async (t) => {
      const f = await fixture(t);
      if (lost) await f.lostStart();
      else await f.start();
      f.website.payments.length = 0;
      f.at(placed + minutes(105));
      f.website.refuse = { retrieve: "provider_unavailable", find: "provider_unavailable" };
      await assert.rejects(f.reconcile(), { code: "payment_unavailable" }, "its test account may still answer");
      f.website.account = { provider: "fixture", mode: "live", fingerprint: "live-key" };
      f.at(placed + minutes(104));
      await assert.rejects(f.reconcile());
      f.at(placed + minutes(105));
      assert.equal((await f.reconcile()).payment.status, "expired");
      assert.equal(f.counts.released, 1);
    });
  }
  const live = await fixture(t);
  live.website.account.mode = "live";
  await live.start();
  live.at(placed + minutes(24 * 60));
  live.website.refuse = { retrieve: "provider_unavailable" };
  await assert.rejects(live.reconcile(), { code: "payment_unavailable" });
  assert.equal(live.counts.released, 0, "a live payment is never given up without an answer");
});

test("a payment that arrives after its checkout ended is kept, and never becomes an order", async (t) => {
  for (const [ended, lost] of [["expired", false], ["failed", false], ["expired", true]] as const) {
    await t.test(lost ? "released without a reference" : ended, async (t) => {
      const f = await fixture(t);
      if (lost) {
        f.website.refuse = { start: "provider_unavailable" };
        await assert.rejects(f.start());
        f.website.refuse = {};
        f.at(placed + minutes(60));
        await f.reconcile();
        f.website.payments.push({ attemptId: f.current().id, reference: "pay_1", status: "pending", amountMinor: 1200, currency: "zar" });
      } else {
        await f.start();
        Object.assign(f.website.payments[0], { status: ended, redirectUrl: undefined });
        await f.reconcile();
      }
      assert.equal(f.current().status, ended);
      f.website.payments[0].status = "paid";
      const notice = { attemptId: f.current().id, reference: "pay_1" };
      await f.notice(notice);
      await f.notice(notice);
      assert.equal(f.current().status, ended);
      assert.equal(f.current().provider_reference, "pay_1");
      assert.ok(f.current().late_payment_at);
      assert.deepEqual(f.counts, { reserved: 1, settled: 0, released: 1, late: 1, refunds: 0 });
      assert.equal((await f.status()).payment.orderNumber, undefined);
      // The administrator refunds it at the provider. There is no order to refund here.
      f.website.refunds.push({ reference: "re_1", amountMinor: 1200, status: "succeeded" });
      await f.notice({ ...notice, refundReference: "re_1" });
      assert.equal(f.counts.refunds, 0);
      // The checks for a late payment are the same as for any other.
      f.website.payments[0].amountMinor = 1;
      await assert.rejects(f.notice(notice), { code: "payment_mismatch" });
      await assert.rejects(f.notice({ ...notice, reference: "pay_2" }), { code: "payment_mismatch" });
    });
  }
});

test("a payment refused for a checkout that ended is left to a person, once", async (t) => {
  const wrongs: Record<string, (website: Awaited<ReturnType<typeof fixture>>["website"], wrong: boolean) => void> = {
    mismatch: ({ payments }, wrong) => { payments[0].amountMinor = wrong ? 1 : 1200; },
    credentials: ({ account }, wrong) => { account.mode = wrong ? "live" : "test"; }
  };
  for (const [issue, arrange] of Object.entries(wrongs)) {
    await t.test(issue, async (t) => {
      const f = await fixture(t);
      await f.start();
      const notice = { attemptId: f.current().id, reference: "pay_1" };
      arrange(f.website, true);
      // While it is open, the scheduled check keeps the issue and tries again.
      Object.assign(f.website.payments[0], { status: "paid", redirectUrl: undefined });
      await assert.rejects(f.notice(notice), { status: 409 });
      assert.equal(f.issue(), null);
      arrange(f.website, false);
      f.website.payments[0].status = "expired";
      await f.notice(notice);
      assert.equal(f.current().status, "expired");

      arrange(f.website, true);
      await assert.rejects(f.notice(notice), { status: 409 });
      assert.equal(f.issue(), null, "nobody paid");
      f.website.payments[0].status = "paid";
      await assert.rejects(f.notice(notice), { status: 409 }, "the provider sends it again");
      assert.equal(f.issue(), issue);
      assert.deepEqual([f.current().status, f.counts.settled], ["expired", 0]);
      // Once the website answers correctly, it is an ordinary late payment.
      arrange(f.website, false);
      await f.notice(notice);
      assert.equal(f.issue(), "late_payment");
      await f.handle();
      arrange(f.website, true);
      await assert.rejects(f.notice(notice), { status: 409 });
      arrange(f.website, false);
      await f.notice(notice);
      assert.equal(f.issue(), null, "a person has already looked");
    });
  }
});

test("closing by hand asks the website first and never closes a paid attempt", async (t) => {
  for (const lost of [false, true]) {
    await t.test(lost ? "without a reference" : "with a reference", async (t) => {
      const f = await fixture(t);
      if (lost) await f.lostStart();
      else await f.start();
      Object.assign(f.website.payments[0], { status: "paid", redirectUrl: undefined });
      await assert.rejects(f.close(), { status: 409, code: "payment_paid" });
      assert.equal(f.current().status, "paid");
      assert.deepEqual({ settled: f.counts.settled, released: f.counts.released }, { settled: 1, released: 0 });
      await assert.rejects(f.close(), { code: "payment_paid" });
      assert.equal(f.website.inputs(lost ? "find" : "retrieve").length, 1);
    });
  }
});

test("closing an attempt whose paid payment can't be accepted releases its stock and leaves the money to a person", async (t) => {
  for (const lost of [false, true]) {
    await t.test(lost ? "without a reference" : "with a reference", async (t) => {
      const f = await fixture(t);
      if (lost) await f.lostStart();
      else await f.start();
      Object.assign(f.website.payments[0], { status: "paid", redirectUrl: undefined, amountMinor: 1 });
      const closed = { attemptId: f.current().id, status: "expired" };
      assert.deepEqual(await f.close(), closed);
      assert.deepEqual(await f.close(), closed);
      assert.deepEqual([f.issue(), f.current().provider_reference], ["mismatch", "pay_1"]);
      assert.deepEqual(f.reported, [{ amountMinor: 1, currency: "zar", issue: "mismatch" }]);
      assert.deepEqual(f.counts, { reserved: 1, settled: 0, released: 1, late: 1, refunds: 0 });
      assert.deepEqual(await f.handle(), closed);
      assert.equal(f.issue(), null);
    });
  }
  await t.test("found by an earlier check, while the website can't answer", async (t) => {
    const f = await fixture(t);
    await f.start();
    f.current().recovery_issue = "mismatch";
    f.website.refuse = { retrieve: "provider_unavailable" };
    f.at(placed + minutes(150));
    assert.equal((await f.close()).status, "expired");
    assert.equal(f.issue(), "mismatch");
  });
  // Another attempt's payment is no answer about this one.
  const f = await fixture(t);
  await f.lostStart();
  Object.assign(f.website.payments[0], { status: "paid", redirectUrl: undefined, attemptId: otherKey });
  f.website.payments.find = () => f.website.payments[0];
  assert.equal((await f.close()).status, "expired");
  assert.deepEqual([f.issue(), f.current().provider_reference], [null, null]);
});

test("a payment that belongs to another attempt never settles this one or keeps it open", async (t) => {
  for (const status of ["paid", "pending", "expired"] as const) {
    await t.test(status, async (t) => {
      const f = await fixture(t);
      await f.lostStart();
      f.taken.add("pay_1");
      Object.assign(f.website.payments[0], { status, ...(status === "pending" ? {} : { redirectUrl: undefined }) });
      if (status === "paid") await assert.rejects(f.notice({ attemptId: f.current().id, reference: "pay_1" }), { status: 409, code: "payment_mismatch" });
      assert.equal(f.current().status, "reserved");
      assert.equal((await f.close()).status, "expired");
      assert.deepEqual([f.issue(), f.current().provider_reference], [status === "paid" ? "mismatch" : null, null]);
      assert.deepEqual([f.counts.settled, f.counts.released], [0, 1]);
      if (status === "paid") return;
      // Paid after it was closed.
      Object.assign(f.website.payments[0], { status: "paid", redirectUrl: undefined });
      await assert.rejects(f.notice({ attemptId: f.current().id, reference: "pay_1" }), { code: "payment_mismatch" });
      assert.deepEqual([f.issue(), f.current().status], ["mismatch", "expired"]);
    });
  }
});

test("an unpaid, unreachable or unanswerable attempt can be closed, and a payment after that is a late payment", async (t) => {
  const cases: Record<string, (website: Awaited<ReturnType<typeof fixture>>["website"]) => void> = {
    "still open": () => undefined,
    "failed": ({ payments }) => { Object.assign(payments[0], { status: "failed", redirectUrl: undefined }); },
    "unreachable": ({ lose }) => { lose.add("retrieve"); },
    "payments off": (website) => { website.refuse = { retrieve: "payments_off" }; },
    "answered by the live account": (website) => {
      website.account.mode = "live";
      Object.assign(website.payments[0], { status: "paid", redirectUrl: undefined });
    }
  };
  for (const [name, arrange] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const f = await fixture(t);
      await f.start();
      const { id } = f.current();
      arrange(f.website);
      assert.deepEqual(await f.close(), { attemptId: id, status: "expired" });
      assert.deepEqual(await f.close(), { attemptId: id, status: "expired" });
      assert.deepEqual({ released: f.counts.released, closedBy: f.closedBy }, { released: 1, closedBy: ["admin@example.test"] });
      f.website.lose.clear();
      f.website.refuse = {};
      f.website.account.mode = "test";
      Object.assign(f.website.payments[0], { status: "paid", redirectUrl: undefined });
      await f.notice({ attemptId: id, reference: "pay_1" });
      assert.equal(f.current().status, "expired");
      assert.equal(f.counts.late, 1);
      assert.equal(f.issue(), "late_payment");
    });
  }
});

test("a closed attempt is read again until the provider rules out a payment or its time is over", async (t) => {
  for (const lost of [false, true]) {
    for (const outcome of ["paid", "expired", "failed"] as const) {
      await t.test(`${outcome}, ${lost ? "without" : "with"} a reference`, async (t) => {
        const f = await fixture(t);
        const action = lost ? "find" : "retrieve";
        if (lost) await f.lostStart();
        else await f.start();
        // The website can't say anything yet, so the page may still take money.
        f.website.refuse = { [action]: "provider_unavailable" };
        await f.close();
        assert.equal(f.current().payable_until, new Date(placed + minutes(60)).toISOString());
        assert.equal(f.current().provider_reference, lost ? null : "pay_1");
        await assert.rejects(f.reconcile(), { code: "payment_unavailable" });
        f.website.refuse = {};
        assert.equal((await f.reconcile()).payment.status, "expired");
        assert.ok(f.current().payable_until, "an open page is no answer");
        Object.assign(f.website.payments[0], { status: outcome, redirectUrl: undefined });
        f.at(placed + minutes(59));
        assert.equal((await f.reconcile()).payment.status, "expired");
        assert.equal(f.current().payable_until, null);
        assert.equal(f.issue(), outcome === "paid" ? "late_payment" : null);
        assert.deepEqual([f.counts.settled, f.counts.released], [0, 1]);
      });
    }
  }
  await t.test("a payment page that was never found is asked about until its time is over", async (t) => {
    const f = await fixture(t);
    f.website.refuse = { start: "provider_unavailable" };
    await assert.rejects(f.start());
    await f.close();
    assert.equal((await f.reconcile()).payment.status, "expired");
    assert.ok(f.current().payable_until, "it may have been created a moment later");
    f.at(placed + minutes(60));
    await f.reconcile();
    assert.equal(f.website.inputs("find").length, 2, "once by the close and once by the check");
  });
  await t.test("the provider has already ruled out a payment", async (t) => {
    const f = await fixture(t);
    await f.start();
    Object.assign(f.website.payments[0], { status: "expired", redirectUrl: undefined });
    await f.close();
    assert.equal(f.current().payable_until, null);
  });
  await t.test("the provider still waits for a payment that is hours old", async (t) => {
    const f = await fixture(t);
    await f.start();
    f.at(placed + minutes(150));
    await f.close();
    assert.equal(f.current().payable_until, new Date(placed + minutes(210)).toISOString());
    Object.assign(f.website.payments[0], { status: "paid", redirectUrl: undefined });
    await f.reconcile();
    assert.equal(f.issue(), "late_payment");
  });
  await t.test("the reference found by the close is kept", async (t) => {
    const f = await fixture(t);
    await f.lostStart();
    await f.close();
    assert.equal(f.current().provider_reference, "pay_1");
    assert.ok(f.current().payable_until);
  });
});

test("a checkout closed while its payment page is being created sends nobody there", async (t) => {
  const f = await fixture(t);
  f.website.beforeReply = async () => {
    if (!f.website.payments.length || f.website.calls.at(-1)?.action !== "start") return;
    f.website.beforeReply = undefined;
    await f.store.close(f.current(), "admin@example.test", { reference: null, issue: null, payableUntil: null });
  };
  assert.deepEqual((await f.start()).payment, { attemptId: f.current().id, status: "expired", testPayment: true });
});

test("guest status shows paid order lines and refunds only to the original guest", async (t) => {
  const f = await fixture(t);
  await f.start();
  const items = [{ title: "Brand", quantity: 2, lineTotal: 10 }, { title: "Setup", quantity: 1, lineTotal: 4 }];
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
  assert.equal((await f.status()).payment.receipt, undefined);
  Object.assign(f.website.payments[0], { status: "paid", redirectUrl: undefined });
  await f.reconcile();
  await assert.rejects(f.status(shopper), { code: "checkout_not_found" });
  await assert.rejects(f.status(null, otherKey), { code: "checkout_not_found" });
  await assert.rejects(f.status(null, key, "another/site"), { code: "checkout_not_found" });
  assert.equal(reads, 0);
  const before = (await f.status()).payment;
  assert.deepEqual(before.receipt, {
    items, currency: "ZAR", total: 12, subtotal: 14, discountTotal: 2, shippingTotal: 0, taxTotal: 0
  });
  assert.equal(before.refund, undefined);
  f.current().refunded_minor = 300;
  assert.deepEqual((await f.status()).payment, { ...before, refund: { currency: "ZAR", total: 12, refundedTotal: 3 } });
  f.store.receipt = async () => { throw new Error("Receipt lookup unavailable"); };
  assert.equal((await f.status()).payment.orderNumber, before.orderNumber);
  assert.equal((await f.status()).payment.receipt, null);
});

test("a failed payment and a paid member never get the guest receipt", async (t) => {
  for (const user of [null, shopper]) {
    const f = await fixture(t);
    await f.start(request, user);
    Object.assign(f.website.payments[0], { status: user ? "paid" : "failed", redirectUrl: undefined });
    await f.reconcile();
    let reads = 0;
    f.store.receipt = async () => { reads++; return null; };
    const { payment } = await f.status(user);
    assert.equal(payment.receipt, undefined);
    assert.equal(reads, 0);
    if (!user) assert.equal(payment.orderNumber, undefined);
  }
});

test("a concurrent retry resumes its own attempt when that attempt left nothing to price", async (t) => {
  const f = await fixture(t);
  const soldOut = () => Promise.reject(new ApiError(400, "validation_error", '"Mug" is not available for purchase.'));
  // Nothing was reserved with this key, so a real refusal is still reported.
  await assert.rejects(f.start(request, null, key, soldOut), { status: 400, message: '"Mug" is not available for purchase.' });
  assert.equal(f.counts.reserved, 0);
  // The other request with this key reserves the last unit while this one prices the cart.
  const result = await f.start(request, null, key, async () => {
    await f.start();
    return soldOut();
  });
  assert.equal(result.payment.status, "pending");
  assert.equal(result.payment.attemptId, f.current().id);
  assert.equal(f.counts.reserved, 1);
  assert.equal(f.website.payments.length, 1);
  await assert.rejects(f.start({ ...request, notes: "Changed" }, null, key, soldOut), { code: "idempotency_conflict" });
});
