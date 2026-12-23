import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { signSessionToken } from "../../domains/auth/server/index.js";
import type { AgencyDocument, SiteHosting, WorkspaceView } from "../../domains/agency/index.js";
import { SAMPLE_PEOPLE as P, sampleAgency } from "../../domains/agency/sample.js";
import agency from "../../routes/cms/agency/[...path].js";
import type { ApiResponse } from "../http.js";
import { withWorkspace, workspaceEnv } from "../workspaces.js";
import { loadAgency, mutateAgency, setAgencyStoreForTests } from "./service.js";
import { MemoryAgencyStore } from "./store.js";

const SECRET = "fixture-auth-secret";
const tokenFor = (person: { id: string; email: string; name: string }) =>
  signSessionToken({ sub: person.id, email: person.email, name: person.name, scope: "cms", ttlSeconds: 3600 }, SECRET).token;
const ama = tokenFor(P.ama);
const hannah = tokenFor(P.hannah);
const daniel = tokenFor(P.daniel);

type Hosting = { state: string; step: string; stagingUrl?: string; productionUrl?: string; problem?: { provider: string; message: string } };
type View = Omit<WorkspaceView, "sites"> & { sites: (WorkspaceView["sites"][number] & { hosting?: Hosting })[] };
type Result = { status?: number; body?: ApiResponse<View> };

async function api(method: string, path: string, token: string, body?: unknown): Promise<Result> {
  const result: Result = {};
  const response = {
    setHeader() { return this; },
    status(code: number) { result.status = code; return this; },
    json(value: ApiResponse<View>) { result.body = structuredClone(value); return this; },
    end() { return this; }
  };
  await agency({ method, headers: { authorization: `Bearer ${token}` }, query: { path: path.split("/") }, body } as unknown as VercelRequest,
    response as unknown as VercelResponse);
  return result;
}

function data({ status, body }: Result): View {
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(body?.ok);
  return body.data;
}

function refused({ status, body }: Result, expected: number, code?: string) {
  assert.equal(status, expected, JSON.stringify(body));
  assert.ok(body && !body.ok);
  if (code) assert.equal(body.error.code, code);
  return body.error;
}

function setup(t: TestContext, env: Record<string, string> = {}, doc = sampleAgency()) {
  const previous = process.env;
  process.env = { PATH: previous.PATH, NODE_ENV: "test", AGENCY_STORE: "memory", AUTH_SECRET: SECRET, CMS_AUTH_MODE: "env", ...env };
  setAgencyStoreForTests(new MemoryAgencyStore(doc));
  t.after(() => {
    setAgencyStoreForTests(undefined);
    process.env = previous;
  });
}

const sites = "workspaces/cedar-house/sites";
const hosted = {
  SOURCE_MANAGED_SITES: "1", SOURCE_SHARED_CMS: "1", SOURCE_GITHUB_TOKEN: "github-token-value",
  SOURCE_GITHUB_ORG: "Studio", SOURCE_WEB_TEMPLATE: "template", SOURCE_VERCEL_TOKEN: "vercel-token-value",
  SOURCE_VERCEL_TEAM_ID: "team_example", SOURCE_REPO_VISIBILITY: "private",
  SOURCE_API_ORIGIN: "https://api.example.org", R2_PUBLIC_ORIGIN: "https://media.example.org",
  SOURCE_STAGING_KEY: "staging-master-key-for-fixtures-only"
};
const secrets = /github-token-value|vercel-token-value|r2-token-value|staging-master|provider-private/;

type Kind = "repo" | "production" | "staging";
type Repo = Record<string, unknown> & { id: number; full_name: string; commits: number };
type Project = Record<string, unknown> & { id: string; name: string; domains: { name: string; verified: boolean }[] };

/** GitHub and Vercel as documented, with one write that can go wrong. */
function providers(t: TestContext) {
  const state = {
    repos: new Map<string, Repo>(), projects: new Map<string, Project>(), creates: [] as string[],
    /** `lost`: created, but the reply never arrives. `dropped`: never created. A number: refused with that status. */
    fail: undefined as { on: Kind; how: "lost" | "dropped" | number } | undefined,
    reads: undefined as { host: string; status: number } | undefined,
    bucket: undefined as string | undefined,
    env: [] as { project: string; key: string; value: string; type: string; target: string[] }[], failEnv: undefined as string | undefined
  };
  const missing = () => Response.json({ message: "provider-private" }, { status: 404 });
  const rejected = (status: number) => Response.json({ error: { message: "provider-private github-token-value vercel-token-value" } }, { status });
  function write<T>(kind: Kind, create: () => T): Response {
    state.creates.push(kind);
    const how = state.fail?.on === kind ? state.fail.how : undefined;
    if (typeof how === "number") return rejected(how);
    if (how === "dropped") throw new Error("socket closed github-token-value");
    const created = create();
    if (how === "lost") throw new Error("socket closed vercel-token-value");
    return Response.json(created, { status: 201 });
  }
  t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit) => {
    const { hostname, pathname } = new URL(input);
    if (hostname.endsWith(".vercel.app")) return new Response(null, { status: 404, headers: { "x-vercel-error": "DEPLOYMENT_NOT_FOUND" } });
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (!body && state.reads?.host === hostname) return rejected(state.reads.status);
    if (hostname === "api.cloudflare.com") {
      return state.bucket === undefined ? missing() : Response.json({ result: { name: "bucket", creation_date: state.bucket } });
    }
    if (hostname === "api.github.com") {
      if (pathname === "/repos/Studio/template") return Response.json({ full_name: "Studio/template", is_template: true, default_branch: "main" });
      if (pathname.endsWith("/generate")) {
        return write("repo", () => {
          const repo: Repo = {
            id: 100 + state.repos.size, full_name: "Studio/" + body.name, owner: { login: "Studio" }, private: body.private,
            visibility: body.private ? "private" : "public", fork: false, default_branch: "main",
            template_repository: { full_name: "Studio/template" }, created_at: new Date().toISOString(), commits: 1
          };
          state.repos.set(body.name, repo);
          return repo;
        });
      }
      const [, , , name, rest] = pathname.split("/");
      const repo = state.repos.get(name);
      if (!repo) return missing();
      if (rest === "commits") return Response.json(Array.from({ length: Math.min(repo.commits, 2) }, () => ({})));
      return Response.json(repo);
    }
    assert.equal(hostname, "api.vercel.com");
    if (pathname === "/v11/projects") {
      return write(body.name.endsWith("-staging") ? "staging" : "production", () => {
        const repo = body.gitRepository.repo.split("/")[1];
        const project: Project = {
          id: "prj_" + (state.projects.size + 1), name: body.name, accountId: "team_example", createdAt: Date.now(),
          framework: body.framework, installCommand: body.installCommand, domains: [{ name: body.name + ".vercel.app", verified: true }],
          link: { type: "github", org: "Studio", repo, repoId: state.repos.get(repo)!.id, productionBranch: "main" }
        };
        state.projects.set(body.name, project);
        return project;
      });
    }
    if (pathname === "/v13/deployments") return Response.json({ id: "dpl_" + state.creates.length, projectId: body.project });
    if (pathname === "/v6/deployments") return Response.json({ deployments: [] });
    const [, , , id, rest] = pathname.split("/");
    const project = [...state.projects.values()].find(p => p.id === id || p.name === id);
    if (!project) return missing();
    if (rest === "env") {
      state.env.push({ project: project.name, ...body });
      return body.key === state.failEnv ? rejected(400) : Response.json({ created: true });
    }
    if (rest === "domains") return Response.json({ domains: project.domains });
    return Response.json(project);
  });
  return state;
}

const request = { name: "Launch", slug: "launch", visibility: "private", confirm: true };
const launch = (view: View) => view.sites.find(({ slug }) => slug === "launch")!.hosting!;
const retry = async () => launch(data(await api("POST", sites + "/launch/provision", ama, { confirm: true })));
const binding = async () => (await loadAgency({ fresh: true })).doc.hosting!["cedar-house/launch"];
const patchBinding = (patch: (host: SiteHosting, doc: AgencyDocument) => void) =>
  mutateAgency((doc) => patch(doc.hosting!["cedar-house/launch"], doc), P.ama.id, undefined);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

test("site routes rename, archive, restore and duplicate for the people allowed to", async t => {
  setup(t);
  const journal = sites + "/journal";
  refused(await api("PATCH", journal, daniel, { name: "News" }), 403, "forbidden");
  const renamed = data(await api("PATCH", journal, hannah, { name: "News", siteUrl: "https://news.example", slug: "ignored" }));
  assert.deepEqual(renamed.sites.find(({ slug }) => slug === "journal"),
    { slug: "journal", name: "News", projectKey: "journal", siteUrl: "https://news.example" });
  refused(await api("DELETE", journal, daniel), 403, "forbidden");
  const archived = data(await api("DELETE", journal, hannah));
  assert.equal(archived.archivedSites?.[0].name, "News");
  refused(await api("PATCH", journal, hannah, { name: "Hidden" }), 404, "not_found");
  refused(await api("POST", journal + "/duplicate", ama, { name: "Copy", slug: "copy" }), 404, "not_found");
  refused(await api("POST", journal + "/restore", daniel, {}), 403, "forbidden");
  assert.equal(data(await api("GET", "workspaces/cedar-house", daniel)).archivedSites, undefined);
  const restored = data(await api("POST", journal + "/restore", hannah, {}));
  assert.deepEqual(restored.sites.find(({ slug }) => slug === "journal"), renamed.sites.find(({ slug }) => slug === "journal"));
  refused(await api("POST", journal + "/restore", hannah, {}), 404, "not_found");
  refused(await api("POST", journal + "/duplicate", hannah, { name: "Copy", slug: "copy" }), 403, "forbidden");
  const copied = data(await api("POST", journal + "/duplicate", ama, { name: "Copy", slug: "copy" }));
  assert.deepEqual(copied.sites.at(-1), { slug: "copy", name: "Copy", projectKey: "copy" });
});

test("a shop is archived in one step, and its workspace is deleted only once every shop is closed and settled", async t => {
  const database = "https://database.example.test";
  const prefix = "WORKSPACE_CEDAR_HOUSE__SITE_SHOP_";
  setup(t, { [prefix + "SUPABASE_URL"]: database, [prefix + "SUPABASE_SERVICE_ROLE_KEY"]: "database-fixture" });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-22T08:00:00.000Z") });
  type Row = { status: string; recovery_issue: string | null; payable_until: string | null; created_at: string };
  let found: Row[] | { status: number; code: string } = [];
  const row = (status: string, recovery_issue: string | null = null, payable_until: string | null = null): Row =>
    ({ status, recovery_issue, payable_until, created_at: new Date().toISOString() });
  let products = 1;
  t.mock.method(globalThis, "fetch", async (input: URL | string) => {
    const url = new URL(input);
    assert.equal(url.origin, database);
    if (!url.pathname.endsWith("/finance_checkout_attempts")) {
      return Response.json([], { headers: { "Content-Range": `*/${url.pathname.endsWith("/products") ? products : 0}` } });
    }
    if (!Array.isArray(found)) return Response.json({ code: found.code, message: "fixture" }, { status: found.status });
    assert.equal(url.searchParams.get("site_key"), "eq.cedar-house/shop");
    assert.equal(url.searchParams.get("or"),
      `(status.eq.reserved,status.eq.pending,recovery_issue.not.is.null,payable_until.not.lte.${new Date().toISOString()})`);
    return Response.json(found, { headers: { "Content-Range": `0-0/${found.length}` } });
  });
  const shop = sites + "/shop";
  const archive = () => api("DELETE", shop, hannah);
  const restore = async () => data(await api("POST", shop + "/restore", hannah, {}));
  const remove = () => api("DELETE", "workspaces/cedar-house", ama);
  const stored = async () => (await loadAgency({ fresh: true })).doc.workspaces.find(({ key }) => key === "cedar-house")!
    .sites.find(({ slug }) => slug === "shop")!;
  const unsettled = async (attempt: () => Promise<Result>) => refused(await attempt(), 409, "payments_unsettled").message;

  // The other sites have no database, so they never had a shop.
  data(await api("DELETE", sites + "/journal", hannah));
  assert.equal(refused(await remove(), 409, "shop_active").message, "Archive Shop first. Then wait a minute and try again.");

  // Only what a person has to do keeps a shop from being archived. Open payments settle afterwards.
  const page = row("expired", null, new Date(Date.now() + 40 * 60_000).toISOString());
  const late = "Money arrived for 1 checkout on Shop after it ended. Check it at the top of Orders, then mark it as handled.";
  const cases: [Row[], string][] = [
    [[row("expired", "late_payment"), row("pending")], late],
    [[page, row("reserved")],
      "1 payment on Shop was closed, but the customer’s payment page may still be open. Wait up to 40 minutes, then try again."],
    [[page, page, row("failed", "mismatch"), row("expired", "credentials"), row("pending")],
      "Money arrived for 2 checkouts on Shop after they ended. Check them at the top of Orders, then mark them as handled. " +
      "2 payments on Shop were closed, but the customers’ payment pages may still be open. Wait up to 40 minutes, then try again."]
  ];
  for (const [rows, message] of cases) {
    found = rows;
    assert.equal(await unsettled(archive), message);
  }
  found = { status: 500, code: "XX000" };
  refused(await archive(), 503, "payment_attempts_unavailable");
  found = [row("reserved"), row("pending", "unavailable")];
  refused(await api("DELETE", shop, daniel), 403, "forbidden");
  const before = await stored();
  data(await archive());
  await restore();
  assert.deepEqual(await stored(), before, "the shop comes back as it was, still selling");
  refused(await remove(), 409, "shop_active");
  data(await archive());

  // Deleting waits for all of it: nothing settles a payment once the workspace is gone.
  assert.match(refused(await remove(), 409, "shop_closing").message, /^Shop was archived less than a minute ago\. Wait a minute /);
  t.mock.timers.tick(59_000);
  refused(await remove(), 409, "shop_closing");
  t.mock.timers.tick(1000);
  assert.equal(await unsettled(remove), "2 payments are still open on Shop. Wait for them to finish.");
  found = [page];
  assert.match(await unsettled(remove), /Wait up to 39 minutes, then try again\.$/);
  // Nobody can open an archived site, so it has to come back once a person is needed.
  found = [row("expired", "late_payment")];
  assert.equal(await unsettled(remove), late + " Shop is archived, so restore it first.");
  found = [row("pending")];
  t.mock.timers.tick(2 * 60 * 60_000);
  assert.equal(await unsettled(remove),
    "1 payment is still open on Shop. Wait for it to finish, or check it at the top of Orders. Shop is archived, so restore it first.");
  found = { status: 500, code: "XX000" };
  refused(await remove(), 503, "payment_attempts_unavailable");

  // A shop that is switched off is closed too, and archiving it doesn't start another minute.
  await restore();
  found = [];
  products = 0;
  const sell = async (features: string[]) => assert.equal((await api("PATCH", shop + "/features", hannah, { features })).status, 200);
  await sell(["forms"]);
  const { shopOffAt } = await stored();
  assert.equal(shopOffAt, new Date().toISOString());
  assert.match(refused(await remove(), 409, "shop_closing").message, /^The shop on Shop was turned off less than a minute ago\./);
  t.mock.timers.tick(59_000);
  await sell([]);
  assert.equal((await stored()).shopOffAt, shopOffAt, "another change keeps the original time");
  refused(await remove(), 409, "shop_closing");
  t.mock.timers.tick(1000);
  found = [row("pending")];
  assert.equal(await unsettled(remove), "1 payment is still open on Shop. Wait for it to finish, or check it at the top of Orders.");
  data(await archive());
  // A database whose payment tables were never installed has no payments.
  found = { status: 404, code: "PGRST205" };
  assert.equal((await remove()).status, 200);
});

test("duplicating a managed site sets up its own hosting with the copied settings", async t => {
  const doc = sampleAgency();
  const source = Object.assign(doc.workspaces[0].sites.find(({ slug }) => slug === "journal")!, {
    collections: [{ id: "custom-shows", label: "Shows", fields: [] }], schemaVersion: 2, features: ["analytics"],
    config: { version: 1, email: { from: "news@cedar.example" } }
  });
  setup(t, hosted, doc);
  const state = providers(t);
  const duplicate = sites + "/journal/duplicate";
  refused(await api("POST", duplicate, hannah, request), 403, "forbidden");
  refused(await api("POST", duplicate, ama, { ...request, confirm: undefined }), 422);
  assert.deepEqual(state.creates, []);
  assert.equal(launch(data(await api("POST", duplicate, ama, request))).state, "ready");
  assert.deepEqual(state.creates, ["repo", "production", "staging"]);
  const stored = (await loadAgency()).doc.workspaces[0].sites.find(({ slug }) => slug === "launch")!;
  assert.deepEqual(stored.collections, source.collections);
  assert.deepEqual(stored.config, source.config);
  refused(await api("PATCH", sites + "/launch", hannah, { siteUrl: "https://launch.example" }), 422, "address_managed");
  // The hosting binding waits with an archived site and returns with it.
  const before = await binding();
  data(await api("DELETE", sites + "/launch", hannah));
  refused(await api("POST", sites + "/launch/provision", ama, { confirm: true }), 409);
  assert.equal(launch(data(await api("POST", sites + "/launch/restore", ama, {}))).state, "ready");
  assert.deepEqual(await binding(), before);
});

for (const kind of ["repo", "production", "staging"] as const) {
  test(`a lost ${kind} reply is recovered from Retry without creating it twice`, async t => {
    setup(t, hosted);
    const state = providers(t);
    state.fail = { on: kind, how: "lost" };
    const stopped = launch(data(await api("POST", sites, ama, request)));
    assert.equal(stopped.state, "reconcile");
    assert.equal(stopped.problem?.provider, kind === "repo" ? "github" : "vercel");
    assert.ok((await binding()).pending?.startedAt);
    state.fail = undefined;
    const done = await retry();
    assert.equal(done.state, "ready");
    assert.equal(done.problem, undefined);
    assert.deepEqual(state.creates, ["repo", "production", "staging"]);
  });

  test(`a ${kind} request that never arrived is sent again once it can't still be running`, async t => {
    setup(t, hosted);
    const state = providers(t);
    state.fail = { on: kind, how: "dropped" };
    data(await api("POST", sites, ama, request));
    state.fail = undefined;
    const waiting = await retry();
    assert.equal(waiting.state, "reconcile");
    assert.match(waiting.problem!.message, /Wait a minute/);
    assert.equal(state.creates.filter(entry => entry === kind).length, 1);
    await patchBinding(host => { host.pending!.startedAt = ago(2); });
    assert.equal((await retry()).state, "ready");
    assert.equal(state.creates.filter(entry => entry === kind).length, 2);
  });

  test(`an existing ${kind} without a recorded start is never adopted`, async t => {
    setup(t, hosted);
    const state = providers(t);
    state.fail = { on: kind, how: "lost" };
    data(await api("POST", sites, ama, request));
    state.fail = undefined;
    await patchBinding(host => { delete host.pending!.startedAt; });
    const refusal = await retry();
    assert.equal(refusal.state, "reconcile");
    assert.match(refusal.problem!.message, /no recorded start time.*Check who owns it/);
    // Once a person has cleared the name, setup continues by itself.
    if (kind === "repo") state.repos.clear();
    else state.projects.delete(kind === "staging" ? "launch-staging" : "launch");
    assert.equal((await retry()).state, "ready");
  });
}

const minutes = (value: number) => new Date(Date.now() + value * 60_000);
const repositoryLookalikes: [string, Partial<Repo>, RegExp][] = [
  ["from another template", { template_repository: { full_name: "Studio/other" } }, /template/],
  ["not from a template", { template_repository: null }, /template/],
  ["with an unreported template", { template_repository: undefined }, /template/],
  ["that is a fork", { fork: true }, /template/],
  ["of another owner", { owner: { login: "Someone" } }, /owner/],
  ["under another name", { full_name: "Studio/renamed" }, /owner or name/],
  ["with another visibility", { private: false, visibility: "public" }, /visibility/],
  ["visible inside the enterprise", { visibility: "internal" }, /visibility/],
  ["older than the attempt", { created_at: minutes(-3).toISOString() }, /during this attempt/],
  ["newer than the attempt", { created_at: minutes(6).toISOString() }, /during this attempt/],
  ["without a creation date", { created_at: undefined }, /during this attempt/],
  ["with someone else's commits", { commits: 2 }, /commits/]
];

test("a repository that only looks like ours is refused", async t => {
  setup(t, hosted);
  const state = providers(t);
  state.fail = { on: "repo", how: "lost" };
  data(await api("POST", sites, ama, request));
  state.fail = undefined;
  const original = state.repos.get("launch")!;
  for (const [label, change, reason] of repositoryLookalikes) {
    state.repos.set("launch", { ...original, ...change } as Repo);
    const refusal = await retry();
    assert.equal(refusal.state, "reconcile", label);
    assert.equal(refusal.problem?.provider, "github", label);
    assert.match(refusal.problem!.message, reason, label);
    assert.equal((await binding()).repoId, undefined, label);
  }
  // An unfinished copy isn't proof either way.
  state.repos.set("launch", { ...original, commits: 0 });
  assert.match((await retry()).problem!.message, /still copying/);
  assert.deepEqual(state.creates, ["repo"]);
  state.repos.set("launch", original);
  assert.equal((await retry()).state, "ready");
});

const link = { type: "github", org: "Studio", repo: "launch", repoId: 100, productionBranch: "main" };
const projectLookalikes: [string, Partial<Project>, RegExp][] = [
  ["of another team", { accountId: "team_other" }, /another team/],
  ["under another name", { name: "launch-old" }, /name is different/],
  ["without a repository", { link: undefined }, /connected/],
  ["linked to another repository", { link: { ...link, repo: "other" } }, /connected/],
  ["linked to a replaced repository", { link: { ...link, repoId: 7 } }, /connected/],
  ["linked to another organization", { link: { ...link, org: "Someone" } }, /connected/],
  ["deploying another branch", { link: { ...link, productionBranch: "dev" } }, /connected/],
  ["with other build settings", { installCommand: null }, /build settings/],
  ["older than the attempt", { createdAt: minutes(-3).getTime() }, /during this attempt/],
  ["newer than the attempt", { createdAt: minutes(6).getTime() }, /during this attempt/],
  ["without a creation date", { createdAt: undefined }, /during this attempt/],
  ["serving a real domain", { domains: [{ name: "client.example", verified: true }] }, /another domain/]
];

for (const kind of ["production", "staging"] as const) {
  test(`a ${kind} project that only looks like ours is refused`, async t => {
    setup(t, hosted);
    const state = providers(t);
    const name = kind === "staging" ? "launch-staging" : "launch";
    state.fail = { on: kind, how: "lost" };
    data(await api("POST", sites, ama, request));
    state.fail = undefined;
    const creates = state.creates.length;
    const original = state.projects.get(name)!;
    for (const [label, change, reason] of projectLookalikes) {
      // The provider answers a lookup by name with whatever holds that name.
      state.projects.set(name, { ...original, ...change } as Project);
      if (change.name) {
        t.mock.method(state.projects, "values", () => [{ ...original, ...change, id: name }].values(), { times: 1 });
      }
      const refusal = await retry();
      assert.equal(refusal.state, "reconcile", label);
      assert.equal(refusal.problem?.provider, "vercel", label);
      assert.match(refusal.problem!.message, reason, label);
      assert.equal((await binding())[kind === "staging" ? "stagingId" : "productionId"], undefined, label);
    }
    assert.equal(state.creates.length, creates);
    state.projects.set(name, original);
    assert.equal((await retry()).state, "ready");
  });
}

test("a resource recorded for another site is refused even when everything else matches", async t => {
  setup(t, hosted);
  const state = providers(t);
  state.fail = { on: "repo", how: "lost" };
  data(await api("POST", sites, ama, request));
  state.fail = undefined;
  await patchBinding((host, doc) => { doc.hosting!["northline-goods/shop"] = { ...host, repo: "other", state: "ready", repoId: 100, pending: undefined }; });
  const refusal = await retry();
  assert.match(refusal.problem!.message, /belongs to another site/);
  assert.equal((await binding()).repoId, undefined);
});

test("a name taken between two attempts is refused rather than claimed", async t => {
  setup(t, hosted);
  const state = providers(t);
  state.fail = { on: "repo", how: 422 };
  const first = launch(data(await api("POST", sites, ama, request)));
  assert.equal(first.state, "failed");
  assert.match(first.problem!.message, /name may already be used/);
  assert.equal((await binding()).pending, undefined);
  state.fail = undefined;
  state.repos.set("launch", { id: 5, full_name: "Studio/launch", owner: { login: "Studio" }, private: true, visibility: "private", fork: false,
    default_branch: "main", template_repository: { full_name: "Studio/template" }, created_at: new Date().toISOString(), commits: 1 });
  const second = await retry();
  assert.equal(second.state, "failed");
  assert.match(second.problem!.message, /there before this attempt/);
  assert.deepEqual(state.creates, ["repo"]);
});

test("a build request that Vercel never received is sent again", async t => {
  setup(t, hosted);
  const state = providers(t);
  data(await api("POST", sites, ama, request));
  await patchBinding(host => {
    Object.assign(host, { state: "failed", step: "deploy", productionBuild: undefined, pending: { kind: "productionBuild", token: "lost", startedAt: ago(2) } });
  });
  assert.equal((await retry()).state, "ready");
  assert.ok((await binding()).productionBuild);
  assert.equal(state.creates.length, 3);
});

test("setup problems name the provider and the fix, only to agency administrators, and never leak provider text", async t => {
  setup(t, hosted);
  const state = providers(t);
  const cases: [Kind, number, string, RegExp][] = [
    ["repo", 401, "github", /SOURCE_GITHUB_TOKEN/],
    ["repo", 403, "github", /refused access/],
    ["repo", 429, "github", /limiting requests/],
    ["repo", 502, "github", /having problems/],
    ["production", 400, "vercel", /Vercel’s GitHub app/],
    ["production", 401, "vercel", /SOURCE_VERCEL_TOKEN/],
    ["production", 402, "vercel", /payment method/],
    ["production", 409, "vercel", /name is free/]
  ];
  for (const [on, status, provider, message] of cases) {
    setAgencyStoreForTests(new MemoryAgencyStore(sampleAgency()));
    state.repos.clear();
    state.projects.clear();
    state.fail = { on, how: status };
    const view = data(await api("POST", sites, ama, request));
    const host = launch(view);
    assert.equal(host.state, status === 502 ? "reconcile" : "failed", String(status));
    assert.equal(host.problem?.provider, provider);
    assert.match(host.problem!.message, message);
    assert.doesNotMatch(JSON.stringify(view), secrets);
    assert.doesNotMatch(JSON.stringify((await loadAgency()).doc.hosting), secrets);
    const client = data(await api("GET", "workspaces/cedar-house", hannah)).sites.find(({ slug }) => slug === "launch")!;
    assert.equal(client.hosting, undefined);
  }
  state.fail = undefined;
  const check = () => api("POST", sites + "/availability", ama, { slug: "another" });
  for (const [host, provider, name] of [["api.github.com", "github", "GitHub"], ["api.vercel.com", "vercel", "Vercel"]]) {
    state.reads = { host, status: 401 };
    const error = refused(await check(), 503, "hosting_unavailable");
    assert.match(error.message, new RegExp("^" + name));
    assert.deepEqual(error.details, { provider });
    assert.doesNotMatch(JSON.stringify(error), secrets);
  }
  Object.assign(process.env, { R2_SITE_DOMAIN: "example.org", R2_SITE_TOKEN: "r2-token-value", R2_ACCOUNT_ID: "c".repeat(32) });
  state.reads = { host: "api.cloudflare.com", status: 403 };
  const storage = refused(await check(), 503, "hosting_unavailable");
  assert.match(storage.message, /^Cloudflare/);
  assert.deepEqual(storage.details, { provider: "cloudflare" });
  assert.doesNotMatch(JSON.stringify(storage), secrets);
});

test("a storage bucket that was there before the site is refused", async t => {
  setup(t, { ...hosted, R2_SITE_DOMAIN: "example.org", R2_SITE_TOKEN: "r2-token-value", R2_ACCOUNT_ID: "c".repeat(32) });
  const state = providers(t);
  state.fail = { on: "production", how: 503 };
  data(await api("POST", sites, ama, request));
  state.fail = undefined;
  await patchBinding(host => { host.pending!.startedAt = ago(2); });
  for (const created of [ago(60), ""]) {
    state.bucket = created;
    const refusal = await retry();
    assert.equal(refusal.state, "failed");
    assert.equal(refusal.problem?.provider, "cloudflare");
    assert.match(refusal.problem!.message, /there before the site/);
  }
  // A new bucket passes the ownership check. This fixture has no R2 zone, so storage setup itself then stops.
  state.bucket = new Date().toISOString();
  assert.match((await retry()).problem!.message, /couldn’t be set up/);
});

test("only a site's production website gets its payment key, and the API reads the same one", async t => {
  setup(t, hosted);
  const state = providers(t);
  assert.equal(launch(data(await api("POST", sites, ama, request))).state, "ready");
  assert.equal(launch(data(await api("POST", sites, ama, { ...request, slug: "launch-two" }))).state, "ready");
  const saved = state.env.filter(({ key }) => key === "PAYMENT_SITE_SECRET");
  assert.deepEqual(saved.map(({ project, type, target }) => ({ project, type, target })),
    ["launch", "launch-two"].map(project => ({ project, type: "sensitive", target: ["production"] })));
  Object.assign(process.env, { AGENCY_SUPABASE_URL: "https://agency.example.test", AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture" });
  const read = (site: string) => withWorkspace({ headers: { "x-workspace": "cedar-house", "x-site": site } }, true,
    () => workspaceEnv("PAYMENT_SITE_SECRET"), true);
  assert.deepEqual([await read("launch"), await read("launch-two")], saved.map(({ value }) => value));
  const values = new Set([...saved, ...state.env.filter(({ key }) => key === "STAGING_CONTENT_SECRET")].map(({ value }) => value));
  assert.equal(values.size, 4, "every key is different");
  assert.ok([...values].every(value => /^[0-9a-f]{64}$/.test(value)));
  // A binding to another Vercel team is not trusted for its key either.
  process.env.SOURCE_VERCEL_TEAM_ID = "team_other";
  assert.equal(await read("launch"), undefined);
});

test("new sites can install the private SDK package only when the server has a token for it", async t => {
  setup(t, hosted);
  const state = providers(t);
  const token = "ghp_packagesFixture123";
  const start = async () => {
    setAgencyStoreForTests(new MemoryAgencyStore(sampleAgency()));
    state.repos.clear();
    state.projects.clear();
    state.env = [];
    const view = data(await api("POST", sites, ama, request));
    assert.doesNotMatch(JSON.stringify(view) + JSON.stringify((await loadAgency({ fresh: true })).doc), /packagesFixture/);
    return launch(view);
  };
  const saved = () => state.env.filter(({ key }) => key === "NPM_RC");
  for (const unset of [undefined, " "]) {
    if (unset) process.env.SOURCE_PACKAGES_TOKEN = unset;
    assert.equal((await start()).state, "ready");
    assert.deepEqual(saved(), []);
  }
  process.env.SOURCE_PACKAGES_TOKEN = token + "\n";
  assert.equal((await start()).state, "ready");
  const value = "registry=https://registry.npmjs.org\n@three-acts:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:_authToken=" + token;
  assert.deepEqual(saved(), ["launch", "launch-staging"].map(project =>
    ({ project, key: "NPM_RC", value, type: "sensitive", target: ["production", "preview"] })));
  state.failEnv = "NPM_RC";
  assert.equal((await start()).problem?.provider, "vercel");
  state.failEnv = undefined;
  process.env.SOURCE_PACKAGES_TOKEN = token + "\nregistry=https://elsewhere.example";
  const malformed = await start();
  assert.match(malformed.problem!.message, /SOURCE_PACKAGES_TOKEN/);
  assert.deepEqual(saved(), []);
});
