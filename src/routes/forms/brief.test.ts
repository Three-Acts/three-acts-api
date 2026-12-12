import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import { formsApiPaths, INQUIRY_BRIEF_MAX_BYTES, type InquiryBrief } from "../../contracts/forms/index.js";
import { signSessionToken } from "../../domains/auth/server/index.js";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { dispatch } from "../../http/dispatch.js";
import { setDataStoreForTests } from "../../services/cms/resolve-store.js";
import { SupabaseDataStore } from "../../services/cms/supabase-store.js";

function pdf(size = 200): InquiryBrief {
  const bytes = Buffer.alloc(size, 32);
  bytes.write("%PDF-1.7\n");
  bytes.write("\n%%EOF\n", size - 7);
  return { name: "Café studio.pdf", type: "application/pdf", size, data: bytes.toString("base64") };
}

test("only a committed enquiry carries its brief and alerts the reader once", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "private-brief-"));
  const saved = { ...process.env };
  t.after(async () => {
    setDataStoreForTests(undefined);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await rm(dir, { recursive: true, force: true });
  });
  const secret = "a-test-only-signing-secret-for-an-isolated-site";
  const responder = "responder@example.test";
  const operator = "manager@example.test";
  const pageEditor = "copy@example.test";
  const members = [responder, operator, pageEditor];
  const workspace = { slug: "briefpilot", name: "Studio", members, sites: [{ slug: "main", name: "Main" }, { slug: "other", name: "Other" }] };
  for (const key of ["AGENCY_SUPABASE_URL", "AGENCY_SUPABASE_SERVICE_ROLE_KEY", "AGENCY_STORE", "NODE_ENV", "VERCEL", "VERCEL_ENV"]) {
    delete process.env[key];
  }
  Object.assign(process.env, {
    AUTH_SECRET: secret, CMS_DATA_DIR: dir, CMS_WORKSPACES: JSON.stringify([workspace]),
    CMS_AUTH_MODE: "env", CMS_EDITORS: members.map((email) => email + ":test-password").join(","),
    WORKSPACE_BRIEFPILOT_FORM_RESPONDERS: responder, WORKSPACE_BRIEFPILOT__SITE_OTHER_FORM_RESPONDERS: responder,
    WORKSPACE_BRIEFPILOT_CMS_ADMINS: operator, WORKSPACE_BRIEFPILOT_INQUIRY_BRIEFS: "1",
    WORKSPACE_BRIEFPILOT_FORM_INBOX: JSON.stringify({ inquiry: responder }),
    EMAIL_PROVIDER: "resend", EMAIL_FROM: "forms@example.test", RESEND_API_KEY: "local-test-only"
  });
  setDataStoreForTests(undefined);
  const local = globalThis.fetch;
  const notifications: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    notifications.push(String(init.body));
    return Response.json({ id: "stub" });
  });
  const server = createServer((req, res) => void dispatch(req, res));
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const key = randomUUID();
  const reader = (email: string) => signSessionToken({ sub: email, email, name: email, scope: "cms" }, secret).token;
  const token = reader(responder);
  const request = (path: string, options: { token?: string; site?: string; body?: unknown; method?: string } = {}) =>
    local("http://127.0.0.1:" + address.port + "/api" + path, {
      method: options.method ?? (options.body ? "POST" : "GET"),
      headers: {
        "x-workspace": workspace.slug, "x-site": options.site ?? "main", "content-type": "application/json",
        ...(options.token && { authorization: "Bearer " + options.token }), "idempotency-key": key
      },
      body: JSON.stringify(options.body)
    });
  const briefPath = formsApiPaths.brief(key);
  const recordsPath = "/cms/collections/form-submissions/records";
  const recordPath = recordsPath + "/" + key;
  const brief = pdf(INQUIRY_BRIEF_MAX_BYTES);
  const inquiry = { form: "inquiry", email: "artist@example.test", name: "Artist", message: "Portfolio", brief };
  const send = (body: unknown = inquiry, site = "main") => request(formsApiPaths.submit(), { body, site });
  assert.equal((await send(inquiry, "other")).status, 400);
  process.env.CMS_AUTH_MODE = "open";
  assert.equal((await send()).status, 400);
  process.env.CMS_AUTH_MODE = "env";
  for (const body of [
    { ...inquiry, form: "contact" }, { ...inquiry, form: "custom-pitch" },
    { ...inquiry, brief: pdf(INQUIRY_BRIEF_MAX_BYTES + 1) }, { ...inquiry, brief: { ...pdf(), name: "../bad.pdf" } },
    { ...inquiry, brief: { ...pdf(), type: "image/png" } }, { ...inquiry, brief: { ...pdf(), data: "!" } },
    { ...inquiry, brief: { ...pdf(), name: "book.zip" } }, { ...inquiry, brief: { ...pdf(), size: 199 } },
    { ...inquiry, brief: { ...pdf(), data: Buffer.alloc(200).toString("base64") } }
  ]) {
    const response = await send(body);
    assert.equal(response.status, 400);
    assert.ok((await response.json()).error.details.brief);
  }

  const root = join(dir, "client-workspaces", workspace.slug);
  const file = join(root, "form-submissions.json");
  await mkdir(root, { recursive: true });
  await writeFile(file + ".tmp", brief.data);
  setDataStoreForTests(undefined);
  assert.equal((await request(briefPath, { token })).status, 404);
  await assert.rejects(readFile(file + ".tmp"), { code: "ENOENT" });

  // Prevent the staged write without giving the test process special permissions.
  await mkdir(file + ".tmp", { recursive: true });
  assert.equal((await send()).status, 503);
  assert.equal((await request(briefPath, { token })).status, 404);
  assert.equal((await request(recordPath, { token })).status, 404);
  assert.equal(notifications.length, 0);
  await rm(file + ".tmp", { recursive: true });
  const [first, second] = await Promise.all([send(), send()]);
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.deepEqual(await first.json(), await second.json());
  assert.equal(notifications.length, 1);
  assert.ok(!notifications[0].includes(brief.name) && !notifications[0].includes(brief.data));
  assert.equal((await send({ ...inquiry, brief: pdf() })).status, 409);
  setDataStoreForTests(undefined); // Reload the committed file from disk.
  const records = await request(recordsPath, { token });
  const result = await records.json();
  assert.equal(result.data.total, 1);
  assert.equal(result.data.records[0].values.briefName, brief.name);
  assert.ok(!JSON.stringify(result).includes(brief.data));
  const marked = await request(recordPath, { token, body: { action: "mark-read" } });
  assert.equal(marked.status, 200);
  assert.ok(!(await marked.text()).includes(brief.data));
  assert.equal((await request(briefPath)).status, 401);
  assert.equal((await request(briefPath, { token: reader(pageEditor) })).status, 403);
  assert.equal((await request(briefPath, { token, site: "other" })).status, 404);
  assert.equal((await request(recordPath, { token, method: "DELETE" })).status, 403);
  const download = await request(briefPath, { token });
  assert.equal(download.status, 200);
  assert.match(download.headers.get("cache-control") ?? "", /private, no-store/);
  const response = await download.json();
  assert.equal(response.data.name, brief.name);
  assert.equal(response.data.data, brief.data);
  delete process.env.WORKSPACE_BRIEFPILOT_INQUIRY_BRIEFS;
  assert.equal((await send()).status, 201, "an accepted receipt survives closing intake");
  assert.equal((await request(briefPath, { token })).status, 200);
  assert.equal(notifications.length, 1);
  delete process.env.WORKSPACE_BRIEFPILOT_FORM_RESPONDERS;
  assert.equal((await request(briefPath, { token })).status, 403);

  const admin = reader(operator);
  await mkdir(file + ".tmp");
  t.mock.method(console, "error", () => {});
  assert.equal((await request(recordPath, { token: admin, method: "DELETE" })).status, 500);
  assert.equal((await request(briefPath, { token: admin })).status, 200);
  await rm(file + ".tmp", { recursive: true });
  assert.equal((await request(recordPath, { token: admin, method: "DELETE" })).status, 200);
  assert.ok(!(await readFile(file, "utf8")).includes(brief.data));
  setDataStoreForTests(undefined);
  assert.equal((await request(briefPath, { token: admin })).status, 404);

  // Restores cannot forge brief metadata, copy server bytes or resurrect attachments.
  const restored = await request("/cms/collections/form-submissions/import", {
    token: admin, body: { rows: [{ ...result.data.records[0].values, briefData: brief.data }] }
  });
  assert.equal(restored.status, 200);
  const [row] = (await restored.json()).data;
  assert.ok(!row.values.briefName);
  assert.ok(!(await readFile(file, "utf8")).includes(brief.data));
  assert.equal((await request(formsApiPaths.brief(row.id), { token: admin })).status, 404);
});

test("Supabase writes bytes alongside the receipt and only projects them for a brief download", async () => {
  const brief = pdf();
  const collection = collectionRegistry.find((item) => item.id === "form-submissions")!;
  const id = randomUUID();
  const projections: string[] = [];
  let row: Record<string, unknown> = {};
  const client = createClient("https://private-brief.invalid", "local-test", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const url = new URL(String(input));
      projections.push(url.searchParams.get("select") ?? "*");
      if (init?.method === "POST") [row] = JSON.parse(String(init.body));
      const single = new Headers(init?.headers).get("accept")?.includes("object");
      return Response.json(single ? row : [row], { headers: { "content-range": "0-0/1" } });
    } }
  });
  const store = new SupabaseDataStore(() => client);
  const [stored] = await store.insertRecords(collection, [{
    id, publishStatus: "not_published", values: { form: "inquiry", briefName: brief.name, submissionId: "test-receipt" }, briefData: brief.data
  }]);
  assert.equal(row.brief_data, brief.data);
  assert.equal(row.submission_id, "test-receipt");
  assert.ok(!JSON.stringify(stored).includes(brief.data));
  await store.getRecord(collection, id);
  await store.listRecords(collection, {});
  assert.ok(projections.every((select) => select.includes("brief_name") && !select.includes("brief_data") && !select.includes("*")));
  assert.deepEqual(await store.getSubmissionBrief(collection, id), { name: brief.name, data: brief.data });
  assert.equal(projections.at(-1), "brief_name,brief_data");
});
