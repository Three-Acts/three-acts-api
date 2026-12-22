import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import handler from "../../../api/index.js";
import type { CmsRecord, ReviewedRecord } from "../../domains/cms-schema/index.js";
import { issueSession } from "../auth/sessions.js";
import { MemoryDataStore } from "../cms/memory-store.js";
import { setDataStoreForTests } from "../cms/resolve-store.js";
import { getRecord, saveRecord, setPublishStatus } from "../cms/service.js";
import { withWorkspace } from "../workspaces.js";

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

const collectionId = "article-categories";
const modifiedAt = "2026-12-01T01:00:00.000Z";
const record = (id: string, publishStatus: CmsRecord["publishStatus"]): CmsRecord =>
  ({ id, modifiedAt, createdAt: modifiedAt, publishStatus, values: { name: id, slug: id }, liveValues: null });
type Stored = {
  id: string; site: string; actor: { id: string }; target: string; title: string; scheduled_at: string;
  reviewed: ReviewedRecord[]; status: string; message?: string;
};

test("the worker uses a scoped saved selection without retaining a session and verifies the resulting build", async t => {
  const original = process.env;
  t.after(() => { process.env = original; setDataStoreForTests(undefined); });
  const secret = "server-only-test-worker-secret-12345678";
  const email = "editor@example.test";
  const headers = { "x-workspace": "studio", "x-site": "journal" };
  const jobs: Stored[] = [];
  const inScope = <T>(run: () => Promise<T>) => withWorkspace({ headers }, true, run);
  let branch = "main";
  const builds: string[] = [];
  let deployFailure = false;
  let staged: { revision: string; site: string };
  let marker = "wrong";

  // Postgres transaction and access guarantees run separately in integration/scheduled-publish.sql.
  const provider = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url!, "http://fixture");
    const path = url.pathname;
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    res.setHeader("content-type", "application/json");
    const send = (data: unknown) => res.end(JSON.stringify(data));
    if (path === "/rest/v1/cms_publication_schedules") {
      if (req.method === "POST") {
        jobs.push({ ...body, id: randomUUID(), status: "scheduled" });
        return res.writeHead(201).end();
      }
      const matches = jobs.filter(job => "eq." + job.site === url.searchParams.get("site"));
      if (req.method === "PATCH") {
        const selected = matches.filter(job => "eq." + job.id === url.searchParams.get("id") &&
          "eq." + job.status === url.searchParams.get("status"));
        for (const job of selected) Object.assign(job, body);
        return send(selected.map(({ id }) => ({ id })));
      }
      assert.ok(!url.searchParams.get("select")?.includes("actor"));
      if (url.searchParams.has("id")) {
        assert.equal(url.searchParams.get("select"), "title,reviewed");
        return send(matches.filter(job => "eq." + job.id === url.searchParams.get("id")).map(({ title, reviewed }) => ({ title, reviewed })));
      }
      return send(matches.filter(job => url.searchParams.get("status")?.includes(job.status)).map(job =>
        ({ id: job.id, title: job.title, status: job.status, itemCount: job.reviewed.length, first: job.reviewed[0] })));
    }
    if (path === "/rest/v1/rpc/cms_tick_schedules") {
      assert.equal(body.site_key, "studio/journal");
      return send(jobs.filter(job => {
        if (job.status === "scheduled" && Date.parse(job.scheduled_at) <= Date.now()) {
          job.status = "running";
          return true;
        }
        return job.status === "deploying";
      }));
    }
    if (path === "/rest/v1/cms_publication") return send({ revision: randomUUID() });
    if (path === "/rest/v1/rpc/cms_apply_selection") {
      staged = body.content;
      return res.writeHead(204).end();
    }
    if (path === "/rest/v1/cms_staging_content") return send([{ snapshot: staged }]);
    if (path === "/three-acts-staging.json") return send({ site: staged.site, revision: marker });
    if (path.startsWith("/v9/projects/")) {
      const id = path.split("/")[3];
      if (path.endsWith("/domains")) return send({ domains: [{ name: "studio.vercel.app", verified: true }] });
      return send({ id, name: "journal", link: { type: "github", org: "studio", repo: "journal", productionBranch: branch } });
    }
    if (path === "/v6/deployments") return send({ deployments: [] });
    if (path === "/v13/deployments") {
      assert.equal(body.gitSource.ref, "main");
      builds.push(body.project);
      if (deployFailure) return res.writeHead(503).end();
      return send({ id: "dpl_" + builds.length });
    }
    if (path.startsWith("/v13/deployments/dpl_")) {
      return send({ projectId: builds[Number(path.split("_").at(-1)) - 1], readyState: "READY" });
    }
    return res.writeHead(404).end();
  }));
  const workspaces = (members: string[]) => JSON.stringify([{
    slug: "studio", name: "Studio", members, sites: [{ slug: "journal", name: "Journal" }]
  }]);
  process.env = {
    NODE_ENV: "test", CRON_SECRET: secret, CMS_WORKSPACES: workspaces([email]),
    CMS_EDITORS: email + ":test-password", AUTH_SECRET: "private-fixture-auth-key-for-scheduling",
    WORKSPACE_STUDIO__SITE_JOURNAL_SUPABASE_URL: provider,
    WORKSPACE_STUDIO__SITE_JOURNAL_SUPABASE_SERVICE_ROLE_KEY: "fixture-only",
    WORKSPACE_STUDIO__SITE_JOURNAL_VERCEL_API_BASE: provider,
    WORKSPACE_STUDIO__SITE_JOURNAL_VERCEL_TOKEN: "test-vercel",
    WORKSPACE_STUDIO__SITE_JOURNAL_VERCEL_PROJECT_ID: "prj_main",
    WORKSPACE_STUDIO__SITE_JOURNAL_VERCEL_STAGING_PROJECT_ID: "prj_stage",
    WORKSPACE_STUDIO__SITE_JOURNAL_STAGING_CONTENT_SECRET: "only-the-staging-build-can-read-this-snapshot",
    WORKSPACE_STUDIO__SITE_JOURNAL_LOCAL_STAGING_ORIGIN: provider
  };
  const store = new MemoryDataStore(() => ({ [collectionId]: [
    ...["cancel", "revoked", "stale", "moved", "stage", "story", "unconfirmed"].map(id => record(id, "draft")),
    record("other", "queued_to_publish")
  ] }));
  const promote = store.publishSelected.bind(store);
  store.publishSelected = async (...args) => ({ ...await promote(...args), revision: randomUUID() });
  setDataStoreForTests(Object.assign(store, {
    publishReviewed: async () => { throw new Error("Scheduled publication must never drain the global queue."); }
  }));

  const api = await listen(t, createServer(handler));
  const { token } = issueSession({ id: "cms:" + email, email, scope: "cms", name: "Editor" });
  const get = (path: string, credential = token) => fetch(api + path, { headers: { ...headers, authorization: "Bearer " + credential } });
  const tick = () => get("/api/cron/publish", secret);
  const post = (body: unknown) => fetch(api + "/api/cms/schedules", {
    method: "POST", headers: { ...headers, "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify(body)
  });
  const { environments } = (await (await get("/api/cms/publishing")).json()).data;
  const request = (id: string, target: "staging" | "production" = "production") => ({
    target, version: environments[target].version, reviewed: [{ collectionId, id, modifiedAt }],
    scheduledAt: new Date(Date.now() + 60_000).toISOString()
  });
  const due = async (id: string, target?: "staging" | "production") => {
    const result = await post(request(id, target));
    assert.equal(result.status, 200, await result.text());
    const job = jobs.at(-1)!;
    job.scheduled_at = modifiedAt;
    return job;
  };
  assert.equal((await get("/api/cron/publish")).status, 401);
  assert.equal((await get("/api/cms/schedules", "invalid")).status, 401);
  assert.equal((await post({ ...request("story"), scheduledAt: modifiedAt })).status, 400);
  assert.equal((await post({ ...request("story"), version: "0".repeat(64) })).status, 409);
  delete process.env.CRON_SECRET;
  assert.equal((await post(request("story"))).status, 503);
  process.env.CRON_SECRET = secret;
  const batch = request("cancel");
  batch.reviewed.push(...request("other").reviewed);
  const created = (await (await post(batch)).json()).data.schedules[0];
  assert.equal(created.title, "cancel");
  assert.deepEqual(created.reviewed, request("cancel").reviewed);
  assert.equal(created.itemCount, 2);
  const details = "/api/cms/schedules?id=" + created.id;
  assert.equal((await get(details, "invalid")).status, 401);
  assert.equal((await get(details + "&id=" + created.id)).status, 400);
  assert.equal((await get("/api/cms/schedules?id=invalid")).status, 400);
  const missing = randomUUID();
  jobs.push({ ...jobs[0], id: missing, site: "other/main" });
  assert.equal((await get("/api/cms/schedules?id=" + missing)).status, 404);
  jobs.pop();
  assert.equal(JSON.stringify(jobs).includes(token), false);
  await tick();
  assert.equal(jobs[0].status, "scheduled");
  assert.equal((await post({ cancel: created.id })).status, 200);
  assert.equal((await post({ cancel: created.id })).status, 409);
  assert.equal(jobs[0].status, "cancelled");
  await inScope(async () => {
    const old = await getRecord(collectionId, "cancel");
    await saveRecord(collectionId, old.id, { ...old, values: { ...old.values, name: "Renamed" } }, old.modifiedAt);
  });
  const inspected = (await (await get(details)).json()).data;
  assert.deepEqual(inspected.items, batch.reviewed.map(item => ({
    ...item, title: item.id, collectionLabel: "Article categories"
  })));

  const revoked = await due("revoked");
  process.env.CMS_WORKSPACES = workspaces([]);
  await tick();
  assert.equal(revoked.status, "failed");
  assert.match(revoked.message!, /access/);
  process.env.CMS_WORKSPACES = workspaces([email]);
  const moved = await due("moved");
  branch = "different";
  await tick();
  assert.equal(moved.status, "failed");
  branch = "main";
  const stale = await due("stale");
  await inScope(() => setPublishStatus(collectionId, ["stale"], "queued_to_publish"));
  await tick();
  assert.equal(stale.status, "failed");
  assert.equal(builds.length, 0);
  const stage = await due("stage", "staging");
  assert.equal((await tick()).status, 200);
  assert.equal(stage.status, "deploying", stage.message);
  assert.equal((await inScope(() => getRecord(collectionId, "stage"))).publishStatus, "draft");
  await tick();
  assert.equal(stage.status, "deploying", "READY with the wrong revision is insufficient");
  marker = staged!.revision;
  await tick();
  assert.equal(stage.status, "published");

  const live = await due("story");
  await tick();
  assert.equal(live.status, "deploying");
  await tick();
  assert.equal(live.status, "published");
  assert.equal((await inScope(() => getRecord(collectionId, "story"))).publishStatus, "published");
  assert.equal((await inScope(() => getRecord(collectionId, "other"))).publishStatus, "queued_to_publish");
  const failed = await due("unconfirmed");
  deployFailure = true;
  await tick();
  await tick();
  assert.equal(failed.status, "failed");
  assert.match(failed.message!, /Content updated/);
  assert.deepEqual(builds, ["prj_stage", "prj_main", "prj_main"]);
});
