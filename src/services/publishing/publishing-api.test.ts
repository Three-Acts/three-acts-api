import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { SitePublishing } from "../../domains/cms-schema/index.js";
import { cloneSeedCollections } from "../../domains/cms-schema/seed/index.js";
import publish from "../../routes/cms/publish.js";
import { createRecord, getRecord, setPublishStatus } from "../cms/service.js";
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
import { currentSite, withWorkspace, workspaceEnv } from "../workspaces.js";
import { domainSettings, reconcileAddress, syncDomainAddress } from "./domain-address.js";
import { addDomain, domainAction, getPublishing, removeDomain, requireEnvironment, setBranch } from "./service.js";
import { triggerDeploy } from "../vercel.js";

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

    if (method === "GET" && url.pathname === "/v9/projects/prj_1") return json(200, { id: "prj_1", name: "example" });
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
  assert.equal(result.stagingUrl, null, "a production alias is never staging");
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

test("GitHub branches are read from the linked repository and changes are confirmed by Vercel per environment", async (t) => {
  const token = await setup(t);
  const previous = process.env;
  process.env = { ...previous, VERCEL_STAGING_PROJECT_ID: "prj_review", STAGING_CONTENT_SECRET: "sample-staging-key-at-least-32-chars",
    PUBLISH_GITHUB_TOKEN: "repo-only", VERCEL_TEAM_ID: "team_fixture" };
  t.after(() => { process.env = previous; });
  const tracked = { prj_review: "develop", prj_1: "main" };
  const writes: string[] = [];
  const deployments: unknown[] = [];
  const requests: Array<[string, string | null]> = [];
  let ignorePatch = false;
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const auth = new Headers(init?.headers).get("authorization");
    requests.push([url.host, auth]);
    if (url.host === "api.github.com" && url.pathname === "/repos/studio/shop/branches") {
      return Response.json([{ name: "main" }, { name: "develop" }, { name: "feature/shop" }]);
    }
    if (url.searchParams.get("teamId") !== "team_fixture") return Response.json({}, { status: 403 });
    if (url.pathname === "/v6/deployments") return Response.json({ deployments: [] });
    if (url.pathname === "/v13/deployments" && init?.method === "POST" && url.searchParams.get("forceNew") === "1") {
      deployments.push(JSON.parse(String(init.body)));
      return Response.json({ id: "dpl_123" });
    }
    const id = url.pathname.split("/")[3];
    if (id !== "prj_review" && id !== "prj_1") return Response.json({}, { status: 404 });
    if (url.pathname.endsWith("/domains")) return Response.json({ domains: [{ name: id === "prj_review" ? "review.vercel.app" : "shop.vercel.app", verified: true }] });
    if (url.pathname.endsWith("/branch") && init?.method === "PATCH") {
      const { branch } = JSON.parse(String(init.body));
      writes.push(id + "/" + branch);
      if (!ignorePatch) tracked[id] = branch;
    }
    return Response.json({ id, name: "shop", link: { org: "studio", repo: "shop", repoId: 42, type: "github",
      productionBranch: tracked[id], deployHooks: [{ url: "private-hook" }] } });
  });
  const get = async () => data<SitePublishing>(await call(publishing, { token }));
  const first = await get();
  assert.deepEqual(first.destinations, { staging: "https://review.vercel.app", production: "https://shop.vercel.app" });
  assert.equal(first.environments?.staging?.repository, "studio/shop");
  assert.equal(first.environments?.staging?.branch, "develop");
  assert.doesNotMatch(JSON.stringify(first), /private-hook|repo-only|vercel-token/);
  assert.deepEqual(data(await call(publishingRoute, { token, path: "staging/branches" })), ["main", "develop", "feature/shop"]);
  const version = first.environments?.staging?.version;
  const change = (branch: string) => call<SitePublishing>(publishingRoute, { token, method: "POST", path: "staging/branches", body: { branch, version } });
  refused(await change("unknown"), 400);
  const result = data(await change("feature/shop"));
  assert.equal(result.environments?.staging?.branch, "feature/shop");
  assert.equal(result.environments?.production?.branch, "main");
  refused(await change("main"), 409);
  assert.deepEqual(writes, ["prj_review/feature/shop"]);
  tracked.prj_1 = "feature/shop"; // changed outside Source
  const current = await get();
  assert.equal(current.environments?.production?.branch, "feature/shop");
  const { default: deploy } = await import("../../routes/deploy.js");
  const start = (version?: string) => call<{ deploymentId: string }>(deploy, { token, method: "POST", body: { target: "production", version, branch: "untrusted" } });
  refused(await start(first.environments?.production?.version), 409);
  assert.equal(data(await start(current.environments?.production?.version)).deploymentId, "dpl_123");
  assert.deepEqual(deployments, [{ project: "prj_1", name: "shop", target: "production", gitSource: { type: "github", repoId: 42, ref: "feature/shop" } }]);
  ignorePatch = true;
  refused(await call(publishingRoute, { token, method: "POST", path: "production/branches", body: { branch: "main", version: current.environments?.production?.version } }), 409);
  assert.ok(requests.every(([host, auth]) => host === "api.github.com" ? auth === "Bearer repo-only" : host === "vercel.test" && auth === "Bearer vercel-token"));
  process.env.VERCEL_STAGING_PROJECT_ID = "prj_1";
  refused(await call(publishingRoute, { token, path: "staging/branches" }), 503);
  assert.equal((await get()).destinations?.staging, null);
});

test("staging alone supports custom domains, ranked DNS and TXT challenges, and a protected Vercel fallback", async (t) => {
  const token = await setup(t);
  const previous = process.env;
  process.env = { ...previous, VERCEL_STAGING_PROJECT_ID: "prj_review", STAGING_CONTENT_SECRET: "sample-staging-key-at-least-32-chars",
    VERCEL_STAGING_DEPLOY_HOOK_URL: "https://api.vercel.com/v1/integrations/deploy/prj_review/test" };
  delete process.env.VERCEL_PROJECT_ID;
  t.after(() => { process.env = previous; });
  const alias = { name: "preview.vercel.app", verified: true, redirect: null as string | null };
  const site = { name: "news.shop.co.za", apexName: "shop.co.za", verified: false, redirect: null as string | null,
    verification: [{ type: "TXT", domain: "_vercel.shop.co.za", value: "vc-domain-verify=fixture" }] };
  const domains: Array<typeof site | typeof alias> = [alias];
  const writes: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const path = url.pathname;
    if (init?.method !== "GET") writes.push(init?.method + " " + path);
    if (path === "/v9/projects/prj_review") return Response.json({ id: "prj_review", name: "Review" });
    if (path === "/v9/projects/prj_review/domains") return Response.json({ domains });
    if (path === "/v10/projects/prj_review/domains") {
      domains.push(site);
      return Response.json(site);
    }
    if (path.endsWith("/config") && url.searchParams.get("projectIdOrName") === "prj_review") {
      return Response.json({ misconfigured: !site.verified, recommendedCNAME: [{ rank: 2, value: "other.test." }, { rank: 1, value: "project.vercel-dns-007.com." }] });
    }
    if (path.endsWith("/verify")) site.verified = true;
    if (init?.method === "PATCH") {
      const domain = domains.find(({ name }) => path.endsWith("/" + name))!;
      domain.redirect = JSON.parse(String(init.body)).redirect;
    }
    if (init?.method === "DELETE") domains.pop();
    return Response.json({});
  });
  const request = async (path: string, method = "POST") => call<SitePublishing>(publishingRoute, {
    token, method, path: "staging/domains" + path, body: { name: site.name }
  });
  refused(await request("/example.com/reconcile"), 404);
  const added = data(await request(""));
  assert.equal(added.domainSettings, undefined, "staging never reconciles the public site address");
  assert.deepEqual(added.destinations, { staging: "https://preview.vercel.app", production: null });
  assert.deepEqual(added.environments?.staging?.domains.find((entry) => entry.name === site.name)?.records, [
    { type: "CNAME", name: "news", value: "project.vercel-dns-007.com" }, { type: "TXT", name: "_vercel", value: "vc-domain-verify=fixture" }
  ]);
  refused(await request("/news.shop.co.za/primary"), 400);
  assert.equal(data(await request("/news.shop.co.za/verify")).destinations?.staging, "https://news.shop.co.za");
  assert.equal(data(await request("/preview.vercel.app/primary")).destinations?.staging, "https://preview.vercel.app");
  assert.equal(site.redirect, alias.name);
  refused(await request("/preview.vercel.app", "DELETE"), 404);
  assert.equal(data(await request("/news.shop.co.za", "DELETE")).destinations?.staging, "https://preview.vercel.app");
  assert.deepEqual(writes, ["POST /v10/projects/prj_review/domains", "POST /v9/projects/prj_review/domains/news.shop.co.za/verify",
    "PATCH /v9/projects/prj_review/domains/news.shop.co.za", "DELETE /v9/projects/prj_review/domains/news.shop.co.za"]);
});

test("the selected HTTP publish path requires a reviewed destination and isolates one draft from the queue", async t => {
  const token = await setup(t);
  fakeVercel(t);
  process.env.VERCEL_DEPLOY_HOOK_URL = "https://api.vercel.com/v1/integrations/deploy/prj_1/test";
  const version = data<SitePublishing>(await call(publishing, { token })).environments?.production?.version;
  const collectionId = "article-categories";
  const item = await createRecord(collectionId, { name: "New", slug: "selected-http" });
  const [draft] = await setPublishStatus(collectionId, [item.id], "draft");
  const other = await createRecord(collectionId, { name: "Other", slug: "queued-http" });
  const [waiting] = await setPublishStatus(collectionId, [other.id], "queued_to_publish");
  const reviewed = [{ collectionId, id: item.id, modifiedAt: draft.modifiedAt }];
  const body = { target: "production", version, reviewed, scope: "selected" };
  const post = (changes: object) => call<{ published: number }>(publish, { token, method: "POST", body: { ...body, ...changes } });
  refused(await post({ scope: "wrong" }), 400, "validation");
  refused(await post({ version: undefined }), 400, "validation");
  refused(await post({ version: "old" }), 409, "conflict");
  refused(await post({ scope: undefined }), 409, "conflict");
  assert.deepEqual(data(await post({})), { published: 1 });
  assert.equal((await getRecord(collectionId, item.id)).publishStatus, "published");
  assert.deepEqual(await getRecord(collectionId, other.id), waiting);
});

test("managed hosting keeps its pinned branch, reviewed staging snapshot and recorded production address", async t => {
  const previous = process.env;
  process.env = {
    NODE_ENV: "test", AGENCY_STORE: "memory", SOURCE_SHARED_CMS: "1",
    AGENCY_SUPABASE_URL: "https://db.example.org", AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture",
    SOURCE_GITHUB_ORG: "Studio", SOURCE_VERCEL_TEAM_ID: "team_fixture", SOURCE_VERCEL_TOKEN: "fixture",
    SOURCE_STAGING_KEY: "fixture-staging-master-key-for-tests"
  };
  const doc = sampleAgency();
  const productionUrl = "https://cedar.vercel.app";
  const stagingUrl = "https://cedar-staging.vercel.app";
  doc.workspaces[0].sites.find(site => site.slug === "main")!.siteUrl = productionUrl;
  doc.hosting = { "cedar-house/main": {
    state: "ready", step: "complete", org: "Studio", team: "team_fixture", repo: "cedar", repoId: 42, visibility: "public",
    productionId: "prj_live", stagingId: "prj_stage", productionUrl, stagingUrl
  } };
  setAgencyStoreForTests(new MemoryAgencyStore(doc));
  setDataStoreForTests(new MemoryDataStore(() => cloneSeedCollections()));
  t.after(() => {
    setAgencyStoreForTests(undefined);
    setDataStoreForTests(undefined);
    process.env = previous;
  });
  const builds: { project: string; meta: object; gitSource: object }[] = [];
  let branch = "main";
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit) => {
    const { pathname, hostname, searchParams } = new URL(input);
    assert.equal(hostname, "api.vercel.com");
    assert.equal(searchParams.get("teamId"), "team_fixture");
    if (pathname === "/v6/deployments") return Response.json({ deployments: [] });
    if (pathname === "/v13/deployments" && init.method === "POST") {
      builds.push(JSON.parse(String(init.body)));
      return Response.json({ projectId: "prj_stage", id: "dpl_build" });
    }
    assert.equal(init.method, "GET");
    const id = pathname.split("/")[3];
    const name = id === "prj_stage" ? "cedar-staging" : "cedar";
    if (pathname.endsWith("/domains")) return Response.json({ domains: [{ name: name + ".vercel.app", verified: true }] });
    return Response.json({ id, name, accountId: "team_fixture", link: {
      type: "github", org: "Studio", repo: "cedar", repoId: 42, productionBranch: branch
    } });
  });
  await withWorkspace({ headers: { "x-workspace": "cedar-house", "x-site": "main" } }, true, async () => {
    const settings = await getPublishing();
    assert.equal(settings.prepareDeployment, true);
    assert.equal(settings.scheduling, undefined);
    assert.deepEqual(settings.destinations, { production: productionUrl, staging: stagingUrl });
    const stage = settings.environments!.staging!;
    assert.ok(stage.managed);
    assert.equal(stage.branch, "main");
    assert.equal(stage.repository, "Studio/cedar");
    assert.equal((await requireEnvironment("production")).address, productionUrl);
    await assert.rejects(setBranch("staging", "other", stage.version), { code: "validation" });
    await assert.rejects(addDomain("test.example.com", "staging"), { code: "validation" });
    await assert.rejects(domainAction("cedar.vercel.app", "primary"), { code: "not_found" });
    const { git } = await requireEnvironment("staging", stage.version);
    // Pre-version clients still review the full queue and rely on the managed binding.
    assert.deepEqual(await requireEnvironment("staging"), { address: stagingUrl, git });
    await assert.rejects(requireEnvironment("staging", "stale"), { code: "conflict" });
    const build = await triggerDeploy("staging", git, "reviewed");
    assert.equal(build.deploymentId, "dpl_build");
    assert.equal(builds[0].project, "prj_stage");
    assert.deepEqual(builds[0].gitSource, { type: "github", ref: "main", repoId: 42 });
    assert.deepEqual(builds[0].meta, { sourceRevision: "reviewed" });
    branch = "other";
    await assert.rejects(requireEnvironment("staging", stage.version), { code: "destination_unavailable" });
    await assert.rejects(triggerDeploy("staging", git, "reviewed"), { code: "hosting_unavailable" });
    assert.equal(builds.length, 1);
  });
});

test("a managed site publishes on its own address until a custom domain is confirmed, then switches with its canonical", async t => {
  const previous = process.env;
  process.env = {
    NODE_ENV: "production", AGENCY_STORE: "memory", SOURCE_SHARED_CMS: "1",
    AGENCY_SUPABASE_URL: "https://db.example.org", AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture",
    SOURCE_GITHUB_ORG: "Studio", SOURCE_VERCEL_TEAM_ID: "team_fixture", SOURCE_VERCEL_TOKEN: "fixture",
    SOURCE_STAGING_KEY: "fixture-staging-master-key-for-tests"
  };
  const doc = sampleAgency();
  const productionUrl = "https://cedar.vercel.app";
  doc.workspaces[0].sites.find(site => site.slug === "main")!.siteUrl = productionUrl;
  doc.hosting = { "cedar-house/main": {
    state: "ready", step: "complete", org: "Studio", team: "team_fixture", repo: "cedar", repoId: 42, visibility: "public",
    productionId: "prj_live", stagingId: "prj_stage", productionUrl, stagingUrl: "https://cedar-staging.vercel.app"
  } };
  setAgencyStoreForTests(new MemoryAgencyStore(doc));
  setDataStoreForTests(new MemoryDataStore(() => cloneSeedCollections()));
  t.after(() => {
    setAgencyStoreForTests(undefined);
    setDataStoreForTests(undefined);
    process.env = previous;
  });
  type Domain = { name: string; verified: boolean; redirect?: string };
  const alias: Domain = { name: "cedar.vercel.app", verified: true };
  let live: Domain[] = [alias];
  let configured = false;
  const canonicals: { project: string; value: string }[] = [];
  const builds: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit) => {
    const { pathname, hostname } = new URL(input);
    assert.equal(hostname, "api.vercel.com");
    const id = pathname.split("/")[3];
    const name = id === "prj_stage" ? "cedar-staging" : "cedar";
    if (pathname === "/v6/deployments") return Response.json({ deployments: [] });
    if (pathname === "/v13/deployments") {
      builds.push(JSON.parse(String(init.body)).project);
      return Response.json({ projectId: "prj_live", id: "dpl_live" });
    }
    if (pathname.endsWith("/config")) return Response.json({ misconfigured: !configured });
    if (pathname.endsWith("/env")) {
      const { key, value } = JSON.parse(String(init.body));
      assert.equal(key, "VITE_SITE_URL");
      canonicals.push({ project: id, value });
      return Response.json({ created: true });
    }
    if (pathname.endsWith("/verify")) return Response.json({ verified: true });
    if (pathname.endsWith("/domains")) {
      if (init.method === "POST") live.push({ name: JSON.parse(String(init.body)).name, verified: true });
      return Response.json({ domains: id === "prj_stage" ? [{ name: name + ".vercel.app", verified: true }] : live });
    }
    if (init.method === "DELETE") {
      live = live.filter(domain => domain.name !== pathname.split("/").at(-1));
      return Response.json({});
    }
    return Response.json({ id, name, accountId: "team_fixture", link: {
      type: "github", org: "Studio", repo: "cedar", repoId: 42, productionBranch: "main"
    } });
  });
  const actor = SAMPLE_PEOPLE.hannah.id;
  const custom = "https://www.cedar.example";
  const inSite = <T>(work: () => Promise<T>) => withWorkspace({ headers: { "x-workspace": "cedar-house", "x-site": "main" } }, true, work, true) as Promise<T>;
  const production = () => inSite(async () => (await getPublishing()).destinations?.production);
  const marker = () => inSite(async () => workspaceEnv("PUBLISH_VERIFY_ORIGIN"));

  const { address, git } = await inSite(() => requireEnvironment("production"));
  assert.equal(address, productionUrl);
  assert.equal(await marker(), productionUrl);
  assert.equal((await inSite(() => triggerDeploy("production", git))).deploymentId, "dpl_live");
  assert.deepEqual(builds, ["prj_live"]);

  // Another alias on the project, or a redirect away from the recorded one, is never the production address.
  live = [{ name: "cedar-other.vercel.app", verified: true }];
  await assert.rejects(inSite(() => requireEnvironment("production")), { code: "destination_unavailable" });
  live = [{ ...alias, redirect: "www.cedar.example" }];
  assert.equal(await production(), null);

  // A domain still waiting for DNS leaves the current address publishing.
  live = [alias];
  await inSite(async () => syncDomainAddress(actor, await addDomain("www.cedar.example")));
  assert.equal(await production(), productionUrl);
  assert.deepEqual(canonicals, []);

  // Once it's valid, an administrator confirms it. Until then neither address is published to.
  configured = true;
  const waiting = await inSite(() => getPublishing());
  assert.equal(waiting.destinations?.production, null);
  assert.match(waiting.environments!.production!.issue!, /www\.cedar\.example is ready/);
  const switched = await inSite(async () => syncDomainAddress(actor, await domainAction("www.cedar.example", "verify")));
  assert.equal(switched.domainSettings?.siteUrl, custom);
  assert.deepEqual(canonicals, [{ project: "prj_live", value: custom }]);
  assert.equal(await production(), custom);
  assert.equal(await marker(), custom);

  // DNS breaking later must not silently move publishing back to the Vercel address.
  configured = false;
  assert.equal(await production(), null);
  configured = true;
  await inSite(async () => syncDomainAddress(actor, await removeDomain("www.cedar.example"), "www.cedar.example"));
  assert.equal(await production(), productionUrl);
  assert.equal(await marker(), productionUrl);
  assert.deepEqual(canonicals.map(({ value }) => value), [custom, productionUrl]);
});
