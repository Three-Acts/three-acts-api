import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { CmsCollectionSummary, CmsRecord } from "../../domains/cms-schema/index.js";
import { issueSession } from "../../services/auth/sessions.js";
import { MemoryDataStore } from "../../services/cms/memory-store.js";
import { setDataStoreForTests } from "../../services/cms/resolve-store.js";
import { importRecords } from "../../services/cms/service.js";
import { withWorkspace } from "../../services/workspaces.js";
import { parseSiteForms } from "../../services/forms/definitions.js";
import collections from "../cms/collections.js";
import records from "../cms/collections/[collectionId]/records.js";
import record from "../cms/collections/[collectionId]/records/[recordId].js";
import submit from "./submit.js";

const editor = "copy@team.test";
const responder = "reply@team.test";
const operator = "lead@team.test";
const id = "45678012-faed-4e01-a13c-141147660111";
const query = { collectionId: "form-submissions" };
const body = { form: "inquiry", formRevision: "inquiry-v1", name: "Lee", email: "lee@buyer.test", consent: true, message: "Please reply" };
const headers = { "x-workspace": "studio", "x-site": "main" };

function fixture(t: TestContext) {
  setDataStoreForTests(new MemoryDataStore());
  const members = [editor, responder, operator];
  const config: Record<string, string> = {
    NODE_ENV: "test", VERCEL: "", VERCEL_ENV: "", AGENCY_STORE: "", AGENCY_SUPABASE_URL: "", AGENCY_SUPABASE_SERVICE_ROLE_KEY: "",
    CMS_WORKSPACES: JSON.stringify([{ slug: "studio", name: "Studio", members, sites: [{ slug: "main", name: "Main" }, { slug: "other", name: "Other" }] }]),
    CMS_AUTH_MODE: "env", CMS_EDITORS: members.map((email) => email + ":fixture").join(","),
    WORKSPACE_STUDIO_CMS_ADMINS: operator, WORKSPACE_STUDIO_FORM_RESPONDERS: responder,
    AUTH_SECRET: "fixture", CMS_ORIGIN: "https://source.team.test",
    WORKSPACE_STUDIO_FORM_INBOX: JSON.stringify({ inquiry: responder, contact: true }),
    WORKSPACE_STUDIO_PLATFORM_FORMS: "[]",
    EMAIL_PROVIDER: "resend", EMAIL_FROM: "forms@team.test", RESEND_API_KEY: "fixture"
  };
  const before = new Map(Object.keys(config).map((key) => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(() => {
    setDataStoreForTests(undefined);
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const emails: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    emails.push(String(init.body));
    return new Response("fixture", { status: 503 });
  });
  return emails;
}

async function call<T = unknown>(route: typeof submit, actor?: string, input?: unknown, options: {
  site?: string; method?: string; key?: string; query?: Record<string, string>
} = {}) {
  const token = actor && issueSession({ id: actor, name: actor, email: actor, scope: "cms", role: "admin" }).token;
  const req = {
    method: options.method ?? (input ? "POST" : "GET"), query: options.query ?? {}, body: input,
    headers: { ...headers, "x-site": options.site ?? "main", "content-type": "application/json",
      ...(token && { authorization: "Bearer " + token }), ...(options.key && { "idempotency-key": options.key }) }
  } as unknown as VercelRequest;
  let status = 200;
  let data: T | undefined;
  const res = {
    setHeader() { return res; },
    status(value: number) { status = value; return res; },
    json(value: { data?: T }) { data = value.data; return res; }
  } as unknown as VercelResponse;
  await route(req, res);
  return { status, data };
}

test("inbox permissions follow current site grants, including local workspaces and revoked deep links", async (t) => {
  const emails = fixture(t);
  const [first, retry] = await Promise.all([call(submit, undefined, body, { key: id }), call(submit, undefined, body, { key: id })]);
  assert.deepEqual(first, retry);
  assert.equal(first.status, 201);
  assert.deepEqual(await call(submit, undefined, body, { key: id }), first);
  assert.equal(emails.length, 1);
  assert.ok(emails[0].includes("/workspaces/studio/main#forms/" + id));
  assert.ok(emails[0].includes(responder));
  for (const answer of [body.name, body.email, body.message]) assert.ok(!emails[0].includes(answer));
  const inbox = async (actor: string) => (await call<CmsCollectionSummary[]>(collections, actor)).data?.find((item) => item.id === query.collectionId);
  assert.equal(await inbox(editor), undefined);
  assert.equal((await inbox(responder))?.submissionAccess, "read");
  assert.equal((await inbox(responder))?.unreadSubmissions, 1);
  assert.equal((await inbox(operator))?.submissionAccess, "manage");
  const one = { query: { ...query, recordId: id } };
  assert.equal((await call(records, editor, undefined, { query })).status, 403);
  assert.equal((await call(record, editor, undefined, one)).status, 403);
  assert.equal((await call(record, responder, undefined, { ...one, site: "other" })).status, 403);
  assert.equal((await call(record, responder, undefined, { ...one, method: "DELETE" })).status, 403);
  const download = { query: { ...query, purpose: "export" } };
  assert.equal((await call(records, responder, undefined, download)).status, 403);
  assert.equal((await call(records, operator, undefined, download)).status, 200);
  const original = (await call<CmsRecord>(record, responder, undefined, one)).data!;
  assert.equal(original.values.unread, "yes", "delivery failure keeps the queue intact");
  const read = await call<CmsRecord>(record, responder, { action: "mark-read", email: "forged" }, one);
  assert.equal(read.data?.values.unread, "");
  assert.equal(read.data?.values.email, body.email);
  assert.equal((await inbox(operator))?.unreadSubmissions, 0);
  assert.deepEqual(await call(record, responder, { action: "mark-read" }, one), read);
  process.env.WORKSPACE_STUDIO_FORM_RESPONDERS = "";
  assert.equal((await call(record, responder, undefined, one)).status, 403);
  assert.equal((await call(record, responder, { action: "mark-read" }, one)).status, 403);
  assert.equal((await call(submit, undefined, body)).status, 201);
  assert.equal(emails.length, 1, "revoked recipients no longer receive links");
  assert.equal((await call(record, operator, undefined, { ...one, method: "DELETE" })).status, 200);
});

test("a retired custom form can still be acknowledged without touching historical answers", async (t) => {
  fixture(t);
  const config = JSON.stringify([{ id: "custom-service", label: "Service request", fields: [{ key: "topic", type: "text", label: "Topic" }] }]);
  process.env.WORKSPACE_STUDIO_PLATFORM_FORMS = config;
  process.env.WORKSPACE_STUDIO_FORM_INBOX = JSON.stringify({ "custom-service": true });
  const [{ definition }] = parseSiteForms(config);
  const created = await call(submit, undefined, {
    form: definition.id, revision: definition.revision, email: "service@team.test", fields: { topic: "Archive this" }
  }, { key: id });
  assert.equal(created.status, 201);
  const one = { query: { ...query, recordId: id } };
  const before = (await call<CmsRecord>(record, responder, undefined, one)).data!;
  assert.equal(before.values.unread, "yes");
  process.env.WORKSPACE_STUDIO_PLATFORM_FORMS = "[]";
  const result = await call<CmsRecord>(record, responder, { action: "mark-read", customFields: "replacement" }, one);
  assert.equal(result.status, 200);
  assert.deepEqual(result.data?.values, { ...before.values, unread: "" });
});

test("revision-bound consent distinguishes each explicit answer and survives backup restore", async (t) => {
  fixture(t);
  for (const form of ["newsletter", "contact", "inquiry"]) {
    for (const consent of [false, true]) {
      const email = `${form}-${consent}@team.test`;
      const formRevision = form + "-v1";
      const result = await call(submit, undefined, { ...body, email, form, consent, formRevision });
      assert.equal(result.status, 201);
      const list = await call<{ records: CmsRecord[] }>(records, operator, undefined, { query });
      const values = list.data!.records.find((item) => item.values.email === email)!.values;
      const choice = consent ? "yes" : "no";
      assert.equal(values.formRevision, formRevision);
      assert.equal(values.consent, null);
      assert.equal(values.replyConsent, form === "newsletter" ? "unconfirmed" : choice);
      assert.equal(values.marketingConsent, form === "newsletter" ? choice : "unconfirmed");
      assert.equal(values.score, form === "newsletter" ? (consent ? 15 : 10) : form === "contact" ? 30 : 60);
      const [restored] = await withWorkspace({ headers }, true, () => importRecords(query.collectionId, [values]));
      assert.equal(restored.values.consent, null);
      assert.equal(restored.values.marketingConsent, values.marketingConsent);
      assert.equal(restored.values.replyConsent, values.replyConsent);
      assert.notEqual(restored.values.unread, "yes");
    }
  }
  const [legacy] = await withWorkspace({ headers }, true, () => importRecords(query.collectionId, [{
    form: "contact", submittedBy: "Lee", email: body.email, consent: true, marketingConsent: "yes"
  }]));
  assert.equal(legacy.values.marketingConsent, "unconfirmed");
  assert.equal(legacy.values.replyConsent, "unconfirmed");
  assert.equal((await call(submit, undefined, { ...body, formRevision: "newsletter-v1" })).status, 400);
});
