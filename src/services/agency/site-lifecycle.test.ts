import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { signSessionToken } from "../../domains/auth/server/index.js";
import type { WorkspaceView } from "../../domains/agency/index.js";
import { SAMPLE_PEOPLE as P, sampleAgency } from "../../domains/agency/sample.js";
import agency from "../../routes/cms/agency/[...path].js";
import type { ApiResponse } from "../http.js";
import { setAgencyStoreForTests } from "./service.js";
import { MemoryAgencyStore } from "./store.js";

const SECRET = "fixture-auth-secret";
const tokenFor = (person: { id: string; email: string; name: string }) =>
  signSessionToken({ sub: person.id, email: person.email, name: person.name, scope: "cms", ttlSeconds: 3600 }, SECRET).token;
const ama = tokenFor(P.ama);
const hannah = tokenFor(P.hannah);
const daniel = tokenFor(P.daniel);

type View = WorkspaceView;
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

function setup(t: TestContext) {
  const previous = process.env;
  process.env = { PATH: previous.PATH, NODE_ENV: "test", AGENCY_STORE: "memory", AUTH_SECRET: SECRET, CMS_AUTH_MODE: "env" };
  setAgencyStoreForTests(new MemoryAgencyStore(sampleAgency()));
  t.after(() => {
    setAgencyStoreForTests(undefined);
    process.env = previous;
  });
}

const sites = "workspaces/cedar-house/sites";
test("site routes rename, archive and restore for the people allowed to", async t => {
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
  refused(await api("POST", journal + "/restore", daniel, {}), 403, "forbidden");
  assert.equal(data(await api("GET", "workspaces/cedar-house", daniel)).archivedSites, undefined);
  const restored = data(await api("POST", journal + "/restore", hannah, {}));
  assert.deepEqual(restored.sites.find(({ slug }) => slug === "journal"), renamed.sites.find(({ slug }) => slug === "journal"));
  refused(await api("POST", journal + "/restore", hannah, {}), 404, "not_found");
});

test("an archived site's payment settings still stop its workspace from being deleted", async t => {
  setup(t);
  data(await api("DELETE", sites + "/journal", hannah));
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_STRIPE_WEBHOOK_SECRET = "whsec_fixture";
  refused(await api("DELETE", "workspaces/cedar-house", ama), 409, "finance_site_active");
  delete process.env.WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_STRIPE_WEBHOOK_SECRET;
  assert.equal((await api("DELETE", "workspaces/cedar-house", ama)).status, 200);
});
