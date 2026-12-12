import assert from "node:assert/strict";
import test from "node:test";
import type { VercelRequest } from "@vercel/node";
import { ApiError } from "../http.js";
import { requireFinanceOperator } from "./recovery-auth.js";
import { withWorkspace } from "../workspaces.js";
import { recoverPayments, recoveryQueue, runRecovery } from "./recovery.js";

const lease = (attempt_id: string) => ({ attempt_id, lease_id: "lease-" + attempt_id, provider_name: "stripe" });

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

test("a scheduled run uses the original provider after checkout is disabled, redacts the queue and settles a missed paid event", async (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = {
    NODE_ENV: "test",
    CMS_WORKSPACES: JSON.stringify([{ slug: "sweep", name: "Sweep", members: [] }]),
    WORKSPACE_SWEEP_SUPABASE_URL: "https://db.example.test",
    WORKSPACE_SWEEP_SUPABASE_SERVICE_ROLE_KEY: "fixture-service-key",
    WORKSPACE_SWEEP_STRIPE_SECRET_KEY: "sk_test_recovery",
    WORKSPACE_SWEEP_STRIPE_WEBHOOK_SECRET: "whsec_recovery",
    WORKSPACE_SWEEP_PLATFORM_FEATURES: "forms"
  };
  let settlements = 0;
  const id = "6cf88ea9-31ed-4186-b023-677ac4b99955";
  const scope = "sweep/main";
  const createdAt = new Date(Date.now() - 3 * 3600_000).toISOString();
  const row = {
    id, provider: "stripe", status: "pending", site_key: scope, created_at: createdAt,
    amount_minor: 500, currency: "zar", provider_reference: "cs_original",
    checkout_payload: { provider: { email: "private@example.test" } }, recovery_count: 0,
    recovery_after: null, recovery_issue: null
  };
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    paths.push(url.pathname);
    if (url.origin === "https://api.stripe.com" && url.pathname === "/v1/checkout/sessions/cs_original") {
      return Response.json({
        object: "checkout.session", mode: "payment", livemode: false, id: row.provider_reference,
        status: "complete", payment_status: "paid", amount_total: row.amount_minor, currency: row.currency,
        metadata: { three_acts_attempt_id: id, three_acts_site_key: scope }
      });
    }
    assert.equal(url.origin, "https://db.example.test");
    if (url.pathname === "/rest/v1/finance_checkout_attempts") {
      assert.equal(url.searchParams.get("site_key"), "eq." + scope);
      return Response.json(settlements ? [] : [row]);
    }
    const params = JSON.parse(String(init?.body));
    assert.equal(params.p_site_key, scope);
    if (url.pathname === "/rest/v1/rpc/finance_claim_recovery") {
      return Response.json(settlements ? [] : [{ ...lease(id), provider_name: "stripe" }]);
    }
    assert.equal(url.pathname, "/rest/v1/rpc/finance_settle_checkout");
    assert.equal(params.p_status, "paid");
    assert.equal(params.p_id, id);
    settlements++;
    return Response.json({ ...row, status: "paid" });
  });

  await withWorkspace({ headers: { "x-workspace": "sweep" } }, true, async () => {
    assert.deepEqual(await recoveryQueue(), {
      available: true, more: false,
      attempts: [{ id, provider: "stripe", status: "pending", createdAt, overdue: true, checks: 0, nextCheck: null, issue: null }]
    });
    assert.equal((await recoverPayments()).paid, 1, paths.join(", "));
    assert.equal((await recoverPayments()).checked, 0);
    assert.equal(settlements, 1);
    assert.deepEqual(await recoveryQueue(), { available: true, attempts: [], more: false });
  });
});
