import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { SAMPLE_PEOPLE, sampleAgency } from "../../domains/agency/sample.js";
import { signSessionToken } from "../../domains/auth/server/index.js";
import agency from "../../routes/cms/agency/[...path].js";
import { sendEmail, sendSiteEmail } from "../email.js";
import type { ApiResponse } from "../http.js";
import { parseShopPricing } from "../shop/pricing-settings.js";
import { withWorkspace, workspaceEnv } from "../workspaces.js";
import { loadAgency, setAgencyStoreForTests } from "./service.js";
import type { SiteConfigView } from "./site-config.js";
import { MemoryAgencyStore } from "./store.js";

const AUTH = "fixture-auth-secret-of-at-least-32-characters";
const PREFIX = "WORKSPACE_CEDAR_HOUSE__SITE_SHOP_";
const PATH = "workspaces/cedar-house/sites/shop/config";
const shop = {
  currency: "ZAR", vatRate: 0.15, pricesIncludeVat: true,
  shipping: { domesticCountry: "ZA", delivery: true, domestic: 80, international: 300, freeOverInclVat: 1000 }
};

/** As it is stored, with the optional parts filled in. */
const saved = parseShopPricing(shop);

const environment = process.env;
after(() => {
  process.env = environment;
  setAgencyStoreForTests(undefined);
});
beforeEach(() => {
  process.env = { NODE_ENV: "test", AGENCY_STORE: "memory", CMS_DATA_BACKEND: "file", AUTH_SECRET: AUTH, CMS_AUTH_MODE: "env" };
  setAgencyStoreForTests(new MemoryAgencyStore(sampleAgency()));
});

type Person = { id: string; email: string; name: string };
type Result<T> = { status?: number; body?: ApiResponse<T> };
async function api<T = SiteConfigView>(method: string, path: string, person: Person, body?: unknown): Promise<Result<T>> {
  const result: Result<T> = {};
  const { token } = signSessionToken({ sub: person.id, email: person.email, name: person.name, scope: "cms", ttlSeconds: 3600 }, AUTH);
  const response = {
    setHeader() { return this; },
    status(code: number) { result.status = code; return this; },
    json(value: ApiResponse<T>) { result.body = structuredClone(value); return this; },
    end() { return this; }
  };
  await agency({ method, headers: { authorization: `Bearer ${token}` }, query: { path: path.split("/") }, body } as unknown as VercelRequest,
    response as unknown as VercelResponse);
  return result;
}
function data<T>(result: Result<T>): T {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.ok(result.body?.ok);
  return result.body.data;
}
function refused(result: Result<unknown>, status: number, code: string) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body && !result.body.ok);
  assert.equal(result.body.error.code, code);
}

const { cameron: owner, ama: agencyAdmin, tom: teamEditor, hannah: siteAdmin, daniel: editor, sofia: outsider } = SAMPLE_PEOPLE;
const read = async (person: Person = owner) => data(await api("GET", PATH, person));
const stored = async () => (await loadAgency({ fresh: true })).doc.workspaces
  .find(({ key }) => key === "cedar-house")!.sites.find(({ slug }) => slug === "shop")!.config;
const patch = async (body: object, person: Person = owner) =>
  api("PATCH", PATH, person, { expectedVersion: (await stored())?.version ?? 0, ...body });
const onSite = async <T>(run: () => T | Promise<T>): Promise<T> =>
  withWorkspace({ headers: { "x-workspace": "cedar-house", "x-site": "shop" } }, true, async () => run(), true);

test("site admins edit pricing, only agency admins see or change the sender, and editors are refused", async () => {
  assert.deepEqual(data(await patch({ shop }, siteAdmin)), { version: 1, shop: saved, source: { shop: "stored" } });
  assert.equal(await onSite(() => workspaceEnv("SHOP_PRICING")), JSON.stringify(saved));
  for (const email of [{ from: "shop@example.test" }, null]) refused(await patch({ email }, siteAdmin), 403, "forbidden");
  for (const person of [editor, teamEditor]) {
    refused(await api("GET", PATH, person), 403, "forbidden");
    refused(await patch({ shop }, person), 403, "forbidden");
  }
  refused(await api("GET", PATH, outsider), 404, "not_found");
  data(await patch({ email: { from: "shop@example.test" } }, agencyAdmin));
  assert.deepEqual(await read(siteAdmin), { version: 2, shop: saved, source: { shop: "stored" } });
  assert.doesNotMatch(JSON.stringify(data(await api<unknown>("GET", "workspaces/cedar-house", owner))), /"config"|shop@example/);
});

test("a read shows where each section comes from", async () => {
  assert.deepEqual(await read(), { version: 0, shop: null, email: null, source: { shop: "none", email: "none" } });
  Object.assign(process.env, { [PREFIX + "SHOP_PRICING"]: JSON.stringify(shop), EMAIL_PROVIDER: "resend", EMAIL_FROM: "agency@example.test" });
  assert.deepEqual(await read(), {
    version: 0, shop: saved, email: { from: "agency@example.test" }, source: { shop: "environment", email: "environment" }
  });
  data(await patch({ email: { from: "Cedar House <Shop@Example.test>", replyTo: "help@example.test" }, shop: { ...shop, currency: "EUR" } }));
  const view = await read();
  assert.deepEqual(view.email, { from: "Cedar House <shop@example.test>", replyTo: "help@example.test" });
  assert.equal(view.shop?.currency, "EUR");
  assert.deepEqual(view.source, { shop: "stored", email: "stored" });
  assert.deepEqual(data(await patch({ email: null, shop: null })).source, { shop: "environment", email: "environment" });
});

test("payment settings, keys, unknown names, bad values and stale versions change nothing", async () => {
  for (const body of [
    { payments: { provider: "stripe", mode: "test", methods: ["card"] } }, { secrets: { STRIPE_SECRET_KEY: "fixture" } }, { other: true },
    { email: { from: "Shop\r\nBcc: other@example.test <shop@example.test>" } }, { email: { from: "nobody" } },
    { email: { from: "shop@example.test", apiKey: "fixture" } }, { email: "shop@example.test" },
    { shop: { ...shop, vatRate: 15 } }, { shop: { ...shop, shipping: undefined } }
  ]) refused(await patch(body), 422, "invalid");
  refused(await api("PATCH", PATH, owner, { shop }), 409, "config_changed");
  refused(await patch({ expectedVersion: 4, shop }), 409, "config_changed");
  assert.equal(await stored(), undefined);
});

test("site email uses the saved sender with the agency's key, and agency email never uses it", async (t: TestContext) => {
  const sent: { key: string | null; from: string; replyTo?: string }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push({ key: new Headers(init.headers).get("authorization"), from: body.from, replyTo: body.reply_to });
    return new Response("{}", { status: 200 });
  });
  const message = { to: "client@example.test", subject: "Hello", text: "Hello", html: "<p>Hello</p>" };
  const send = () => onSite(() => sendSiteEmail(message));
  data(await patch({ email: { from: "shop@example.test", replyTo: "help@example.test" } }));
  process.env[PREFIX + "RESEND_API_KEY"] = "re_site";
  assert.equal(await send(), "unconfigured");
  Object.assign(process.env, { EMAIL_PROVIDER: "resend", RESEND_API_KEY: "re_agency", EMAIL_FROM: "agency@example.test" });
  assert.equal(await send(), "email");
  await onSite(() => sendEmail(message));
  data(await patch({ email: null }));
  await send();
  const key = "Bearer re_agency";
  assert.deepEqual(sent, [
    { key, from: "shop@example.test", replyTo: "help@example.test" },
    { key, from: "agency@example.test", replyTo: undefined },
    { key, from: "agency@example.test", replyTo: undefined }
  ]);
});
