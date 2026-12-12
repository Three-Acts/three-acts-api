import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  currentProject,
  currentSite,
  currentWorkspace,
  editorWorkspaces,
  siteKey,
  withWorkspace,
  workspaceEnv
} from "./workspaces.js";

const EDITOR = "editor@example.test";

function setEnv(t: TestContext, values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function request(workspace?: string, site?: string) {
  return { headers: { "x-workspace": workspace, "x-site": site } };
}

const client = {
  slug: "test-client",
  name: "Test Client",
  members: [EDITOR],
  siteUrl: "https://www.example.test",
  previewImageUrl: "https://media.example.test/test-client/home.png"
};

const sites = [
  { slug: "landing", name: "Campaign", siteUrl: "https://campaign.example.test" },
  { slug: "main", name: "Main website" }
];

test("flat workspace configuration preserves the main site's identity and metadata", (t) => {
  setEnv(t, { CMS_WORKSPACES: JSON.stringify([client]), VERCEL: undefined, VERCEL_ENV: undefined, NODE_ENV: "test" });
  assert.deepEqual(editorWorkspaces(EDITOR), [{
    key: client.slug,
    slug: client.slug,
    name: client.name,
    projects: [{ key: "main", name: client.name, legacy: true }],
    sites: [{ slug: "main", projectKey: "main", name: client.name, siteUrl: client.siteUrl, previewImageUrl: client.previewImageUrl }]
  }]);
  assert.deepEqual(editorWorkspaces("outsider@example.test"), []);
  withWorkspace(request(client.slug), true, () => {
    assert.equal(currentWorkspace()?.slug, client.slug);
    assert.equal(currentSite()?.slug, "main");
    assert.deepEqual(currentProject(), { key: "main", name: client.name, legacy: true });
    assert.equal(siteKey(), "test-client/main");
  });
  assert.equal(siteKey(), "default/main");
  assert.equal(currentProject(), undefined);
});

test("site settings with similar slugs stay separate and a missing header still selects main", async (t) => {
  const otherWorkspace = { ...client, slug: "test-client-site-landing" };
  setEnv(t, {
    CMS_WORKSPACES: JSON.stringify([{ ...client, sites }, otherWorkspace]),
    VERCEL: undefined,
    VERCEL_ENV: undefined,
    NODE_ENV: "test",
    WORKSPACE_TEST_CLIENT_VERCEL_PROJECT_ID: "main-project",
    WORKSPACE_TEST_CLIENT__SITE_LANDING_VERCEL_PROJECT_ID: "landing-project",
    WORKSPACE_TEST_CLIENT_SITE_LANDING_VERCEL_PROJECT_ID: "other-workspace-project"
  });

  const [workspace] = editorWorkspaces(EDITOR);
  assert.equal(workspace.sites.find(({ slug }) => slug === "main")?.siteUrl, client.siteUrl);
  assert.equal(workspace.sites.find(({ slug }) => slug === "landing")?.siteUrl, sites[0].siteUrl);
  assert.equal(workspace.sites.find(({ slug }) => slug === "landing")?.previewImageUrl, undefined);

  await Promise.all([
    withWorkspace(request(client.slug, "landing"), true, async () => {
      await Promise.resolve();
      assert.equal(siteKey(), "test-client/landing");
      assert.equal(currentProject()?.key, "landing");
      assert.equal(workspaceEnv("VERCEL_PROJECT_ID"), "landing-project");
    }),
    withWorkspace(request(otherWorkspace.slug), true, async () => {
      await Promise.resolve();
      assert.equal(siteKey(), "test-client-site-landing/main");
      assert.equal(workspaceEnv("VERCEL_PROJECT_ID"), "other-workspace-project");
    }),
    withWorkspace(request(client.slug), true, async () => {
      await Promise.resolve();
      assert.equal(siteKey(), "test-client/main");
      assert.equal(workspaceEnv("VERCEL_PROJECT_ID"), "main-project");
    })
  ]);

  assert.throws(() => withWorkspace(request(otherWorkspace.slug, "landing"), true, () => {}), {
    status: 404, code: "site_not_found"
  });
  assert.throws(() => withWorkspace(request(undefined, "landing"), false, () => {}), {
    status: 400, code: "workspace_required"
  });
});

test("site lists can start empty and enforce distinct hosted databases", (t) => {
  setEnv(t, {
    CMS_WORKSPACES: JSON.stringify([{ ...client, sites: [sites[0]] }]),
    VERCEL: undefined,
    VERCEL_ENV: "preview",
    NODE_ENV: "test",
    WORKSPACE_TEST_CLIENT_SUPABASE_URL: "https://main-db.example.test",
    WORKSPACE_TEST_CLIENT_SUPABASE_SERVICE_ROLE_KEY: "main-key",
    WORKSPACE_TEST_CLIENT__SITE_LANDING_SUPABASE_URL: "https://main-db.example.test",
    WORKSPACE_TEST_CLIENT__SITE_LANDING_SUPABASE_SERVICE_ROLE_KEY: "campaign-key"
  });
  assert.deepEqual(editorWorkspaces(EDITOR)[0].sites.map(({ slug }) => slug), ["landing"]);
  assert.throws(() => withWorkspace(request(client.slug), true, () => {}), {
    status: 404, code: "site_not_found"
  });

  process.env.CMS_WORKSPACES = JSON.stringify([{ ...client, sites: [] }]);
  assert.deepEqual(editorWorkspaces(EDITOR)[0].sites, []);

  const unconfigured = { status: 503, code: "workspaces_unconfigured" };
  process.env.CMS_WORKSPACES = JSON.stringify([{ ...client, sites: [...sites, sites[1]] }]);
  assert.throws(() => editorWorkspaces(EDITOR), unconfigured);

  process.env.CMS_WORKSPACES = JSON.stringify([{ ...client, sites }]);
  assert.throws(() => editorWorkspaces(EDITOR), unconfigured);

  process.env.WORKSPACE_TEST_CLIENT__SITE_LANDING_SUPABASE_URL = "https://campaign-db.example.test";
  process.env.WORKSPACE_TEST_CLIENT__SITE_LANDING_SUPABASE_SERVICE_ROLE_KEY = "main-key";
  assert.throws(() => editorWorkspaces(EDITOR), unconfigured);

  process.env.WORKSPACE_TEST_CLIENT__SITE_LANDING_SUPABASE_SERVICE_ROLE_KEY = "campaign-key";
  assert.equal(editorWorkspaces(EDITOR)[0].sites.length, 2);
});

test("hosted platform traffic cannot fall back to the developer workspace", async (t) => {
  setEnv(t, {
    CMS_WORKSPACES: undefined, AGENCY_STORE: undefined, AGENCY_SUPABASE_URL: undefined,
    AGENCY_SUPABASE_SERVICE_ROLE_KEY: undefined, NODE_ENV: "production", CMS_AUTH_MODE: "open",
    SHOP_OPEN_PASSWORDS: "true", AUTH_SECRET: "too-short"
  });
  const { shopOpenPasswords, getCmsAuthMode, getAuthSecret } = await import("./auth/config.js");
  assert.equal(shopOpenPasswords(), false);
  assert.equal(getCmsAuthMode(), "env");
  assert.throws(getAuthSecret, { code: "auth_unconfigured" });
  for (const required of [false, true]) {
    assert.throws(() => withWorkspace(request(), required, () => assert.fail("legacy execution")), { code: "workspaces_unconfigured" });
  }
});
