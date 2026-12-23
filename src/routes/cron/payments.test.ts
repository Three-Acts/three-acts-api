import assert from "node:assert/strict";
import test from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { fakeSite, fakeWebsite } from "../../services/finance/fake-website.js";
import { runPublicationSchedules } from "../../services/publishing/schedule-worker.js";
import payments from "./payments.js";

const CRON_SECRET = "server-only-test-worker-secret-12345678";
const id = "6cf88ea9-31ed-4186-b023-677ac4b99955";

test("one scheduled call checks every shop in the directory and reports the ones that need a person", async (t) => {
  const website = await fakeWebsite(t, { CRON_SECRET, WORKSPACE_TENANT__SITE_SHOP_PLATFORM_FEATURES: "forms" });
  // Four more sites: one with a late payment, one that never had payment tables,
  // one whose database is down and one without a database.
  const sites = { late: "Late", plain: "Plain", broken: "Broken", static: "Static" };
  const [tenant] = JSON.parse(process.env.CMS_WORKSPACES!);
  tenant.sites.push(...Object.entries(sites).map(([slug, name]) => ({ slug, name })));
  process.env.CMS_WORKSPACES = JSON.stringify([tenant]);
  for (const slug of ["LATE", "PLAIN", "BROKEN"]) {
    process.env[`WORKSPACE_TENANT__SITE_${slug}_SUPABASE_URL`] = `https://${slug.toLowerCase()}.example.test`;
    process.env[`WORKSPACE_TENANT__SITE_${slug}_SUPABASE_SERVICE_ROLE_KEY`] = "fixture-only";
  }
  website.payments.push({ attemptId: id, reference: "pay_1", status: "paid", amountMinor: 500, currency: "zar" });
  const row = {
    id, provider: "fixture", mode: "demo", status: "pending", site_key: fakeSite, created_at: new Date(Date.now() - 3 * 3600_000).toISOString(),
    amount_minor: 500, currency: "zar", provider_reference: "pay_1", checkout_payload: null, recovery_count: 0, recovery_after: null, recovery_issue: null as string | null
  };
  const asked: string[] = [];
  let broken = true;
  t.mock.method(console, "error", () => undefined);
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const host = url.hostname.split(".")[0];
    const action = url.pathname.split("/").at(-1)!;
    asked.push(`${host} ${action}`);
    if (host === "plain") return Response.json({ code: "PGRST205", message: "No table" }, { status: 404 });
    if (host === "broken" && broken) return Response.json({ code: "XX000", message: "Down" }, { status: 500 });
    if (action === "finance_checkout_attempts") {
      if (host === "late") return Response.json([{ ...row, site_key: "tenant/late", status: "expired", recovery_issue: "late_payment" }]);
      return Response.json(host === "database" && row.status === "pending" ? [row] : []);
    }
    if (action === "finance_claim_recovery") return Response.json(host === "database" && row.status === "pending" ? [{ attempt_id: id, lease_id: id }] : []);
    assert.equal(`${host} ${action}`, "database finance_settle_checkout");
    assert.equal(JSON.parse(String(init?.body)).p_site_key, fakeSite);
    row.status = "paid";
    return Response.json(row);
  });
  async function tick(authorization?: string) {
    const result = { status: 200 } as { status: number; body: { data?: unknown; error?: { code: string } } };
    await payments({ method: "GET", url: "/api/cron/payments", query: {}, headers: { authorization, "x-workspace": "tenant", "x-site": "late" } } as unknown as VercelRequest, {
      setHeader() {}, status(value: number) { result.status = value; return this; }, json(value: typeof result.body) { result.body = value; }
    } as unknown as VercelResponse);
    return result;
  }
  for (const wrong of [undefined, "Bearer wrong", CRON_SECRET]) assert.equal((await tick(wrong)).status, 401);
  assert.equal(asked.length, 0);

  // A broken site is reported and doesn't stop the others.
  const failed = await tick("Bearer " + CRON_SECRET);
  assert.equal(failed.status, 503);
  assert.equal(failed.body.error?.code, "payment_check_failed");
  assert.equal(row.status, "paid");
  assert.ok(!asked.includes("plain finance_claim_recovery"));
  broken = false;
  assert.deepEqual((await tick("Bearer " + CRON_SECRET)).body.data, {
    sites: 4, checked: 0, paid: 0, failed: 0, expired: 0, pending: 0, credentials: 0, mismatch: 0, unavailable: 0, review: ["tenant/late"]
  });

  // An archived shop still settles what was under way.
  row.status = "pending";
  website.archive();
  const { sites: checkedSites, paid } = (await tick("Bearer " + CRON_SECRET)).body.data as { sites: number; paid: number };
  assert.deepEqual([checkedSites, paid, row.status], [1, 1, "paid"]);
  assert.deepEqual(await runPublicationSchedules(), { sites: 0 }, "nothing else runs for an archived site");
});
