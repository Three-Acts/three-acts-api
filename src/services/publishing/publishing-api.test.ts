import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { SitePublishing } from "../../domains/cms-schema/index.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import publishing from "../../routes/cms/publishing.js";
import deploy from "../../routes/deploy.js";
import publishingRoute from "../../routes/cms/publishing/[...path].js";
import type { ApiHandler, ApiResponse } from "../http.js";
import { signIn } from "../auth/service.js";
import { MemoryIdentityStore, setIdentityStoreForTests } from "../auth/identity-store.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { sampleAgency, SAMPLE_PEOPLE } from "../../domains/agency/sample.js";
import { MemoryAgencyStore } from "../agency/store.js";
import { setAgencyStoreForTests } from "../agency/service.js";
import { hostedReturnUrls } from "../finance/checkout.js";
import { currentSite, withWorkspace } from "../workspaces.js";
import { domainSettings, reconcileAddress, syncDomainAddress } from "./domain-address.js";
import { domainAction, getPublishing, removeDomain } from "./service.js";

const ENV_KEYS = ["AUTH_SECRET", "CMS_AUTH_MODE", "CMS_EDITORS", "PUBLISH_TOKEN", "VERCEL_TOKEN", "VERCEL_PROJECT_ID", "VERCEL_API_BASE", "VERCEL_DEPLOY_HOOK_URL", "VERCEL_TEAM_ID"] as const;
const HOUR = 60 * 60 * 1000;

type Result<T> = { status: number | undefined; body?: ApiResponse<T> };

async function call<T>(handler: ApiHandler, input: { method?: string; path?: string; token: string; body?: unknown; target?: string }): Promise<Result<T>> {
  let status: number | undefined;
  let body: ApiResponse<T> | undefined;
  const response = {
    setHeader() {
      return this;
    },
    status(code: number) {
      status = code;
      return this;
    },
    json(value: ApiResponse<T>) {
      body = structuredClone(value);
      return this;
    },
    end() {
      return this;
    }
  };
  await handler({
    method: input.method ?? "GET",
    headers: { authorization: `Bearer ${input.token}` },
    query: input.path === undefined ? { target: input.target } : { path: input.path.split("/").filter(Boolean) },
    body: input.body
  } as unknown as VercelRequest, response as unknown as VercelResponse);
  return { status, body };
}

function data<T>(result: Result<T>): T {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.ok(result.body?.ok, JSON.stringify(result.body));
  return result.body.data;
}

function refused(result: Result<unknown>, status: number, code?: string) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body && !result.body.ok);
  if (code) assert.equal(result.body.error.code, code);
}

type FakeDomain = { name: string; apexName: string; redirect: string | null; verified: boolean; createdAt: number; configured: boolean; gitBranch?: string | null };

/** A Vercel project in memory: the routes the publishing service calls, and the requests it made. */
function fakeVercel(t: TestContext) {
  const now = Date.now();
  const domains: FakeDomain[] = [
    { name: "three-acts-site.vercel.app", apexName: "vercel.app", redirect: null, verified: true, createdAt: now - 900 * HOUR, configured: true },
    { name: "example.com", apexName: "example.com", redirect: null, verified: true, createdAt: now - 500 * HOUR, configured: true },
    { name: "www.example.com", apexName: "example.com", redirect: "example.com", verified: true, createdAt: now - 400 * HOUR, configured: true }
  ];
  const requests: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url.pathname}`);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer vercel-token");
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    const find = (name: string) => domains.find((domain) => domain.name === decodeURIComponent(name));
    let match: RegExpMatchArray | null;

    if (method === "GET" && url.pathname === "/v9/projects/prj_1/domains") return json(200, { domains });
    if (method === "GET" && (match = url.pathname.match(/^\/v6\/domains\/([^/]+)\/config$/))) {
      const domain = find(match[1]);
      return json(200, { misconfigured: !domain?.configured, recommendedIPv4: [{ rank: 1, value: ["76.76.21.21"] }], recommendedCNAME: [{ rank: 1, value: "cname.vercel-dns.com." }] });
    }
    if (method === "GET" && url.pathname === "/v6/deployments") {
      return json(200, { deployments: [{ uid: "dpl_2", readyState: "ERROR", createdAt: now - HOUR }, { uid: "dpl_1", readyState: "READY", ready: now - 20 * HOUR, createdAt: now - 21 * HOUR }] });
    }
    if (method === "POST" && url.pathname === "/v10/projects/prj_1/domains") {
      const { name } = JSON.parse(String(init?.body)) as { name: string };
      if (name === "taken.example.org") return json(409, { error: { code: "domain_already_in_use", message: "In use" } });
      domains.push({ name, apexName: name.split(".").slice(-2).join("."), redirect: null, verified: true, createdAt: Date.now(), configured: false });
      return json(200, {});
    }
    if ((match = url.pathname.match(/^\/v9\/projects\/prj_1\/domains\/([^/]+)$/))) {
      const domain = find(match[1]);
      if (!domain) return json(404, { error: { code: "not_found" } });
      if (method === "PATCH") domain.redirect = (JSON.parse(String(init?.body)) as { redirect: string | null }).redirect;
      if (method === "DELETE") domains.splice(domains.indexOf(domain), 1);
      return json(200, {});
    }
    if (method === "POST" && (match = url.pathname.match(/^\/v9\/projects\/prj_1\/domains\/([^/]+)\/verify$/))) return json(400, { error: { code: "missing_txt_record" } });
    return json(404, { error: { code: "unexpected", message: `${method} ${url.pathname}` } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  return { domains, requests };
}

async function setup(t: TestContext, { connected = true } = {}) {
  const original = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.AUTH_SECRET = "publishing-test-secret";
  process.env.CMS_AUTH_MODE = "open";
  for (const key of ["CMS_EDITORS", "PUBLISH_TOKEN", "VERCEL_TEAM_ID", "VERCEL_DEPLOY_HOOK_URL"] as const) delete process.env[key];
  process.env.VERCEL_API_BASE = "https://vercel.test";
  if (connected) {
    process.env.VERCEL_TOKEN = "vercel-token";
    process.env.VERCEL_PROJECT_ID = "prj_1";
  } else {
    delete process.env.VERCEL_TOKEN;
    delete process.env.VERCEL_PROJECT_ID;
  }
  setDataStoreForTests(new MemoryDataStore(() => cloneSeedCollections()));
  setIdentityStoreForTests(new MemoryIdentityStore());
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    setDataStoreForTests(undefined);
    setIdentityStoreForTests(undefined);
  });
  const editor = await signIn({ email: "editor@example.com", password: "anything-at-all", scope: "cms" });
  return editor.token;
}

test("publishing reads the staging address, domains and the live build from Vercel", async (t) => {
  const token = await setup(t);
  fakeVercel(t);
  const result = data<SitePublishing>(await call(publishing, { token }));
  assert.equal(result.connected, true);
  assert.equal(result.rebuild, false, "no deploy hook is set");
  assert.equal(result.stagingUrl, "https://three-acts-site.vercel.app");
  assert.equal(result.status, "failed", "the newest build failed");
  assert.ok(result.lastPublish && result.lastPublish.records > 0 && result.lastPublish.pages > 0, "counts what's published");
  assert.deepEqual(
    result.domains.map(({ name, primary, redirectTo, status }) => ({ name, primary, redirectTo, status })),
    [
      { name: "example.com", primary: true, redirectTo: null, status: "valid" },
      { name: "www.example.com", primary: false, redirectTo: "example.com", status: "valid" }
    ]
  );
});

test("preparing a deployment is authenticated, read-only and supplies server time", async (t) => {
  const token = await setup(t);
  const fake = fakeVercel(t);
  process.env.VERCEL_DEPLOY_HOOK_URL = "https://api.vercel.com/v1/integrations/deploy/prj_1/fixture";
  process.env.PUBLISH_TOKEN = "fixture-publish-token";
  refused(await call(deploy, { token: "invalid", target: "production" }), 401);
  refused(await call(deploy, { token, target: "wrong" }), 400);
  const before = Date.now();
  const prepared = data<{ triggeredAt: string }>(await call(deploy, { token, target: "production" }));
  assert.ok(Date.parse(prepared.triggeredAt) >= before);
  assert.equal(fake.requests.length, 0);
});

test("publishing settings withhold a live timestamp when publication cannot be verified", async (t) => {
  const token = await setup(t);
  fakeVercel(t);
  const previous = process.env.PUBLISH_VERIFY_ORIGIN;
  process.env.PUBLISH_VERIFY_ORIGIN = "https://example.com";
  t.after(() => {
    if (previous === undefined) delete process.env.PUBLISH_VERIFY_ORIGIN;
    else process.env.PUBLISH_VERIFY_ORIGIN = previous;
  });
  const result = data<SitePublishing>(await call(publishing, { token }));
  assert.equal(result.status, "failed");
  assert.equal(result.lastPublish, null);
  assert.equal(result.domains.length, 2);
});

test("a site without a Vercel project reads as not connected and can't add domains", async (t) => {
  const token = await setup(t, { connected: false });
  const result = data<SitePublishing>(await call(publishing, { token }));
  assert.deepEqual(result, { connected: false, rebuild: false, stagingUrl: null, status: "none", lastPublish: null, domains: [] });
  refused(await call(publishingRoute, { token, method: "POST", path: "domains", body: { name: "example.net" } }), 503, "unavailable");
});

test("an added domain waits for DNS with the record to add, and can't be primary yet", async (t) => {
  const token = await setup(t);
  const vercel = fakeVercel(t);
  const added = data<SitePublishing>(await call(publishingRoute, { token, method: "POST", path: "domains", body: { name: "https://Shop.Example.com/" } }));
  const shop = added.domains.find(({ name }) => name === "shop.example.com");
  assert.equal(shop?.status, "pending");
  assert.deepEqual(shop?.records, [{ type: "CNAME", name: "shop", value: "cname.vercel-dns.com" }]);

  refused(await call(publishingRoute, { token, method: "POST", path: "domains/shop.example.com/primary" }), 400, "validation");
  refused(await call(publishingRoute, { token, method: "POST", path: "domains", body: { name: "shop.example.com" } }), 409, "conflict");
  refused(await call(publishingRoute, { token, method: "POST", path: "domains", body: { name: "taken.example.org" } }), 409, "conflict");
  refused(await call(publishingRoute, { token, method: "POST", path: "domains", body: { name: "not a domain" } }), 400, "validation");

  // An hour on, still not pointing at Vercel: invalid.
  vercel.domains.find(({ name }) => name === "shop.example.com")!.createdAt -= 2 * HOUR;
  const later = data<SitePublishing>(await call(publishingRoute, { token, method: "POST", path: "domains/shop.example.com/verify" }));
  assert.equal(later.domains.find(({ name }) => name === "shop.example.com")?.status, "invalid");
  assert.ok(vercel.requests.includes("POST /v9/projects/prj_1/domains/shop.example.com/verify"));
});

test("set as primary moves the redirects; removing a domain stops redirects to it", async (t) => {
  const token = await setup(t);
  const vercel = fakeVercel(t);
  const swapped = data<SitePublishing>(await call(publishingRoute, { token, method: "POST", path: "domains/www.example.com/primary" }));
  assert.deepEqual(
    swapped.domains.map(({ name, primary, redirectTo }) => ({ name, primary, redirectTo })),
    [
      { name: "example.com", primary: false, redirectTo: "www.example.com" },
      { name: "www.example.com", primary: true, redirectTo: null }
    ]
  );

  const removed = data<SitePublishing>(await call(publishingRoute, { token, method: "DELETE", path: "domains/www.example.com" }));
  assert.deepEqual(removed.domains.map(({ name, primary, redirectTo }) => ({ name, primary, redirectTo })), [{ name: "example.com", primary: true, redirectTo: null }]);
  assert.ok(vercel.requests.includes("PATCH /v9/projects/prj_1/domains/example.com"), "the redirect was cleared before removal");
  refused(await call(publishingRoute, { token, method: "DELETE", path: "domains/nope.example.com" }), 404, "not_found");
});

test("unknown publishing routes and methods are refused", async (t) => {
  const token = await setup(t);
  fakeVercel(t);
  refused(await call(publishingRoute, { token, method: "POST", path: "things" }), 404);
  refused(await call(publishingRoute, { token, method: "POST", path: "domains/example.com/launch" }), 404);
  refused(await call(publishingRoute, { token, method: "DELETE", path: "domains" }), 405);
  refused(await call(publishingRoute, { token, method: "POST", path: "domains/example.com" }), 405);
});

test("a verified primary move updates one directory site and checkout while preserving explicit returns", async (t) => {
  const previous = process.env;
  process.env = {
    NODE_ENV: "test", AGENCY_STORE: "memory",
    WORKSPACE_CEDAR_HOUSE_VERCEL_TOKEN: "vercel-token",
    WORKSPACE_CEDAR_HOUSE_VERCEL_PROJECT_ID: "prj_1",
    WORKSPACE_CEDAR_HOUSE_VERCEL_API_BASE: "https://vercel.test",
    WORKSPACE_CEDAR_HOUSE_VERCEL_DEPLOY_HOOK_URL: "https://api.vercel.com/v1/integrations/deploy/prj_1/fixture",
    WORKSPACE_CEDAR_HOUSE_PUBLISH_VERIFY_ORIGIN: "https://example.com",
    WORKSPACE_CEDAR_HOUSE_PAYMENT_RETURN_ORIGIN: "https://example.com"
  };
  const doc = sampleAgency();
  doc.workspaces[0].sites.find(({ slug }) => slug === "main")!.siteUrl = "https://example.com";
  setAgencyStoreForTests(new MemoryAgencyStore(doc));
  setDataStoreForTests(new MemoryDataStore(() => cloneSeedCollections()));
  t.after(() => {
    setAgencyStoreForTests(undefined);
    setDataStoreForTests(undefined);
    process.env = previous;
  });
  const fake = fakeVercel(t);
  const admin = SAMPLE_PEOPLE.hannah.id;
  const scoped = async <T>(work: () => T | Promise<T>, site = "main") => withWorkspace({
    headers: { "x-workspace": "cedar-house", "x-site": site }
  }, true, work, true);
  const moved = await scoped(async () => syncDomainAddress(admin, await domainAction("www.example.com", "primary")));
  assert.equal(moved.domainSettings?.siteUrl, "https://www.example.com");
  assert.equal(moved.domainSettings?.verificationOrigin, "https://example.com");
  assert.equal(moved.domainSettings?.paymentReturnOrigin, "https://example.com");
  assert.equal(moved.destinations?.production, null);
  assert.equal(await scoped(() => hostedReturnUrls("test").successUrl), "https://example.com/checkout/complete?attempt=test");
  process.env.WORKSPACE_CEDAR_HOUSE_PUBLISH_VERIFY_ORIGIN = "https://www.example.com";
  delete process.env.WORKSPACE_CEDAR_HOUSE_PAYMENT_RETURN_ORIGIN;
  const removed = await scoped(async () => syncDomainAddress(admin, await removeDomain("example.com"), "example.com"));
  assert.equal(removed.destinations?.production, "https://www.example.com");
  assert.equal(await scoped(() => currentSite()?.siteUrl), "https://www.example.com");
  assert.equal(await scoped(() => hostedReturnUrls("test").successUrl), "https://www.example.com/checkout/complete?attempt=test");
  assert.equal(await scoped(() => hostedReturnUrls("test").successUrl, "shop"), "https://shop.cedarhouse.example/checkout/complete?attempt=test");
  fake.domains.find(({ name }) => name === "www.example.com")!.configured = false;
  await scoped(async () => syncDomainAddress(admin, await getPublishing()));
  assert.equal(await scoped(() => currentSite()?.siteUrl), "https://www.example.com");
  process.env.WORKSPACE_CEDAR_HOUSE_PUBLISH_VERIFY_ORIGIN = "https://invalid:secret@site.test";
  assert.equal((await scoped(domainSettings)).verificationOrigin, null);
  const noDomains = await scoped(() => removeDomain("www.example.com"));
  const denied = await scoped(() => syncDomainAddress(SAMPLE_PEOPLE.daniel.id, noDomains, "www.example.com"));
  assert.equal(denied.domainSettings?.syncFailed, true);
  assert.equal(await scoped(() => currentSite()?.siteUrl), "https://www.example.com");
  const before = fake.requests.length;
  await assert.rejects(scoped(() => reconcileAddress(admin, "unrelated.example.com")), { code: "address_changed" });
  const branch = { ...fake.domains[0], name: "www.example.com", gitBranch: "feature" };
  fake.domains.push(branch);
  await assert.rejects(scoped(() => reconcileAddress(admin, branch.name)), { code: "validation" });
  fake.domains.pop();
  fake.domains.push(...Array.from({ length: 99 }, (_, i) => ({ ...branch, name: `branch-${i}.example.com` })));
  await assert.rejects(scoped(() => reconcileAddress(admin, branch.name)), { code: "validation" });
  fake.domains.splice(1);
  assert.equal(await scoped(() => currentSite()?.siteUrl), "https://www.example.com");
  const reconciled = await scoped(() => reconcileAddress(admin, "www.example.com"));
  assert.equal(reconciled.domainSettings?.siteUrl, null);
  assert.equal(await scoped(() => currentSite()?.siteUrl), undefined);
  assert(fake.requests.slice(before).every((request) => request.startsWith("GET ")));
  await assert.rejects(scoped(() => hostedReturnUrls("test")), { code: "payment_return_unconfigured" });
});

test("branch domains are left out, and a redirect with broken DNS isn't valid or primary", async (t) => {
  const token = await setup(t);
  const vercel = fakeVercel(t);
  // A preview domain for a git branch, older than every production domain.
  vercel.domains.push({ name: "dev.example.com", apexName: "example.com", redirect: null, verified: true, createdAt: Date.now() - 800 * HOUR, configured: true, gitBranch: "develop" });
  const www = vercel.domains.find(({ name }) => name === "www.example.com")!;
  www.configured = false;
  www.createdAt = Date.now() - 2 * HOUR;

  const result = data<SitePublishing>(await call(publishing, { token }));
  assert.deepEqual(
    result.domains.map(({ name, primary, status }) => ({ name, primary, status })),
    [
      { name: "example.com", primary: true, status: "valid" },
      { name: "www.example.com", primary: false, status: "invalid" }
    ]
  );
  assert.ok(result.domains[1].records.some(({ type }) => type === "CNAME"), "the redirect still shows the record to add");
  refused(await call(publishingRoute, { token, method: "POST", path: "domains/www.example.com/primary" }), 400, "validation");
});
