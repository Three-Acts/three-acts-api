import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import dispatch from "../api/index.ts";

const attemptId = "8ac083ec-2326-47ef-bbe8-03dd00f6a752";
const idempotencyKey = "9c1cb5de-02d7-47fa-b057-31487d818050";
const siteKey = "payments-fixture/main";
const reference = "cs_test_fixture_http";
const stripeKey = "sk_test_local_http_fixture";
const webhookSecret = "whsec_fixture_main";
const siblingSecret = "whsec_fixture_sibling";
const amountMinor = 4250;
const currency = "usd";

const attempt = {
  id: attemptId,
  site_key: siteKey,
  provider: "stripe",
  key_hash: createHash("sha256").update(idempotencyKey).digest("hex"),
  request_hash: "http-fixture",
  principal: "guest",
  amount_minor: amountMinor,
  currency,
  status: "pending",
  provider_reference: reference,
  redirect_url: "https://checkout.stripe.com/c/pay/cs_test_fixture_http",
  order_number: "WEB-FIXTURE-ORDER",
  checkout_payload: null,
  created_at: "2026-12-11T07:00:00Z"
};

function paymentEvent(options = {}) {
  const { amount = amountMinor, id = attemptId } = options;
  return Buffer.from(JSON.stringify({
    id: "evt_local_http_fixture",
    object: "event",
    livemode: false,
    type: "checkout.session.completed",
    data: { object: {
      id: reference,
      object: "checkout.session",
      mode: "payment",
      livemode: false,
      status: "complete",
      payment_status: "paid",
      metadata: {
        three_acts_attempt_id: id,
        three_acts_site_key: siteKey,
        fixture_label: "Résumé"
      },
      amount_total: amount,
      currency
    } }
  }, null, 2) + "\n");
}

function sign(body, secret = webhookSecret, time = Math.floor(Date.now() / 1000)) {
  const digest = createHmac("sha256", secret).update(String(time)).update(".").update(body).digest("hex");
  return `t=${time},v1=${digest}`;
}

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

const refundSession = { ...JSON.parse(paymentEvent().toString()).data.object, payment_intent: "pi_http_fixture" };

function restrictFetch(origins, nativeFetch, session) {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === "https://api.stripe.com/v1/checkout/sessions?payment_intent=pi_http_fixture&limit=2" && init?.method === "GET") {
      return Promise.resolve(Response.json({ object: "list", has_more: false, data: [session] }));
    }
    if (!origins.includes(url.origin)) throw new Error(`Unexpected network request to ${url.origin}`);
    return nativeFetch(input, init);
  };
}

async function listenVercel(t, databaseOrigins) {
  const root = new URL("../", import.meta.url);
  const bridge = new URL("node_modules/@vercel/node/dist/dev-server.mjs", root);
  // The real Node helper buffers and replays request bodies. Keep its
  // application fetches on the fixture database loopback origins.
  const preload = `data:text/javascript,${encodeURIComponent(
    `globalThis.fetch = (${restrictFetch.toString()})(${JSON.stringify(databaseOrigins)}, globalThis.fetch, ${JSON.stringify(refundSession)})`
  )}`;
  const child = fork(fileURLToPath(bridge), [], {
    cwd: fileURLToPath(root),
    execArgv: ["--import", preload, "--import", "tsx"],
    env: { ...process.env, VERCEL_DEV_ENTRYPOINT: "api/index.ts" },
    silent: true
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, "exit");
    const deadline = setTimeout(() => child.kill("SIGKILL"), 2_000);
    try {
      child.kill();
      await exit;
    } finally {
      clearTimeout(deadline);
    }
  });
  let logs = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => { logs = (logs + chunk.toString()).slice(-4_000); });
  }
  const options = { signal: AbortSignal.timeout(10_000) };
  const address = await Promise.race([
    once(child, "message", options).then(([address]) => address),
    once(child, "exit", options).then(([code]) => { throw new Error(`Vercel Node helper exited with code ${code}\n${logs}`); })
  ]).catch((error) => { throw new Error(`Vercel Node helper failed to start\n${logs}`, { cause: error }); });
  assert.equal(address.address, "127.0.0.1");
  return `http://127.0.0.1:${address.port}`;
}

async function postgrestFixture(t, row = null) {
  // Exercise the Supabase client's HTTP protocol. The disposable PostgreSQL
  // suite verifies transactional settlement, retry behaviour and grants.
  let result = row;
  let failSettlement = false;
  let order;
  const orderReads = [];
  const reads = [];
  const writes = [];
  const origin = await listen(t, async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const reply = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };

    if (request.method === "GET" && url.pathname === "/rest/v1/finance_checkout_attempts") {
      const query = {
        site: url.searchParams.get("site_key"),
        id: url.searchParams.get("id"),
        serviceKey: request.headers.apikey
      };
      reads.push(query);
      const matches = result && query.site === "eq." + result.site_key && query.id === "eq." + result.id;
      reply(200, matches ? [result] : []);
      return;
    }

    if (request.method === "GET" && url.pathname === "/rest/v1/orders") {
      orderReads.push(Object.fromEntries(url.searchParams));
      return reply(200, order ? [order] : []);
    }

    if (request.method === "POST" && url.pathname === "/rest/v1/rpc/finance_record_refund") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const facts = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      writes.push(facts);
      result = { ...result, refunded_minor: facts.p_refund_minor };
      return reply(200, result);
    }

    if (request.method === "POST" && url.pathname === "/rest/v1/rpc/finance_settle_checkout") {
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        writes.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reply(400, { code: "PGRST102", message: "Invalid RPC request" });
        return;
      }
      if (failSettlement || !result) {
        reply(409, { code: "PT409", message: "Database rejected checkout" });
        return;
      }
      result = { ...result, status: "paid", redirect_url: null };
      reply(200, result);
      return;
    }

    reply(404, { code: "PGRST202", message: "Unexpected fixture operation" });
  });
  return {
    origin,
    reads,
    writes,
    orderReads,
    addOrder(value) { order = value; },
    rejectSettlements(reject) {
      failSettlement = reject;
    },
    replacePrincipal(principal) {
      result = { ...result, principal };
    }
  };
}

test("the shared HTTP API authenticates raw Stripe events and routes only a matching payment to settlement", {
  timeout: 20_000
}, async (t) => {
  const main = await postgrestFixture(t, attempt);
  const sibling = await postgrestFixture(t);
  const useVercel = process.env.THREE_ACTS_VERCEL_BRIDGE === "1";
  const originalEnv = process.env;
  process.env = {
    NODE_ENV: "test",
    CMS_WORKSPACES: JSON.stringify([{
      slug: "payments-fixture", name: "Payments fixture", members: [],
      sites: [{ slug: "main", name: "Main" }, { slug: "sibling", name: "Sibling" }]
    }]),
    API_ALLOWED_ORIGINS: "https://checkout.example.test",
    WORKSPACE_PAYMENTS_FIXTURE_SUPABASE_URL: main.origin,
    WORKSPACE_PAYMENTS_FIXTURE_SUPABASE_SERVICE_ROLE_KEY: "fixture-main-service-role-key",
    WORKSPACE_PAYMENTS_FIXTURE_STRIPE_SECRET_KEY: stripeKey,
    WORKSPACE_PAYMENTS_FIXTURE_STRIPE_WEBHOOK_SECRET: webhookSecret,
    WORKSPACE_PAYMENTS_FIXTURE_PAYMENT_REFUNDS: "true",
    WORKSPACE_PAYMENTS_FIXTURE_PAYMENT_GUEST_RECEIPT: "true",
    WORKSPACE_PAYMENTS_FIXTURE__SITE_SIBLING_SUPABASE_URL: sibling.origin,
    WORKSPACE_PAYMENTS_FIXTURE__SITE_SIBLING_SUPABASE_SERVICE_ROLE_KEY: "fixture-sibling-service-role-key",
    WORKSPACE_PAYMENTS_FIXTURE__SITE_SIBLING_STRIPE_SECRET_KEY: stripeKey,
    WORKSPACE_PAYMENTS_FIXTURE__SITE_SIBLING_STRIPE_WEBHOOK_SECRET: siblingSecret
  };
  t.after(() => { process.env = originalEnv; });
  const databaseOrigins = [main.origin, sibling.origin];
  const api = await (useVercel ? listenVercel(t, databaseOrigins) : listen(t, dispatch));
  t.mock.method(globalThis, "fetch", restrictFetch([api, ...databaseOrigins], globalThis.fetch, refundSession));

  const mainPath = "/api/finance/webhooks/stripe/payments-fixture/main";
  const siblingPath = "/api/finance/webhooks/stripe/payments-fixture/sibling";
  const raw = paymentEvent();
  const validSignature = sign(raw);

  function deliver(path, body, signature, headers = {}) {
    return fetch(api + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": signature, ...headers },
      body,
      signal: AbortSignal.timeout(4_000)
    });
  }

  async function expectError(response, status, code) {
    assert.equal(response.status, status, `Expected HTTP ${status} for ${response.url}`);
    const payload = await response.json();
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, code);
  }

  async function expectReceived(response) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { ok: true, data: { received: true } });
  }

  function checkoutStatus(key, site = "main") {
    return fetch(`${api}/api/shop/checkout/status?attempt=${attemptId}`, {
      headers: { "X-Workspace": "payments-fixture", "X-Site": site, "Idempotency-Key": key },
      signal: AbortSignal.timeout(4_000)
    });
  }

  await t.test("modified raw bytes, stale signatures and credentials from another site reach no payment store", async () => {
    const stripped = Buffer.from(raw.toString("utf8").trim());
    await expectError(await deliver(mainPath, stripped, validSignature), 400, "invalid_payment_webhook");
    await expectError(await deliver(mainPath, raw, sign(raw, webhookSecret, Math.floor(Date.now() / 1000) - 600)),
      400, "invalid_payment_webhook");
    await expectError(await deliver(siblingPath, raw, validSignature, { "X-Site": "main" }), 400, "invalid_payment_webhook");
    await expectReceived(await deliver(siblingPath, raw, sign(raw, siblingSecret)));
    assert.equal(main.reads.length + main.writes.length + sibling.reads.length + sibling.writes.length, 0);
  });

  await t.test("signed events cannot settle an unknown attempt or an amount that does not match", async () => {
    const unknown = paymentEvent({ id: "645ade19-5398-4936-94a7-f0d1a92c3fc0" });
    await expectError(await deliver(mainPath, unknown, sign(unknown)), 404, "checkout_not_found");
    const wrongAmount = paymentEvent({ amount: amountMinor + 1 });
    await expectError(await deliver(mainPath, wrongAmount, sign(wrongAmount)), 409, "payment_mismatch");
    assert.equal(main.writes.length, 0);
  });

  await t.test("a failed database settlement is surfaced as a retryable provider delivery failure", async () => {
    main.rejectSettlements(true);
    await expectError(await deliver(mainPath, raw, validSignature), 409, "payment_conflict");
    const status = await checkoutStatus(idempotencyKey);
    assert.equal(status.status, 200);
    assert.equal((await status.json()).data.payment.status, "pending");
    main.rejectSettlements(false);
  });

  await t.test("verified delivery and a duplicate call the same scoped settlement operation", async () => {
    const other = { "X-Workspace": "payments-fixture", "X-Site": "sibling" };
    const path = mainPath + "?workspace=elsewhere&site=sibling";
    const writesBefore = main.writes.length;
    await expectReceived(await deliver(path, raw, validSignature, other));
    await expectReceived(await deliver(mainPath, raw, validSignature));
    const writes = main.writes.slice(writesBefore);
    assert.deepEqual(writes, Array.from({ length: 2 }, () => ({
      p_site_key: siteKey,
      p_id: attemptId,
      p_provider: "stripe",
      p_reference: reference,
      p_amount_minor: amountMinor,
      p_currency: currency,
      p_status: "paid"
    })));
    assert.ok(main.reads.every(({ site, serviceKey }) => site === "eq." + siteKey && serviceKey === "fixture-main-service-role-key"));
    assert.equal(sibling.reads.length + sibling.writes.length, 0);
  });

  await t.test("checkout status needs the guest principal, idempotency key and original site", async () => {
    const preflight = await fetch(`${api}/api/shop/checkout/status`, {
      method: "OPTIONS",
      headers: { Origin: "https://checkout.example.test", "Access-Control-Request-Headers": "Idempotency-Key" }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://checkout.example.test");
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /\bIdempotency-Key\b/i);
    const status = await checkoutStatus(idempotencyKey);
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), {
      ok: true, data: { payment: { attemptId, status: "paid", orderNumber: attempt.order_number, receipt: null } }
    });
    await expectError(await checkoutStatus("599694c6-7d66-4120-ac1c-162608ce8920"), 404, "checkout_not_found");
    await expectError(await checkoutStatus(idempotencyKey, "sibling"), 404, "checkout_not_found");
    main.replacePrincipal("shop:fixture-user:fixture-customer");
    await expectError(await checkoutStatus(idempotencyKey), 404, "checkout_not_found");
  });

  await t.test("an opted-in refund reaches only its payment RPC and the bound guest sees a minimal receipt", async () => {
    assert.equal(main.orderReads.length, 1);
    assert.equal(sibling.orderReads.length, 0);
    main.replacePrincipal("guest");
    main.addOrder({
      items: JSON.stringify([{ title: "Service", quantity: 1, unitPrice: 45, lineTotal: 45, currency: "USD", slug: "private", sku: "private" }]),
      currency: "USD", item_count: 1, subtotal: 45, tax_total: 0, shipping_total: 0, discount_total: 2.5, total: 42.5,
      customer_email: "private@example.test", billing_address: "private"
    });
    const body = Buffer.from(JSON.stringify({
      object: "event", livemode: false, type: "refund.created",
      data: { object: { id: "re_fixture", object: "refund", payment_intent: "pi_http_fixture", amount: 2000, currency, status: "succeeded" } }
    }));
    const before = main.writes.length;
    await expectError(await deliver(mainPath, body, sign(body, siblingSecret)), 400, "invalid_payment_webhook");
    await expectReceived(await deliver(mainPath, body, sign(body)));
    assert.deepEqual(main.writes.slice(before), [{
      p_site_key: siteKey, p_id: attemptId, p_provider: "stripe", p_reference: reference, p_amount_minor: amountMinor,
      p_currency: currency, p_refund_reference: "re_fixture", p_refund_minor: 2000, p_refund_status: "succeeded"
    }]);
    const status = await checkoutStatus(idempotencyKey);
    assert.equal(status.headers.get("cache-control"), "no-store");
    assert.deepEqual((await status.json()).data.payment, {
      attemptId, status: "paid", orderNumber: attempt.order_number,
      refund: { currency: "USD", total: 42.5, refundedTotal: 20 },
      receipt: {
        items: [{ title: "Service", quantity: 1, lineTotal: 45 }], currency: "USD",
        subtotal: 45, taxTotal: 0, shippingTotal: 0, discountTotal: 2.5, total: 42.5
      }
    });
    assert.deepEqual(main.orderReads.at(-1), {
      select: "items,item_count,subtotal,discount_total,tax_total,shipping_total,total,currency",
      payment_attempt_id: "eq." + attemptId, order_number: "eq." + attempt.order_number, shop_customer_id: "is.null"
    });
  });
});
