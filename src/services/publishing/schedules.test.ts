import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import handler from "../../../api/index.js";
import type { AgencyDocument } from "../../domains/agency/index.js";
import { SAMPLE_PEOPLE, sampleAgency } from "../../domains/agency/sample.js";
import { setAgencyStoreForTests } from "../agency/service.js";
import { MemoryAgencyStore } from "../agency/store.js";
import { CmsError, type CmsRecord, type ReviewedRecord } from "../../domains/cms-schema/index.js";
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

for (const directory of ["configured", "agency"] as const) test(`the worker uses a scoped saved selection without retaining a session and verifies the resulting build (${directory} editors)`, async t => {
  const original = process.env;
  t.after(() => { process.env = original; setDataStoreForTests(undefined); setAgencyStoreForTests(undefined); });
  const secret = "server-only-test-worker-secret-12345678";
  const email = "editor@example.test";
  // Database clients are cached by site, so each run needs its own.
  const key = directory === "agency" ? "agency-studio" : "studio";
  const prefix = `WORKSPACE_${key.toUpperCase().replace("-", "_")}__SITE_JOURNAL_`;
  const headers = { "x-workspace": key, "x-site": "journal" };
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
      assert.equal(body.site_key, key + "/journal");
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
    slug: key, name: "Studio", members, sites: [{ slug: "journal", name: "Journal" }]
  }]);
  process.env = {
    NODE_ENV: "test", CRON_SECRET: secret, CMS_WORKSPACES: workspaces([email]),
    CMS_EDITORS: email + ":test-password", AUTH_SECRET: "private-fixture-auth-key-for-scheduling",
    [prefix + "SUPABASE_URL"]: provider,
    [prefix + "SUPABASE_SERVICE_ROLE_KEY"]: "fixture-only",
    [prefix + "VERCEL_API_BASE"]: provider,
    [prefix + "VERCEL_TOKEN"]: "test-vercel",
    [prefix + "VERCEL_PROJECT_ID"]: "prj_main",
    [prefix + "VERCEL_STAGING_PROJECT_ID"]: "prj_stage",
    [prefix + "STAGING_CONTENT_SECRET"]: "only-the-staging-build-can-read-this-snapshot",
    [prefix + "LOCAL_STAGING_ORIGIN"]: provider
  };
  const store = new MemoryDataStore(() => ({ [collectionId]: [
    record("clash", "draft"),
    ...["cancel", "revoked", "stale", "moved", "stage", "story", "unconfirmed"].map(id => record(id, "draft")),
    record("other", "queued_to_publish")
  ], authors: [{ ...record("unloadable", "queued_to_publish"), values: { name: "Sam Writer", slug: "sam", bio: "Writes.", avatar: "images/sam.jpg" } }] }));
  const promote = store.publishSelected.bind(store);
  store.publishSelected = async (...args) => ({ ...await promote(...args), revision: randomUUID() });
  setDataStoreForTests(Object.assign(store, {
    publishReviewed: async () => { throw new Error("Scheduled publication must never drain the global queue."); }
  }));

  // With the agency store, the editor's password has been reset, so their session carries a version.
  const doc = sampleAgency();
  const personId = SAMPLE_PEOPLE.ama.id;
  const editor = { id: personId, email, name: "Editor", createdAt: modifiedAt, sessionVersion: "after-a-reset" };
  doc.people = doc.people.map(person => person.id === personId ? editor : person);
  doc.workspaces = [{ ...doc.workspaces[0], key, slug: key, name: "Studio",
    sites: [{ slug: "journal", name: "Journal", createdAt: modifiedAt }], members: [] }];
  const membership = { personId, role: "editor" as const, addedAt: modifiedAt };
  doc.workspaces[0].members = [membership];
  doc.team = doc.team.filter(member => member.personId !== personId);
  const useDirectory = (next: AgencyDocument) => {
    process.env.AGENCY_STORE = "memory";
    setAgencyStoreForTests(new MemoryAgencyStore(next));
  };
  if (directory === "agency") useDirectory(doc);

  const api = await listen(t, createServer(handler));
  const { token } = issueSession(directory === "agency"
    ? { id: personId, email, scope: "cms", name: "Editor", sessionVersion: editor.sessionVersion }
    : { id: "cms:" + email, email, scope: "cms", name: "Editor" });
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

  // Removed, deleted or narrowed to another site after scheduling: still refused.
  const losses: (() => void)[] = directory === "configured" ? [() => { process.env.CMS_WORKSPACES = workspaces([]); }] : [
    () => useDirectory({ ...doc, workspaces: [{ ...doc.workspaces[0], members: [] }] }),
    () => useDirectory({ ...doc, people: doc.people.filter(person => person.id !== personId) }),
    () => useDirectory({ ...doc, workspaces: [{ ...doc.workspaces[0], members: [{ ...membership, access: { projects: [], sites: [] } }] }] })
  ];
  for (const lose of losses) {
    const revoked = await due("revoked");
    lose();
    await tick();
    assert.equal(revoked.status, "failed");
    assert.match(revoked.message!, /access/);
    if (directory === "configured") process.env.CMS_WORKSPACES = workspaces([email]);
    else useDirectory(doc);
  }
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
  // A password reset after scheduling signs the old session out, but the schedule still runs.
  if (directory === "agency") useDirectory({ ...doc, people: doc.people.map(person =>
    person.id === personId ? { ...person, sessionVersion: "reset-again" } : person) });
  await tick();
  assert.equal(live.status, "deploying", live.message);
  assert.equal(live.status, "deploying");
  await tick();
  assert.equal(live.status, "published");
  assert.equal((await inScope(() => getRecord(collectionId, "story"))).publishStatus, "published");
  assert.equal((await inScope(() => getRecord(collectionId, "other"))).publishStatus, "queued_to_publish");
  if (directory === "agency") useDirectory(doc);
  const failed = await due("unconfirmed");
  deployFailure = true;
  await tick();
  await tick();
  assert.equal(failed.status, "failed");
  assert.match(failed.message!, /Content updated/);
  assert.deepEqual(builds, ["prj_stage", "prj_main", "prj_main"]);

  // Scheduled before images were checked, so only the run itself can refuse it.
  const unloadable = { ...failed, id: randomUUID(), status: "scheduled", message: undefined,
    reviewed: [{ collectionId: "authors", id: "unloadable", modifiedAt }] };
  jobs.push(unloadable);
  await tick();
  assert.equal(unloadable.status, "failed");
  assert.equal(unloadable.message, "1 item can't be published. Sam Writer: Avatar needs an uploaded image or an address starting with https:// or /. Fix this and schedule again.");

  // A check on the release as a whole names no records, and still says what is wrong.
  const clash = { ...unloadable, id: randomUUID(), status: "scheduled", message: undefined,
    reviewed: [{ collectionId, id: "clash", modifiedAt }] };
  jobs.push(clash);
  store.publishSelected = async () => { throw new CmsError("validation", "Slug must be unique. “story” is already in use."); };
  await tick();
  assert.equal(clash.status, "failed");
  assert.equal(clash.message, "Slug must be unique. “story” is already in use. Fix this and schedule again.");
});
