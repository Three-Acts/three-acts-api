import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { getDeploymentStatus, triggerDeploy } from "../vercel.js";
import { domainSettings } from "./domain-address.js";
import { getPublishing, requireDestination } from "./service.js";
import { parseTarget, publishingAddress, projectHookReady, stagingLive } from "./targets.js";

function setup(t: TestContext) {
  const previous = process.env;
  process.env = {
    NODE_ENV: "test", VERCEL_TOKEN: "test-only", VERCEL_API_BASE: "https://vercel.example.test",
    VERCEL_PROJECT_ID: "prj_live", VERCEL_STAGING_PROJECT_ID: "prj_stage",
    VERCEL_DEPLOY_HOOK_URL: "https://api.vercel.com/v1/integrations/deploy/prj_live/live-hook",
    VERCEL_STAGING_DEPLOY_HOOK_URL: "https://api.vercel.com/v1/integrations/deploy/prj_stage/stage-hook",
    STAGING_CONTENT_SECRET: "development-only-staging-credentials"
  };
  t.after(() => { process.env = previous; });
}

const staging = { name: "shop-staging.vercel.app", verified: true };
const domain = { name: "shop.example.com", primary: true, redirectTo: null, status: "valid" as const, addedAt: "", records: [] };

test("independent projects require an explicit target and refuse a shared or mismatched hook", (t) => {
  setup(t);
  assert.equal(parseTarget("production"), "production");
  assert.equal(parseTarget("staging"), "staging");
  for (const input of [undefined, [], null, "both", "https://example.com"]) {
    assert.throws(() => parseTarget(input), { code: "invalid_destination" });
  }
  assert.equal(publishingAddress("staging", [{ ...domain, name: staging.name }], false), "https://shop-staging.vercel.app");
  assert.equal(publishingAddress("staging", [domain], false), "https://shop.example.com");
  assert.equal(publishingAddress("staging", [{ ...domain, redirectTo: "another.example.com" }], false), null);
  process.env.VERCEL_STAGING_DEPLOY_HOOK_URL = process.env.VERCEL_DEPLOY_HOOK_URL;
  assert.equal(projectHookReady("staging"), false);
  process.env.VERCEL_STAGING_DEPLOY_HOOK_URL = "https://api.vercel.com/v1/integrations/deploy/prj_other/hook";
  assert.equal(projectHookReady("staging"), false);
  process.env.VERCEL_STAGING_PROJECT_ID = "prj_live";
  process.env.VERCEL_STAGING_DEPLOY_HOOK_URL = "https://api.vercel.com/v1/integrations/deploy/prj_live/second";
  assert.equal(projectHookReady("staging"), false);
});

test("manually connected projects accept only verified serving primary domains, including provider aliases", (t) => {
  setup(t);
  for (const target of ["staging", "production"] as const) {
    assert.equal(publishingAddress(target, [], false), null);
    assert.equal(publishingAddress(target, [{ ...domain, name: "site.vercel.app" }], false), "https://site.vercel.app");
    assert.equal(publishingAddress(target, [{ ...domain, primary: false }], false), null);
    assert.equal(publishingAddress(target, [{ ...domain, redirectTo: "elsewhere.example.com" }], false), null);
    assert.equal(publishingAddress(target, [{ ...domain, status: "invalid" }], false), null);
    assert.equal(publishingAddress(target, [{ ...domain, status: "pending" }], false), null);
    assert.equal(publishingAddress(target, [domain], false), "https://shop.example.com");
    assert.equal(publishingAddress(target, [{ ...domain, name: "localhost" }], true), null);
  }
  process.env.NODE_ENV = "production";
  process.env.LOCAL_PRODUCTION_ORIGIN = "http://127.0.0.1:12345";
  assert.equal(publishingAddress("production", [domain], false), null, "Web requires a canonical marker");
  assert.equal(domainSettings().verificationOrigin, null);
  process.env.PUBLISH_CANONICAL_ORIGIN = "https://brand.example.com";
  assert.equal(publishingAddress("production", [domain], true), "https://shop.example.com");
  assert.equal(domainSettings().verificationOrigin, undefined);
  process.env.PUBLISH_VERIFY_ORIGIN = "https://example.com";
  assert.equal(publishingAddress("production", [domain], false), null);
  assert.equal(domainSettings().verificationOrigin, "https://example.com");
  process.env.PUBLISH_VERIFY_ORIGIN = "https://shop.example.com";
  assert.equal(publishingAddress("production", [domain], false), "https://shop.example.com");
  process.env.PUBLISH_CANONICAL_ORIGIN = "broken";
  assert.equal(publishingAddress("production", [domain], true), null);
  delete process.env.STAGING_CONTENT_SECRET;
  assert.equal(publishingAddress("staging", [domain], true), null);
});

test("domain checks, deploy hooks and status lookups stay with the selected project", async (t) => {
  setup(t);
  const hooks: string[] = [];
  let configured = true;
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (init?.method === "POST") {
      hooks.push(url.pathname.split("/").at(-1)!);
      return Response.json({ job: { id: "job" } });
    }
    if (/^\/v9\/projects\/prj_\w+$/.test(url.pathname)) return Response.json({ id: url.pathname.split("/").at(-1), name: "shop" });
    if (url.pathname === "/v9/projects/prj_stage/domains") return Response.json({ domains: [staging] });
    if (url.pathname === "/v9/projects/prj_live/domains") return Response.json({ domains: [{ ...domain, verified: true }] });
    if (url.pathname.endsWith("/config")) return Response.json({ misconfigured: !configured });
    if (url.pathname === "/v6/deployments") {
      const uid = url.searchParams.get("projectId") === "prj_stage" ? "dpl_s" : "dpl_p";
      return Response.json({ deployments: [{ uid, readyState: "READY" }] });
    }
    if (url.pathname === "/v13/deployments/dpl_p") return Response.json({ projectId: "prj_live", readyState: "READY" });
    throw Error(url.pathname);
  });
  assert.equal(await requireDestination("staging"), "https://shop-staging.vercel.app");
  assert.equal(await requireDestination("production"), "https://shop.example.com");
  configured = false;
  await assert.rejects(requireDestination("production"), { code: "destination_unavailable" });
  assert.equal((await triggerDeploy("staging")).baselineDeploymentId, "dpl_s");
  assert.deepEqual(hooks, ["stage-hook"]);
  assert.equal((await getDeploymentStatus({ target: "staging" })).id, "dpl_s");
  await assert.rejects(getDeploymentStatus({ target: "staging", id: "dpl_p" }), { status: 404 });
  assert.equal((await triggerDeploy("production")).baselineDeploymentId, "dpl_p");
  assert.deepEqual(hooks, ["stage-hook", "live-hook"]);
  delete process.env.VERCEL_PROJECT_ID;
  assert.deepEqual((await getPublishing()).destinations, { staging: "https://shop-staging.vercel.app", production: null });
});

test("staging checks the website and revision served, even for a READY build", async (t) => {
  setup(t);
  const revision = "d78acea2-0a13-44ba-b0a8-885a2d462c79";
  const origin = "http://127.0.0.1:4391";
  process.env.LOCAL_STAGING_ORIGIN = origin;
  let site = "other/main";
  t.mock.method(globalThis, "fetch", async () => Response.json({ site, revision }));
  assert.equal(await stagingLive("dpl_test", revision, origin), false);
  site = "default/main";
  assert.equal(await stagingLive("dpl_test", "a" + revision.slice(1), origin), false);
  assert.equal(await stagingLive("dpl_test", revision, origin), true);
});
