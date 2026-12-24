import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { sampleAgency, SAMPLE_PEOPLE as people } from "../../domains/agency/sample.js";
import activity from "../../routes/cms/activity.js";
import worker from "../../routes/cron/automations.js";
import { setAgencyStoreForTests } from "../agency/service.js";
import { MemoryAgencyStore } from "../agency/store.js";
import { issueSession } from "../auth/sessions.js";
import { sharedSubmissions } from "../forms/shared-submissions.js";
import { sharedShopClient } from "../shop/shared-shop.js";
import { requestScope, withWorkspace } from "../workspaces.js";
import { binding, capturePlan, readRoutes, type Route } from "./config.js";
import { deliver, type Delivery } from "./delivery.js";

const hook = { type: "webhook", url: "https://adapter.example.test/enquiries", secret: "secret".repeat(7) } as const;
const lead: Route = {
  id: "crm", label: "Enquiry", event: "form.submitted", form: "contact", fields: ["email", "answer.company"],
  when: "reply", action: hook
};
const purchase: Route = {
  id: "thanks", label: "Order confirmation", event: "order.paid", fields: ["customerEmail", "orderNumber"],
  action: { type: "email", to: "@customer", subject: "Thanks for your order" }
};
const signup: Route = { id: "news", label: "Newsletter", event: "account.created", fields: ["email"], when: "marketing", action: hook };
const headers = { "x-workspace": "cedar-house", "x-site": "main" };
const cron = "fixture-worker".repeat(4);

function fixture(t: TestContext) {
  const original = process.env;
  process.env = {
    NODE_ENV: "test", SOURCE_SHARED_CMS: "1", AGENCY_SUPABASE_URL: "https://agency.invalid", AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture",
    AUTH_SECRET: "fixture-auth-secret-that-is-long-enough", CMS_ORIGIN: "https://source.example.test",
    EMAIL_PROVIDER: "resend", EMAIL_FROM: "shop@example.test", RESEND_API_KEY: "fixture", CRON_SECRET: cron,
    WORKSPACE_CEDAR_HOUSE_SITE_AUTOMATIONS: JSON.stringify([lead, purchase, signup])
  };
  const doc = sampleAgency();
  doc.workspaces.find(item => item.key === "cedar-house")!.sites.find(site => site.slug === "main")!.shop = true;
  setAgencyStoreForTests(new MemoryAgencyStore(doc));
  t.after(() => {
    setAgencyStoreForTests(undefined);
    process.env = original;
  });
}

function job(rule: Route, payload: Delivery["payload"]): Delivery {
  return {
    id: randomUUID(), lease: randomUUID(), destination: rule.id, event: rule.event,
    binding: binding(rule), createdAt: "2027-01-01T00:00:00Z", payload
  };
}

test("only the server selects recipients, fields, consent checks and matching site/form", async t => {
  fixture(t);
  assert.equal(readRoutes(JSON.stringify([{ ...lead, fields: ["answer.Preferred days"] }])).length, 1);
  const invalid = [
    { ...lead, fields: ["email", "email"] }, { ...lead, fields: ["answer.__proto__"] },
    { ...lead, fields: ["submissionId"] }, { ...lead, fields: ["customFields"] }, { ...lead, form: undefined },
    { ...lead, action: { ...hook, url: "http://api.example.test" } }, { ...lead, action: { ...hook, secret: "short" } },
    { ...signup, fields: ["account_password_hash"] }, { ...signup, action: purchase.action },
    { ...purchase, when: "marketing" }, { ...purchase, fields: ["orderNumber"] }
  ];
  for (const bad of invalid) assert.throws(() => readRoutes(JSON.stringify([bad])));
  assert.throws(() => readRoutes(JSON.stringify([lead, lead])));
  await withWorkspace({ headers }, true, () => {
    const scope = requestScope();
    assert.deepEqual(capturePlan(scope, "form.submitted", "newsletter"), []);
    const plan = capturePlan(scope, "form.submitted", "contact");
    assert.deepEqual(plan, [{ id: lead.id, fields: lead.fields, label: lead.label, when: lead.when, binding: binding(lead) }]);
    assert.doesNotMatch(JSON.stringify(plan), /adapter|secret/);
    process.env.WORKSPACE_CEDAR_HOUSE_SITE_AUTOMATIONS = "{bad-config";
    assert.deepEqual(capturePlan(scope, "account.created"), [{ id: "!invalid", label: "Automation setup", fields: [] }]);
  });
  await withWorkspace({ headers: { ...headers, "x-site": "journal" } }, true, () => {
    assert.equal(capturePlan(requestScope(), "account.created"), undefined);
  });
});

test("shared form and shop writers pass the correct transactional plan without credentials", async t => {
  fixture(t);
  const calls: [string, string][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const rpc = String(url).split("/").at(-1)!;
    const body = JSON.parse(String(init.body));
    const plan = body.routes ?? [];
    assert.doesNotMatch(JSON.stringify(plan), /adapter|secret|@customer/);
    calls.push([rpc, plan.map((route: Route) => route.id).join()]);
    return Response.json(rpc.startsWith("source_form") ? "created" : { data: "accepted" });
  });
  await withWorkspace({ headers }, true, async () => {
    await sharedSubmissions.insert([{ publishStatus: "not_published", values: { form: "contact", submissionId: "receipt" } }]);
    const client = sharedShopClient()!;
    for (const name of ["register_shop_customer", "finance_settle_checkout", "finance_reserve_checkout"]) {
      assert.equal((await client.rpc(name, { test: true })).data, "accepted");
    }
  });
  assert.deepEqual(calls, [
    ["source_form_submit_notify", "crm"], ["source_shop_notify", "news"],
    ["source_shop_notify", "thanks"], ["source_shop", ""]
  ]);
});

test("webhooks sign exact bytes, keep one ID across retries, and fail closed across configuration changes", async t => {
  fixture(t);
  const event = job(lead, { email: "one@example.test", "answer.company": "Étoile" });
  const sent: string[] = [];
  await withWorkspace({ headers }, true, async () => {
    for (const status of [307, 503, 202]) {
      const outcome = await deliver(event, [lead], async (url, { headers, body }) => {
        sent.push(body);
        assert.equal(url.href, hook.url);
        assert.equal(headers["content-length"], Buffer.byteLength(body));
        assert.equal(headers["idempotency-key"], event.id);
        const expected = createHmac("sha256", hook.secret).update(headers["x-source-timestamp"] + "." + body).digest("hex");
        assert.equal(headers["x-source-signature"], "v1=" + expected);
        return status;
      });
      assert.equal(outcome, status === 202 ? "delivered" : "retry");
    }
  });
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent).size, 1);
  assert.deepEqual(JSON.parse(sent[0]), { id: event.id, site: "cedar-house/main", event: lead.event, createdAt: event.createdAt, data: event.payload });
  assert.equal(binding({ ...lead, action: { ...hook, secret: "rotated".repeat(5) } }), event.binding);
  const transport = t.mock.fn(async () => 200);
  const moved = { ...lead, action: { ...hook, url: "https://new.example.test" } };
  const local = { ...lead, action: { ...hook, url: "https://127.0.0.1/receive" } };
  assert.equal(await deliver(event, [moved], transport), "blocked");
  assert.equal(await deliver(event, [{ ...lead, fields: ["email"] }], transport), "blocked");
  assert.equal(await deliver(event, [], transport), "blocked");
  assert.equal(await deliver(job(local, {}), [local], transport), "blocked");
  assert.equal(await deliver(job(lead, { forbidden: "secret" }), [lead], transport), "blocked");
  assert.equal(transport.mock.callCount(), 0);
});

async function call(handler: typeof activity, token?: string, body?: unknown) {
  const result: { status: number; data?: unknown } = { status: 0 };
  const response = {
    setHeader() { return response; },
    status(code: number) { result.status = code; return response; },
    json(value: object) { Object.assign(result, value); return response; }
  };
  await handler({
    method: body ? "POST" : "GET", query: {}, body,
    headers: { ...headers, "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) }
  } as unknown as VercelRequest, response as unknown as VercelResponse);
  return result;
}

test("workspace admins see status only, and only an agency admin can retry an exact delivery", async t => {
  fixture(t);
  const id = randomUUID();
  const seen: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    seen.push([body.actor_id, body.operation, body.input]);
    return Response.json(body.operation === "history" ? [] : true);
  });
  const [editor, manager, admin] = [people.daniel, people.hannah, people.ama].map(person => issueSession({ ...person, scope: "cms" }).token);
  assert.equal((await call(activity)).status, 401);
  assert.equal((await call(activity, editor)).status, 403);
  assert.deepEqual((await call(activity, manager)).data, { configured: true, events: [] });
  assert.equal((await call(activity, manager, { id })).status, 403);
  assert.equal((await call(activity, admin, { id, url: hook.url })).status, 400);
  assert.deepEqual((await call(activity, admin, { id })).data, { queued: true });
  assert.deepEqual(seen, [
    [people.hannah.id, "history", {}],
    [people.ama.id, "retry", { id, bindings: { crm: binding(lead), thanks: binding(purchase), news: binding(signup) } }]
  ]);
});

test("the authenticated worker sends escaped site email and completes only the leased job", async t => {
  fixture(t);
  const email = job(purchase, { customerEmail: "buyer@example.test", orderNumber: "A<1>" });
  const finished: unknown[] = [];
  const sent: { headers: Headers; body: { html: string; to: string[] } }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (String(url) === "https://api.resend.com/emails") {
      sent.push({ headers: new Headers(init.headers), body });
      return Response.json({ id: "sent" });
    }
    if (body.operation === "claim") return Response.json(body.ws === "cedar-house" && body.website === "main" ? [email] : []);
    finished.push(body);
    return Response.json(true);
  });
  assert.equal((await call(worker, "wrong")).status, 401);
  assert.equal((await call(worker, cron)).status, 200);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.to, ["buyer@example.test"]);
  assert.match(sent[0].body.html, /A&lt;1&gt;/);
  assert.equal(sent[0].headers.get("Idempotency-Key"), "source/" + email.id);
  assert.deepEqual(finished, [{
    ws: "cedar-house", website: "main", actor_id: null, session_nonce: null, operation: "finish",
    input: { id: email.id, lease: email.lease, outcome: "delivered" }
  }]);
});
