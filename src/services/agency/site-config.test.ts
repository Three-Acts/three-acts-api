import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { SAMPLE_PEOPLE, sampleAgency } from "../../domains/agency/sample.js";
import { configWithoutSecrets, type AgencyDocument, type SiteConfig } from "../../domains/agency/index.js";
import { signSessionToken } from "../../domains/auth/server/index.js";
import agency from "../../routes/cms/agency/[...path].js";
import { sendEmail, sendSiteEmail } from "../email.js";
import { publicPaymentOptions } from "../finance/checkout.js";
import { admitNewCheckout } from "../finance/admission.js";
import { credentialGroup } from "../finance/credentials.js";
import { hostedProviders } from "../finance/registry.js";
import type { ApiResponse } from "../http.js";
import { quote } from "../shop/checkout.js";
import { currentSite, withWorkspace, workspaceEnv } from "../workspaces.js";
import { loadAgency, setAgencyStoreForTests } from "./service.js";
import { MemoryAgencyStore } from "./store.js";
import type { SiteConfigView } from "./site-config.js";

const AUTH = "fixture-auth-secret-of-at-least-32-characters";
const ROOT = "fixture-root-key-of-at-least-32-characters";
const DATABASE = "https://database.example.test";
const PREFIX = "WORKSPACE_CEDAR_HOUSE__SITE_SHOP_";
const SITE = "workspaces/cedar-house/sites/shop";
const PATH = `${SITE}/config`;
const START = Date.parse("2026-12-22T08:00:00.000Z");
const secrets = { STRIPE_SECRET_KEY: "sk_test_plaintext_one", STRIPE_WEBHOOK_SECRET: "whsec_plaintext_one" };
const payments = { provider: "stripe", mode: "test", methods: ["card"] };
const shop = {
  currency: "ZAR", vatRate: 0.15, pricesIncludeVat: true,
  shipping: { domesticCountry: "ZA", delivery: true, domestic: 80, international: 300, freeOverInclVat: 1000 }
};

type Row = { id: string; provider: string; provider_reference: string | null; status: string; created_at: string };
/** The site's own database, reduced to the attempts table. */
let attempts: Row[] | { status: number; code: string } = [];
let modeColumn = true;
const queries: URL[] = [];
const realFetch = globalThis.fetch;
async function database(input: string | URL | Request): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  assert.equal(url.origin, DATABASE);
  queries.push(url);
  if (!Array.isArray(attempts)) return Response.json({ code: attempts.code, message: "fixture failure" }, { status: attempts.status });
  if (url.searchParams.get("select") === "mode") {
    return modeColumn ? Response.json([]) : Response.json({ code: "42703", message: "column does not exist" }, { status: 400 });
  }
  return Response.json(attempts, { headers: { "Content-Range": attempts.length ? `0-${attempts.length - 1}/${attempts.length}` : "*/0" } });
}

const environment = process.env;
after(() => {
  process.env = environment;
  globalThis.fetch = realFetch;
  mock.timers.reset();
  setAgencyStoreForTests(undefined);
});
beforeEach(() => {
  process.env = {
    NODE_ENV: "test", AGENCY_STORE: "memory", CMS_DATA_BACKEND: "file", AUTH_SECRET: AUTH, CMS_AUTH_MODE: "env",
    SOURCE_SECRETS_KEY: ROOT,
    [PREFIX + "SUPABASE_URL"]: DATABASE, [PREFIX + "SUPABASE_SERVICE_ROLE_KEY"]: "database-fixture"
  };
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: START });
  attempts = [];
  modeColumn = true;
  globalThis.fetch = database;
  queries.length = 0;
  setAgencyStoreForTests(new MemoryAgencyStore(sampleAgency()));
});

type Person = { id: string; email: string; name: string };
type Result<T> = { status?: number; body?: ApiResponse<T> };
async function api<T = SiteConfigView>(method: string, path: string, person: Person, body?: unknown): Promise<Result<T>> {
  const result: Result<T> = {};
  const { token } = signSessionToken({ sub: person.id, email: person.email, name: person.name, scope: "cms", ttlSeconds: 86_400 }, AUTH);
  const response = {
    setHeader() { return this; },
    status(code: number) { result.status = code; return this; },
    json(value: ApiResponse<T>) { result.body = structuredClone(value); return this; },
    end() { return this; }
  };
  await agency({ method, headers: { authorization: `Bearer ${token}` }, query: { path: path.split("/") }, body } as unknown as VercelRequest,
    response as unknown as VercelResponse);
  // Every response in this file is checked, including refusals.
  assert.doesNotMatch(JSON.stringify(result.body), /plaintext|cipher|"v1\./);
  return result;
}
function data<T>(result: Result<T>): T {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.ok(result.body?.ok);
  return result.body.data;
}
function refused(result: Result<unknown>, status: number, code: string, message?: RegExp) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body && !result.body.ok);
  assert.equal(result.body.error.code, code);
  if (message) assert.match(result.body.error.message, message);
}

const { cameron: owner, ama: agencyAdmin, tom: teamEditor, hannah: siteAdmin, daniel: editor, sofia: outsider } = SAMPLE_PEOPLE;
const read = async (person: Person = owner) => data(await api("GET", PATH, person));
const patch = async (body: object, person: Person = owner) =>
  api("PATCH", PATH, person, { expectedVersion: (await stored())?.version ?? 0, ...body });
const stored = async (): Promise<SiteConfig | undefined> => (await document()).workspaces
  .find(({ key }) => key === "cedar-house")!.sites.find(({ slug }) => slug === "shop")!.config;
async function document(): Promise<AgencyDocument> {
  const agencyStore = await loadAgency({ fresh: true });
  assert.ok(agencyStore);
  return agencyStore.doc;
}
const onSite = async <T>(run: () => T | Promise<T>): Promise<T> =>
  withWorkspace({ headers: { "x-workspace": "cedar-house", "x-site": "shop" } }, true, async () => run(), true);
const open = (id: string, provider = "stripe"): Row =>
  ({ id, provider, provider_reference: `cs_${id}`, status: "pending", created_at: "2026-12-22T07:00:00+00:00" });
const setUp = async (extra: object = {}) => data(await patch({ payments: { ...payments, ...extra }, secrets }));
async function paused() {
  await setUp();
  data(await patch({ payments: { ...payments, paused: true } }));
  mock.timers.tick(60_000);
}
function useEnvironmentStripe() {
  Object.assign(process.env, {
    [PREFIX + "PAYMENT_PROVIDER"]: "stripe", [PREFIX + "STRIPE_SECRET_KEY"]: "sk_test_plaintext_environment",
    [PREFIX + "STRIPE_WEBHOOK_SECRET"]: "whsec_plaintext_environment"
  });
}
function hosted() {
  Object.assign(process.env, { NODE_ENV: "production", VERCEL: "1", VERCEL_ENV: "production" });
}

test("site admins edit commerce, only agency admins see or change the rest, and editors are refused", async () => {
  const saved = data(await patch({ shop }, siteAdmin));
  assert.deepEqual(Object.keys(saved).sort(), ["shop", "source", "version"]);
  assert.deepEqual(saved.source, { shop: "stored" });
  assert.equal(saved.version, 1);
  assert.equal(saved.shop?.currency, "ZAR");
  for (const change of [{ payments }, { email: { from: "shop@example.test" } }, { secrets }, { payments: null }, { confirmCompromised: true }]) {
    refused(await patch(change, siteAdmin), 403, "forbidden");
  }
  for (const person of [editor, teamEditor]) {
    refused(await api("GET", PATH, person), 403, "forbidden");
    refused(await patch({ shop }, person), 403, "forbidden");
  }
  refused(await api("GET", PATH, outsider), 404, "not_found");
  data(await patch({ payments, secrets }, agencyAdmin));
  assert.deepEqual(Object.keys(await read(siteAdmin)).sort(), ["shop", "source", "version"]);
});

const from = (key: string, webhook: string, email: string) =>
  ({ STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: webhook, RESEND_API_KEY: email });

test("a full read lists providers, sources and which credentials are set", async () => {
  assert.deepEqual(await read(), {
    version: 0, shop: null, payments: null, email: null, secrets: {},
    source: { shop: "none", payments: "none", email: "none", credentials: from("none", "none", "none") }, encryption: true,
    providers: [{
      id: "stripe", label: "Stripe",
      credentials: [{ name: "STRIPE_SECRET_KEY", label: "Secret key" }, { name: "STRIPE_WEBHOOK_SECRET", label: "Webhook signing secret" }],
      methods: [{ id: "card", label: "Card" }], currencies: ["USD", "EUR", "GBP", "ZAR"]
    }]
  });
  Object.assign(process.env, {
    [PREFIX + "SHOP_PRICING"]: JSON.stringify(shop), [PREFIX + "PAYMENT_PROVIDER"]: "stripe",
    [PREFIX + "STRIPE_SECRET_KEY"]: "sk_test_plaintext_environment", EMAIL_PROVIDER: "resend", EMAIL_FROM: "agency@example.test", RESEND_API_KEY: "re_plaintext_agency"
  });
  const fromEnvironment = await read();
  assert.deepEqual(fromEnvironment.source, {
    shop: "environment", payments: "environment", email: "environment", credentials: from("environment", "none", "environment")
  });
  assert.deepEqual(fromEnvironment.payments, payments);
  assert.deepEqual(fromEnvironment.secrets, {});
  data(await patch({ email: { from: "Cedar House <Shop@Example.test>", replyTo: "help@example.test" }, secrets: { RESEND_API_KEY: "re_plaintext" } }));
  const result = await read();
  assert.deepEqual(result.email, { from: "Cedar House <shop@example.test>", replyTo: "help@example.test" });
  assert.deepEqual(result.secrets, { RESEND_API_KEY: { set: true, updatedAt: new Date(START).toISOString() } });
  assert.deepEqual(result.source, {
    shop: "environment", payments: "environment", email: "stored", credentials: from("environment", "none", "stored")
  });
  assert.equal(data(await patch({ email: null })).source.email, "environment");
});

test("credentials are encrypted in the agency document, used by the site and absent from other agency views", async () => {
  await setUp();
  const saved = JSON.stringify(await document());
  assert.equal(saved.includes("plaintext"), false);
  assert.equal(await onSite(() => workspaceEnv("STRIPE_SECRET_KEY")), secrets.STRIPE_SECRET_KEY);
  for (const [path, person] of [["me", owner], ["workspaces/cedar-house", owner], ["workspaces/cedar-house", siteAdmin]] as const) {
    assert.doesNotMatch(JSON.stringify(data(await api<unknown>("GET", path, person))), /STRIPE_|"config"/);
  }
  const copy = configWithoutSecrets((await stored())!);
  assert.equal("secrets" in copy, false);
  assert.equal(copy.payments?.provider, "stripe");
  assert.ok((await stored())?.secrets);
});

test("without an encryption key credentials are refused and everything else can be saved", async () => {
  delete process.env.SOURCE_SECRETS_KEY;
  assert.equal((await read()).encryption, false);
  refused(await patch({ secrets }), 503, "secrets_unconfigured", /SOURCE_SECRETS_KEY/);
  data(await patch({ shop, payments, email: { from: "shop@example.test" } }));
});

test("unknown names, bad values, live mismatches and stale versions change nothing", async () => {
  const live = { STRIPE_SECRET_KEY: "sk_live_plaintext", STRIPE_WEBHOOK_SECRET: "whsec_plaintext" };
  for (const body of [
    { secrets: { AUTH_SECRET: "plaintext" } }, { secrets: { constructor: "plaintext" } }, { secrets: { STRIPE_SECRET_KEY: "two plaintext" } },
    { secrets: { STRIPE_SECRET_KEY: "" } }, { secrets: null }, { other: true },
    { payments: { ...payments, provider: "mock" } }, { payments: { ...payments, provider: "payfast" } },
    { payments: { ...payments, mode: "demo" } }, { payments: { ...payments, methods: [] } }, { payments: { ...payments, methods: ["eft"] } },
    { payments: { ...payments, paused: "yes" } }, { payments: { ...payments, extra: 1 } },
    { payments, secrets: live }, { payments: { ...payments, mode: "live" }, secrets },
    { email: { from: "Shop\r\nBcc: other@example.test <shop@example.test>" } }, { email: { from: "nobody" } },
    { shop: { ...shop, vatRate: 15 } }, { shop: { ...shop, shipping: undefined } }, { confirmCompromised: false }
  ]) refused(await patch(body), 422, "invalid");
  refused(await api("PATCH", PATH, owner, { shop }), 409, "config_changed");
  refused(await patch({ expectedVersion: 4, shop }), 409, "config_changed");
  assert.equal(await stored(), undefined);
});

test("payments change only after a pause with nothing open", async () => {
  await setUp();
  const change = { secrets: { STRIPE_SECRET_KEY: "sk_test_plaintext_two" } };
  const clear = { payments: null };
  for (const body of [change, clear, { secrets: { STRIPE_SECRET_KEY: null, STRIPE_WEBHOOK_SECRET: null } }]) refused(await patch(body), 409, "payments_active");
  // The same value, methods, refunds and email are not account changes.
  data(await patch({ secrets: { STRIPE_SECRET_KEY: secrets.STRIPE_SECRET_KEY }, payments: { ...payments, refunds: true }, email: { from: "shop@example.test" } }));

  const on = data(await patch({ payments: { ...payments, paused: true } })).payments;
  assert.deepEqual(on, { ...payments, paused: true, pausedAt: new Date(START).toISOString() });
  refused(await patch(change), 409, "payments_pausing");
  mock.timers.tick(60_000);
  attempts = [open("one"), open("two")];
  refused(await patch(change), 409, "payments_unsettled", /^2 payments are/);
  refused(await patch(clear), 409, "payments_unsettled");
  attempts = { status: 500, code: "XX000" };
  refused(await patch(change), 503, "payment_attempts_unavailable");
  attempts = [];
  // Leaving `paused` out keeps the pause and its original time.
  assert.deepEqual(data(await patch({ payments, ...change })).payments, on);
  assert.equal(await onSite(() => workspaceEnv("STRIPE_SECRET_KEY")), "sk_test_plaintext_two");
  assert.equal(data(await patch({ payments: { ...payments, paused: false } })).payments?.paused, undefined);
  assert.equal(queries.some((url) => url.searchParams.get("site_key") === "eq.cedar-house/shop"), true);
});

test("a shop whose payment tables were never installed has no open payments", async () => {
  await paused();
  attempts = { status: 404, code: "PGRST205" };
  assert.equal(data(await patch({ payments: null })).payments, null);
});

test("a shop configured in the environment follows the same pause rule", async () => {
  useEnvironmentStripe();
  refused(await patch({ secrets }), 409, "payments_active");
  const view = data(await patch({ payments: { ...payments, paused: true } }));
  assert.deepEqual(view.source.credentials, from("environment", "environment", "none"));
  assert.equal((await onSite(() => publicPaymentOptions()))?.provider, "stripe");
  refused(await patch({ secrets }), 409, "payments_pausing");
  mock.timers.tick(60_000);
  attempts = [open("one")];
  refused(await patch({ secrets }), 409, "payments_unsettled");
  attempts = [];
  assert.deepEqual(data(await patch({ secrets })).source.credentials, from("stored", "stored", "none"));
  assert.equal(await onSite(() => workspaceEnv("STRIPE_SECRET_KEY")), secrets.STRIPE_SECRET_KEY);
});

test("one provider's credentials are stored together and never completed or replaced from the environment", async () => {
  useEnvironmentStripe();
  data(await patch({ payments: { ...payments, paused: true } }));
  mock.timers.tick(60_000);
  for (const [name, value] of Object.entries(secrets)) refused(await patch({ secrets: { [name]: value } }), 422, "invalid", /every Stripe credential/);
  data(await patch({ secrets }));
  refused(await patch({ secrets: { STRIPE_WEBHOOK_SECRET: null } }), 422, "invalid", /every Stripe credential/);
  const none = { STRIPE_SECRET_KEY: null, STRIPE_WEBHOOK_SECRET: null };
  refused(await patch({ secrets: none }), 409, "credentials_in_environment", /environment first/);
  refused(await patch({ secrets: none, payments: null }), 409, "credentials_in_environment");
  delete process.env[PREFIX + "STRIPE_SECRET_KEY"];
  refused(await patch({ secrets: none }), 409, "credentials_in_environment");
  delete process.env[PREFIX + "STRIPE_WEBHOOK_SECRET"];
  assert.deepEqual(data(await patch({ secrets: none })).source.credentials, from("none", "none", "none"));
});

test("an emergency never moves payments to the environment's account", async () => {
  await setUp();
  useEnvironmentStripe();
  attempts = [open("one")];
  for (const change of [
    { STRIPE_SECRET_KEY: null }, { STRIPE_SECRET_KEY: null, STRIPE_WEBHOOK_SECRET: null },
    { STRIPE_SECRET_KEY: "sk_test_plaintext_two", STRIPE_WEBHOOK_SECRET: null }
  ]) refused(await patch({ confirmCompromised: true, secrets: change }), 422, "invalid", /emergency/i);
  assert.equal(await onSite(() => workspaceEnv("STRIPE_SECRET_KEY")), secrets.STRIPE_SECRET_KEY);
});

test("every hosted provider's credentials are grouped", () => {
  for (const id of hostedProviders.ids) {
    const { credentialKeys } = hostedProviders.get(id)!;
    for (const name of credentialKeys) assert.deepEqual(credentialGroup(name), credentialKeys);
  }
});

test("a compromised credential can be replaced at once and returns the open payments to check", async () => {
  await setUp();
  attempts = [open("one"), open("two")];
  const change = { confirmCompromised: true, secrets: { STRIPE_SECRET_KEY: "sk_test_plaintext_two" } };
  for (const body of [{ payments: null }, { secrets: { STRIPE_SECRET_KEY: null } }]) {
    refused(await patch({ ...change, ...body }), 422, "invalid", /emergency/i);
  }
  const available = attempts;
  attempts = { status: 500, code: "XX000" };
  refused(await patch(change), 503, "payment_attempts_unavailable");
  attempts = available;
  assert.deepEqual(data(await patch(change, agencyAdmin)).affectedPayments, {
    total: 2,
    attempts: ["one", "two"].map((id) => ({
      attemptId: id, provider: "stripe", reference: `cs_${id}`, status: "pending", createdAt: "2026-12-22T07:00:00+00:00"
    }))
  });
  assert.equal(await onSite(() => workspaceEnv("STRIPE_SECRET_KEY")), "sk_test_plaintext_two");
});

test("an unreadable credential stops payments without falling back, and can be replaced", async () => {
  await paused();
  process.env[PREFIX + "STRIPE_SECRET_KEY"] = "sk_test_plaintext_environment";
  process.env.SOURCE_SECRETS_KEY = "another-root-key-of-at-least-32-characters";
  await assert.rejects(onSite(() => workspaceEnv("STRIPE_SECRET_KEY")), { code: "secret_unreadable" });
  await assert.rejects(onSite(() => publicPaymentOptions()), { code: "payment_unavailable" });
  assert.deepEqual(Object.keys((await read()).secrets!), Object.keys(secrets));
  data(await patch({ secrets }));
  assert.equal(await onSite(() => workspaceEnv("STRIPE_SECRET_KEY")), secrets.STRIPE_SECRET_KEY);
});

test("a site or workspace with stored payments retires only once paused and settled", async () => {
  await setUp();
  const remove = () => api<unknown>("DELETE", SITE, siteAdmin);
  refused(await remove(), 409, "payments_active");
  refused(await api("DELETE", "workspaces/cedar-house", owner), 409, "payments_active");
  data(await patch({ payments: { ...payments, paused: true } }));
  refused(await remove(), 409, "payments_pausing");
  mock.timers.tick(60_000);
  attempts = [open("one")];
  refused(await remove(), 409, "payments_unsettled", /^1 payment is/);
  refused(await api("DELETE", "workspaces/cedar-house", owner), 409, "payments_unsettled");
  attempts = { status: 500, code: "XX000" };
  refused(await remove(), 503, "payment_attempts_unavailable");
  attempts = [];
  refused(await api("DELETE", SITE, editor), 403, "forbidden");
  data(await remove());
  assert.equal((await document()).workspaces.find(({ key }) => key === "cedar-house")!.sites.some(({ slug }) => slug === "shop"), false);
});

test("a hosted production site runs test payments only from stored settings and only after the migration", async () => {
  hosted();
  Object.assign(process.env, {
    [PREFIX + "PAYMENT_PROVIDER"]: "stripe", [PREFIX + "PAYMENT_MODE"]: "demo", [PREFIX + "STRIPE_SECRET_KEY"]: secrets.STRIPE_SECRET_KEY,
    [PREFIX + "STRIPE_WEBHOOK_SECRET"]: secrets.STRIPE_WEBHOOK_SECRET
  });
  await assert.rejects(onSite(() => publicPaymentOptions()), { code: "payment_unavailable" });
  modeColumn = false;
  refused(await patch({ payments }), 503, "test_payments_unavailable", /migration/);
  modeColumn = true;
  data(await patch({ payments }));
  assert.deepEqual(await onSite(() => publicPaymentOptions("ZAR", 20)), { mode: "hosted", provider: "stripe", methods: ["card"], testMode: true });
  await onSite(admitNewCheckout);
});

test("a pause stops quotes and new checkouts but keeps the provider available to callbacks", async () => {
  await paused();
  for (const run of [admitNewCheckout, () => quote({ lines: [] })]) await assert.rejects(onSite<unknown>(run), { status: 503, code: "payment_paused" });
  assert.equal((await onSite(() => publicPaymentOptions()))?.provider, "stripe");
});

test("site email uses the site's sender and key first while agency email never does", async (t: TestContext) => {
  const sent: { key: string | null; from: string; replyTo?: string }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push({ key: new Headers(init.headers).get("authorization"), from: body.from, replyTo: body.reply_to });
    return new Response("{}", { status: 200 });
  });
  const message = { to: "client@example.test", subject: "Hello", text: "Hello", html: "<p>Hello</p>" };
  const send = () => onSite(() => sendSiteEmail(message));
  assert.equal(await send(), "unconfigured");
  data(await patch({ email: { from: "shop@example.test", replyTo: "help@example.test" } }));
  assert.equal(await send(), "unconfigured");
  data(await patch({ secrets: { RESEND_API_KEY: "re_plaintext_site" } }));
  assert.equal(await send(), "email");
  assert.equal(await onSite(() => sendEmail(message)), "unconfigured");
  Object.assign(process.env, { EMAIL_PROVIDER: "resend", RESEND_API_KEY: "re_agency", EMAIL_FROM: "agency@example.test" });
  await onSite(() => sendEmail(message));
  // Removing only the key would move the saved sender to the agency's account.
  refused(await patch({ secrets: { RESEND_API_KEY: null } }), 409, "email_sender_active");
  const copy = configWithoutSecrets((await stored())!);
  assert.equal("email" in copy, false);
  data(await patch({ email: null, secrets: { RESEND_API_KEY: null } }));
  await send();
  // Saving a sender without a key is the explicit choice to use the agency's account.
  const shared = data(await patch({ email: { from: "shop@example.test", replyTo: "help@example.test" } }));
  assert.equal(shared.source.credentials?.RESEND_API_KEY, "environment");
  assert.ok(configWithoutSecrets((await stored())!).email);
  await send();
  assert.deepEqual(sent, [
    { key: "Bearer re_plaintext_site", from: "shop@example.test", replyTo: "help@example.test" },
    { key: "Bearer re_agency", from: "agency@example.test", replyTo: undefined },
    { key: "Bearer re_agency", from: "agency@example.test", replyTo: undefined },
    { key: "Bearer re_agency", from: "shop@example.test", replyTo: "help@example.test" }
  ]);
  assert.ok(await onSite(() => currentSite()));
});
