import assert from "node:assert/strict";
import test from "node:test";
import type { VercelRequest } from "@vercel/node";
import { ApiError } from "../http.js";
import { requireFinanceOperator } from "./recovery-auth.js";
import { fakeSite, fakeWebsite } from "./fake-website.js";
import { recoverPayments, recoveryQueue, runRecovery } from "./recovery.js";

const lease = (attempt_id: string) => ({ attempt_id, lease_id: "lease-" + attempt_id });

test("one recovery claim checks each lease independently and only schedules unresolved attempts", async () => {
  let claims = 0;
  const deferred: string[] = [];
  const result = await runRecovery({
    async claim() { claims++; return [lease("A"), lease("B"), lease("C")]; },
    async check(row) {
      if (row.attempt_id === "A") throw new Error("sensitive provider message");
      return row.attempt_id === "B" ? "pending" : "paid";
    },
    async defer(row, issue) { deferred.push(row.lease_id + "/" + issue); }
  });
  assert.equal(claims, 1);
  assert.deepEqual(deferred.sort(), ["lease-A/unavailable", "lease-B/null"]);
  assert.deepEqual(result, { checked: 3, paid: 1, expired: 0, failed: 0, pending: 1, credentials: 0, mismatch: 0, unavailable: 1 });
});

test("credential rotation and payment mismatches stay open and visibly distinct from verified expiry", async () => {
  const issues: string[] = [];
  const result = await runRecovery({
    async claim() { return [lease("A"), lease("B"), lease("C")]; },
    async check(row) {
      if (row.attempt_id === "A") return "expired";
      throw new ApiError(409, row.attempt_id === "B" ? "payment_credentials_changed" : "payment_mismatch", "sensitive");
    },
    async defer(_row, issue) { issues.push(String(issue)); }
  });
  assert.deepEqual(issues.sort(), ["credentials", "mismatch"]);
  assert.deepEqual(result, { checked: 3, paid: 0, expired: 1, failed: 0, pending: 0, credentials: 1, mismatch: 1, unavailable: 0 });
});

test("retry store failures fail the scheduler call and rely on automatic lease expiry", async () => {
  await assert.rejects(runRecovery({
    async claim() { return [lease("A")]; },
    async check() { return "pending"; },
    async defer() { throw new Error("sensitive database diagnostic"); }
  }), { code: "recovery_unavailable" });
});

test("finance rejects anonymous local fallbacks and short service tokens", (t) => {
  const previous = process.env.FINANCE_RECONCILE_TOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.FINANCE_RECONCILE_TOKEN;
    else process.env.FINANCE_RECONCILE_TOKEN = previous;
  });
  const request = (token?: string) => ({ headers: { authorization: token && "Bearer " + token } }) as VercelRequest;
  const check = (token?: string) => requireFinanceOperator(request(token));
  process.env.FINANCE_RECONCILE_TOKEN = "short";
  assert.throws(() => check(), { code: "unauthorized" });
  assert.throws(() => check("short"), { code: "unauthorized" });
  process.env.FINANCE_RECONCILE_TOKEN = "a".repeat(32);
  assert.throws(() => check("b".repeat(32)), { code: "unauthorized" });
  check("a".repeat(32));
});

test("recovery works while the shop is switched off, names the order and settles a missed paid payment", async (t) => {
  const website = await fakeWebsite(t, { WORKSPACE_TENANT__SITE_SHOP_PLATFORM_FEATURES: "forms" });
  website.refuse = { describe: "payments_off" };
  let settlements = 0;
  const id = "6cf88ea9-31ed-4186-b023-677ac4b99955";
  const createdAt = new Date(Date.now() - 3 * 3600_000).toISOString();
  website.account.mode = "live";
  website.payments.push({ attemptId: id, reference: "pay_original", status: "paid", amountMinor: 500, currency: "zar" });
  const line = { slug: "mug", sku: "M-1", title: "Mug", quantity: 2, unitPrice: 2.5, lineTotal: 5, currency: "ZAR" };
  const row = {
    id, provider: "fixture", mode: "live", status: "pending", site_key: fakeSite, created_at: createdAt,
    amount_minor: 500, currency: "zar", provider_reference: "pay_original",
    checkout_payload: {
      order: { customer_name: "Amina", customer_email: "amina@example.test", customer_phone: "private", items: JSON.stringify([line]) },
      provider: { email: "private@example.test" }
    },
    order_number: "A-1", unpaid_order: null, reported_minor: null as number | null, reported_currency: null as string | null,
    recovery_count: 0, recovery_after: null, recovery_issue: null as string | null
  };
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, "https://database.example.test");
    if (url.pathname === "/rest/v1/finance_checkout_attempts") {
      assert.equal(url.searchParams.get("site_key"), "eq." + fakeSite);
      return Response.json(settlements ? [] : [row]);
    }
    const params = JSON.parse(String(init?.body));
    assert.equal(params.p_site_key, fakeSite);
    if (url.pathname === "/rest/v1/rpc/finance_claim_recovery") return Response.json(settlements ? [] : [lease(id)]);
    assert.equal(url.pathname, "/rest/v1/rpc/finance_settle_checkout");
    assert.deepEqual(params, {
      p_site_key: fakeSite, p_id: id, p_provider: "fixture", p_reference: "pay_original", p_amount_minor: 500, p_currency: "zar", p_status: "paid"
    });
    settlements++;
    return Response.json({ ...row, status: "paid" });
  });

  await website.onSite(async () => {
    const listed = {
      id, provider: "fixture", reference: "pay_original", status: "pending", createdAt, overdue: true, checks: 0, nextCheck: null, issue: null,
      orderNumber: "A-1", amount: 5, currency: "ZAR", customerName: "Amina", customerEmail: "amina@example.test",
      items: [{ name: "Mug", quantity: 2 }], paid: null
    };
    assert.deepEqual(await recoveryQueue(), { available: true, more: false, attempts: [listed] });
    // The provider's amount is news only when it is another one.
    for (const [reported_minor, reported_currency, paid] of [
      [450, "zar", { amount: 4.5, currency: "ZAR" }], [500, "usd", { amount: 5, currency: "USD" }], [500, "zar", null]
    ] as const) {
      Object.assign(row, { reported_minor, reported_currency, recovery_issue: "mismatch" });
      assert.deepEqual(await recoveryQueue(), { available: true, more: false, attempts: [{ ...listed, issue: "mismatch", paid }] });
    }
    Object.assign(row, { reported_minor: 450, recovery_issue: null, mode: "demo" });
    assert.deepEqual(await recoveryQueue(), { available: true, more: false, attempts: [{ ...listed, test: true }] });
    row.mode = "live";
    assert.equal((await recoverPayments()).paid, 1);
    assert.equal((await recoverPayments()).checked, 0);
    assert.equal(settlements, 1);
    assert.deepEqual(await recoveryQueue(), { available: true, attempts: [], more: false });
  });
});
