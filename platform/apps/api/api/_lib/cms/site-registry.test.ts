import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ApiResponse } from "../http";
import type { CmsCollectionSummary, CmsRecord, ListRecordsResult } from "@three-acts/cms-schema";
import { fullSchemaSql } from "../../../scripts/schema/sql";
import { parseEditorialCollections } from "./site-registry";

const extensionId = "custom-courses";
const descriptor = {
  id: extensionId,
  label: "Courses",
  fields: [
    { key: "summary", label: "Summary", type: "textarea", required: true, format: "rich-text" },
    { key: "startsAt", label: "Starts at", type: "datetime" }
  ]
};

test("operator descriptors can only add validated editorial collections", () => {
  const [collection] = parseEditorialCollections(JSON.stringify([descriptor]));
  assert.equal(collection.tableName, "cms_extra_courses");
  assert.equal(collection.mode, "editorial");
  assert.deepEqual(collection.fields.map(({ key }) => key), ["title", "slug", "summary", "startsAt"]);
  const sql = fullSchemaSql([collection]);
  assert.match(sql, /create table if not exists "cms_extra_courses"/);
  assert.match(sql, /"starts_at" timestamptz/);
  assert.match(sql, /alter table public\."cms_extra_courses" enable row level security/);
  assert.match(sql, /revoke all on public\."cms_extra_courses" from anon/);
  assert.match(sql, /grant select, insert, update, delete on public\."cms_extra_courses" to service_role/);
  const rejected = [
    [{ ...descriptor, tableName: "orders" }],
    [{ ...descriptor, id: "customers" }],
    [{ ...descriptor, mode: "data" }],
    [{ ...descriptor, label: "Title\nselect 1" }],
    [descriptor, descriptor],
    [{ ...descriptor, fields: [{ key: "updatedAt", label: "Reserved", type: "text" }] }],
    [{ ...descriptor, fields: [{ key: "constructor", label: "Reserved", type: "text" }] }],
    [{ ...descriptor, fields: [{ key: "ctid", label: "Reserved", type: "text" }] }],
    [{ ...descriptor, fields: [{ key: "secret", label: "Secret", type: "text", column: "email" }] }]
  ];
  for (const input of rejected) assert.throws(() => parseEditorialCollections(JSON.stringify(input)));
});

test("the HTTP CMS serves a different editorial schema and published snapshot for each site", { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "three-acts-custom-cms-"));
  const workspaces = [
    { slug: "alpha", name: "Alpha", members: ["editor@example.test"], sites: [
      { slug: "main", name: "Main" }, { slug: "portal", name: "Portal" }, { slug: "broken", name: "Broken" }
    ] },
    { slug: "beta", name: "Beta", members: ["other@example.test"] }
  ];

  const apiDir = fileURLToPath(new URL("../../../", import.meta.url));
  const server = spawn(process.execPath, ["--import", "tsx", "scripts/dev-server.ts"], {
    cwd: apiDir,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      HOST: "127.0.0.1", PORT: "0", NODE_ENV: "test", THREE_ACTS_SKIP_LOCAL_ENV: "1",
      CMS_DATA_DIR: dataDir, CMS_WORKSPACES: JSON.stringify(workspaces),
      CMS_AUTH_MODE: "env", CMS_EDITORS: "editor@example.test:example-password", AUTH_SECRET: "schema-fixture",
      WORKSPACE_ALPHA_CMS_EDITORIAL_COLLECTIONS: JSON.stringify([descriptor]),
      WORKSPACE_ALPHA__SITE_PORTAL_CMS_EDITORIAL_COLLECTIONS: JSON.stringify([{
        ...descriptor, fields: [{ key: "durationMinutes", label: "Duration", type: "number" }]
      }]),
      WORKSPACE_ALPHA__SITE_BROKEN_CMS_EDITORIAL_COLLECTIONS: JSON.stringify([{ ...descriptor, mode: "data" }])
    }
  });
  const exited = once(server, "exit");
  t.after(async () => {
    server.kill();
    await exited;
    await rm(dataDir, { recursive: true, force: true });
  });

  let errors = "";
  server.stderr.setEncoding("utf8").on("data", (line) => { errors += line; });
  const lines = createInterface({ input: server.stdout });
  const port = await Promise.race([
    (async () => {
      for await (const line of lines) {
        const match = /API dev server listening on http:\/\/localhost:(\d+)/.exec(line);
        if (match) return Number(match[1]);
      }
      throw new Error(`The fixture API did not start. ${errors}`);
    })(),
    exited.then(([code]) => { throw new Error(`The fixture API exited (${code}). ${errors}`); })
  ]);
  const apiOrigin = `http://127.0.0.1:${port}/api`;
  async function request<T>(path: string, options: { site?: string; workspace?: string; body?: unknown; token?: string } = {}) {
    const { site = "main", workspace = "alpha", body, token } = options;
    const response = await fetch(`${apiOrigin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json", "x-workspace": workspace, "x-site": site,
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, envelope: await response.json() as ApiResponse<T> };
  }
  function data<T>(result: { status: number; envelope: ApiResponse<T> }): T {
    assert.equal(result.status, 200, JSON.stringify(result.envelope));
    assert.ok(result.envelope.ok, JSON.stringify(result.envelope));
    return result.envelope.data;
  }
  const cms = `/cms/collections/${extensionId}`;
  const published = `/content/collections/${extensionId}/records`;

  const token = data(await request<{ token: string }>("/auth/sign-in", {
    body: { email: "editor@example.test", password: "example-password", scope: "cms" }
  })).token;
  const [main, portal] = await Promise.all([request<CmsCollectionSummary[]>("/cms/collections", { token }),
    request<CmsCollectionSummary[]>("/cms/collections", { site: "portal", token })]);
  assert.deepEqual(data(main).find(({ id }) => id === extensionId)?.fields.map(({ key }) => key), ["title", "slug", "summary", "startsAt"]);
  assert.deepEqual(data(portal).find(({ id }) => id === extensionId)?.fields.map(({ key }) => key), ["title", "slug", "durationMinutes"]);
  assert.equal((await request("/cms/collections", { workspace: "beta", token })).status, 403);
  assert.equal((await request(published, { workspace: "beta" })).status, 404);
  const broken = await request(published, { site: "broken" });
  assert.deepEqual(broken, { status: 503, envelope: { ok: false, error: {
    code: "collections_unconfigured", message: "Check the website's editorial collection configuration."
  } } });

  const incomplete = data(await request<CmsRecord>(`${cms}/records`, {
    token, body: { values: { title: "Incomplete course", slug: "incomplete-course" } }
  }));
  const refused = await request(`${cms}/status`, { token, body: {
    recordIds: [incomplete.id], publishStatus: "queued_to_publish"
  } });
  assert.equal(refused.status, 400);
  assert.ok(!refused.envelope.ok);
  assert.match(refused.envelope.error.message, /Summary is required/);

  const record = data(await request<CmsRecord>(`${cms}/records`, {
    token, body: { values: { title: "First course", slug: "first-course", summary: "First summary" } }
  }));
  assert.equal(record.values.summary, "First summary");
  assert.deepEqual(data(await request<ListRecordsResult>(published)).records, []);
  data(await request(`${cms}/status`, { token, body: { recordIds: [record.id], publishStatus: "queued_to_publish" } }));
  assert.deepEqual(data(await request("/cms/publish", { token, body: { collectionId: extensionId } })), { published: 1 });
  assert.equal(data(await request<ListRecordsResult>(published)).records[0]?.values.summary, "First summary");
  assert.deepEqual(data(await request<ListRecordsResult>(published, { site: "portal" })).records, []);
});
