import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { sampleAgency, SAMPLE_PEOPLE } from "../src/domains/agency/sample.ts";
import { signSessionToken } from "../src/domains/auth/server/index.ts";
import { dispatch } from "../src/http/dispatch.ts";

// Real HTTP requests, API and SQL. Only the PostgREST transport and the email
// provider are supplied here. Nothing leaves this machine.
const socket = process.argv[2];
assert.match(socket, /^\/tmp\/source-shared\.[a-zA-Z0-9]+$/);
const query = sql => execFileSync("psql", ["-X", "-qAt", "-h", socket, "-U", "fixture", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "postgres"],
  { input: sql, encoding: "utf8", stdio: "pipe" }).trim();
const literal = value => value == null ? "null" : "'" + String(value).replaceAll("'", "''") + "'";
const emails = [];
const deliveries = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const target = new URL(url);
  if (target.hostname === "127.0.0.1") return realFetch(url, init);
  if (target.hostname === "api.resend.com") {
    const id = new Headers(init.headers).get("idempotency-key");
    if (id?.startsWith("source/")) {
      deliveries.push({ id, message: JSON.parse(init.body) });
      if (deliveries.length === 1) return new Response("Temporary outage", { status: 503 });
    }
    emails.push(JSON.parse(init.body));
    return Response.json({ id: "sent" });
  }
  assert.equal(target.origin, "https://shared.invalid");
  const json = result => new Response(result, { headers: { "Content-Type": "application/json" } });
  if (target.pathname === "/rest/v1/agency_documents") {
    if (init.method === "GET") {
      return json(query("select jsonb_agg(jsonb_build_object('version',version,'document',document)) from public.agency_documents where id='agency';"));
    }
    const { version, document } = JSON.parse(init.body);
    return json(query(`update public.agency_documents set document=${literal(JSON.stringify(document))},version=${version}
      where id='agency' and version=${version - 1} returning jsonb_build_array(jsonb_build_object('version',version));`) || "[]");
  }
  const method = target.pathname.split("/").at(-1);
  assert.ok(["source_cms", "source_forms", "source_form_submit", "source_form_submit_notify", "source_automation", "source_site_services"].includes(method), method);
  const args = Object.entries(JSON.parse(init.body)).map(([name, value]) =>
    `${name}=>${literal(value && typeof value === "object" ? JSON.stringify(value) : value)}`);
  try {
    return json(query(`set role service_role; select to_json(public.${method}(${args.join(",")}));`));
  } catch (error) {
    const code = /ERROR:\s+([A-Z0-9]{5}):/.exec(error.stderr)?.[1] ?? "XX000";
    return Response.json({ code, message: "Refused" }, { status: 400 });
  }
};
Object.assign(process.env, {
  SOURCE_SHARED_CMS: "1", AGENCY_SUPABASE_URL: "https://shared.invalid", AGENCY_SUPABASE_SERVICE_ROLE_KEY: "fixture",
  AUTH_SECRET: "fixture-auth-secret", CMS_ORIGIN: "https://source.example.test",
  EMAIL_PROVIDER: "resend", EMAIL_FROM: "forms@example.test", RESEND_API_KEY: "fixture"
});
// Keep the definitions the editor suite left behind. The removal guard protects them.
const doc = sampleAgency();
const current = JSON.parse(query("select document from public.agency_documents where id='agency';"));
for (const w of doc.workspaces) {
  for (const site of w.sites) {
    site.collections = current.workspaces.find(x => x.key === w.key)?.sites.find(x => x.slug === site.slug)?.collections;
  }
}
query(`update public.agency_documents set document=${literal(JSON.stringify(doc))}, version=version+1 where id='agency';`);

const server = createServer(dispatch);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const session = person => signSessionToken({ sub: person.id, email: person.email, name: person.name, scope: "cms", ttlSeconds: 600 }, process.env.AUTH_SECRET).token;
const admin = session(SAMPLE_PEOPLE.hannah);
const editor = session(SAMPLE_PEOPLE.daniel);
async function call(method, path, { token, site = "journal", body, key, status = 200 } = {}) {
  const response = await realFetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
    method, body: body && JSON.stringify(body),
    headers: { "Content-Type": "application/json", "x-workspace": "cedar-house", "x-site": site,
      ...(token && { Authorization: "Bearer " + token }), ...(key && { "Idempotency-Key": key }) }
  });
  const result = await response.json();
  assert.equal(response.status, status, `${method} ${path} ${JSON.stringify(result)}`);
  return result.data ?? result.error;
}
const settings = site => `/cms/agency/workspaces/cedar-house/sites/${site}`;
const inbox = "/cms/collections/form-submissions/records";

try {
  await call("POST", "/forms/submit", { body: { form: "contact" }, status: 404 });
  for (const site of ["journal", "shop"]) await call("PATCH", settings(site) + "/features", { token: admin, body: { features: ["forms"] } });
  await call("PATCH", settings("journal") + "/forms", { token: admin, body: {
    expectedVersion: 0, recipients: { default: [SAMPLE_PEOPLE.hannah.email, "former@example.test"], forms: {} }
  } });

  const key = randomUUID();
  const open = { form: "custom-trade-enquiry", fields: { companySize: 12, "trade_types": ["Retail", "Bar"], fragile: true, note: "Line one\nLine <b>two</b>" } };
  const [first, retry] = await Promise.all([1, 2].map(() => call("POST", "/forms/submit", { body: open, key, status: 201 })));
  assert.deepEqual(first, retry);
  assert.equal((await call("POST", "/forms/submit", { body: { ...open, fields: { note: "Changed" } }, key, status: 409 })).code, "submission_conflict");
  assert.equal(emails.length, 2, "a retry sends no second notification");
  const [answers, notice] = [SAMPLE_PEOPLE.hannah.email, "former@example.test"].map(to => emails.find(mail => mail.to[0] === to));
  assert.match(answers.html, /Line one<br>Line &lt;b&gt;two&lt;\/b&gt;/);
  assert.match(answers.text, /Trade types: Retail, Bar/);
  assert.doesNotMatch(JSON.stringify(notice), /Retail|Line one|forms\//);

  // A guest's hostile answers are refused with a reason, never stored or reported as an outage.
  for (const [change, status, code] of [
    [{ fields: { note: "a\u0000b" } }, 400, "validation_error"], [{ fields: { note: "a\udc00b" } }, 400, "validation_error"],
    [{ name: "a\u0000b" }, 400, "validation_error"], [{ email: "a\u0000@example.test" }, 400, "validation_error"],
    [{ fields: { "a\u0000": "x" } }, 400, "validation_error"], [{ fields: { nested: { deep: true } } }, 400, "validation_error"],
    [{ fields: { note: "x".repeat(70_000) } }, 413, "submission_too_large"]
  ]) {
    assert.equal((await call("POST", "/forms/submit", { body: { ...open, ...change }, status })).code, code, JSON.stringify(change).slice(0, 80));
  }
  assert.equal((await call("POST", "/forms/submit", { body: { ...open, website: "bot" } })).submissionId, "");
  assert.equal(emails.length, 2, "nothing refused sends a notification");

  await call("GET", inbox, { status: 401 });
  await call("GET", inbox, { token: editor, status: 403 });
  assert.equal((await call("GET", inbox, { token: admin, site: "shop" })).total, 0);
  const { records: [record], total } = await call("GET", inbox + "?search=respondent&sortKey=createdAt", { token: admin });
  assert.equal(total, 1);
  assert.equal(record.id, key);
  assert.equal(record.values.email, "");
  assert.deepEqual(JSON.parse(record.values.customFields).fields.map(({ label, value }) => [label, value]), [
    ["Company size", 12], ["Trade types", ["Retail", "Bar"]], ["Fragile", true], ["Note", "Line one\nLine <b>two</b>"]
  ]);
  const summary = async () => (await call("GET", "/cms/collections", { token: admin })).find(({ id }) => id === "form-submissions");
  assert.deepEqual([(await summary()).count, (await summary()).unreadSubmissions], [1, 1]);
  await call("POST", `${inbox}/${key}`, { token: admin, site: "shop", body: { action: "mark-read" }, status: 404 });
  assert.equal((await call("POST", `${inbox}/${key}`, { token: admin, body: { action: "mark-read" } })).values.unread, "");
  assert.equal((await summary()).unreadSubmissions, 0);

  const { records: exported } = await call("GET", inbox + "?purpose=export", { token: admin });
  const restore = { rows: exported.map(({ values }) => values), restore: { id: randomUUID(), count: 1 } };
  const [restored] = await call("POST", "/cms/collections/form-submissions/import", { token: admin, body: restore });
  assert.equal(restored.values.customFields, record.values.customFields);
  assert.deepEqual((await call("POST", "/cms/collections/form-submissions/import", { token: admin, body: restore })).map(({ id }) => id), [restored.id]);
  await call("DELETE", `${inbox}/${restored.id}`, { token: editor, status: 403 });
  await call("DELETE", `${inbox}/${restored.id}`, { token: admin });

  const { seen } = await call("GET", settings("journal") + "/forms", { token: admin });
  assert.deepEqual(seen, [{ id: open.form, count: 1, lastAt: record.createdAt }]);
  const usage = await call("GET", settings("journal") + "/usage", { token: admin });
  assert.deepEqual([Object.keys(usage).sort(), usage.submissions], [["bytes", "records", "submissions"], 1]);
  await call("GET", settings("journal") + "/usage", { token: editor, status: 403 });

  // A definition added later applies to the same website code.
  await call("PATCH", settings("journal") + "/forms", { token: admin, body: {
    expectedVersion: 1, definitions: [{ id: open.form, label: "Trade", fields: [{ key: "note", label: "Note", type: "text", required: true }] }]
  } });
  assert.ok((await call("POST", "/forms/submit", { body: { form: open.form, email: "a@example.test", fields: {} }, status: 400 })).details["fields.note"]);
  // Enable one rule after the first submission. A provider outage must leave
  // the enquiry saved and retry only the selected fields under the same ID.
  process.env.CRON_SECRET = "local-fixture-automation-credential-1234";
  process.env.WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_SITE_AUTOMATIONS = JSON.stringify([{
    id: "sales", label: "Trade enquiry", event: "form.submitted", form: open.form, fields: ["answer.note"],
    action: { type: "email", to: "sales@example.test", subject: "Trade" }
  }]);
  const submission = { body: { form: open.form, email: "a@example.test", fields: { note: "Hello" } }, key: randomUUID(), status: 201 };
  const submit = () => call("POST", "/forms/submit", submission);
  assert.deepEqual(await submit(), await submit());
  const activity = async () => (await call("GET", "/cms/activity", { token: admin })).events;
  const work = () => call("GET", "/cron/automations", { token: process.env.CRON_SECRET });
  assert.equal((await call("GET", "/cms/site-services", { token: admin })).activity, true);
  const history = await activity();
  assert.equal(history.length, 2, "one receipt and one delivery, no backlog or duplicate");
  assert.doesNotMatch(JSON.stringify(history), /Hello|@example|answer.note/);
  const delivery = history.find(event => event.direction === "out");
  assert.equal(delivery.status, "pending");
  await call("POST", "/cms/activity", { token: admin, body: { id: delivery.id }, status: 403 });
  assert.equal((await work()).retry, 1);
  assert.equal((await call("GET", inbox, { token: admin })).total, 2);
  assert.equal((await work()).delivered, 0, "wait for the retry interval");
  query(`update source_private.automation_events set due=now() where id=${literal(delivery.id)};`);
  assert.equal((await work()).delivered, 1);
  assert.equal((await work()).delivered, 0);
  assert.equal(deliveries.length, 2);
  assert.deepEqual(deliveries[0], deliveries[1]);
  assert.equal(deliveries[1].id, "source/" + delivery.id);
  assert.deepEqual(deliveries[1].message.to, ["sales@example.test"]);
  assert.match(deliveries[1].message.text, /Hello/);
  assert.doesNotMatch(deliveries[1].message.text, /a@example/);
  const completed = (await activity()).find(event => event.id === delivery.id);
  assert.equal(completed.status, "delivered");
  assert.equal(completed.attempts, 2);
  delete process.env.WORKSPACE_CEDAR_HOUSE__SITE_JOURNAL_SITE_AUTOMATIONS;
  console.log("Passed form → history → worker → email outage and retry under one delivery ID");

  // The form holds messages, so neither it nor the feature goes before they do.
  const { version, definitions } = await call("GET", settings("journal") + "/forms", { token: admin });
  const deleteForm = status => call("PATCH", settings("journal") + "/forms", { token: admin, status,
    body: { expectedVersion: version, definitions: definitions.filter(({ id }) => id !== open.form) } });
  assert.deepEqual((({ code, message }) => [code, message])(await deleteForm(409)), ["form_in_use", "“Trade” still has messages. Delete them first."]);
  assert.equal((await call("GET", settings("journal") + "/features", { token: admin })).inUse.forms, 1);
  assert.equal((await call("PATCH", settings("journal") + "/features", { token: admin, body: { features: [] }, status: 409 })).code, "capability_in_use");
  for (const { id } of (await call("GET", inbox, { token: admin })).records) await call("DELETE", `${inbox}/${id}`, { token: admin });
  assert.deepEqual((await deleteForm(200)).definitions, []);
  assert.deepEqual((await call("GET", settings("journal") + "/features", { token: admin })).inUse, {});

  // An installation without 005 keeps the CMS open and says what is missing.
  query("alter function public.source_forms(text,text,text,text,text,jsonb) rename to source_forms_off; alter function public.source_form_submit(text,text,jsonb) rename to source_form_submit_off;");
  assert.equal((await call("POST", "/forms/submit", { body: { ...open, form: "custom-other" }, status: 503 })).code, "forms_not_installed");
  assert.equal((await call("GET", settings("journal") + "/usage", { token: admin, status: 503 })).code, "forms_not_installed");
  assert.match((await summary()).unavailable, /aren't set up/);
  console.log("Passed HTTP → API → SQL form intake, isolation, retries, notifications, inbox, restore, definitions and missing migration");
} finally {
  server.close();
}
