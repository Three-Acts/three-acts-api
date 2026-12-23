import assert from "node:assert/strict";
import test from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { siteApiPaths, type RecoveryQueueResponse, type ResolvePaymentResponse } from "../../contracts/site-contract.js";
import { signSessionToken } from "../../domains/auth/server/index.js";
import { fakeSite, fakeWebsite } from "../../services/finance/fake-website.js";
import recovery from "./recovery.js";
import resolve from "./resolve.js";

const id = "6cf88ea9-31ed-4186-b023-677ac4b99955";
const AUTH_SECRET = "fixture-auth-secret-for-payment-decisions";
const service = "s".repeat(32);

test("only signed-in administrators close attempts and handle late payments, by name, and see them listed", async (t) => {
  assert.equal(siteApiPaths.resolvePayment(), "/finance/resolve");
  const website = await fakeWebsite(t, {
    AUTH_SECRET, CMS_EDITORS: "admin@example.test:x,editor@example.test:x",
    WORKSPACE_TENANT__SITE_SHOP_CMS_ADMINS: "admin@example.test", WORKSPACE_TENANT__SITE_SHOP_FINANCE_RECONCILE_TOKEN: service
  });
  process.env.CMS_WORKSPACES = process.env.CMS_WORKSPACES!.replace('"members":[]', '"members":["admin@example.test","editor@example.test"]');
  website.account.mode = "live";
  website.payments.push({ attemptId: id, reference: "pay_1", status: "expired", amountMinor: 500, currency: "zar" });
  const row = {
    id, provider: "fixture", mode: "live", status: "pending", site_key: fakeSite, created_at: new Date(0).toISOString(),
    amount_minor: 500, currency: "zar", provider_reference: "pay_1", checkout_payload: null, recovery_count: 2,
    recovery_after: null, recovery_issue: null as string | null, late_payment_at: null as string | null, order_number: "A-1",
    reported_minor: null, reported_currency: null, unpaid_order: { customer_name: "Amina", customer_email: "amina@example.test", items: "[]" }
  };
  const calls: unknown[] = [];
  t.mock.method(console, "info", () => undefined);
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/rest/v1/finance_checkout_attempts") {
      if (url.searchParams.has("id")) return Response.json([row]);
      assert.equal(url.searchParams.get("order"), "late_payment_at.asc.nullslast,created_at.asc,id.asc", "what needs a person comes first");
      assert.equal(url.searchParams.get("or"), "(status.eq.reserved,status.eq.pending,recovery_issue.not.is.null)");
      return Response.json([row]);
    }
    const { p_site_key, p_id, p_actor, ...found } = JSON.parse(String(init?.body));
    assert.deepEqual([p_site_key, p_id], [fakeSite, id]);
    const name = url.pathname.split("/").at(-1);
    calls.push([name, p_actor]);
    if (name === "finance_close_checkout") {
      assert.deepEqual(found, { p_reference: "pay_1", p_issue: null, p_payable_until: null });
      row.status = "expired";
    }
    else if (!row.late_payment_at) return Response.json({ code: "PT409", message: "This checkout has no late payment." }, { status: 409 });
    return Response.json(row);
  });
  const session = (email: string) =>
    signSessionToken({ sub: email, email, name: email, scope: "cms", role: "editor", ttlSeconds: 60 }, AUTH_SECRET).token;
  async function send<T>(handler: typeof resolve, token: string | undefined, body?: unknown) {
    const result = { status: 200 } as { status: number; body: { data: T; error?: { code: string } } };
    await handler({
      method: body ? "POST" : "GET", body, query: {}, url: "/api/finance/resolve",
      headers: { "x-workspace": "tenant", "x-site": "shop", ...(token ? { authorization: "Bearer " + token } : {}) }
    } as unknown as VercelRequest, {
      setHeader() {}, status(value: number) { result.status = value; return this; }, json(value: typeof result.body) { result.body = value; }
    } as unknown as VercelResponse);
    return { status: result.status, code: result.body.error?.code, data: result.body.data };
  }
  const post = (token: string | undefined, action: unknown, attemptId: unknown = id) => send<ResolvePaymentResponse>(resolve, token, { attemptId, action });
  const admin = session("admin@example.test");

  assert.equal((await post(undefined, "close_unpaid")).status, 401);
  // The service credential never decides, or reads whose payments they are.
  assert.equal((await send(recovery, service)).status, 401);
  for (const action of ["close_unpaid", "late_payment_handled"]) assert.equal((await post(service, action)).status, 401);
  assert.deepEqual(calls, []);
  // Who counts as an administrator is a hosted rule. Local work has no roles.
  process.env.NODE_ENV = "production";
  process.env.CMS_WORKSPACES = process.env.CMS_WORKSPACES!.replace(website.origin, "https://127.0.0.1");
  assert.equal((await post(session("editor@example.test"), "close_unpaid")).status, 403);
  process.env.NODE_ENV = "test";
  process.env.CMS_WORKSPACES = process.env.CMS_WORKSPACES!.replace("https://127.0.0.1", website.origin);
  assert.equal((await post(admin, "refund")).code, "invalid_payment_action");
  assert.equal((await post(admin, "close_unpaid", "1")).code, "invalid_checkout_attempt");
  assert.equal((await post(admin, "late_payment_handled")).code, "no_late_payment");
  assert.deepEqual(calls.splice(0), [["finance_handle_late_payment", "admin@example.test"]]);

  assert.deepEqual(await post(admin, "close_unpaid"), { status: 200, code: undefined, data: { attemptId: id, status: "expired" } });
  assert.deepEqual(calls.splice(0), [["finance_close_checkout", "admin@example.test"]]);

  Object.assign(row, { late_payment_at: new Date().toISOString(), recovery_issue: "late_payment" });
  assert.deepEqual((await send<RecoveryQueueResponse>(recovery, admin)).data, {
    available: true, more: false, attempts: [{
      id, provider: "fixture", reference: "pay_1", status: "expired", createdAt: row.created_at, overdue: false,
      checks: 2, nextCheck: null, issue: "late_payment", orderNumber: "A-1", amount: 5, currency: "ZAR",
      customerName: "Amina", customerEmail: "amina@example.test", items: [], paid: null
    }]
  });
  assert.equal((await post(admin, "late_payment_handled")).status, 200);
  assert.deepEqual(calls.splice(0), [["finance_handle_late_payment", "admin@example.test"]]);
});
