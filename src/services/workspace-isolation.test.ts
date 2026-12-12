import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { Session } from "../domains/auth/index.js";
import { signSessionToken } from "../domains/auth/server/index.js";
import type { CmsRecord, ListRecordsResult } from "../domains/cms-schema/index.js";
import account from "../routes/auth/account.js";
import session from "../routes/auth/session.js";
import signIn from "../routes/auth/sign-in.js";
import signUp from "../routes/auth/sign-up.js";
import collections from "../routes/cms/collections.js";
import records from "../routes/cms/collections/[collectionId]/records.js";
import record from "../routes/cms/collections/[collectionId]/records/[recordId].js";
import status from "../routes/cms/collections/[collectionId]/status.js";
import publish from "../routes/cms/publish.js";
import { withWorkspace } from "./workspaces.js";
import workspaces from "../routes/cms/workspaces.js";
import publicRecords from "../routes/content/collections/[collectionId]/records.js";
import deploy from "../routes/deploy.js";
import deploymentStatus from "../routes/deploy-status.js";
import form from "../routes/forms/submit.js";
import type { ApiHandler, ApiResponse } from "./http.js";

type RequestInput = {
  method?: string;
  slug?: string;
  site?: string;
  token?: string;
  origin?: string;
  query?: VercelRequest["query"];
  body?: unknown;
};

const ALPHA = "test-alpha";
const BETA = "test-beta";
const LANDING = "launch";
const ALPHA_EDITOR = "alpha-editor@example.com";
const BOTH_EDITOR = "both-editor@example.com";
const SECRET = "fixture-publish-token";
const CONTENT = { collectionId: "article-categories" };
const CATEGORY = "fixture-workspace-category";
const WORKSPACES = [
  {
    slug: ALPHA,
    name: "Test Alpha",
    members: [ALPHA_EDITOR, BOTH_EDITOR],
    siteUrl: "https://alpha.example.com",
    previewImageUrl: "https://media.example.com/test-alpha/dashboard.jpg"
  },
  { slug: BETA, name: "Test Beta", members: [BOTH_EDITOR], siteUrl: "https://beta.example.com" }
];
const alphaMain = {
  slug: "main",
  name: "Alpha website",
  siteUrl: WORKSPACES[0].siteUrl,
  previewImageUrl: WORKSPACES[0].previewImageUrl
};
const alphaLanding = {
  slug: LANDING,
  name: "Alpha launch page",
  siteUrl: "https://launch.example.com",
  previewImageUrl: "https://media.example.com/test-alpha/sites/launch/dashboard.jpg"
};
const WORKSPACE_DIRECTORY = [
  { slug: ALPHA, name: WORKSPACES[0].name, members: WORKSPACES[0].members, sites: [alphaMain, alphaLanding] },
  WORKSPACES[1]
];

async function request<T>(handler: ApiHandler, input: RequestInput = {}) {
  const headers = new Headers();
  let body: ApiResponse<T> | undefined;
  let statusCode: number | undefined;
  const response = {
    setHeader(name: string, value: string) {
      headers.set(name, value);
      return this;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(value: ApiResponse<T>) {
      // Preserve the response as sent, even if the store later mutates a row.
      body = structuredClone(value);
      return this;
    },
    end() {
      return this;
    }
  };

  await handler({
    method: input.method ?? "GET",
    headers: {
      "x-workspace": input.slug,
      "x-site": input.site,
      authorization: input.token ? `Bearer ${input.token}` : undefined,
      origin: input.origin
    },
    query: input.query ?? {},
    body: input.body
  } as unknown as VercelRequest, response as unknown as VercelResponse);

  return { statusCode, headers, body };
}

function successful<T>(response: { statusCode: number | undefined; body?: ApiResponse<T> }, expected = 200): T {
  assert.equal(response.statusCode, expected, JSON.stringify(response.body));
  assert.ok(response.body?.ok, JSON.stringify(response.body));
  return response.body.data;
}

function denied(response: { statusCode: number | undefined; body?: ApiResponse<unknown> }, expected: number, code?: string) {
  assert.equal(response.statusCode, expected, JSON.stringify(response.body));
  assert.equal(response.body?.ok, false);
  if (code) {
    assert.ok(response.body?.ok === false);
    assert.equal(response.body.error.code, code);
  }
}

function setEnv(t: TestContext, overrides: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(overrides)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function signInBody(email: string, password = "editor-password") {
  return { method: "POST", body: { email, password, scope: "cms" } };
}

test("client workspaces isolate the CMS, published content and storefront API", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "three-acts-workspaces-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  setEnv(t, {
    CMS_WORKSPACES: JSON.stringify(WORKSPACE_DIRECTORY),
    CMS_DATA_BACKEND: "file",
    CMS_DATA_DIR: dataDir,
    AUTH_SECRET: "fixture-auth-secret-with-32-characters",
    CMS_AUTH_MODE: "env",
    CMS_EDITORS: `${ALPHA_EDITOR}:editor-password,${BOTH_EDITOR}:editor-password,unassigned@example.com:editor-password`,
    PUBLISH_TOKEN: SECRET,
    SHOP_OPEN_PASSWORDS: "false",
    SUPABASE_URL: undefined,
    SUPABASE_SERVICE_ROLE_KEY: undefined,
    WORKSPACE_TEST_ALPHA_SUPABASE_URL: undefined,
    WORKSPACE_TEST_ALPHA_SUPABASE_SERVICE_ROLE_KEY: undefined,
    WORKSPACE_TEST_ALPHA__SITE_LAUNCH_SUPABASE_URL: undefined,
    WORKSPACE_TEST_ALPHA__SITE_LAUNCH_SUPABASE_SERVICE_ROLE_KEY: undefined,
    WORKSPACE_TEST_BETA_SUPABASE_URL: undefined,
    WORKSPACE_TEST_BETA_SUPABASE_SERVICE_ROLE_KEY: undefined,
    WORKSPACE_TEST_ALPHA_FORM_RESPONDERS: BOTH_EDITOR,
    WORKSPACE_TEST_ALPHA__SITE_LAUNCH_FORM_RESPONDERS: BOTH_EDITOR,
    WORKSPACE_TEST_BETA_FORM_RESPONDERS: BOTH_EDITOR,
    API_ALLOWED_ORIGINS: "https://alpha.example.com",
    VERCEL: undefined,
    VERCEL_ENV: undefined,
    NODE_ENV: "test"
  });

  const alphaEditor = successful(await request<Session>(signIn, signInBody(ALPHA_EDITOR))).token;
  const bothEditor = successful(await request<Session>(signIn, signInBody(BOTH_EDITOR))).token;

  await t.test("the workspace directory and all write paths check the signed-in editor's membership", async () => {
    const visible = successful(await request(workspaces, { token: alphaEditor }));
    assert.deepEqual(visible, [{
      key: ALPHA, slug: ALPHA, name: WORKSPACES[0].name,
      projects: [alphaMain, alphaLanding].map(({ slug: key, name }) => ({ key, name, legacy: true })),
      sites: [alphaMain, alphaLanding].map((site) => ({ ...site, projectKey: site.slug }))
    }]);
    assert.equal(successful(await request<unknown[]>(workspaces, { token: bothEditor })).length, 2);
    denied(await request(signIn, signInBody("unassigned@example.com")), 401, "unauthorized");
    denied(await request(signIn, signInBody(ALPHA_EDITOR, "wrong-password")), 401, "unauthorized");
    denied(await request(workspaces, { token: SECRET }), 401, "unauthorized");
    denied(await request(collections, { slug: ALPHA, token: SECRET }), 401, "unauthorized");
    denied(await request(collections, { slug: ALPHA }), 401, "unauthorized");
    denied(await request(collections, { token: alphaEditor }), 400, "workspace_required");
    denied(await request(collections, { slug: "unknown", token: alphaEditor }), 404, "workspace_not_found");
    denied(await request(collections, { slug: ALPHA, site: "unknown", token: alphaEditor }), 404, "site_not_found");
    denied(await request(collections, { slug: BETA, token: alphaEditor }), 403, "forbidden");
    denied(await request(publish, { method: "POST", slug: BETA, token: alphaEditor }), 403, "forbidden");
    denied(await request(deploy, { method: "POST", slug: BETA, token: alphaEditor }), 403, "forbidden");
  });

  await t.test("workspace cards use public HTTPS URLs, with HTTP loopback allowed during local development", async (child) => {
    const workspace = WORKSPACES[0];
    const localSite = "http://localhost:4321";
    const localPreview = "http://127.0.0.1:5187/test-alpha.jpg";
    const configure = (overrides: { siteUrl?: string; previewImageUrl?: string }) => {
      process.env.CMS_WORKSPACES = JSON.stringify([{ ...workspace, ...overrides }]);
    };
    const directory = () => request(workspaces, { token: alphaEditor });

    setEnv(child, {
      CMS_WORKSPACES: process.env.CMS_WORKSPACES,
      VERCEL_ENV: undefined,
      WORKSPACE_TEST_ALPHA_SUPABASE_URL: "https://alpha-db.example.com",
      WORKSPACE_TEST_ALPHA_SUPABASE_SERVICE_ROLE_KEY: "fixture-alpha-key"
    });

    configure({ siteUrl: localSite, previewImageUrl: localPreview });
    assert.deepEqual(successful(await directory()), [
      {
        key: ALPHA, slug: ALPHA, name: workspace.name,
        projects: [{ key: "main", name: workspace.name, legacy: true }],
        sites: [{ slug: "main", projectKey: "main", name: workspace.name, siteUrl: localSite, previewImageUrl: localPreview }]
      }
    ]);

    for (const invalid of [
      { siteUrl: `${localSite}/about` },
      { previewImageUrl: "/preview.png" },
      { previewImageUrl: "http://media.example.com/preview.png" },
      { previewImageUrl: "https://editor:password@media.example.com/preview.png" }
    ]) {
      configure(invalid);
      denied(await directory(), 503, "workspaces_unconfigured");
    }

    configure({ previewImageUrl: localPreview });
    successful(await directory());
    process.env.VERCEL_ENV = "preview";
    denied(await directory(), 503, "workspaces_unconfigured");
    configure({ siteUrl: localSite });
    denied(await directory(), 503, "workspaces_unconfigured");
    configure({});
    successful(await directory());
  });

  await t.test("parallel edits and publication are scoped, including when both records share a slug", async () => {
    const [alpha, beta] = await Promise.all([ALPHA, BETA].map(async (slug) => successful(await request<CmsRecord>(records, {
      method: "POST",
      slug,
      token: bothEditor,
      query: CONTENT,
      body: { values: { slug: CATEGORY, name: slug } }
    }))));
    assert.notEqual(alpha.id, beta.id);

    denied(await request(record, {
      method: "DELETE", slug: BETA, token: bothEditor, query: { ...CONTENT, recordId: alpha.id }
    }), 404, "not_found");

    const publicRead = (slug: string) => request<ListRecordsResult>(publicRecords, { slug, query: CONTENT });
    const fixtureRecords = (response: Awaited<ReturnType<typeof publicRead>>) =>
      successful(response).records.filter(({ values }) => values.slug === CATEGORY);
    assert.deepEqual(fixtureRecords(await publicRead(ALPHA)), []);
    assert.deepEqual(fixtureRecords(await publicRead(BETA)), []);

    await Promise.all([{ slug: ALPHA, item: alpha }, { slug: BETA, item: beta }].map(async ({ slug, item }) => {
      successful(await request(status, {
        method: "POST",
        slug,
        token: bothEditor,
        query: CONTENT,
        body: { recordIds: [item.id], publishStatus: "queued_to_publish" }
      }));
    }));
    const publishOne = (slug: string) => request(publish, { method: "POST", slug, token: bothEditor, body: CONTENT });
    assert.deepEqual(successful(await publishOne(ALPHA)), { published: 1 });
    const [alphaLive, betaQueued] = await Promise.all([publicRead(ALPHA), publicRead(BETA)]);
    assert.deepEqual(fixtureRecords(alphaLive).map(({ id, values }) => [id, values.name]), [[alpha.id, ALPHA]]);
    assert.deepEqual(fixtureRecords(betaQueued), []);
    assert.match(alphaLive.headers.get("cache-control") ?? "", /no-store/);

    successful(await request(record, {
      method: "PUT",
      slug: ALPHA,
      token: alphaEditor,
      query: { ...CONTENT, recordId: alpha.id },
      body: { record: { ...alpha, publishStatus: "draft", values: { ...alpha.values, name: "Unpublished edit" } } }
    }));
    assert.deepEqual(fixtureRecords(await publicRead(ALPHA)).map(({ values }) => values.name), [ALPHA]);
    assert.deepEqual(successful(await publishOne(BETA)), { published: 1 });
    assert.deepEqual(fixtureRecords(await publicRead(BETA)).map(({ id, values }) => [id, values.name]), [[beta.id, BETA]]);
    denied(await request(publicRecords, { query: CONTENT }), 400, "workspace_required");
    denied(await request(publicRecords, { slug: BETA, query: { collectionId: "form-submissions" } }), 404, "not_found");
  });

  await t.test("editors can manage sibling sites, each with its own drafts and published records", async () => {
    const category = "site-specific-category";
    const createCategory = (site: string, name: string) => request<CmsRecord>(records, {
      method: "POST", slug: ALPHA, site, token: alphaEditor, query: CONTENT,
      body: { values: { slug: category, name } }
    });
    const [main, landing] = (await Promise.all([
      createCategory("main", "Main-only navigation"),
      createCategory(LANDING, "Launch navigation")
    ])).map((response) => successful(response));
    assert.notEqual(main.id, landing.id);

    denied(await request(record, {
      method: "DELETE", slug: ALPHA, site: LANDING, token: alphaEditor,
      query: { ...CONTENT, recordId: main.id }
    }), 404, "not_found");

    for (const [site, item] of [["main", main], [LANDING, landing]] as const) {
      successful(await request(status, {
        method: "POST", slug: ALPHA, site, token: alphaEditor, query: CONTENT,
        body: { recordIds: [item.id], publishStatus: "queued_to_publish" }
      }));
    }

    const publishSite = (site: string) => request(publish, {
      method: "POST", slug: ALPHA, site, token: alphaEditor, body: CONTENT
    });
    const publishedIds = async (site?: string) =>
      successful(await request<ListRecordsResult>(publicRecords, { slug: ALPHA, site, query: CONTENT }))
        .records.filter(({ values }) => values.slug === category).map(({ id }) => id);
    assert.deepEqual(successful(await publishSite(LANDING)), { published: 1 });
    assert.deepEqual(await publishedIds(), [], "omitting the site must still select main");
    assert.deepEqual(await publishedIds(LANDING), [landing.id]);
    assert.deepEqual(successful(await publishSite("main")), { published: 1 });
    assert.deepEqual(await publishedIds(), [main.id]);
    assert.deepEqual(await publishedIds(LANDING), [landing.id]);
  });

  await t.test("a shopper's login, session and account belong to one site", async () => {
    const email = "fixture-shopper@example.com";
    const password = "fixture-shopper-password";
    const signedUp = successful(await request<Session>(signUp, {
      method: "POST", slug: ALPHA, body: { name: "Alpha shopper", email, password }
    }));
    assert.equal(signedUp.user.workspace, ALPHA);
    assert.equal(signedUp.user.site, "main");
    const alphaAccount = successful(await request<{ customer: { name: string } }>(account, { slug: ALPHA, token: signedUp.token }));
    assert.equal(alphaAccount.customer.name, "Alpha shopper");
    denied(await request(account, { slug: BETA, token: signedUp.token }), 401, "unauthorized");
    denied(await request(account, { slug: ALPHA, site: LANDING, token: signedUp.token }), 401, "unauthorized");
    denied(await request(collections, { slug: ALPHA, token: signedUp.token }), 401, "unauthorized");
    assert.deepEqual(successful(await request(session, { slug: BETA, token: signedUp.token })), { user: null });
    denied(await request(signIn, { method: "POST", slug: BETA, body: { email, password, scope: "shop" } }), 401, "unauthorized");
    denied(await request(signIn, { method: "POST", slug: ALPHA, site: LANDING, body: { email, password, scope: "shop" } }), 401, "unauthorized");

    const landingAccount = successful(await request<Session>(signUp, {
      method: "POST", slug: ALPHA, site: LANDING, body: { name: "Launch shopper", email, password }
    }));
    assert.equal(landingAccount.user.workspace, ALPHA);
    assert.equal(landingAccount.user.site, LANDING);
    assert.notEqual(landingAccount.user.customerId, signedUp.user.customerId);
    const landingProfile = successful(await request<{ customer: { name: string } }>(account, { slug: ALPHA, site: LANDING, token: landingAccount.token }));
    assert.equal(landingProfile.customer.name, "Launch shopper");
    assert.deepEqual(successful(await request(session, { slug: ALPHA, token: landingAccount.token })), { user: null });

    const { token: legacyToken } = signSessionToken({
      sub: signedUp.user.id, email, name: signedUp.user.name, scope: "shop",
      workspace: ALPHA, customerId: signedUp.user.customerId, sessionVersion: signedUp.user.sessionVersion
    }, "fixture-auth-secret-with-32-characters");
    successful(await request(account, { slug: ALPHA, token: legacyToken }));
    denied(await request(account, { slug: ALPHA, site: LANDING, token: legacyToken }), 401, "unauthorized");

    const betaAccount = successful(await request<Session>(signUp, {
      method: "POST", slug: BETA, body: { name: "Beta shopper", email, password }
    }));
    assert.equal(betaAccount.user.workspace, BETA);
    assert.notEqual(betaAccount.user.customerId, signedUp.user.customerId);
  });

  await t.test("form submissions and their rate limit are scoped to each site", async () => {
    const preflight = await request(form, { method: "OPTIONS", origin: "https://alpha.example.com" });
    assert.equal(preflight.statusCode, 204);
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /x-workspace/i);
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /x-site/i);
    assert.match(preflight.headers.get("vary") ?? "", /x-site/i);

    const email = "fixture-newsletter@example.com";
    const submit = (slug: string, site?: string) => request(form, { method: "POST", slug, site, body: { form: "newsletter", email } });
    for (let index = 0; index < 5; index += 1) successful(await submit(ALPHA), 201);
    denied(await submit(ALPHA), 429, "rate_limited");
    successful(await submit(BETA), 201);
    successful(await submit(ALPHA, LANDING), 201);

    const formRecords = (slug: string, site?: string) => request<ListRecordsResult>(records, {
      slug, site, token: bothEditor, query: { collectionId: "form-submissions" }
    });
    const count = (response: Awaited<ReturnType<typeof formRecords>>) =>
      successful(response).records.filter(({ values }) => values.email === email).length;
    assert.equal(count(await formRecords(ALPHA)), 5);
    assert.equal(count(await formRecords(BETA)), 1);
    assert.equal(count(await formRecords(ALPHA, LANDING)), 1);
  });

  await t.test("publish rebuilds the selected site's project and cannot read another project's deployment", async (child) => {
    setEnv(child, {
      VERCEL_API_BASE: "https://legacy-vercel.example.test",
      WORKSPACE_TEST_ALPHA_VERCEL_API_BASE: "https://alpha-vercel.example.test",
      VERCEL_TOKEN: "fixture-default-vercel",
      VERCEL_PROJECT_ID: "prj_default",
      VERCEL_DEPLOY_HOOK_URL: "https://deploy.example.test/default",
      WORKSPACE_TEST_ALPHA_VERCEL_TOKEN: "fixture-alpha-vercel",
      WORKSPACE_TEST_ALPHA_VERCEL_PROJECT_ID: "prj_alpha",
      WORKSPACE_TEST_ALPHA_VERCEL_DEPLOY_HOOK_URL: "https://deploy.example.test/alpha",
      WORKSPACE_TEST_ALPHA__SITE_LAUNCH_VERCEL_API_BASE: "https://landing-vercel.example.test",
      WORKSPACE_TEST_ALPHA__SITE_LAUNCH_VERCEL_TOKEN: "fixture-landing-vercel",
      WORKSPACE_TEST_ALPHA__SITE_LAUNCH_VERCEL_PROJECT_ID: "prj_landing",
      WORKSPACE_TEST_ALPHA__SITE_LAUNCH_VERCEL_DEPLOY_HOOK_URL: "https://deploy.example.test/landing",
      WORKSPACE_TEST_BETA_VERCEL_TOKEN: "fixture-beta-vercel",
      WORKSPACE_TEST_BETA_VERCEL_PROJECT_ID: "prj_beta",
      WORKSPACE_TEST_BETA_VERCEL_DEPLOY_HOOK_URL: undefined
    });

    const outbound: { url: string; token: string | null }[] = [];
    child.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
      const url = new URL(input);
      outbound.push({ url: url.href, token: new Headers(init?.headers).get("authorization") });
      if (init?.method === "POST") return Response.json({ job: { id: "fixture-job" } });
      if (url.pathname.endsWith("/dpl_Beta")) {
        return Response.json({ projectId: "prj_beta", readyState: "READY", url: "beta.example.test" });
      }
      if (url.pathname.endsWith("/dpl_Alpha")) {
        return Response.json({ projectId: "prj_alpha", readyState: "READY", url: "alpha.example.test" });
      }
      if (url.searchParams.get("projectId") === "prj_landing") {
        return Response.json({ deployments: [{ uid: "dpl_Landing", readyState: "READY" }] });
      }
      return Response.json({ deployments: [{ uid: "dpl_Alpha", readyState: "READY" }] });
    });

    const trigger = successful(await request<{ triggered: boolean; baselineDeploymentId: string }>(deploy, {
      method: "POST", slug: ALPHA, token: alphaEditor
    }));
    assert.equal(trigger.triggered, true);
    assert.equal(trigger.baselineDeploymentId, "dpl_Alpha");
    assert.deepEqual(outbound.map(({ url, token }) => [new URL(url).pathname, token]), [
      ["/v6/deployments", "Bearer fixture-alpha-vercel"],
      ["/alpha", null]
    ]);
    const statusUrl = new URL(outbound[0].url);
    assert.equal(statusUrl.origin, "https://alpha-vercel.example.test");
    assert.equal(statusUrl.searchParams.get("projectId"), "prj_alpha");
    assert.equal(successful(await request<{ state: string }>(deploy, {
      method: "POST", slug: BETA, token: bothEditor
    })).state, "unconfigured");
    assert.equal(outbound.length, 2, "missing client hook must not trigger the legacy site");
    const landingTrigger = successful(await request<{ triggered: boolean; baselineDeploymentId: string }>(deploy, {
      method: "POST", slug: ALPHA, site: LANDING, token: alphaEditor
    }));
    assert.equal(landingTrigger.triggered, true);
    assert.equal(landingTrigger.baselineDeploymentId, "dpl_Landing");
    const landingUrl = new URL(outbound[2].url);
    assert.equal(landingUrl.origin, "https://landing-vercel.example.test");
    assert.equal(landingUrl.searchParams.get("projectId"), "prj_landing");
    assert.equal(outbound[2].token, "Bearer fixture-landing-vercel");
    assert.equal(outbound[3].url, "https://deploy.example.test/landing");
    denied(await request(deploymentStatus, { slug: ALPHA, site: LANDING, token: alphaEditor, query: { id: "dpl_Alpha" } }), 404);
    denied(await request(deploymentStatus, { slug: ALPHA, token: alphaEditor, query: { id: "dpl_Beta" } }), 404);
  });
});

test("deployed workspace configuration must provide distinct database projects", async (t) => {
  const databaseOrigin = "https://shared-project.example.test";
  const hosted = WORKSPACES.map((workspace) => ({ ...workspace, slug: `hosted-${workspace.slug}` }));
  setEnv(t, {
    CMS_WORKSPACES: JSON.stringify(hosted),
    VERCEL_ENV: "preview",
    WORKSPACE_HOSTED_TEST_ALPHA_SUPABASE_URL: databaseOrigin,
    WORKSPACE_HOSTED_TEST_ALPHA_SUPABASE_SERVICE_ROLE_KEY: "fixture-alpha-key",
    WORKSPACE_HOSTED_TEST_BETA_SUPABASE_URL: undefined,
    WORKSPACE_HOSTED_TEST_BETA_SUPABASE_SERVICE_ROLE_KEY: undefined
  });
  const fetchMock = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected database request");
  });
  const readAlpha = () => request(publicRecords, { slug: hosted[0].slug, query: CONTENT });
  assert.equal(withWorkspace({ headers: { "x-workspace": hosted[0].slug } }, true, () => "available"), "available");
  denied(await request(publicRecords, { slug: hosted[1].slug, query: CONTENT }), 503, "workspaces_unconfigured");

  process.env.WORKSPACE_HOSTED_TEST_BETA_SUPABASE_URL = databaseOrigin;
  process.env.WORKSPACE_HOSTED_TEST_BETA_SUPABASE_SERVICE_ROLE_KEY = "fixture-beta-key";
  denied(await readAlpha(), 503, "workspaces_unconfigured");
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("hosted sibling sites use separate cached Supabase clients", async (t) => {
  const workspace = "data-projects";
  const originBySite = { main: "https://main-db.example.test", [LANDING]: "https://launch-db.example.test" };
  const keyBySite = { main: "fixture-main-key", [LANDING]: "fixture-landing-key" };
  setEnv(t, {
    CMS_WORKSPACES: JSON.stringify([{ slug: workspace, name: "Data Projects", members: [], sites: [alphaMain, alphaLanding] }]),
    VERCEL_ENV: "preview",
    WORKSPACE_DATA_PROJECTS_SUPABASE_URL: originBySite.main,
    WORKSPACE_DATA_PROJECTS_SUPABASE_SERVICE_ROLE_KEY: keyBySite.main,
    WORKSPACE_DATA_PROJECTS__SITE_LAUNCH_SUPABASE_URL: originBySite[LANDING],
    WORKSPACE_DATA_PROJECTS__SITE_LAUNCH_SUPABASE_SERVICE_ROLE_KEY: keyBySite[LANDING]
  });

  const outbound: { origin: string; apiKey: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    outbound.push({ origin: new URL(input).origin, apiKey: new Headers(init?.headers).get("apikey") });
    return Response.json([], { headers: { "content-range": "*/0" } });
  });

  const read = async (site: keyof typeof originBySite) =>
    successful(await request<ListRecordsResult>(publicRecords, { slug: workspace, site, query: CONTENT }));
  const targetOrder = ["main", LANDING, "main", LANDING] as const;
  for (const site of targetOrder) await read(site);
  assert.deepEqual(outbound, targetOrder.map((site) => ({ origin: originBySite[site], apiKey: keyBySite[site] })));
});
