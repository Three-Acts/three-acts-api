import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import {
  maxPaymentMessageBytes, paymentNoticePath, paymentSignatureHeader, type PaymentNotice, type RetrievePaymentRequest
} from "../../../contracts/commerce/website-payments.js";
import { dispatch } from "../../../http/dispatch.js";
import { fakeSite, fakeWebsite } from "../../../services/finance/fake-website.js";

const attemptId = "8ac083ec-2326-47ef-bbe8-03dd00f6a752";
const otherAttempt = "645ade19-5398-4936-94a7-f0d1a92c3fc0";

/** The real API over HTTP, a website, and a database that records what it is told. */
async function fixture(t: TestContext) {
  const website = await fakeWebsite(t, { WORKSPACE_TENANT__SITE_SHOP_PLATFORM_FEATURES: "forms" });
  website.payments.push({ attemptId, reference: "pay_1", status: "paid", amountMinor: 4250, currency: "zar" });
  const row = {
    id: attemptId, site_key: fakeSite, provider: "fixture", mode: "demo", status: "pending", provider_reference: "pay_1" as string | null,
    amount_minor: 4250, currency: "zar", order_number: "TA-1", principal: "guest", key_hash: "", request_hash: "",
    redirect_url: null, checkout_payload: null, created_at: new Date().toISOString()
  };
  const writes: { name: string; facts: Record<string, unknown> }[] = [];
  const database = { row, writes, reads: 0, failing: false };
  const api = createServer((request, response) => void dispatch(request, response));
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    api.closeAllConnections();
    api.close(resolve);
  }));
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const { fetch } = globalThis;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === origin) return fetch(input, init);
    assert.equal(url.origin, "https://database.example.test");
    if (url.pathname === "/rest/v1/finance_checkout_attempts") {
      database.reads++;
      const matches = url.searchParams.get("site_key") === "eq." + row.site_key && url.searchParams.get("id") === "eq." + row.id;
      return Response.json(matches ? [row] : []);
    }
    if (database.failing) return Response.json({ code: "PT409", message: "Database rejected checkout" }, { status: 409 });
    const facts = JSON.parse(String(init?.body));
    writes.push({ name: url.pathname.replace("/rest/v1/rpc/", ""), facts });
    if (facts.p_status) row.status = facts.p_status;
    return Response.json(row);
  });
  const post = async (body: string, signature?: string, headers: Record<string, string> = {}) => {
    const response = await fetch(origin + paymentNoticePath, {
      method: "POST", body, signal: AbortSignal.timeout(5000),
      headers: {
        "Content-Type": "application/json", "X-Workspace": "tenant", "X-Site": "shop",
        ...(signature ? { [paymentSignatureHeader]: signature } : {}), ...headers
      }
    });
    const reply = await response.json() as { error?: { code: string } };
    return { status: response.status, code: reply.error?.code, cache: response.headers.get("cache-control") };
  };
  return {
    website, database, post, origin,
    async deliver(notice: PaymentNotice, ...signing: Parameters<typeof website.notice> extends [unknown, ...infer Rest] ? Rest : never) {
      const { body, signature } = await website.notice(notice, ...signing);
      return post(body, signature);
    }
  };
}

const facts = { p_site_key: fakeSite, p_id: attemptId, p_provider: "fixture", p_reference: "pay_1", p_amount_minor: 4250, p_currency: "zar" };
const received = { status: 200, code: undefined, cache: "no-store" };

test("a signed notice settles from what the website reports, also while the shop is switched off", async (t) => {
  const { website, database, deliver } = await fixture(t);
  assert.deepEqual(await deliver({ attemptId, reference: "pay_1" }), received);
  assert.deepEqual(website.inputs<RetrievePaymentRequest>("retrieve"), [{ attemptId, reference: "pay_1" }]);
  assert.deepEqual(database.writes, [{ name: "finance_settle_checkout", facts: { ...facts, p_status: "paid" } }]);
  // The same notice again is harmless: the database keeps the first outcome.
  assert.deepEqual(await deliver({ attemptId, reference: "pay_1" }), received);
  assert.equal(database.writes.length, 2);
});

test("an archived site still settles its payments, and answers nothing else", async (t) => {
  const { website, database, deliver, post, origin } = await fixture(t);
  website.archive();
  const notice = { attemptId, reference: "pay_1" };
  assert.equal((await deliver(notice, {}, "another-payment-site-secret-of-32-characters")).status, 401);
  assert.equal((await post(JSON.stringify(notice))).status, 401);
  assert.equal(database.reads, 0);
  assert.deepEqual(await deliver(notice), received);
  assert.deepEqual(database.writes, [{ name: "finance_settle_checkout", facts: { ...facts, p_status: "paid" } }]);

  const headers = { "X-Workspace": "tenant", "X-Site": "shop", "Content-Type": "application/json", "Idempotency-Key": otherAttempt };
  for (const [method, path] of [["GET", "/api/shop/products"], ["POST", "/api/shop/checkout"], ["GET", "/api/finance/recovery"], ["GET", "/api/site/revision"]]) {
    const response = await fetch(origin + path, { method, headers, body: method === "POST" ? "{}" : undefined });
    assert.deepEqual([path, response.status, (await response.json() as { error: { code: string } }).error.code], [path, 404, "site_not_found"]);
  }
});

test("a notice that arrives before the start has returned still settles the payment", async (t) => {
  const { database, deliver } = await fixture(t);
  Object.assign(database.row, { status: "reserved", provider_reference: null });
  assert.deepEqual(await deliver({ attemptId, reference: "pay_1" }), received);
  assert.deepEqual(database.writes, [{ name: "finance_settle_checkout", facts: { ...facts, p_status: "paid" } }]);
});

test("a notice without this website's valid signature reaches neither the database nor the website", async (t) => {
  const { website, database, deliver, post } = await fixture(t);
  const notice = { attemptId, reference: "pay_1" };
  const { body, signature } = await website.notice(notice);
  const refused = { status: 401, code: "invalid_signature", cache: "no-store" };
  assert.deepEqual(await post(body), refused);
  assert.deepEqual(await post(body, "nonsense"), refused);
  // The signature covers the exact bytes, not the parsed JSON.
  assert.deepEqual(await post(JSON.stringify(notice, null, 2), signature), refused);
  assert.deepEqual(await post(body.replace("pay_1", "pay_2"), signature), refused);
  assert.deepEqual(await deliver(notice, {}, "another-payment-site-secret-of-32-characters"), refused);
  assert.deepEqual(await deliver(notice, {}, undefined, Date.now() - 301_000), refused);
  assert.deepEqual(await deliver(notice, { site: "tenant/main" }), refused);
  assert.deepEqual(await deliver(notice, { path: "/api/payments/retrieve" }), refused);
  // One of the API's own requests sent back to it.
  assert.deepEqual(await deliver(notice, { kind: "api" }), refused);
  process.env[website.prefix + "PAYMENT_SITE_SECRET"] = "";
  assert.deepEqual(await deliver(notice, {}, website.secret), refused);
  assert.equal(database.reads + database.writes.length + website.calls.length, 0);
});

test("an unreadable or oversized notice is refused", async (t) => {
  const { website, database, deliver, post } = await fixture(t);
  for (const notice of [{}, { attemptId: "1", reference: "pay_1" }, { attemptId }, { attemptId, reference: "pay 1" },
    { attemptId, reference: "pay_1", refundReference: "" }, { attemptId, reference: "pay_1", refundReference: 5 }]) {
    assert.equal((await deliver(notice as PaymentNotice)).status, 400, JSON.stringify(notice));
  }
  assert.equal((await deliver(null as unknown as PaymentNotice)).status, 400);
  assert.equal((await post(" ".repeat(maxPaymentMessageBytes + 1), "v1")).status, 413);
  assert.equal(database.reads + website.calls.length, 0);
});

test("a notice for an unknown attempt or another attempt's payment changes nothing", async (t) => {
  const { website, database, deliver } = await fixture(t);
  assert.equal((await deliver({ attemptId: otherAttempt, reference: "pay_1" })).status, 404);
  assert.equal((await deliver({ attemptId, reference: "pay_2" })).code, "payment_mismatch");
  assert.equal(website.calls.length, 0);
  // Nothing is stored yet for this attempt, and the reference belongs to another one.
  Object.assign(database.row, { status: "reserved", provider_reference: null });
  website.payments.push({ attemptId: otherAttempt, reference: "pay_2", status: "paid", amountMinor: 4250, currency: "zar" });
  assert.equal((await deliver({ attemptId, reference: "pay_2" })).status, 503);
  // Even a website that ignores which attempt was asked about cannot settle it.
  website.payments.find = () => website.payments[1];
  assert.equal((await deliver({ attemptId, reference: "pay_2" })).code, "payment_mismatch");
  assert.equal(database.writes.length, 0);
});

test("anything that is not stored asks the provider to send the notice again", async (t) => {
  const { website, database, deliver } = await fixture(t);
  const notice = { attemptId, reference: "pay_1" };
  website.refuse = { retrieve: "provider_unavailable" };
  assert.equal((await deliver(notice)).status, 503);
  website.refuse = {};
  website.account.mode = "live";
  assert.equal((await deliver(notice)).code, "payment_credentials_changed");
  website.account.mode = "test";
  website.payments[0].amountMinor++;
  assert.equal((await deliver(notice)).code, "payment_mismatch");
  website.payments[0].amountMinor--;
  // Refused money is reported to the database, which lists it only if the attempt has ended.
  const { amountMinor, currency } = website.payments[0];
  assert.deepEqual(database.writes.splice(0), [["credentials", amountMinor], ["mismatch", amountMinor + 1]].map(([p_issue, p_reported_minor]) => ({
    name: "finance_flag_payment",
    facts: { p_site_key: fakeSite, p_id: attemptId, p_reference: "pay_1", p_issue, p_reported_minor, p_reported_currency: currency }
  })));
  database.failing = true;
  assert.equal((await deliver(notice)).status, 409);
  assert.equal(database.writes.length, 0);
  database.failing = false;
  assert.equal((await deliver(notice)).status, 200);
});

test("a refund is recorded only from the website's answer, for a paid attempt and within its amount", async (t) => {
  const { website, database, deliver } = await fixture(t);
  const notice = { attemptId, reference: "pay_1", refundReference: "re_1" };
  website.refunds.push({ reference: "re_1", amountMinor: 4251, status: "succeeded" });
  assert.equal((await deliver(notice)).code, "payment_mismatch");
  const refunds = () => database.writes.filter(({ name }) => name === "finance_record_refund").map(({ facts }) => facts);
  assert.deepEqual(refunds(), []);
  website.refunds[0].amountMinor = 2000;
  assert.deepEqual(await deliver(notice), received);
  assert.deepEqual(refunds(), [{ ...facts, p_refund_reference: "re_1", p_refund_minor: 2000, p_refund_status: "succeeded" }]);
  website.payments[0].status = "failed";
  database.row.status = "failed";
  assert.equal((await deliver(notice)).code, "payment_mismatch");
  assert.equal(refunds().length, 1);
});

test("a refund that is not final is accepted without storing it, and anything uncertain is not", async (t) => {
  const { website, database, deliver } = await fixture(t);
  const info = t.mock.method(console, "info", () => undefined);
  const notice = { attemptId, reference: "pay_1", refundReference: "re_1" };
  const refunds = () => database.writes.filter(({ name }) => name === "finance_record_refund").length;

  // The payment is settled on the way. The provider reports the refund again once it is final.
  assert.deepEqual(await deliver(notice), { status: 202, code: undefined, cache: "no-store" });
  assert.equal(database.row.status, "paid");
  assert.equal(refunds(), 0);
  assert.match(String(info.mock.calls[0].arguments[0]), /refund not final yet$/);
  assert.equal((await deliver(notice)).status, 202);

  const [payment] = website.payments;
  website.refuse = { retrieve: "provider_unavailable" };
  assert.equal((await deliver(notice)).status, 503, "the website could not say");
  website.refuse = {};
  website.tamper = (sent) => ({ ...sent, body: sent.body.replace("4250", "4251") });
  assert.equal((await deliver(notice)).status, 503, "a reply that was changed");
  website.tamper = undefined;
  website.payments[0] = { ...payment, amountMinor: 4251 };
  assert.equal((await deliver(notice)).status, 409, "a payment that does not match");
  website.payments[0] = payment;
  website.account.mode = "live";
  assert.equal((await deliver(notice)).status, 409, "another account");
  website.account.mode = "test";
  website.payments[0] = { ...payment, status: "pending", redirectUrl: "https://pay.example.test/1" };
  database.row.status = "pending";
  assert.equal((await deliver(notice)).status, 409, "a refund of a payment that was never made");
  website.payments[0] = payment;
  website.refunds.push({ reference: "re_1", amountMinor: 4251, status: "succeeded" });
  assert.equal((await deliver(notice)).status, 409, "a refund larger than its payment");
  website.refunds[0] = { reference: "re_2", amountMinor: 100, status: "succeeded" };
  website.refunds.find = () => website.refunds[0];
  assert.equal((await deliver(notice)).status, 409, "another refund");
  assert.equal(refunds(), 0);

  website.refunds[0] = { reference: "re_1", amountMinor: 100, status: "succeeded" };
  assert.equal((await deliver(notice)).status, 200);
  assert.equal(refunds(), 1);
});
