import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { AuthUser, Session } from "../../domains/auth/index.js";
import type { Order } from "../../domains/ecommerce/index.js";
import { SAMPLE_PEOPLE, sampleAgency } from "../../domains/agency/sample.js";
import { signSessionToken } from "../../domains/auth/server/index.js";
import { dispatch } from "../../http/dispatch.js";
import account from "../../routes/auth/account.js";
import session from "../../routes/auth/session.js";
import signIn from "../../routes/auth/sign-in.js";
import signUp from "../../routes/auth/sign-up.js";
import agencyRoute from "../../routes/cms/agency/[...path].js";
import checkout from "../../routes/shop/checkout.js";
import orders from "../../routes/shop/orders.js";
import order from "../../routes/shop/orders/[orderNumber].js";
import { setAgencyStoreForTests } from "../agency/service.js";
import { MemoryAgencyStore } from "../agency/store.js";
import { trainingSite } from "../auth/training.js";
import { getIdentityStore, setIdentityStoreForTests } from "../auth/identity-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { createSystemRecord, publishQueued } from "../cms/service.js";
import { type ApiHandler, type ApiResponse } from "../http.js";
import { withWorkspace } from "../workspaces.js";

const bindingKey = "WORKSPACE_CEDAR_HOUSE__PROJECT_RETAIL_SHARED_SHOP";
const featureKey = "WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_PLATFORM_FEATURES";
const portal = { workspace: "cedar-house", site: "portal" };
const owner = { workspace: "cedar-house", site: "shop" };
const unrelated = { workspace: "cedar-house", site: "main" };
const outside = { workspace: "northline-goods", site: "shop" };
const email = "shopper@project.example";
const password = "fixture-shopper-password";
const secret = "fixture-project-auth-secret";

function enableSharing(sourceSite = owner.site, sessionVersion = "release-one") {
  process.env[bindingKey] = JSON.stringify({ sourceSite, memberSites: [portal.site], sessionVersion });
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "three-acts-project-shop-"));
  const env = {
    AGENCY_STORE: "memory", CMS_DATA_DIR: dir, CMS_DATA_BACKEND: "file", AUTH_SECRET: secret,
    NODE_ENV: "test", VERCEL: undefined, VERCEL_ENV: undefined, SHOP_OPEN_PASSWORDS: "true", PAYMENT_PROVIDER: "mock",
    [featureKey]: "auth,order-history", [bindingKey]: undefined,
    WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_TRAINING_PILOT_FILE: undefined,
    WORKSPACE_CEDAR_HOUSE__SITE_SHOP_TRAINING_PILOT_FILE: undefined,
    WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_SHOP_SESSION_VERSION: undefined,
    WORKSPACE_CEDAR_HOUSE__SITE_SHOP_SHOP_SESSION_VERSION: undefined,
    WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_SUPABASE_URL: undefined,
    WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_SUPABASE_SERVICE_ROLE_KEY: undefined,
    WORKSPACE_CEDAR_HOUSE__SITE_SHOP_SUPABASE_URL: undefined,
    WORKSPACE_CEDAR_HOUSE__SITE_SHOP_SUPABASE_SERVICE_ROLE_KEY: undefined
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }

  const agency = sampleAgency();
  const workspace = agency.workspaces.find(({ key }) => key === owner.workspace)!;
  const createdAt = workspace.createdAt;
  workspace.projects = [{ key: "retail", name: "Retail", createdAt }];
  workspace.sites.find(({ slug }) => slug === owner.site)!.projectKey = "retail";
  workspace.sites.push({ slug: portal.site, name: "Portal", projectKey: "retail", createdAt });
  workspace.sites.push({ slug: "reserve", name: "Reserve", projectKey: "retail", createdAt });
  setAgencyStoreForTests(new MemoryAgencyStore(agency));

  t.after(async () => {
    setAgencyStoreForTests(undefined);
    setDataStoreForTests(undefined);
    setIdentityStoreForTests(undefined);
    await rm(dir, { recursive: true, force: true });
  });
}

type Target = typeof owner;

async function call<T>(handler: ApiHandler, target: Target, options: {
  method?: string;
  body?: unknown;
  token?: string;
  query?: VercelRequest["query"];
} = {}) {
  let status = 0;
  let body: ApiResponse<T> | undefined;
  await handler(
    {
      method: options.method ?? "GET",
      headers: {
        "x-workspace": target.workspace, "x-site": target.site,
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {})
      },
      body: options.body,
      query: options.query ?? {}
    } as unknown as VercelRequest,
    {
      setHeader() { return this; },
      status(value: number) { status = value; return this; },
      json(value: ApiResponse<T>) { body = value; return this; }
    } as unknown as VercelResponse
  );
  return { status, body };
}

function succeed<T>(result: { status: number; body?: ApiResponse<T> }): T {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.ok(result.body?.ok);
  return result.body.data;
}

function refuse(result: { status: number; body?: ApiResponse<unknown> }, status: number, code: string): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body && !result.body.ok);
  assert.equal(result.body.error.code, code);
}

const signup = (target: Target, address = email) => call<Session>(signUp, target, { method: "POST", body: { email: address, password, name: "Original Shopper" } });
const login = (target: Target, address = email) => call<Session>(signIn, target, { method: "POST", body: { email: address, password } });
const active = async (target: Target, token: string) => succeed(await call<{ user: AuthUser | null }>(session, target, { token })).user;
const profile = (target: Target, token: string) => call<{ customer: { name: string } }>(account, target, { token });
const inSite = <T>(target: Target, callback: () => T | Promise<T>) =>
  withWorkspace({ headers: { "x-workspace": target.workspace, "x-site": target.site } }, true, callback);

test("portal accounts use one owner while each authentication remains site-bound", async (t) => {
  await setup(t);
  const old = succeed(await signup(owner));
  enableSharing();
  assert.equal(await active(owner, old.token), null);

  const ownerLogin = succeed(await login(owner));
  const portalLogin = succeed(await login(portal));
  assert.equal(ownerLogin.user.id, portalLogin.user.id);
  assert.equal(portalLogin.user.site, portal.site);
  assert.equal(ownerLogin.user.site, owner.site);
  assert.equal(await active(portal, ownerLogin.token), null);
  assert.equal(await active(owner, portalLogin.token), null);
  assert.equal(await active(unrelated, portalLogin.token), null);
  assert.equal(await active(outside, portalLogin.token), null);
  assert.equal((await active(portal, portalLogin.token))?.id, ownerLogin.user.id);

  succeed(await call(account, portal, { method: "PUT", body: { name: "Portal name" }, token: portalLogin.token }));
  assert.equal(succeed(await profile(owner, ownerLogin.token)).customer.name, "Portal name");
  refuse(await signup(portal), 409, "conflict");

  // Switching to another owner invalidates both previously issued tokens,
  // even though the requesting site's slug remains the same.
  enableSharing("reserve", "release-two");
  assert.equal(await active(portal, portalLogin.token), null);
  refuse(await login(portal), 401, "unauthorized");

  // Plan a rollback to a fresh scope, rather than reactivating old tokens.
  delete process.env[bindingKey];
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_SHOP_SESSION_VERSION = "isolated-release-three";
  assert.equal(await active(portal, portalLogin.token), null);
});

test("training uses the requesting site's current grants even for the same shared customer", async (t) => {
  await setup(t);
  enableSharing();
  const shopSession = succeed(await signup(owner));
  const portalSession = succeed(await login(portal));
  const customer = portalSession.user.customerId;
  assert.ok(customer);
  assert.equal(shopSession.user.customerId, customer);

  const server = createServer(dispatch).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/api/auth/training`;
  async function read(resource: string, expected: number, token = portalSession.token, target = portal) {
    const response = await fetch(`${endpoint}/${resource}`, {
      headers: { "x-workspace": target.workspace, "x-site": target.site, authorization: token ? `Bearer ${token}` : "" }
    });
    assert.equal(response.status, expected);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    const result = await response.json();
    if (expected !== 200) assert.doesNotMatch(JSON.stringify(result), /Private|json|grants/);
    return result;
  }

  await read("lesson", 404);
  const file = join(process.env.CMS_DATA_DIR!, "portal.json");
  const shopFile = join(process.env.CMS_DATA_DIR!, "shop.json");
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_TRAINING_PILOT_FILE = file;
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_SHOP_TRAINING_PILOT_FILE = shopFile;
  const fixture = { site: "cedar-house/portal", lesson: "Private lesson", guide: "Private sheet", grants: {} };
  const grant = (role?: string) => writeFile(file, JSON.stringify({ ...fixture, grants: role ? { [customer]: role } : {} }));
  await writeFile(shopFile, JSON.stringify({ ...fixture, site: "cedar-house/shop" }));
  await read("lesson", 401, "");
  await read("lesson", 401, shopSession.token);
  const editor = SAMPLE_PEOPLE.cameron;
  await read("lesson", 401, signSessionToken({ sub: editor.id, email: editor.email, name: editor.name, scope: "cms" }, secret).token);
  await read("unknown", 404);
  await read("lesson", 503);
  await grant();
  await read("lesson", 403);
  await grant("member");
  assert.deepEqual(await read("lesson", 200), { ok: true, data: { resource: "lesson", text: fixture.lesson } });
  assert.equal((await read("guide?resource=lesson", 403)).error.code, "training_mentor_required");
  await grant("mentor");
  await read("lesson", 200);
  assert.deepEqual(await read("guide", 200), { ok: true, data: { resource: "guide", text: fixture.guide } });
  await read("lesson", 403, shopSession.token, owner);
  await read("guide", 403, shopSession.token, owner);
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_SHOP_TRAINING_PILOT_FILE = file;
  await read("guide", 503, shopSession.token, owner);
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_SHOP_TRAINING_PILOT_FILE = shopFile;
  await grant("member");
  await read("guide", 403);
  await read("lesson", 200);
  await grant();
  await read("lesson", 403);
  assert.equal((await read("guide", 403)).error.code, "training_forbidden");
  const groups = { readers: ["lesson.read"], attendees: ["guide.download"] };
  const custom = async (member: object) => writeFile(file, JSON.stringify({
    site: fixture.site, lesson: fixture.lesson, guide: fixture.guide, access: { groups, members: { [customer]: member } }
  }));
  await custom({ groups: ["readers", "attendees"] });
  await read("lesson", 200);
  await read("guide", 200);
  await read("guide", 403, shopSession.token, owner);
  await custom({ groups: ["readers", "attendees"], allow: ["guide.download"], deny: ["guide.download"] });
  assert.equal((await read("guide", 403)).error.code, "training_guide_forbidden");
  await read("lesson", 200);
  await custom({ groups: ["readers"], deny: ["lesson.read"], allow: ["guide.download"] });
  await read("lesson", 403);
  await read("guide", 200);
  await custom({});
  await read("guide", 403);
  await custom({ groups: ["unknown"] });
  await read("lesson", 503);
  await custom({ groups: ["attendees"], deny: ["guide.dowload"] });
  await read("guide", 503);
  await custom({ groups: ["readers"], denies: ["lesson.read"] });
  await read("lesson", 503);
  await grant("admin");
  await read("lesson", 503);
  await writeFile(file, "{");
  await read("guide", 503);
  await grant("mentor");
  await inSite(owner, async () => {
    const store = getIdentityStore();
    const identity = await store.findByEmail(email);
    assert.ok(identity);
    await store.update(identity.id, { disabledAt: new Date().toISOString() });
  });
  await read("guide", 401);
  await inSite(portal, () => {
    process.env.NODE_ENV = "production";
    assert.throws(trainingSite, { code: "feature_disabled" });
  });
});

test("project sharing refuses an unrelated owner, commerce-enabled portal, or existing portal data", async (t) => {
  await setup(t);
  // The portal independently had a shopper before anyone attempted to opt it in.
  const old = succeed(await signup(portal));
  assert.equal((await active(portal, old.token))?.email, email);
  enableSharing(unrelated.site);
  refuse(await login(portal), 503, "project_shop_unconfigured");

  enableSharing();
  process.env[featureKey] = "auth,commerce";
  refuse(await login(portal), 503, "project_shop_unconfigured");

  process.env[featureKey] = "auth,order-history";
  refuse(await login(portal), 409, "project_shop_migration_required");
  assert.equal(await active(portal, old.token), null);

  delete process.env[bindingKey];
  assert.equal((await active(portal, old.token))?.email, email);
});

test("shared orders require authenticated customer ownership and a current owner account", async (t) => {
  await setup(t);
  enableSharing();
  const buyer = succeed(await signup(owner));
  const other = succeed(await signup(portal, "other@project.example"));
  const reader = succeed(await login(portal));
  await inSite(owner, async () => {
    await createSystemRecord("product-categories", { name: "Test category", slug: "test-category" }, "queued_to_publish");
    await publishQueued("product-categories");
    await createSystemRecord("products", {
      title: "Test product", slug: "test-product", sku: "TEST-001", category: "test-category", price: 12,
      currency: "USD", inventory: 3, availability: "in_stock", shortDescription: "An order ownership fixture."
    }, "queued_to_publish");
    await publishQueued("products");
  });

  const buy = async (token?: string) => {
    const result = await call<{ order: Order }>(checkout, owner, {
      method: "POST", token, body: {
        lines: [{ slug: "test-product", quantity: 1 }],
        customer: { name: "Fixture shopper", email },
        shipping: { name: "Fixture shopper", address: "1 Test Road", city: "Fixture City", postalCode: "00001", country: "US", method: "domestic" },
        paymentMethod: "card"
      }
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.ok(result.body?.ok);
    return result.body.data.order.orderNumber;
  };
  const guest = await buy();
  const confirmed = await buy(buyer.token);
  const list = async (target: Target, token: string) =>
    succeed(await call<{ orders: Order[] }>(orders, target, { token })).orders.map(({ orderNumber }) => orderNumber);
  assert.deepEqual(await list(owner, buyer.token), [confirmed]);
  assert.deepEqual(await list(portal, reader.token), [confirmed]);
  assert.deepEqual(await list(portal, other.token), []);
  refuse(await call(order, portal, { token: reader.token, query: { orderNumber: guest } }), 404, "not_found");
  refuse(await call(order, portal, { token: other.token, query: { orderNumber: confirmed } }), 404, "not_found");

  delete process.env[bindingKey];
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_SHOP_SHOP_SESSION_VERSION = "isolated-release-out";
  const afterUnlink = succeed(await login(owner));
  assert.deepEqual(await list(owner, afterUnlink.token), [confirmed]);
  refuse(await call(order, owner, { token: afterUnlink.token, query: { orderNumber: guest } }), 404, "not_found");

  enableSharing(owner.site, "release-again");
  const rejoined = succeed(await login(portal));
  assert.equal(await active(portal, reader.token), null);
  await inSite(owner, async () => {
    const store = getIdentityStore();
    const identity = await store.findByEmail(email);
    assert.ok(identity);
    await store.update(identity.id, { disabledAt: new Date().toISOString() });
  });
  assert.equal(await active(portal, rejoined.token), null);
  refuse(await call(orders, portal, { token: rejoined.token }), 401, "unauthorized");
});


test("agency cannot retire a bound site or workspace, while an unrelated site can be retired", async (t) => {
  await setup(t);
  enableSharing();
  const ownerPerson = SAMPLE_PEOPLE.cameron;
  const editor = signSessionToken({ sub: ownerPerson.id, email: ownerPerson.email, name: ownerPerson.name, scope: "cms" }, secret).token;
  const remove = (site?: string) => call(agencyRoute, owner, {
    method: "DELETE", token: editor, query: { path: ["workspaces", owner.workspace, ...(site ? ["sites", site] : [])] }
  });
  refuse(await remove(owner.site), 409, "project_shop_site_bound");
  refuse(await remove(portal.site), 409, "project_shop_site_bound");
  refuse(await remove(), 409, "project_shop_site_bound");
  succeed(await remove("reserve"));
});

test("portal cannot switch away from a local checkout awaiting payment", async (t) => {
  await setup(t);
  enableSharing();
  const calls = new Set<string>();
  const postgrest = createServer((request, response) => {
    const table = new URL(request.url ?? "/", "http://localhost").pathname;
    calls.add(table);
    response.setHeader("Content-Range", table.endsWith("/finance_checkout_attempts") ? "0-0/1" : "*/0");
    response.end();
  }).listen(0, "127.0.0.1");
  await once(postgrest, "listening");
  t.after(() => new Promise<void>((resolve, reject) => postgrest.close((error) => error ? reject(error) : resolve())));
  const address = postgrest.address();
  assert.ok(address && typeof address !== "string");
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_SUPABASE_URL = `http://127.0.0.1:${address.port}`;
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_SUPABASE_SERVICE_ROLE_KEY = "fixture-service-key";
  refuse(await login(portal), 409, "project_shop_migration_required");
  assert.deepEqual([...calls].sort(), ["/rest/v1/customers", "/rest/v1/finance_checkout_attempts", "/rest/v1/orders", "/rest/v1/shop_identities"]);
});

test("agency resolution refuses reused hosted service credentials across different database origins", async (t) => {
  await setup(t);
  process.env.VERCEL = "1";
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_SUPABASE_URL = "https://portal-db.example.test";
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_SHOP_SUPABASE_URL = "https://owner-db.example.test";
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_SHOP_SUPABASE_SERVICE_ROLE_KEY = "same-fixture-service-key";
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_SUPABASE_SERVICE_ROLE_KEY = " same-fixture-service-key ";
  refuse(await call(session, portal), 503, "workspaces_unconfigured");
});
