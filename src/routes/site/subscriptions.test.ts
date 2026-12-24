import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { maxPaymentMessageBytes, paymentSignatureHeader, signPaymentMessage } from "../../contracts/commerce/website-payments.js";
import { sampleAgency } from "../../domains/agency/sample.js";
import { dispatch } from "../../http/dispatch.js";
import { setAgencyStoreForTests } from "../../services/agency/service.js";
import { MemoryAgencyStore } from "../../services/agency/store.js";
import { paymentStore, type NewAttempt } from "../../services/finance/store.js";
import { withWorkspace } from "../../services/workspaces.js";

const path = "/api/site/subscriptions";
const secret = "local-website-subscription-test-key";
const scope = { "x-workspace": "cedar-house", "x-site": "shop" };
const active = {
  mode: "live", status: "active", subscriptionId: "sub_123", eventId: "evt_123", revision: 2,
  identityId: "11111111-1111-4111-8111-111111111111", plan: "monthly", paidUntil: "2030-02-01T00:00:00Z"
};
const end = { mode: "live", status: "revoked", subscriptionId: "sub_123", eventId: "evt_456", revision: 3, identityId: active.identityId };

function fixture(t: TestContext) {
  const previous = process.env;
  process.env = {
    NODE_ENV: "test", SOURCE_SHARED_CMS: "1", AGENCY_SUPABASE_URL: "https://database.example.test",
    AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture", WORKSPACE_CEDAR_HOUSE__SITE_SHOP_SUBSCRIPTION_SITE_SECRET: secret,
    WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_SUBSCRIPTION_SITE_SECRET: secret
  };
  const agency = sampleAgency();
  for (const site of agency.workspaces.find(w => w.key === "cedar-house")!.sites) {
    site.features = ["auth", "commerce"];
    site.shop = true;
  }
  setAgencyStoreForTests(new MemoryAgencyStore(agency));
  t.after(() => { process.env = previous; setAgencyStoreForTests(undefined); });
  const database = {
    writes: [] as { name: string; args: Record<string, unknown> }[],
    failure: "",
    response: { received: true, result: "stored" } as object
  };
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, "https://database.example.test");
    const args = JSON.parse(String(init?.body));
    database.writes.push({ name: url.pathname.replace("/rest/v1/rpc/", ""), args });
    if (database.failure) return Response.json({ code: database.failure, message: "private-database-data" }, { status: 400 });
    return Response.json(database.response);
  });
  return database;
}

test("only valid current site signatures and complete live subscription events cross the HTTP boundary", async t => {
  const { fetch } = globalThis;
  const db = fixture(t);
  const server = createServer(dispatch);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sign = (body: string, time = Date.now(), target = path) =>
    signPaymentMessage(secret, { kind: "website", path: target, site: "cedar-house/shop", body }, time);
  async function post(body: string | Uint8Array<ArrayBuffer>, status: number, signature?: string, site = "shop", trailing = "") {
    const response = await fetch(origin + path + trailing, {
      method: "POST", body, headers: {
        "Content-Type": "application/json", ...scope, "x-site": site,
        ...(signature ? { [paymentSignatureHeader]: signature } : {})
      }
    });
    const result = await response.text();
    assert.equal(response.status, status, result);
    assert.doesNotMatch(result, /private-database-data|evt_123|sub_123/);
    if (status === 200) assert.match(response.headers.get("Cache-Control") ?? "", /no-store/);
    return JSON.parse(result);
  }
  const body = JSON.stringify(active, null, 2);
  const signature = await sign(body);
  await post(body, 401);
  await post(body + " ", 401, signature);
  await post(body, 401, signature, "journal");
  await post(body, 401, await sign(body, Date.now() - 310_000));
  await post(body, 401, await sign(body, Date.now(), "/api/finance/payments/notice"));
  await post(new Uint8Array([0xff]), 400, signature);
  await post("a".repeat(maxPaymentMessageBytes + 1), 413, signature);
  for (const invalid of [
    { ...active, mode: "test" }, { ...active, identityId: "email@example.test" }, { ...active, customerId: active.identityId },
    { ...active, role: "vip" }, { ...active, revision: 0 }, { ...active, revision: 1.2 },
    { ...active, revision: Number.MAX_SAFE_INTEGER + 1 }, { ...active, paidUntil: "2030-02-01" },
    { ...end, plan: "unexpected" }, { ...end, status: "active" }
  ]) {
    const malformed = JSON.stringify(invalid);
    await post(malformed, 400, await sign(malformed));
  }
  assert.equal(db.writes.length, 0);
  assert.deepEqual(await post(body, 200, signature), { ok: true, data: { received: true, result: "stored" } });
  const revoke = JSON.stringify(end);
  await post(revoke, 200, await sign(revoke), "shop", "/");
  assert.deepEqual(db.writes, [active, end].map(input => ({
    name: "source_member_subscription", args: { ws: "cedar-house", website: "shop", input }
  })));
  db.failure = "PT409";
  await post(body, 409, signature);
  db.failure = "PGRST202";
  await post(body, 503, signature);
});

test("member reservations keep the nonce separate from orders and preserve normal cart error handling", async t => {
  const db = fixture(t);
  const order = { order_number: "A1" };
  const attempt = {
    siteKey: "cedar-house/shop", id: "11111111-1111-4111-8111-111111111111", principal: "guest", provider: "example", keyHash: "a",
    requestHash: "b", amountMinor: 500, currency: "usd", orderNumber: "A1", products: [],
    snapshot: {
      order, customer: { updateProfile: false, marketingOptIn: false }, lowStockThreshold: 2,
      provider: { email: "test@example.test", successUrl: "https://example.test", cancelUrl: "https://example.test" }
    }
  } satisfies NewAttempt;
  await withWorkspace({ headers: scope }, true, async () => {
    const store = paymentStore();
    db.response = { id: attempt.id };
    await store.reserve(attempt, "only-for-session-verification");
    const { name, args } = db.writes[0];
    assert.equal(name, "source_member_reserve");
    assert.equal(args.member_nonce, "only-for-session-verification");
    assert.doesNotMatch(JSON.stringify(args.input), /only-for-session-verification/);
    db.failure = "PT401";
    await assert.rejects(store.reserve(attempt), { status: 401, code: "membership_signin_required" });
    assert.equal(db.writes[1].args.member_nonce, null);
    db.failure = "PT409";
    await assert.rejects(store.reserve(attempt), { status: 409, code: "payment_conflict" });
    db.failure = "PGRST202";
    await assert.rejects(store.reserve(attempt), { status: 503, code: "payment_store_unavailable" });
    db.failure = "";
    await withWorkspace({ headers: { ...scope, "x-site": "journal" } }, true, async () => {
      await store.reserve(attempt);
      assert.equal(db.writes.at(-1)?.args.website, "shop");
    });
    assert.ok(db.writes.every(write => write.name === "source_member_reserve"));
  });
});
