import { checkBuild } from "./providers.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { Session } from "../../domains/auth/index.js";
import { collectionRegistry, type CmsRecord, type ListRecordsResult } from "../../domains/cms-schema/index.js";
import { hashPassword, signSessionToken } from "../../domains/auth/server/index.js";
import { SAMPLE_PEOPLE, sampleAgency } from "../../domains/agency/sample.js";
import type { AgencyDocument, AgencySettingsView, MeView, MembersView, TeamView, WorkspaceView } from "../../domains/agency/index.js";
import mcp from "../../routes/mcp.js";
import customerRecord from "../../routes/cms/collections/[collectionId]/records/[recordId].js";
import people from "../../routes/cms/people.js";
import domains from "../../routes/cms/publishing/[...path].js";
import agency from "../../routes/cms/agency/[...path].js";
import collections from "../../routes/cms/collections.js";
import createRecord from "../../routes/cms/collections/[collectionId]/records.js";
import setStatus from "../../routes/cms/collections/[collectionId]/status.js";
import publish from "../../routes/cms/publish.js";
import readSiteContent from "../../routes/content/collections/[collectionId]/records.js";
import readProjectContent from "../../routes/content/project/collections/[collectionId]/records.js";
import workspaces from "../../routes/cms/workspaces.js";
import invitation from "../../routes/auth/invitation.js";
import editorRecovery from "../../routes/auth/editor-recovery.js";
import editorPassword from "../../routes/auth/editor-password.js";
import { readAccountLink } from "../auth/account-links.js";
import session from "../../routes/auth/session.js";
import signIn from "../../routes/auth/sign-in.js";
import signUp from "../../routes/auth/sign-up.js";
import readFeatures from "../../routes/site/features.js";
import type { SiteFeaturesResponse, SiteFeatureSettings } from "../../contracts/site-contract.js";
import type { ApiHandler, ApiResponse } from "../http.js";
import { FileDataStore } from "../cms/file-store.js";
import { INITIAL_SETTINGS_ID, writeInitialSiteSettings } from "../cms/initial-settings.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { importAgencyFromEnvironment } from "./import.js";
import { invitationMessage } from "./mailer.js";
import { loadAgency, setAgencyStoreForTests } from "./service.js";
import { MemoryAgencyStore, SupabaseAgencyStore } from "./store.js";
import { setBlobStoreForTests } from "../cms/resolve-store.js";

const SECRET = "fixture-auth-secret";
const PASSWORD = "fixture-password";
const P = SAMPLE_PEOPLE;

type Input = {
  method?: string;
  path?: string;
  token?: string;
  workspace?: string;
  site?: string;
  query?: VercelRequest["query"];
  body?: unknown;
};
type Result<T> = { status: number | undefined; body?: ApiResponse<T> };

async function call<T>(handler: ApiHandler, input: Input = {}): Promise<Result<T>> {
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
    headers: {
      authorization: input.token ? `Bearer ${input.token}` : undefined,
      "x-workspace": input.workspace,
      "x-site": input.site
    },
    query: input.path === undefined ? input.query ?? {} : { path: input.path.split("/").filter(Boolean) },
    body: input.body
  } as unknown as VercelRequest, response as unknown as VercelResponse);
  return { status, body };
}

const api = <T>(method: string, path: string, token: string, body?: unknown) => call<T>(agency, { method, path, token, body });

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

const tokenFor = (person: { id: string; email: string; name: string }) =>
  signSessionToken({ sub: person.id, email: person.email, name: person.name, scope: "cms", ttlSeconds: 3600 }, SECRET).token;

/** The sample agency with passwords for the people the tests sign in as. */
async function fixtureAgency(): Promise<AgencyDocument> {
  const doc = sampleAgency();
  const hash = await hashPassword(PASSWORD);
  for (const person of doc.people) person.passwordHash = hash;
  return doc;
}

async function useAgency(t: TestContext, doc?: AgencyDocument): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "three-acts-agency-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  setEnv(t, {
    AGENCY_STORE: "memory",
    AGENCY_SUPABASE_URL: undefined,
    AGENCY_SUPABASE_SERVICE_ROLE_KEY: undefined,
    CMS_WORKSPACES: undefined,
    CMS_DATA_BACKEND: "file",
    CMS_DATA_DIR: dataDir,
    AUTH_SECRET: SECRET,
    CMS_AUTH_MODE: "env",
    CMS_ORIGIN: "https://cms.studio.example",
    EMAIL_PROVIDER: undefined,
    PUBLISH_TOKEN: undefined,
    SUPABASE_URL: undefined,
    SUPABASE_SERVICE_ROLE_KEY: undefined,
    VERCEL: undefined,
    VERCEL_ENV: undefined,
    NODE_ENV: "test"
  });
  setAgencyStoreForTests(new MemoryAgencyStore(doc ?? (await fixtureAgency())));
  t.after(() => setAgencyStoreForTests(undefined));
}

const cameron = tokenFor(P.cameron);
const ama = tokenFor(P.ama);
const sofia = tokenFor(P.sofia);
const tom = tokenFor(P.tom);
const hannah = tokenFor(P.hannah);
const daniel = tokenFor(P.daniel);
const lena = tokenFor(P.lena);

test("workspace administrators configure site features without changing sibling sites", async (t) => {
  await useAgency(t);
  const scope = { workspace: "cedar-house", site: "main" };
  const path = "workspaces/cedar-house/sites/main/features";
  const sibling = { workspace: "cedar-house", site: "journal" };
  const siblingBefore = await call<SiteFeaturesResponse>(readFeatures, sibling);
  assert.equal(siblingBefore.status, 200);
  setEnv(t, { WORKSPACE_CEDAR_HOUSE_PLATFORM_FEATURES: "forms" });

  assert.deepEqual(data(await api<SiteFeatureSettings>("GET", path, daniel)), {
    features: ["forms"], override: null, available: ["auth", "commerce", "forms", "order-history", "analytics"], defaults: ["forms"], inUse: {}
  });
  refused(await api("GET", path, sofia), 404, "not_found");
  refused(await api("PATCH", path, sofia, { features: [] }), 404, "not_found");
  refused(await api("PATCH", path, daniel, { features: [] }), 403, "forbidden");
  refused(await api("PATCH", path, hannah, { features: ["order-history"] }), 422, "invalid");
  refused(await api("PATCH", path, hannah, { features: ["forms", "forms"] }), 422, "invalid");

  assert.deepEqual(data(await api<SiteFeatureSettings>("PATCH", path, hannah, { features: [] })), { features: [], override: [], defaults: ["forms"] });
  assert.deepEqual(data(await call<SiteFeaturesResponse>(readFeatures, scope)), { features: [], managesAnalytics: false });
  refused(await call(readSiteContent, { ...scope, query: { collectionId: "products" } }), 404, "feature_disabled");
  assert.deepEqual(await call<SiteFeaturesResponse>(readFeatures, sibling), siblingBefore);

  assert.deepEqual(
    data(await api<SiteFeatureSettings>("PATCH", path, hannah, { features: ["analytics", "auth", "commerce"] })),
    { features: ["auth", "commerce", "order-history", "analytics"], override: ["auth", "commerce", "order-history", "analytics"], defaults: ["forms"] }
  );
  assert.deepEqual(data(await api<SiteFeatureSettings>("GET", path, hannah)).defaults, ["forms"]);

  assert.deepEqual(data(await api<SiteFeatureSettings>("PATCH", path, hannah, { features: null })), { features: ["forms"], override: null, defaults: ["forms"] });
  assert.deepEqual(data(await call<SiteFeaturesResponse>(readFeatures, scope)), { features: ["forms"], managesAnalytics: false });

  // Defaults that can't be read are left out. The site's own choice still opens and saves.
  data(await api("PATCH", path, hannah, { features: ["forms"] }));
  process.env.WORKSPACE_CEDAR_HOUSE_PLATFORM_FEATURES = "forms,unknown";
  assert.equal("defaults" in data(await api<SiteFeatureSettings>("GET", path, hannah)), false);
  assert.deepEqual(data(await api<SiteFeatureSettings>("PATCH", path, hannah, { features: [] })), { features: [], override: [] });
  refused(await api("PATCH", path, hannah, { features: null }), 503, "features_unconfigured");
});

test("a feature that still holds something stays on", async (t) => {
  await useAgency(t);
  const row = (id: string, values: CmsRecord["values"]): CmsRecord =>
    ({ id, values, createdAt: "2026-12-01T00:00:00Z", modifiedAt: "2026-12-01T00:00:00Z", publishStatus: "published" });
  const records: Record<string, CmsRecord[]> = {
    products: [row("cup", { name: "Cup" }), row("bowl", { name: "Bowl" })],
    customers: [row("one", { email: "one@example.org" })],
    "site-settings": [row("settings", { analyticsProvider: "plausible" })]
  };
  const store = new MemoryDataStore(() => records);
  setDataStoreForTests(store);
  t.after(() => setDataStoreForTests(undefined));
  t.mock.method(console, "warn", () => undefined);
  const path = "workspaces/cedar-house/sites/main/features";
  const patch = (features: string[] | null) => api<SiteFeatureSettings>("PATCH", path, hannah, { features });
  const saved = async () => data(await api<SiteFeatureSettings>("GET", path, hannah));
  data(await patch(["auth", "commerce", "analytics"]));
  assert.deepEqual((await saved()).inUse, { auth: 1, commerce: 2, analytics: 1 });

  for (const features of [["forms"], null]) refused(await patch(features), 409, "capability_in_use");
  const refusal = await patch(["analytics"]);
  assert.match(JSON.stringify(refusal.body), /This site still has 1 customer and 2 products\. Remove them before you switch this off\./);
  assert.match(JSON.stringify(await patch(["auth", "commerce"])), /This site still has an analytics provider\. Remove it /);
  const kept = await saved();
  assert.deepEqual(kept.features, ["auth", "commerce", "order-history", "analytics"]);
  // Enough for Source to see that the defaults would switch off analytics, which is in use.
  assert.deepEqual(kept.defaults, ["auth", "commerce", "forms", "order-history"]);
  data(await patch(["auth", "commerce", "analytics", "forms"]));

  // A failed count is left out of the answer and never treated as zero on a save.
  const count = t.mock.method(store, "countRecords", async () => { throw new Error("offline"); });
  assert.deepEqual((await saved()).inUse, { analytics: 1 });
  refused(await patch(["analytics"]), 503, "capability_use_unavailable");
  count.mock.restore();
  for (const id of ["cup", "bowl"]) await store.deleteRecord(collectionRegistry.find((c) => c.id === "products")!, id);
  data(await patch(["auth", "analytics"]));
});

test("a site with its own database counts its content and messages without limits or loading a message", async (t) => {
  await useAgency(t);
  const row = (id: string, values: CmsRecord["values"]): CmsRecord =>
    ({ id, values, createdAt: "2026-12-01T00:00:00Z", modifiedAt: "2026-12-01T00:00:00Z", publishStatus: "published" });
  const content = { articles: [row("a", { title: "Café" }), row("b", { title: "Two" })], "redirect-rules": [row("r", { sourcePath: "/x" })] };
  const store = new MemoryDataStore(() => ({
    ...content, products: [row("p", { name: "Cup" })], customers: [row("c", {})],
    "form-submissions": [row("m", { form: "contact" }), row("n", { form: "contact" })]
  }));
  setDataStoreForTests(store);
  t.after(() => setDataStoreForTests(undefined));
  const list = t.mock.method(store, "listRecords");
  const path = "workspaces/cedar-house/sites/main/usage";
  const bytes = Object.values(content).flat().reduce((total, record) => total + Buffer.byteLength(JSON.stringify(record)), 0);
  const usage = data(await api<{ bytes: number }>("GET", path, hannah));
  assert.deepEqual({ ...usage, bytes: 0 }, { records: 3, bytes: 0, submissions: 2 });
  assert.ok(usage.bytes >= bytes && usage.bytes < bytes * 3, `${usage.bytes} bytes for ${bytes}`);
  assert.equal(list.mock.calls.some(({ arguments: [collection] }) => ["form-submissions", "products", "customers"].includes(collection.id)), false);
  refused(await api("GET", path, daniel), 403, "forbidden");
  // Forms are off on a new site. Its usage is still known.
  setEnv(t, { WORKSPACE_CEDAR_HOUSE_PLATFORM_FEATURES: "" });
  assert.deepEqual({ ...data(await api<{ bytes: number }>("GET", path, hannah)), bytes: 0 }, { records: 3, bytes: 0, submissions: 2 });
});

test("linked portals and shop owners reject incompatible capability settings", async (t) => {
  const doc = await fixtureAgency();
  const workspace = doc.workspaces.find(({ key }) => key === "cedar-house")!;
  workspace.projects = [{ key: "joined-shop", name: "Joined shop", createdAt: workspace.createdAt }];
  const shop = workspace.sites.find(({ slug }) => slug === "shop")!;
  const portal = workspace.sites.find(({ slug }) => slug === "journal")!;
  shop.projectKey = "joined-shop";
  portal.projectKey = "joined-shop";
  await useAgency(t, doc);
  setEnv(t, {
    WORKSPACE_CEDAR_HOUSE__PROJECT_JOINED_SHOP_SHARED_SHOP: JSON.stringify({
      sourceSite: "shop", memberSites: ["journal"], sessionVersion: "version-1"
    }),
    WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_PLATFORM_FEATURES: "auth,order-history",
    WORKSPACE_CEDAR_HOUSE__SITE_SHOP_PLATFORM_FEATURES: undefined
  });

  refused(await api("PATCH", "workspaces/cedar-house/sites/journal/project", hannah, { projectKey: null }), 409, "project_shop_site_bound");
  refused(await api("DELETE", "workspaces/cedar-house/projects/joined-shop", hannah), 409, "project_shop_site_bound");
  const portalPath = "workspaces/cedar-house/sites/journal/features";
  const shopPath = "workspaces/cedar-house/sites/shop/features";
  const portalScope = { workspace: "cedar-house", site: "journal" };

  refused(await api("PATCH", portalPath, hannah, { features: ["auth", "commerce"] }), 422, "invalid");
  refused(await api("PATCH", shopPath, hannah, { features: ["auth"] }), 422, "invalid");
  assert.deepEqual(data(await call<SiteFeaturesResponse>(readFeatures, portalScope)), {
    features: ["auth", "order-history"], managesShopAccounts: false, managesAnalytics: false
  });

  // The project's customers belong to the shop, so they never hold a portal back.
  const customer: CmsRecord = { id: "one", values: {}, createdAt: "2026-12-01T00:00:00Z", modifiedAt: "2026-12-01T00:00:00Z", publishStatus: "published" };
  setDataStoreForTests(new MemoryDataStore(() => ({ customers: [customer] })));
  t.after(() => setDataStoreForTests(undefined));
  assert.deepEqual(data(await api<SiteFeatureSettings>("GET", shopPath, hannah)).inUse, { auth: 1 });
  assert.deepEqual(data(await api<SiteFeatureSettings>("GET", portalPath, hannah)).inUse, {});
  assert.deepEqual(data(await api<SiteFeatureSettings>("PATCH", portalPath, hannah, { features: [] })), {
    features: [], override: [], defaults: ["auth", "order-history"]
  });
  assert.deepEqual(data(await api<SiteFeatureSettings>("PATCH", portalPath, hannah, { features: null })), {
    features: ["auth", "order-history"], override: null, defaults: ["auth", "order-history"]
  });
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_SHOP_PLATFORM_FEATURES = "forms";
  refused(await call(readFeatures, portalScope), 503, "project_shop_unconfigured");
});

test("agency routes enforce the role matrix on the server", async (t) => {
  await useAgency(t);

  await t.test("team: everyone on the team can read it, only owners and admins see invitations or change it", async () => {
    assert.ok(data<TeamView>(await api("GET", "team", cameron)).invitations?.length);
    assert.equal(data<TeamView>(await api("GET", "team", sofia)).invitations, undefined);
    refused(await api("GET", "team", hannah), 404, "not_found");
    refused(await api("POST", "team/invitations", sofia, { email: "new@studio.example", role: "editor", workspaceKeys: [] }), 403, "forbidden");
    refused(await api("PATCH", `team/people/${P.tom.id}`, sofia, { role: "admin" }), 403, "forbidden");
    refused(await api("POST", "team/invitations", ama, { email: "outsider@elsewhere.example", role: "editor", workspaceKeys: [] }), 422, "domain_not_allowed");
  });

  await t.test("settings: editors read, owners and admins write, only the owner transfers", async () => {
    assert.equal(data<AgencySettingsView>(await api("GET", "settings", sofia)).name, "Three Acts Studio");
    refused(await api("PATCH", "settings", sofia, { name: "Renamed" }), 403, "forbidden");
    assert.equal(data<AgencySettingsView>(await api("PATCH", "settings", ama, { name: "Three Acts" })).name, "Three Acts");
    refused(await api("POST", "settings/transfer", ama, { personId: P.ama.id }), 403, "forbidden");
    refused(await api("GET", "settings", hannah), 404, "not_found");
  });

  await t.test("workspaces: clients see their own, only agency admins create or delete", async () => {
    assert.deepEqual(data<WorkspaceView[]>(await api("GET", "workspaces", hannah)).map(({ key }) => key), ["cedar-house"]);
    assert.equal(data<WorkspaceView[]>(await api("GET", "workspaces", cameron)).length, 6);
    refused(await api("GET", "workspaces/northline-goods", hannah), 404, "not_found");
    refused(await api("POST", "workspaces", hannah, { name: "Mine", slug: "mine" }), 403, "forbidden");
    refused(await api("DELETE", "workspaces/cedar-house", hannah), 403, "forbidden");
    refused(await api("PATCH", "workspaces/cedar-house", daniel, { name: "Daniel's" }), 403, "forbidden");
    assert.equal(data<WorkspaceView>(await api("PATCH", "workspaces/cedar-house", hannah, { name: "Cedar House Ltd" })).name, "Cedar House Ltd");
    refused(await api("POST", "workspaces/cedar-house/sites", daniel, { name: "Blog", slug: "blog" }), 403, "forbidden");
    assert.ok(data<WorkspaceView>(await api("POST", "workspaces/cedar-house/sites", hannah, { name: "Blog", slug: "blog" })).sites.some(({ slug }) => slug === "blog"));
  });

  await t.test("members: editors read without invitations, admins invite", async () => {
    assert.equal(data<MembersView>(await api("GET", "workspaces/cedar-house/members", daniel)).invitations, undefined);
    assert.ok(data<MembersView>(await api("GET", "workspaces/cedar-house/members", hannah)).invitations);
    refused(await api("POST", "workspaces/cedar-house/invitations", daniel, { email: "new@cedarhouse.example", role: "editor" }), 403, "forbidden");
    refused(await api("DELETE", `workspaces/cedar-house/members/${P.hannah.id}`, hannah), 409, "last_admin");
  });

  await t.test("the role in a token is never trusted and old email-based tokens sign out", async () => {
    const forged = signSessionToken({ sub: P.daniel.id, email: P.daniel.email, name: "Daniel", scope: "cms", role: "admin", ttlSeconds: 60 }, SECRET).token;
    refused(await api("POST", "workspaces", forged, { name: "Forged", slug: "forged" }), 403, "forbidden");
    const legacy = signSessionToken({ sub: `cms:${P.cameron.email}`, email: P.cameron.email, name: "Cameron", scope: "cms", ttlSeconds: 60 }, SECRET).token;
    refused(await api("GET", "me", legacy), 401, "unauthorized");
    refused(await call(collections, { token: legacy, workspace: "cedar-house" }), 401, "unauthorized");
    refused(await api("GET", "me", ""), 401, "unauthorized");
    refused(await api("GET", "nowhere", cameron), 404, "not_found");
  });
});

test("site routes follow membership as it changes", async (t) => {
  await useAgency(t);
  assert.equal(data<unknown[]>(await call(collections, { token: daniel, workspace: "cedar-house" })).length > 0, true);
  refused(await call(collections, { token: daniel, workspace: "northline-goods" }), 403, "forbidden");

  // Removing Daniel from his only workspace signs him out everywhere.
  data(await api("DELETE", `workspaces/cedar-house/members/${P.daniel.id}`, hannah));
  refused(await call(collections, { token: daniel, workspace: "cedar-house" }), 401, "unauthorized");
  refused(await api("GET", "me", daniel), 401, "unauthorized");
  assert.equal(data<{ user: unknown }>(await call(session, { token: daniel })).user, null);

  // Unticking a workspace for a team editor closes it without signing them out.
  data(await api("PATCH", `team/people/${P.tom.id}`, cameron, { workspaceKeys: ["northline-goods"] }));
  refused(await call(collections, { token: tom, workspace: "cedar-house" }), 403, "forbidden");
  data(await call(collections, { token: tom, workspace: "northline-goods" }));
  assert.deepEqual(data<WorkspaceView[]>(await call(workspaces, { token: tom })).map(({ key }) => key), ["northline-goods"]);
});

test("changing a workspace's address keeps its key, storage and sessions", async (t) => {
  await useAgency(t);
  const renamed = data<WorkspaceView>(await api("PATCH", "workspaces/cedar-house", hannah, { slug: "cedar" }));
  assert.deepEqual([renamed.key, renamed.slug], ["cedar-house", "cedar"]);
  data(await call(collections, { token: lena, workspace: "cedar-house" }));
  refused(await call(collections, { token: lena, workspace: "cedar" }), 404, "workspace_not_found");
  refused(await api("POST", "workspaces", cameron, { name: "Another Cedar", slug: "cedar-house" }), 409, "address_taken");
  refused(await api("POST", "workspaces", cameron, { name: "Another Cedar", slug: "cedar" }), 409, "address_taken");

  data(await api("DELETE", "workspaces/rivet-works", ama));
  refused(await api("POST", "workspaces", cameron, { name: "Rivet Works", slug: "rivet-works" }), 409, "address_taken");
  refused(await call(collections, { token: cameron, workspace: "rivet-works" }), 404, "workspace_not_found");
});

test("project management follows workspace membership and preserves legacy site identity", async (t) => {
  await useAgency(t);
  const workspace = "workspaces/cedar-house";
  const projects = `${workspace}/projects`;
  const sites = `${workspace}/sites`;
  const initial = data<WorkspaceView>(await api("GET", workspace, daniel));
  assert.ok(initial.projects.some(({ key, legacy }) => key === "main" && legacy));
  assert.equal(initial.sites.find(({ slug }) => slug === "main")?.projectKey, "main");

  refused(await api("POST", projects, daniel, { name: "Storefront", slug: "storefront" }), 403, "forbidden");
  refused(await api("POST", "workspaces/northline-goods/projects", hannah, { name: "Storefront", slug: "storefront" }), 404, "not_found");
  refused(await api("POST", projects, hannah, { name: "Duplicate", slug: "main" }), 409, "address_taken");

  data(await api("POST", "workspaces/northline-goods/projects", cameron, { name: "Wholesale", slug: "northline-retail" }));
  refused(await api("POST", sites, cameron, { name: "Crossed", slug: "crossed", projectKey: "northline-retail" }), 422);
  const registered = data<WorkspaceView>(await api("POST", projects, hannah, { name: "Storefront", slug: "storefront" }));
  assert.ok(registered.projects.some(({ key, name, legacy }) => key === "storefront" && name === "Storefront" && !legacy));
  refused(await api("POST", sites, hannah, { name: "Default group collision", slug: "storefront" }), 409, "address_taken");
  const withSite = data<WorkspaceView>(await api("POST", sites, hannah, { name: "Storefront", slug: "storefront", projectKey: "storefront" }));
  assert.equal(withSite.sites.find(({ slug }) => slug === "storefront")?.projectKey, "storefront");

  const move = `${sites}/journal/project`;
  refused(await api("PATCH", move, daniel, { projectKey: "storefront" }), 403, "forbidden");
  refused(await api("PATCH", move, hannah, { projectKey: "northline-retail" }), 422, "invalid");
  refused(await api("PATCH", move, hannah, {}), 422, "invalid");
  refused(await api("PATCH", `${sites}/missing/project`, hannah, { projectKey: "storefront" }), 404, "not_found");
  refused(await api("PATCH", `${sites}/storefront/project`, hannah, { projectKey: null }), 409, "address_taken");
  const original = initial.sites.find(site => site.slug === "journal");
  const grouped = data<WorkspaceView>(await api("PATCH", move, hannah, { projectKey: "storefront" }));
  assert.deepEqual(grouped.sites.find(site => site.slug === "journal"), { ...original, projectKey: "storefront" });
  assert.ok(!grouped.projects.some(project => project.key === "journal"));
  const restored = data<WorkspaceView>(await api("PATCH", move, hannah, { projectKey: null }));
  assert.deepEqual(restored.sites.find(site => site.slug === "journal"), original);

  const renamed = data<WorkspaceView>(await api("PATCH", `${projects}/main`, hannah, { name: "Main presence" }));
  assert.deepEqual(renamed.projects.find(({ key }) => key === "main"), { key: "main", name: "Main presence", legacy: false });
  assert.deepEqual(renamed.sites.find(({ slug }) => slug === "main"), initial.sites.find(({ slug }) => slug === "main"));
  data(await call(collections, { workspace: "cedar-house", token: daniel }));

  data(await api("POST", sites, hannah, { name: "Retired campaign", slug: "retired" }));
  data(await api("DELETE", `${sites}/retired`, hannah));
  refused(await api("POST", projects, hannah, { name: "Reuse", slug: "retired" }), 409, "address_taken");

  const races = await Promise.all([
    api("POST", projects, hannah, { name: "Launch", slug: "launch" }),
    api("POST", sites, hannah, { name: "Launch", slug: "launch" })
  ]);
  assert.deepEqual(races.map(({ status }) => status).sort(), [200, 409]);
});

test("only project administrators can open sharing, only opted-in websites select the journal", async (t) => {
  await useAgency(t);
  const workspace = "cedar-house";
  const root = `workspaces/${workspace}`;
  const path = `${root}/projects/shop/sharing`;
  const setting = "WORKSPACE_CEDAR_HOUSE__PROJECT_SHOP_SHARED_CONTENT";
  data(await api("PATCH", `${root}/projects/shop`, hannah, { name: "Retail" }));
  data(await api("POST", `${root}/sites`, hannah, { name: "Portal", slug: "portal", projectKey: "shop" }));
  setEnv(t, { [setting]: JSON.stringify({
    sourceSite: "shop", journalReaders: ["portal"], collections: ["articles", "article-categories", "authors", "orders"]
  }) });
  const project = async (actor: string) => data(await api<WorkspaceView>("GET", root, actor)).projects.find(({ key }) => key === "shop");
  assert.equal((await project(hannah))?.sharing, true);
  assert.equal((await project(daniel))?.sharing, undefined);
  refused(await api("GET", path, daniel), 404);
  refused(await api("GET", path, sofia), 404);
  refused(await api("PATCH", path, hannah, {}), 405);
  const map = data(await api("GET", path, hannah));
  assert.deepEqual(map, data(await api("GET", path, cameron)));
  assert.match(JSON.stringify(map), /"journal":true/);
  assert.doesNotMatch(JSON.stringify(map), /orders|main|@|password|siteUrl/);
  const profile = async (site: string) => data(await call<SiteFeaturesResponse>(readFeatures, { workspace, site }));
  assert.equal((await profile("portal")).journalSource, "shop");
  assert.equal((await profile("main")).journalSource, undefined);
  assert.equal((await profile("shop")).journalSource, undefined);
});

test("all three withdrawal routes return committed changes and failed journal readers separately", async (t) => {
  await useAgency(t);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Offline"); });
  const workspace = "cedar-house";
  const scope = { workspace, site: "shop", token: hannah };
  const root = `workspaces/${workspace}`;
  data(await api("PATCH", `${root}/projects/shop`, hannah, { name: "Retail" }));
  data(await api("POST", `${root}/sites`, hannah, { name: "Portal", slug: "portal", projectKey: "shop" }));
  setEnv(t, { WORKSPACE_CEDAR_HOUSE__PROJECT_SHOP_SHARED_CONTENT: JSON.stringify({
    sourceSite: "shop", journalReaders: ["portal"], collections: ["articles", "article-categories", "authors"]
  }) });
  const query = { collectionId: "article-categories", journalDelivery: "1" };
  const create = async (name: string) => data(await call<CmsRecord>(createRecord, {
    ...scope, method: "POST", query, body: { values: { name, slug: name } }
  }));
  const saved = await create("single");
  const bulk = await create("bulk");
  const removed = await create("removed");
  const recordIds = [saved.id, bulk.id, removed.id];
  const updated = data(await call<CmsRecord[]>(setStatus, {
    ...scope, method: "POST", query, body: { recordIds, publishStatus: "queued_to_publish" }
  }));
  assert.equal(updated.length, 3);
  const journalRebuildFailures = [{ name: "Portal", slug: "portal" }];
  assert.deepEqual(data(await call(publish, { ...scope, method: "POST", body: { collectionId: query.collectionId } })),
    { published: 3, journalRebuildFailures });
  type Withdrawal<T> = { committed: T; journalRebuildFailures: typeof journalRebuildFailures };
  const publishStatus = "not_published";
  const put = data(await call<Withdrawal<CmsRecord>>(customerRecord, {
    ...scope, method: "PUT", query: { ...query, recordId: saved.id }, body: { record: { ...saved, publishStatus } }
  }));
  assert.deepEqual(put.journalRebuildFailures, journalRebuildFailures);
  assert.equal(put.committed.publishStatus, publishStatus);
  const status = data(await call<Withdrawal<CmsRecord[]>>(setStatus, {
    ...scope, method: "POST", query, body: { recordIds: [bulk.id], publishStatus }
  }));
  assert.deepEqual(status.journalRebuildFailures, journalRebuildFailures);
  assert.deepEqual(status.committed.map((row) => row.publishStatus), [publishStatus]);
  assert.deepEqual(data(await call(customerRecord, { ...scope, method: "DELETE", query: { ...query, recordId: removed.id } })),
    { committed: { deleted: true }, journalRebuildFailures });
  assert.equal(data(await call<ListRecordsResult>(readProjectContent, { workspace, site: "portal", query })).total, 0);
});

test("deleting a project detaches its sites in one workspace and leaves implicit projects alone", async t => {
  await useAgency(t);
  const root = "workspaces/cedar-house";
  const projects = root + "/projects";
  const initial = data<WorkspaceView>(await api("GET", root, hannah));
  refused(await api("DELETE", projects + "/journal", hannah), 404, "not_found");
  data(await api("POST", projects, hannah, { name: "Launch", slug: "launch" }));
  assert.deepEqual(data(await api("DELETE", projects + "/launch", hannah)), initial);
  data(await api("PATCH", projects + "/shop", hannah, { name: "Retail" }));
  const grouped = data(await api("PATCH", root + "/sites/journal/project", hannah, { projectKey: "shop" }));
  refused(await api("DELETE", projects + "/shop", daniel), 403, "forbidden");
  refused(await api("DELETE", "workspaces/northline-goods/projects/shop", hannah), 404, "not_found");
  assert.deepEqual(data(await api("GET", root, hannah)), grouped);
  assert.deepEqual(data(await api("DELETE", projects + "/shop", hannah)), initial);
  refused(await api("DELETE", projects + "/shop", hannah), 404, "not_found");
  assert.deepEqual(data(await api("GET", root, hannah)), initial);
});

test("project content opt-in shares only the source's published editorial snapshots", async (t) => {
  await useAgency(t);
  const workspace = "cedar-house";
  const scope = { workspace };
  const root = `workspaces/${workspace}`;
  const setting = "WORKSPACE_CEDAR_HOUSE__PROJECT_SHOP_SHARED_CONTENT";
  const portalFeatures = "WORKSPACE_CEDAR_HOUSE__SITE_PORTAL_PLATFORM_FEATURES";
  const sourceFeatures = "WORKSPACE_CEDAR_HOUSE__SITE_SHOP_PLATFORM_FEATURES";
  setEnv(t, {
    [setting]: JSON.stringify({ sourceSite: "shop", collections: ["article-categories", "form-submissions"] }),
    [portalFeatures]: undefined,
    [sourceFeatures]: undefined
  });

  data(await api("PATCH", `${root}/projects/shop`, hannah, { name: "Retail" }));
  data(await api("POST", `${root}/sites`, hannah, { name: "Portal", slug: "portal", projectKey: "shop" }));
  assert.deepEqual(data(await api("GET", `${root}/sites/portal/features`, hannah)), {
    features: [], override: [], available: ["auth", "commerce", "forms", "order-history", "analytics"],
    defaults: ["auth", "commerce", "forms", "order-history"], inUse: {}
  });
  data(await api("PATCH", `${root}/sites/portal/features`, hannah, { features: null }));
  const query = { collectionId: "article-categories" };
  const draft = data<CmsRecord>(await call(createRecord, {
    ...scope, site: "shop", token: hannah, method: "POST", query,
    body: { values: { name: "Shared navigation", slug: "shared-navigation" } }
  }));
  data(await api("POST", `${root}/projects`, hannah, { name: "Campaigns", slug: "campaigns" }));
  refused(await api("PATCH", `${root}/sites/shop/project`, hannah, { projectKey: "campaigns" }), 409, "project_content_bound");
  refused(await api("DELETE", `${root}/projects/shop`, hannah), 409, "project_content_bound");
  const readThroughPortal = () => call<ListRecordsResult>(readProjectContent, { ...scope, site: "portal", query });
  assert.equal(data(await readThroughPortal()).total, 0);
  data(await call(setStatus, {
    ...scope, site: "shop", token: hannah, method: "POST", query,
    body: { recordIds: [draft.id], publishStatus: "queued_to_publish" }
  }));
  data(await call(publish, { ...scope, site: "shop", token: hannah, method: "POST", body: query }));
  assert.equal(data(await readThroughPortal()).records[0]?.id, draft.id);
  assert.equal(data(await call<ListRecordsResult>(readSiteContent, { ...scope, site: "portal", query })).total, 0);
  refused(await call(readProjectContent, { ...scope, site: "main", query }), 404, "project_content_unavailable");
  refused(await call(readProjectContent, { workspace: "northline-goods", site: "shop", query }), 404, "project_content_unavailable");
  refused(await call(readProjectContent, { ...scope, site: "portal", query: { collectionId: "articles" } }), 404, "project_content_unavailable");
  refused(await call(readProjectContent, {
    ...scope, site: "portal", query: { collectionId: "form-submissions" }
  }), 404, "not_found");

  const signup = await call<Session>(signUp, {
    ...scope, site: "shop", method: "POST", body: { name: "New customer", email: "customer@example.test", password: "test-project-password" }
  });
  const { token } = data(signup);
  assert.ok(data(await call<{ user: unknown }>(session, { ...scope, site: "shop", token })).user);
  assert.equal(data(await call<{ user: unknown }>(session, { ...scope, site: "portal", token })).user, null);

  process.env[setting] = JSON.stringify({ sourceSite: "shop", collections: ["products"] });
  const readProducts = () => call(readProjectContent, { ...scope, site: "portal", query: { collectionId: "products" } });
  data(await readProducts());
  process.env[portalFeatures] = "forms";
  refused(await readProducts(), 404, "feature_disabled");
  delete process.env[portalFeatures];
  process.env[sourceFeatures] = "forms";
  refused(await readProducts(), 404, "feature_disabled");

  process.env[setting] = JSON.stringify({ sourceSite: "shop", collections: ["site-settings"] });
  process.env[sourceFeatures] = "analytics";
  process.env[portalFeatures] = "forms";
  const settingsQuery = { collectionId: "site-settings" };
  const settingsDraft = data<CmsRecord>(await call(createRecord, {
    ...scope, site: "shop", token: hannah, method: "POST", query: settingsQuery,
    body: { values: { siteName: "Shared store", analyticsProvider: "plausible", analyticsId: "store.example" } }
  }));
  data(await call(setStatus, {
    ...scope, site: "shop", token: hannah, method: "POST", query: settingsQuery,
    body: { recordIds: [settingsDraft.id], publishStatus: "queued_to_publish" }
  }));
  data(await call(publish, { ...scope, site: "shop", token: hannah, method: "POST", body: settingsQuery }));
  const readProjectSettings = async () => data(await call<ListRecordsResult>(readProjectContent, {
    ...scope, site: "portal", query: settingsQuery
  })).records[0];
  const blockedAnalytics = await readProjectSettings();
  assert.equal(blockedAnalytics.values.siteName, "Shared store");
  assert.equal(Object.hasOwn(blockedAnalytics.values, "analyticsId"), false);
  assert.equal(Object.hasOwn(blockedAnalytics.liveValues ?? {}, "analyticsId"), false);
  process.env[portalFeatures] = "analytics";
  assert.equal((await readProjectSettings()).values.analyticsId, "store.example");

  process.env[setting] = JSON.stringify({ sourceSite: "journal", collections: ["article-categories"] });
  refused(await readThroughPortal(), 503, "project_content_unconfigured");
  process.env[setting] = "not JSON";
  refused(await readThroughPortal(), 503, "project_content_unconfigured");
});

test("concurrent changes both land", async (t) => {
  await useAgency(t);
  await Promise.all([
    api("PATCH", "workspaces/cedar-house", cameron, { name: "Cedar One" }),
    api("PATCH", "workspaces/rivet-works", ama, { name: "Rivet Two" })
  ]).then((results) => results.forEach((result) => data(result)));
  const { doc } = await loadAgency({ fresh: true });
  assert.deepEqual(
    doc.workspaces.filter(({ key }) => key === "cedar-house" || key === "rivet-works").map(({ name }) => name),
    ["Cedar One", "Rivet Two"]
  );
});

test("sign-in uses the agency's people and passwords", async (t) => {
  await useAgency(t);
  const signedIn = data<Session>(await call(signIn, { method: "POST", body: { email: P.hannah.email, password: PASSWORD, scope: "cms" } }));
  assert.equal(signedIn.user.id, P.hannah.id);
  data<MeView>(await api("GET", "me", signedIn.token));
  refused(await call(signIn, { method: "POST", body: { email: P.hannah.email, password: "wrong-password", scope: "cms" } }), 401, "unauthorized");
  refused(await call(signIn, { method: "POST", body: { email: "nobody@studio.example", password: PASSWORD, scope: "cms" } }), 401, "unauthorized");
  const restored = data<{ user: { id: string } | null }>(await call(session, { token: signedIn.token }));
  assert.equal(restored.user?.id, P.hannah.id);
});

function tokenFromLink(link: string | undefined): string {
  assert.ok(link?.startsWith("https://cms.studio.example/invitations#"), link);
  return link?.slice(link.indexOf("#") + 1) ?? "";
}

test("invitations: links, accepting, resending and revoking", async (t) => {
  await useAgency(t);

  await t.test("a new person accepts once with a name and password and is signed in", async () => {
    const path = "workspaces/cedar-house/invitations/scoped";
    const workspace = data<WorkspaceView>(await api("GET", "workspaces/cedar-house", hannah));
    assert.equal(workspace.capabilities.editorAccess, true);
    refused(await api("POST", path, hannah, { email: "marta@cedarhouse.example", role: "editor" }), 422);
    const sent = data<{ delivery: string; link?: string }>(await api("POST", path, hannah, { email: "marta@cedarhouse.example", role: "editor", access: { sites: ["journal"], projects: [] } }));
    assert.equal(sent.delivery, "link");
    const token = tokenFromLink(sent.link);
    const preview = data<{ account: string; joining: string; email: string }>(await call(invitation, { method: "POST", body: { token, action: "preview" } }));
    assert.deepEqual([preview.account, preview.joining, preview.email], ["new", "Cedar House", "marta@cedarhouse.example"]);
    refused(await call(invitation, { method: "POST", body: { token, action: "accept", name: "Marta", password: "short" } }), 422);
    const accepted = data<Session>(await call(invitation, { method: "POST", body: { token, action: "accept", name: "Marta Ruiz", password: "marta-password" } }));
    assert.equal(accepted.user.email, "marta@cedarhouse.example");
    const scoped = data<WorkspaceView>(await api("GET", "workspaces/cedar-house", accepted.token));
    assert.deepEqual(scoped.sites.map(site => site.slug), ["journal"]);
    const members = data<MembersView>(await api("GET", "workspaces/cedar-house/members", accepted.token));
    assert.deepEqual(members.members.map(m => m.id), [accepted.user.id]);
    assert.deepEqual(members.agencyAdmins, []);
    refused(await call(collections, { token: accepted.token, workspace: "cedar-house", site: "main" }), 403);
    assert.deepEqual(data<WorkspaceView[]>(await api("GET", "workspaces", accepted.token)).map(({ key }) => key), ["cedar-house"]);
    refused(await call(invitation, { method: "POST", body: { token, action: "accept", name: "Again", password: "marta-password" } }), 404, "invitation_not_found");
  });

  await t.test("an existing account must enter its own password; the inviter can't take it over", async () => {
    const sent = data<{ link?: string }>(await api("POST", "workspaces/northline-goods/invitations", cameron, { email: P.lena.email, role: "editor" }));
    const token = tokenFromLink(sent.link);
    assert.equal(data<{ account: string }>(await call(invitation, { method: "POST", body: { token, action: "preview" } })).account, "existing");
    refused(await call(invitation, { method: "POST", body: { token, action: "accept", name: "Taken", password: "attacker-password" } }), 401, "invalid_password");
    const accepted = data<Session>(await call(invitation, { method: "POST", body: { token, action: "accept", password: PASSWORD } }));
    assert.equal(accepted.user.id, P.lena.id);
    assert.ok(data<WorkspaceView[]>(await api("GET", "workspaces", lena)).some(({ key }) => key === "northline-goods"));
  });

  await t.test("resending replaces the link, revoking ends it, and links are checked for tampering", async () => {
    const sent = data<{ invitationId: string; link?: string }>(await api("POST", "team/invitations", ama, { email: "jo@studio.example", role: "editor", workspaceKeys: ["rivet-works"] }));
    const first = tokenFromLink(sent.link);
    refused(await api("POST", `invitations/${sent.invitationId}/resend`, sofia), 404, "not_found");
    const second = tokenFromLink(data<{ link?: string }>(await api("POST", `invitations/${sent.invitationId}/resend`, cameron)).link);
    assert.notEqual(first, second);
    refused(await call(invitation, { method: "POST", body: { token: first, action: "preview" } }), 404, "invitation_not_found");
    refused(await call(invitation, { method: "POST", body: { token: `${second.slice(0, -2)}xx`, action: "preview" } }), 404, "invitation_not_found");
    assert.equal(tokenFromLink(data<{ link: string }>(await api("GET", `invitations/${sent.invitationId}/link`, cameron)).link), second);
    data(await api("DELETE", `invitations/${sent.invitationId}`, ama));
    refused(await call(invitation, { method: "POST", body: { token: second, action: "preview" } }), 404, "invitation_not_found");
  });
});

test("editor recovery issues uniform acknowledgements, resets once, and never grants a workspace", async (t) => {
  const doc = await fixtureAgency();
  for (const workspace of doc.workspaces) workspace.members = workspace.members.filter((member) => member.personId !== P.lena.id);
  const unmanaged = doc.people.find((person) => person.id === P.daniel.id)!;
  delete unmanaged.passwordHash;
  await useAgency(t, doc);
  const pending = data<{ link: string }>(await api("POST", "workspaces/northline-goods/invitations", cameron, { email: P.lena.email, role: "editor" }));
  const revoked = data<{ link: string; invitationId: string }>(await api("POST", "workspaces/cedar-house/invitations", cameron, { email: P.lena.email, role: "editor" }));
  const request = (email: string) => call(editorRecovery, { method: "POST", body: { email } });
  refused(await request(P.lena.email), 503, "recovery_unavailable");
  setEnv(t, { EMAIL_PROVIDER: "resend", RESEND_API_KEY: "fixture", EMAIL_FROM: "CMS <cms@studio.example>" });
  const links = new Map<string, string>();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (_url, init) => {
    const message = JSON.parse(String(init?.body));
    const token = message.text.match(/https:\/\/cms\.studio\.example\/editor-password#token=(\S+)/)?.[1];
    assert.ok(token);
    links.set(message.to[0], token);
    await new Promise((resolve) => setTimeout(resolve, 250));
    return Response.json({ id: "delivered" });
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let responses = 0;
  const requests = Promise.all([P.lena.email, P.ama.email, "unknown@example.test", unmanaged.email].map(async (email) => {
    assert.deepEqual(data(await request(email)), { requested: true });
    responses++;
  }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(2999);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(responses, 0);
  t.mock.timers.tick(1);
  await requests;
  assert.equal(responses, 4);
  t.mock.timers.reset();
  assert.deepEqual([...links.keys()].sort(), [P.ama.email, P.lena.email].sort());
  const password = "new-editor-password";
  const reset = (token: string) => call(editorPassword, { method: "POST", body: { token, password } });
  const token = links.get(P.lena.email)!;
  assert.equal(readAccountLink(token, "agency", SECRET), null);
  refused(await reset(tokenFromLink(pending.link)), 400, "invalid_link");
  data(await api("DELETE", `invitations/${revoked.invitationId}`, cameron));
  const duplicate = await Promise.all([reset(token), reset(token)]);
  assert.deepEqual(duplicate.map(({ status }) => status).sort(), [200, 400]);
  refused(await reset(token), 400, "invalid_link");
  const login = (email: string) => call<Session>(signIn, { method: "POST", body: { email, password, scope: "cms" } });
  refused(await login(P.lena.email), 401);
  const accept = (link: string) => call<Session>(invitation, { method: "POST", body: { action: "accept", token: tokenFromLink(link), password } });
  refused(await accept(revoked.link), 404);
  const joined = data(await accept(pending.link));
  assert.deepEqual(data<WorkspaceView[]>(await api("GET", "workspaces", joined.token)).map(({ key }) => key), ["northline-goods"]);
  data(await reset(links.get(P.ama.email)!));
  assert.deepEqual(data(await call(session, { token: ama })), { user: null });
  refused(await api("GET", "workspaces", ama), 401);
  data(await api("GET", "workspaces", data(await login(P.ama.email)).token));
});

test("invitation emails go through Resend, and a failed send withdraws the invitation", async (t) => {
  await useAgency(t);
  setEnv(t, { EMAIL_PROVIDER: "resend", RESEND_API_KEY: "fixture-resend-key", EMAIL_FROM: "CMS <cms@studio.example>" });
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  let fail = false;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init?.body)) });
    return new Response(fail ? "{}" : JSON.stringify({ id: "email-1" }), { status: fail ? 500 : 200 });
  }) as typeof fetch;

  const delivered = data<{ invitationId: string; delivery: string; link?: string }>(await api("POST", "workspaces/cedar-house/invitations", hannah, { email: "ines@cedarhouse.example", role: "editor" }));
  assert.deepEqual(delivered, { invitationId: delivered.invitationId, delivery: "email" });
  assert.equal(sent[0].url, "https://api.resend.com/emails");
  assert.deepEqual(sent[0].body.to, ["ines@cedarhouse.example"]);
  assert.equal(sent[0].body.reply_to, "hello@studio.example");
  assert.match(String(sent[0].body.text), /https:\/\/cms\.studio\.example\/invitations#/);

  fail = true;
  refused(await api("POST", "workspaces/cedar-house/invitations", hannah, { email: "oskar@cedarhouse.example", role: "editor" }), 502, "email_failed");
  const { doc } = await loadAgency({ fresh: true });
  assert.equal(doc.invitations.some(({ email }) => email === "oskar@cedarhouse.example"), false);
});

test("another admin can remove and restore management while a signed-in member keeps the same token", async (t) => {
  await useAgency(t);
  const members = "workspaces/cedar-house/members";
  const capabilities = async () => data<WorkspaceView[]>(await api("GET", "workspaces", hannah))
    .find(({ key }) => key === "cedar-house")?.capabilities;
  assert.equal((await capabilities())?.manageMembers, true);
  data(await api("PATCH", `${members}/${P.lena.id}`, cameron, { role: "admin" }));
  data(await api("PATCH", `${members}/${P.hannah.id}`, cameron, { role: "editor" }));
  refused(await api("DELETE", `${members}/${P.daniel.id}`, hannah), 403, "forbidden");
  refused(await api("POST", "invitations/inv-marco/resend", hannah), 404, "not_found");
  assert.equal((await capabilities())?.manageMembers, false);
  const readOnly = data<MembersView>(await api("GET", members, hannah));
  assert.ok(readOnly.members.some(({ id }) => id === P.daniel.id));
  assert.equal(readOnly.invitations, undefined);
  data(await api("PATCH", `${members}/${P.hannah.id}`, cameron, { role: "admin" }));
  assert.equal((await capabilities())?.invite, true);
  assert.ok(data<MembersView>(await api("GET", members, hannah)).invitations?.length);
});

test("changed domain policy blocks old links and delivery without rotating the nonce", async (t) => {
  await useAgency(t);
  const client = data<{ link: string }>(await api("POST", "workspaces/cedar-house/invitations", hannah, { email: "kai@agency.example", role: "editor" }));
  const teamPath = "invitations/inv-priya";
  const first = tokenFromLink(data<{ link: string }>(await api("GET", teamPath + "/link", ama)).link);
  data(await api("PATCH", "settings", cameron, { teamDomains: ["agency.example"] }));
  const address = { email: "kai@agency.example", role: "editor" };
  refused(await api("POST", "workspaces/cedar-house/invitations", hannah, address), 422, "domain_reserved");
  for (const action of ["preview", "accept"]) {
    refused(await call(invitation, { method: "POST", body: { token: tokenFromLink(client.link), action } }), 410, "invitation_withdrawn");
    refused(await call(invitation, { method: "POST", body: { token: first, action } }), 403, "forbidden");
  }
  const current = async () => (await loadAgency({ fresh: true })).doc.invitations.find(({ id }) => id === "inv-priya");
  const before = await current();
  const team = data<TeamView>(await api("GET", "team", ama));
  assert.equal(team.invitations?.find(({ id }) => id === "inv-priya")?.blocked, "domain_not_allowed");
  refused(await api("GET", teamPath + "/link", ama), 403, "forbidden");
  setEnv(t, { EMAIL_PROVIDER: "resend", RESEND_API_KEY: "fixture-resend-key", EMAIL_FROM: "CMS <cms@studio.example>" });
  const deliveries: unknown[] = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (_url, init) => {
    deliveries.push(init?.body);
    return new Response(JSON.stringify({ id: "email-1" }));
  };
  refused(await api("POST", teamPath + "/resend", ama), 403, "forbidden");
  assert.deepEqual(await current(), before);
  assert.equal(deliveries.length, 0);
  data(await api("PATCH", "settings", cameron, { teamDomains: ["studio.example"] }));
  data(await call(invitation, { method: "POST", body: { token: first, action: "preview" } }));
  data(await call(invitation, { method: "POST", body: { token: tokenFromLink(client.link), action: "preview" } }));
  data(await api("POST", teamPath + "/resend", ama));
  assert.equal(deliveries.length, 1);
  refused(await call(invitation, { method: "POST", body: { token: first, action: "preview" } }), 404, "invitation_not_found");
});

test("invitations stop working when their sender can no longer invite", async (t) => {
  await useAgency(t);

  await t.test("a client admin's link dies when clients can no longer invite", async () => {
    const sent = data<{ invitationId: string; link?: string }>(await api("POST", "workspaces/cedar-house/invitations", hannah, { email: "kept@cedarhouse.example", role: "admin" }));
    const token = tokenFromLink(sent.link);
    data(await api("PATCH", "settings", cameron, { clientsCanInvite: false }));
    refused(await call(invitation, { method: "POST", body: { token, action: "preview" } }), 410, "invitation_withdrawn");
    refused(await call(invitation, { method: "POST", body: { token, action: "accept", name: "Kept", password: "kept-password" } }), 410, "invitation_withdrawn");
    // Someone who may still invite can stand behind it again by resending.
    const resent = tokenFromLink(data<{ link?: string }>(await api("POST", `invitations/${sent.invitationId}/resend`, cameron)).link);
    data(await call(invitation, { method: "POST", body: { token: resent, action: "preview" } }));
    data(await api("PATCH", "settings", cameron, { clientsCanInvite: true }));
  });

  await t.test("an admin's team invitation dies when they stop being an admin", async () => {
    const sent = data<{ link?: string }>(await api("POST", "team/invitations", ama, { email: "spare@studio.example", role: "admin" }));
    data(await api("PATCH", `team/people/${P.ama.id}`, cameron, { role: "editor" }));
    refused(await call(invitation, { method: "POST", body: { token: tokenFromLink(sent.link), action: "accept", name: "Spare", password: "spare-password" } }), 410, "invitation_withdrawn");
  });

  await t.test("clients can't invite agency addresses into their workspace", async () => {
    refused(await api("POST", "workspaces/cedar-house/invitations", hannah, { email: "boss@studio.example", role: "admin" }), 422, "domain_reserved");
    data(await api("POST", "workspaces/cedar-house/invitations", cameron, { email: "boss@studio.example", role: "editor" }));
  });
});

test("an invitation that couldn't be sent for any reason is withdrawn", async (t) => {
  await useAgency(t);
  setEnv(t, { EMAIL_PROVIDER: "resend", RESEND_API_KEY: undefined, EMAIL_FROM: undefined });
  refused(await api("POST", "workspaces/cedar-house/invitations", hannah, { email: "ines@cedarhouse.example", role: "editor" }), 503, "email_unconfigured");
  const { doc } = await loadAgency({ fresh: true });
  assert.equal(doc.invitations.some(({ email }) => email === "ines@cedarhouse.example"), false);
  setEnv(t, { EMAIL_PROVIDER: undefined });
  assert.equal(data<{ delivery: string }>(await api("POST", "workspaces/cedar-house/invitations", hannah, { email: "ines@cedarhouse.example", role: "editor" })).delivery, "link");
});

test("agency writes are all-or-nothing, bounded, and reads don't write", async (t) => {
  const doc = await fixtureAgency();
  for (let index = 0; index < 100; index += 1) {
    doc.invitations.push({ ...doc.invitations[0], id: `inv-bulk-${index}`, email: `bulk-${index}@studio.example`, nonce: `bulk-${index}` });
  }
  await useAgency(t, doc);

  // A refused part of a change leaves the rest unapplied.
  refused(await api("PATCH", `team/people/${P.sofia.id}`, cameron, { role: "admin", workspaceKeys: ["cedar-house"] }), 422);
  assert.equal(data<TeamView>(await api("GET", "team", cameron)).people.find(({ id }) => id === P.sofia.id)?.role, "editor");

  refused(await api("POST", "team/invitations", cameron, { email: "one-more@studio.example", role: "editor" }), 422, "too_many_invitations");

  refused(await api("PATCH", "workspaces/cedar-house", hannah, { logoUrl: "javascript:alert(1)" }), 422);
  refused(await api("PATCH", "workspaces/cedar-house", hannah, { logoUrl: `https://cdn.example/${"a".repeat(2100)}.png` }), 422);
  assert.equal(data<WorkspaceView>(await api("PATCH", "workspaces/cedar-house", hannah, { logoUrl: "https://cdn.example/cedar.png" })).logoUrl, "https://cdn.example/cedar.png");

  const before = (await loadAgency({ fresh: true })).version;
  data(await api("GET", "invitations/inv-priya/link", cameron));
  assert.equal((await loadAgency({ fresh: true })).version, before);
});

test("workspace logos: admins upload a checked file, stored outside any site", async (t) => {
  await useAgency(t);
  const stored: { bucket: string; path: string; contentType: string; scope?: string; size: number }[] = [];
  setBlobStoreForTests({
    name: "memory",
    async upload(input) {
      stored.push({ bucket: input.bucket, path: input.path, contentType: input.contentType, scope: input.scope, size: input.data.length });
      return { path: input.path, url: `/api/uploads/${input.bucket}/${input.path}` };
    },
    locate: () => null,
    async delete() {}
  });
  t.after(() => setBlobStoreForTests(undefined));
  const png = (size: number) => {
    const bytes = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(bytes);
    bytes.writeUInt32BE(size, 16);
    bytes.writeUInt32BE(size, 20);
    return bytes.toString("base64");
  };

  refused(await api("POST", "workspaces/cedar-house/logo", daniel, { contentType: "image/png", data: png(256) }), 403, "forbidden");
  refused(await api("POST", "workspaces/cedar-house/logo", hannah, { contentType: "image/png", data: png(64) }), 422, "logo_rejected");
  refused(await api("POST", "workspaces/cedar-house/logo", hannah, { contentType: "image/png" }), 400);
  assert.equal(stored.length, 0, "nothing is stored before the checks pass");

  const view = data<WorkspaceView>(await api("POST", "workspaces/cedar-house/logo", hannah, { contentType: "image/png", data: png(256) }));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].bucket, "_agency");
  assert.equal(stored[0].scope, "agency");
  assert.match(stored[0].path, /^logos\/cedar-house-[a-f0-9]{12}\.png$/);
  assert.equal(view.logoUrl, `/api/uploads/_agency/${stored[0].path}`);
  assert.equal(data<WorkspaceView>(await api("PATCH", "workspaces/cedar-house", hannah, { logoUrl: null })).logoUrl, undefined);
});

test("invitation emails escape what the inviter typed", () => {
  const message = invitationMessage({
    to: "a@b.example",
    agencyName: "Studio <b>",
    inviterName: "Cameron <script>",
    joining: "Cedar & Co",
    url: "https://cms.studio.example/invitations#x.y",
    expiresAt: "2026-12-23T00:00:00.000Z"
  });
  assert.doesNotMatch(message.html, /<script>|<b>/);
  assert.match(message.html, /Cedar &amp; Co/);
});

test("agency routes are off without the agency store", async (t) => {
  setEnv(t, { AGENCY_STORE: undefined, AGENCY_SUPABASE_URL: undefined, AGENCY_SUPABASE_SERVICE_ROLE_KEY: undefined, AUTH_SECRET: SECRET });
  refused(await api("GET", "me", cameron), 404, "agency_unavailable");
});

test("the first start imports CMS_WORKSPACES and CMS_EDITORS once", async (t) => {
  setEnv(t, {
    CMS_WORKSPACES: JSON.stringify([
      { slug: "alpha", name: "Alpha", members: ["Ana.Lee@alpha.example", "cameron@studio.example"] },
      { slug: "beta", name: "Beta", members: ["ana.lee@alpha.example"], sites: [{ slug: "main", name: "Beta site" }, { slug: "shop", name: "Shop" }] }
    ]),
    CMS_EDITORS: "cameron@studio.example:owner-password,ana.lee@alpha.example:ana-password",
    CMS_OWNER_EMAIL: "cameron@studio.example",
    CMS_AGENCY_NAME: "Studio",
    VERCEL: undefined,
    VERCEL_ENV: undefined,
    NODE_ENV: "test"
  });
  const doc = await importAgencyFromEnvironment(new Date().toISOString());
  assert.equal(doc.settings.name, "Studio");
  const owner = doc.people.find(({ email }) => email === "cameron@studio.example");
  const ana = doc.people.find(({ email }) => email === "ana.lee@alpha.example");
  assert.ok(owner && ana);
  assert.equal(ana.name, "Ana Lee");
  assert.deepEqual(doc.team, [{ personId: owner.id, role: "owner", joinedAt: doc.team[0].joinedAt }]);
  assert.deepEqual(doc.workspaces.map(({ key, slug }) => [key, slug]), [["alpha", "alpha"], ["beta", "beta"]]);
  assert.deepEqual(doc.workspaces[0].members.map(({ personId, role }) => [personId, role]), [[ana.id, "editor"]]);
  assert.deepEqual(doc.workspaces[1].sites.map(({ slug }) => slug), ["main", "shop"]);
  assert.ok(ana.passwordHash && !ana.passwordHash.includes("ana-password"));

  // Through the store: the import happens once, then the stored document wins.
  setEnv(t, { AGENCY_STORE: "memory", AUTH_SECRET: SECRET, CMS_AUTH_MODE: "env" });
  const store = new MemoryAgencyStore();
  setAgencyStoreForTests(store);
  t.after(() => setAgencyStoreForTests(undefined));
  const signedIn = data<Session>(await call(signIn, { method: "POST", body: { email: "ana.lee@alpha.example", password: "ana-password", scope: "cms" } }));
  process.env.CMS_WORKSPACES = JSON.stringify([{ slug: "gamma", name: "Gamma", members: ["ana.lee@alpha.example"] }]);
  const { doc: stored } = await loadAgency({ fresh: true });
  assert.deepEqual(stored.workspaces.map(({ key }) => key), ["alpha", "beta"]);
  assert.deepEqual(data<WorkspaceView[]>(await api("GET", "workspaces", signedIn.token)).map(({ key }) => key), ["alpha", "beta"]);
});

test("without CMS_WORKSPACES the single site becomes the default workspace", async (t) => {
  setEnv(t, {
    CMS_WORKSPACES: undefined,
    CMS_EDITORS: "cameron@studio.example:owner-password,editor@studio.example:editor-password",
    CMS_OWNER_EMAIL: undefined,
    CMS_AGENCY_NAME: undefined,
    VERCEL: undefined,
    VERCEL_ENV: undefined,
    NODE_ENV: "test"
  });
  const doc = await importAgencyFromEnvironment(new Date().toISOString());
  assert.deepEqual(doc.workspaces.map(({ key, slug }) => [key, slug]), [["default", "default"]]);
  const owner = doc.people.find(({ id }) => id === doc.team[0].personId);
  assert.equal(owner?.email, "cameron@studio.example");
  assert.equal(doc.workspaces[0].members.length, 1);
});

test("a hosted import needs the owner's email and password", async (t) => {
  setEnv(t, { VERCEL: "1", CMS_OWNER_EMAIL: undefined, CMS_EDITORS: "editor@studio.example:pw", CMS_WORKSPACES: undefined, AUTH_SECRET: SECRET });
  await assert.rejects(importAgencyFromEnvironment(new Date().toISOString()), { code: "agency_unconfigured" });
  process.env.CMS_OWNER_EMAIL = "owner@studio.example";
  await assert.rejects(importAgencyFromEnvironment(new Date().toISOString()), { code: "agency_unconfigured" });
});

test("a shared Supabase store never guesses the owner", async (t) => {
  setEnv(t, { VERCEL: undefined, VERCEL_ENV: undefined, NODE_ENV: "test", CMS_OWNER_EMAIL: undefined, CMS_EDITORS: "client@client.example:pw", CMS_WORKSPACES: undefined });
  await assert.rejects(importAgencyFromEnvironment(new Date().toISOString(), { requireOwnerEmail: true }), { code: "agency_unconfigured" });
});

test("workspace role governs operational actions independently of editorial access", async (t) => {
  await useAgency(t);
  for (const site of ["main", "journal"]) {
    const scope = { workspace: "cedar-house", site };
    const editor = { ...scope, token: daniel };
    const admin = { ...scope, token: hannah };
    assert.equal(data(await call<SiteFeaturesResponse>(readFeatures, editor)).operations, false);
    assert.equal(data(await call<SiteFeaturesResponse>(readFeatures, admin)).operations, true);
    refused(await call(people, editor), 403, "forbidden");
    const query = { collectionId: "customers", recordId: "fixture" };
    for (const method of ["GET", "PUT", "DELETE"]) {
      refused(await call(customerRecord, { ...editor, method, query }), 403, "forbidden");
    }
    const summaries = async (token: string) => data(await call<{ id: string }[]>(collections, { ...scope, token }));
    assert.equal((await summaries(daniel)).some(({ id }) => ["customers", "orders", "discount-codes"].includes(id)), false);
    assert.equal((await summaries(hannah)).some(({ id }) => id === "customers"), true);
    refused(await call(customerRecord, { ...admin, query }), 404, "not_found");
    refused(await call(domains, { ...editor, path: "domains", method: "POST", body: {} }), 403, "forbidden");
    data(await call(people, admin));
  }
  refused(await call(people, { workspace: "cedar-house", token: sofia }), 403, "forbidden");
});

test("a registry outage fails safely without returning stale permissions", async (t) => {
  await useAgency(t);
  class Unavailable extends MemoryAgencyStore {
    override async read(): Promise<never> { throw new Error("private database details"); }
  }
  setAgencyStoreForTests(new Unavailable());
  refused(await call(collections, { workspace: "cedar-house", token: hannah }), 503, "agency_unavailable");
});

test("restricted editors see and open only selected projects and sites, including on a reused session", async t => {
  await useAgency(t);
  const root = "workspaces/cedar-house";
  const scope = { workspace: "cedar-house", token: daniel };
  const endpoint = root + "/members/" + P.daniel.id + "/access";
  const grant = { access: { sites: ["journal"], projects: [] } };
  refused(await api("PATCH", endpoint, daniel, grant), 403);
  refused(await api("PATCH", endpoint, hannah, {}), 422);
  refused(await api("PATCH", endpoint, hannah, { access: { sites: ["missing"], projects: [] } }), 422);
  data(await api("PATCH", endpoint, hannah, grant));
  const view = data<WorkspaceView>(await api("GET", root, daniel));
  assert.deepEqual(view.sites.map(s => s.slug), ["journal"]);
  assert.deepEqual(view.projects.map(p => p.key), ["journal"]);
  refused(await api("GET", root + "/sites/main/features", daniel), 404);
  refused(await call(collections, { ...scope, site: "main" }), 403);
  data(await call(collections, { ...scope, site: "journal" }));
  data(await api("POST", root + "/projects", hannah, { name: "Campaign", slug: "campaign" }));
  data(await api("PATCH", endpoint, hannah, { access: { sites: [], projects: ["campaign"] } }));
  data(await api("POST", root + "/sites", hannah, { name: "New", slug: "new", projectKey: "campaign" }));
  refused(await call(collections, { ...scope, site: "journal" }), 403);
  data(await call(collections, { ...scope, site: "new" }));
  data(await api("PATCH", endpoint, hannah, { access: { sites: [], projects: [] } }));
  refused(await call(collections, { ...scope, site: "new" }), 403);
  data(await api("PATCH", endpoint, hannah, { access: null }));
  data(await call(collections, { ...scope, site: "main" }));
});

test("site schemas are site-scoped, versioned, additive and managed by the agency", async t => {
  await useAgency(t);
  setEnv(t, { SOURCE_SHARED_CMS: "1" });
  const path = "workspaces/cedar-house/sites/journal/schema";
  const courses = { id: "custom-courses", label: "Courses", fields: [{ key: "summary", type: "text", label: "Summary" }] };
  const update = { expectedVersion: 0, collections: [courses] };
  refused(await api("PATCH", path, daniel, update), 403);
  refused(await api("GET", path, daniel), 403);
  // Hannah administers the client workspace. Collections belong to the agency.
  for (const person of [hannah, tom]) {
    refused(await api("GET", path, person), 403, "forbidden");
    refused(await api("PATCH", path, person, update), 403, "forbidden");
    refused(await api("POST", path + "/remove", person, { expectedVersion: 0, collectionId: courses.id, kind: "collection", confirm: true }), 403, "forbidden");
  }
  assert.equal(data(await api<WorkspaceView>("GET", "workspaces/cedar-house", hannah)).capabilities.manageCollections, false);
  assert.equal(data(await api<WorkspaceView>("GET", "workspaces/cedar-house", ama)).capabilities.manageCollections, true);
  refused(await api("PATCH", path, ama, { ...update, collections: [{ ...courses, sql: "select 1" }] }), 422);
  assert.deepEqual(data(await api("PATCH", path, ama, update)), { version: 1, collections: [courses] });
  refused(await api("PATCH", path, ama, update), 409);
  refused(await api("PATCH", path, ama, { expectedVersion: 1, collections: [] }), 422);
  refused(await api("PATCH", path, ama, { expectedVersion: 1, collections: [{ ...courses, fields: [] }] }), 422);
  assert.deepEqual(data(await api("GET", path.replace("journal", "main"), ama)), { version: 0, collections: [] });
  assert.deepEqual(data(await api("GET", path, ama)), { version: 1, collections: [courses] });
});

test("select options can be added, reordered and renamed, never removed", async t => {
  await useAgency(t);
  setEnv(t, { SOURCE_SHARED_CMS: "1" });
  const path = "workspaces/cedar-house/sites/journal/schema";
  const level = (options: { value: string; label: string }[]) =>
    [{ id: "custom-courses", label: "Courses", fields: [{ key: "level", type: "select", label: "Level", options }] }];
  const easy = { value: "easy", label: "Easy" };
  const hard = { value: "hard", label: "Hard" };
  const patch = (expectedVersion: number, collections: unknown) => api("PATCH", path, ama, { expectedVersion, collections });
  data(await patch(0, level([easy])));
  data(await patch(1, level([hard, { ...easy, label: "Beginner" }])));
  const refusal = await patch(2, level([hard]));
  refused(refusal, 422);
  assert.match(JSON.stringify(refusal.body), /Keep every existing option of Level/);
  // A choice cannot turn into free text, or an image into a file.
  refused(await patch(2, [{ id: "custom-courses", label: "Courses", fields: [{ key: "level", type: "text", label: "Level" }] }]), 422);
});

test("help text, required and text length change after a field is saved, other types never", async t => {
  await useAgency(t);
  setEnv(t, { SOURCE_SHARED_CMS: "1" });
  const path = "workspaces/cedar-house/sites/journal/schema";
  const bio = { key: "bio", type: "text", label: "Bio" };
  const patch = (expectedVersion: number, ...fields: object[]) =>
    api<{ collections: unknown[] }>("PATCH", path, ama, { expectedVersion, collections: [{ id: "custom-people", label: "People", fields }] });
  data(await patch(0, bio));
  const helped = data(await patch(1, { ...bio, helpText: "  One line, in the third person.  " }));
  assert.deepEqual(helped.collections, [{ id: "custom-people", label: "People", fields: [{ ...bio, helpText: "One line, in the third person." }] }]);
  const cleared = data(await patch(2, { ...bio, helpText: "   " }));
  assert.deepEqual(cleared.collections, [{ id: "custom-people", label: "People", fields: [bio] }]);
  for (const helpText of ["x".repeat(161), "one\ntwo", "tab\there", 4, null]) refused(await patch(3, { ...bio, helpText }), 422);
  data(await patch(3, { ...bio, type: "textarea", helpText: "x".repeat(160) }));
  for (const change of [{ type: "textarea", format: "rich-text" }, { type: "number" }, { type: "image" }]) {
    refused(await patch(4, { ...bio, ...change }), 422);
  }
  // Without a database that checks saved values these two changes wait. This store has none.
  for (const change of [{ type: "text" }, { type: "textarea", required: true }]) {
    refused(await patch(4, { ...bio, ...change }), 503, "schema_guard_required");
  }
  refused(await patch(4, { ...bio, type: "textarea" }, { key: "photo", type: "image", label: "Photo", required: true }), 503, "schema_guard_required");
  data(await patch(4, { ...bio, type: "textarea" }, { key: "photo", type: "image", label: "Photo" }));
  // A new collection has no items, so its fields can be required at once.
  const team = { id: "custom-team", label: "Team", fields: [{ ...bio, required: true }] };
  const current = data(await api<{ collections: unknown[] }>("GET", path, ama)).collections;
  data(await api("PATCH", path, ama, { expectedVersion: 5, collections: [...current, team] }));
  data(await api("PATCH", path, ama, { expectedVersion: 6, collections: [...current, { ...team, fields: [bio] }] }));
});

test("the database's reasons for refusing a schema change reach the person", async t => {
  const answers = [
    [{ message: "Text has paragraphs", details: "Bio" }, "text_has_paragraphs", "“Bio” has paragraphs in saved items, so it can’t become short text."],
    [{ message: "Field is empty", details: "Photo" }, "field_is_empty",
      "“Photo” is empty in some items. Fill it in everywhere before you make it required."],
    [{ message: "Field still has values", details: null }, "schema_in_use",
      "Empty the collection or clear all draft and live field values before removal."]
  ] as const;
  const store = new SupabaseAgencyStore("https://db.example.test", "fixture");
  let guard: unknown;
  let refusal: object = {};
  t.mock.method(globalThis, "fetch", async (input: URL | string) => String(input).endsWith("/rpc/source_schema_guard")
    ? Response.json(guard) : Response.json({ code: "PT409", hint: null, ...refusal }, { status: 409 }));
  // The checks before schema/shared/008_dashboard.sql answered true.
  for (guard of [true, null, 7]) assert.equal(await store.schemaGuardsInstalled(), false);
  guard = 8;
  assert.equal(await store.schemaGuardsInstalled(), true);
  for (const [answer, code, message] of answers) {
    refusal = answer;
    await assert.rejects(store.write(sampleAgency(), 1), { status: 409, code, message });
  }
});

test("shared sites expose only their declared editorial schema and cannot select starter collections", async t => {
  await useAgency(t);
  setEnv(t, { SOURCE_SHARED_CMS: "1", AGENCY_SUPABASE_URL: "https://db.example.test", AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture" });
  setDataStoreForTests(new FileDataStore({ dir: process.env.CMS_DATA_DIR! }));
  t.after(() => setDataStoreForTests(undefined));
  const root = "workspaces/cedar-house";
  const scope = { workspace: "cedar-house", site: "blank", token: hannah };
  const listed = async (site: string) => data(await call<{ id: string; count: number }[]>(collections, { ...scope, site })).map(item => item.id);
  data(await api("POST", root + "/projects", hannah, { name: "New project", slug: "empty" }));
  data(await api("POST", root + "/sites", hannah, { name: "Blank", slug: "blank", projectKey: "empty" }));
  data(await api("POST", root + "/sites", hannah, { name: "Sibling", slug: "sibling" }));
  const system = ["media-library", "redirect-rules", "site-settings", "page-settings"];
  assert.deepEqual(await listed("blank"), system);
  assert.deepEqual(await listed("journal"), system);
  assert.deepEqual(await listed("sibling"), system);
  const blank = data(await api<SiteFeatureSettings>("GET", root + "/sites/blank/features", ama));
  assert.deepEqual([blank.available, blank.defaults], [["auth", "commerce", "forms", "order-history", "analytics"], []]);
  const builtins = ["articles", "authors", "article-categories", "faqs", "testimonials", "clients", "services", "case-studies", "composer-examples"];
  for (const collectionId of builtins) {
    const query = { collectionId };
    refused(await call(readSiteContent, { ...scope, token: undefined, query }), 404, "not_found");
    refused(await call(createRecord, { ...scope, query }), 404);
    refused(await call(createRecord, { ...scope, query, method: "POST", body: { values: {} } }), 404);
  }
  refused(await call(readSiteContent, { ...scope, query: { collectionId: "custom-missing" } }), 404);

  const path = root + "/sites/blank/schema";
  const change = (expectedVersion: number, definitions: unknown[]) =>
    api("PATCH", path, ama, { expectedVersion, collections: definitions });
  const courses = { id: "custom-courses", label: "Courses", fields: [] };
  for (const id of [...builtins, "orders", "page-settings"]) {
    refused(await change(0, [{ id }]), 422);
    refused(await change(0, [{ id, label: "Preset", fields: [] }]), 422);
  }
  const reference = { key: "writer", label: "Writer", type: "reference", collectionId: "authors" };
  refused(await change(0, [{ ...courses, fields: [reference] }]), 422);
  data(await change(0, [courses]));
  assert.deepEqual(await listed("blank"), [...system, "custom-courses"]);
  const writers = { id: "custom-writers", label: "Writers", fields: [] };
  data(await change(1, [{ ...courses, fields: [{ ...reference, collectionId: writers.id }] }, writers]));
  assert.deepEqual(await listed("blank"), [...system, "custom-courses", "custom-writers"]);
  refused(await change(2, [courses]), 422);
  assert.deepEqual(await listed("sibling"), system);
});

test("a new shared site starts with one published settings record, and setup never depends on it", async t => {
  await useAgency(t);
  setEnv(t, { SOURCE_SHARED_CMS: "1", AGENCY_SUPABASE_URL: "https://db.example.test", AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture-database-key" });
  setDataStoreForTests(new MemoryDataStore(() => ({})));
  t.after(() => setDataStoreForTests(undefined));
  const sites = "workspaces/cedar-house/sites";
  data(await api("POST", sites, hannah, { name: "Harbour Café", slug: "harbour" }));
  const settings = async () => data(await call<ListRecordsResult>(readSiteContent, {
    workspace: "cedar-house", site: "harbour", query: { collectionId: "site-settings" }
  }));
  const first = await settings();
  assert.equal(first.total, 1);
  assert.equal(first.records[0].id, INITIAL_SETTINGS_ID);
  const { siteName, allowIndexing, allowStagingIndexing } = first.records[0].values;
  assert.deepEqual({ siteName, allowIndexing, allowStagingIndexing }, { siteName: "Harbour Café", allowIndexing: true, allowStagingIndexing: false });
  await writeInitialSiteSettings("cedar-house", "harbour", P.ama.id);
  assert.deepEqual(await settings(), first);

  // With the database down the site is still created, and nothing private is logged.
  setDataStoreForTests(undefined);
  const logged: unknown[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { logged.push(args); });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("refused fixture-database-key"); });
  const view = data(await api<WorkspaceView>("POST", sites, hannah, { name: "Later", slug: "later" }));
  assert.ok(view.sites.some(({ slug }) => slug === "later"));
  assert.match(JSON.stringify(logged), /cedar-house\/later will be created on first save/);
  assert.doesNotMatch(JSON.stringify(logged), /fixture-database-key|refused/);
});

test("managed hosting checks all names, requires agency consent and resumes only proven Git links", async t => {
  await useAgency(t);
  setEnv(t, {
    SOURCE_MANAGED_SITES: "1", SOURCE_SHARED_CMS: "1", SOURCE_GITHUB_TOKEN: "github-only",
    SOURCE_GITHUB_ORG: "Studio", SOURCE_WEB_TEMPLATE: "template", SOURCE_VERCEL_TOKEN: "vercel-only",
    SOURCE_VERCEL_TEAM_ID: "team_example", SOURCE_REPO_VISIBILITY: "public",
    SOURCE_API_ORIGIN: "https://api.example.org", R2_PUBLIC_ORIGIN: "https://media.example.org",
    SOURCE_STAGING_KEY: "staging-master-key-for-fixtures-only",
    AGENCY_SUPABASE_URL: "https://db.example.org", AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture"
  });
  const content = new MemoryDataStore(() => ({}));
  setDataStoreForTests(content);
  t.after(() => setDataStoreForTests(undefined));
  const settings = collectionRegistry.find(({ id }) => id === "site-settings")!;
  let settingsAtFirstBuild: number | undefined;
  const path = "workspaces/cedar-house/sites";
  const request = { name: "New Website", slug: "example-2", visibility: "public", confirm: true };
  const repos = new Map<string, object>();
  const projects = new Map<string, { id: string; name: string; accountId: string; link: { org: string; repo: string; repoId: number; type: string; productionBranch: string } }>();
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const missing = () => Response.json({}, { status: 404 });
  let failed = false;
  let preflightFailed = false;
  let lost: { uid: string; meta: object; projectId: string } | undefined;
  const fetcher = t.mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
    const { hostname, pathname, searchParams } = new URL(url);
    const auth = new Headers(init.headers).get("Authorization");
    if (hostname.endsWith(".vercel.app")) {
      assert.equal(auth, null);
      return hostname === "example.vercel.app" ? missing() :
        new Response(null, { status: 404, headers: { "x-vercel-error": "DEPLOYMENT_NOT_FOUND" } });
    }
    const body = JSON.parse(String(init.body ?? "{}"));
    if (init.method === "POST") writes.push({ path: pathname, body });
    if (hostname === "api.github.com") {
      assert.equal(auth, "Bearer github-only");
      if (pathname === "/repos/Studio/template") return Response.json({ full_name: "Studio/template", is_template: true, default_branch: "main" });
      if (pathname.endsWith("/generate")) {
        const repo = { full_name: "Studio/" + body.name, id: 42 + repos.size, private: body.private, default_branch: "main" };
        repos.set(body.name, repo);
        if (body.name === "ambiguous") throw new Error("Lost response");
        return Response.json(repo);
      }
      if (pathname.endsWith("/branches/main")) return Response.json({ name: "main" });
      const name = pathname.split("/").at(-1)!;
      return repos.has(name) ? Response.json(repos.get(name)) : missing();
    }
    assert.equal(hostname, "api.vercel.com");
    assert.equal(searchParams.get("teamId"), "team_example");
    assert.equal(auth, "Bearer vercel-only");
    if (pathname === "/v11/projects") {
      const p = { id: "prj_" + projects.size, accountId: "team_example", name: body.name,
        link: { org: "Studio", repo: body.gitRepository.repo.split("/")[1], type: "github", repoId: (repos.get(body.name.replace(/-staging$/, "")) as { id: number }).id, productionBranch: "main" } };
      projects.set(p.id, p);
      return Response.json(p);
    }
    if (pathname === "/v13/deployments") {
      assert.equal(body.projectSettings.framework, "astro");
      settingsAtFirstBuild ??= await content.countRecords(settings);
      if (!lost) {
        lost = { uid: "dpl_recovered", projectId: body.project, meta: body.meta };
        throw new Error("Lost response");
      }
      return Response.json({ id: "dpl_" + writes.length, projectId: body.project });
    }
    if (pathname === "/v6/deployments") return Response.json({ deployments: [lost] });
    if (pathname === "/v13/deployments/dpl_recovered") return Response.json({ ...lost, id: lost?.uid });
    if (pathname === "/v13/deployments/dpl_stage") return Response.json({ id: "dpl_stage", projectId: "prj_1", meta: { sourceRevision: "reviewed" } });
    const p = projects.get(pathname.split("/")[3]);
    if (!p) return missing();
    if (p.id === "prj_0" && !preflightFailed && failed && pathname === "/v9/projects/prj_0") {
      preflightFailed = true;
      return Response.json({}, { status: 503 });
    }
    if (pathname.endsWith("/domains")) return Response.json({ domains: [{ name: p.name + ".vercel.app", verified: true }] });
    if (pathname.endsWith("/env")) {
      if (!failed && body.key === "STAGING_CONTENT_SECRET") {
        failed = true;
        return Response.json({ error: { message: "vercel-only" } }, { status: 503 });
      }
      return Response.json({ created: true });
    }
    return Response.json(p);
  });
  refused(await api("POST", path + "/availability", hannah, request), 403);
  refused(await api("POST", path, daniel, request), 403);
  refused(await api("POST", path, ama, { ...request, confirm: false }), 422);
  refused(await api("POST", path, ama, { ...request, visibility: "private" }), 422);
  assert.equal(fetcher.mock.callCount(), 0);
  const taken = { ...request, slug: "example" };
  const availability = data(await api<{ alternative: string; available: boolean }>("POST", path + "/availability", ama, taken));
  assert.equal(availability.available, false);
  assert.equal(availability.alternative, request.slug);
  refused(await api("POST", path, ama, taken), 409);
  assert.equal(writes.length, 0);
  type View = { sites: { slug: string; name: string; hosting?: { state: string; stagingUrl: string }; siteUrl?: string }[] };
  const create = data(await api<View>("POST", path, ama, request));
  assert.equal(create.sites.at(-1)?.hosting?.state, "failed");
  assert.doesNotMatch(JSON.stringify(create), /vercel-only|github-only|staging-master|lease/);
  assert.equal(writes.filter(w => w.path.endsWith("/generate")).length, 1);
  assert.equal(writes[0].body.private, false);
  const retry = path + "/example-2/provision";
  refused(await api("POST", retry, hannah, { confirm: true }), 403);
  projects.get("prj_1")!.link.repoId = 24;
  const count = writes.length;
  assert.equal(data(await api<View>("POST", retry, ama, { confirm: true })).sites.at(-1)?.hosting?.state, "failed");
  assert.equal(writes.length, count);
  projects.get("prj_1")!.link.repoId = 42;
  const preflight = data(await api<View>("POST", retry, ama, { confirm: true })).sites.at(-1)!;
  assert.equal(preflight.hosting?.state, "failed");
  assert.equal(writes.filter(w => w.path.endsWith("/deployments")).length, 0);
  const interrupted = data(await api<View>("POST", retry, ama, { confirm: true })).sites.at(-1)!;
  assert.equal(interrupted.hosting?.state, "failed");
  const done = data(await api<View>("POST", retry, ama, { confirm: true })).sites.at(-1)!;
  assert.equal(done.name, "New Website");
  assert.equal(settingsAtFirstBuild, 1);
  assert.equal(done.hosting?.state, "ready");
  assert.equal(done.siteUrl, "https://example-2.vercel.app");
  assert.equal(done.hosting?.stagingUrl, "https://example-2-staging.vercel.app");
  assert.equal(writes.filter(w => w.path === "/v11/projects").length, 2);
  assert.equal(writes.filter(w => w.path.endsWith("/deployments")).length, 2);
  assert.equal(writes.filter(w => w.path.endsWith("/generate")).length, 1);
  const secrets = writes.filter(w => w.body.key === "STAGING_CONTENT_SECRET");
  assert.ok(secrets.length && secrets.every(w => w.path.includes("prj_1") && w.body.type === "sensitive" && JSON.stringify(w.body.target) === '["production"]'));
  assert.doesNotMatch(JSON.stringify(writes), /vercel-only|github-only|staging-master/);
  refused(await api("POST", retry, ama, { confirm: true }), 409);
  refused(await api("POST", path, ama, request), 409);
  const current = (await loadAgency()).doc.hosting!["cedar-house/example-2"];
  await assert.rejects(checkBuild(current, "dpl_stage", "different"), { status: 409 });
  await checkBuild(current, "dpl_stage", "reviewed");
  await assert.rejects(checkBuild(current, "dpl_recovered", "reviewed"), { status: 503 });
  const ambiguous = data(await api<View>("POST", path, ama, { ...request, slug: "ambiguous" })).sites.at(-1)!;
  assert.equal(ambiguous.hosting?.state, "reconcile");
  const unproven = data(await api<View>("POST", path + "/ambiguous/provision", ama, { confirm: true })).sites.at(-1)!;
  assert.equal(unproven.hosting?.state, "reconcile");
  assert.equal(writes.filter(w => w.path.endsWith("/generate")).length, 2);
  const beforeDrift = writes.length;
  setDataStoreForTests(undefined);
  const scope = { workspace: "cedar-house", site: "example-2", token: ama, method: "POST" };
  refused(await call(publish, { ...scope, site: "ambiguous", body: { reviewed: [] } }), 400, "invalid_destination");
  projects.get("prj_1")!.link.productionBranch = "other";
  await assert.rejects(checkBuild(current, "dpl_stage", "reviewed"), { status: 503 });
  refused(await call(publish, { ...scope, body: { target: "staging", reviewed: [] } }), 409);
  projects.get("prj_0")!.link.repoId = 52;
  refused(await call(publish, { ...scope, body: { target: "production", reviewed: [] } }), 503);
  refused(await call(domains, { ...scope, path: "domains", body: { name: "other.example.org" } }), 503);
  assert.equal(writes.length, beforeDrift);
  setEnv(t, { SOURCE_REPO_VISIBILITY: "private" });
  const next = data(await api<View>("POST", path, ama, { ...request, slug: "private-site", visibility: "private" }));
  assert.equal(next.sites.at(-1)?.hosting?.state, "ready");
  assert.equal(writes.filter(w => w.path.endsWith("/generate")).at(-1)?.body.private, true);
});

test("hosted MCP sends its instructions to the agent", async (t) => {
  await useAgency(t, await fixtureAgency());
  let status: number | undefined;
  let text = "";
  const response = {
    setHeader() { return this; },
    status(code: number) { status = code; return this; },
    end(body: string) { text = body; return this; }
  };
  await mcp({
    method: "POST", query: {},
    headers: { authorization: `Bearer ${tokenFor(P.ama)}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } }
  } as unknown as VercelRequest, response as unknown as VercelResponse);
  assert.equal(status, 200, text);
  assert.match(JSON.parse(text).result.instructions, /Source manages website content/);
});

test("an agency administrator can manage a large collection schema without a plan quota", async t => {
  await useAgency(t);
  setEnv(t, { SOURCE_SHARED_CMS: "1" });
  const path = "workspaces/cedar-house/sites/journal/schema";
  const definitions = Array.from({ length: 32 }, (_, i) => ({
    id: `custom-section-${i}`, label: `Section ${i}`,
    fields: Array.from({ length: 48 }, (_, j) => ({ key: `line${j}`, label: `Line ${j}`, type: "text" }))
  }));
  assert.ok(JSON.stringify(definitions).length > 65536);
  data(await api("PATCH", path, ama, { expectedVersion: 0, collections: definitions }));
  assert.deepEqual(data(await api("GET", path, ama)), { version: 1, collections: definitions });
  refused(await api("PATCH", path, ama, { expectedVersion: 0, collections: definitions }), 409);
});
