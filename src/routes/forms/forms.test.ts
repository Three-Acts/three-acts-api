import assert from "node:assert/strict";
import test from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { MemoryDataStore } from "../../services/cms/memory-store.js";
import { setDataStoreForTests } from "../../services/cms/resolve-store.js";
import { findRecords, importRecords, listCollections } from "../../services/cms/service.js";
import { validateConfiguredSubmission, type FormDefinition } from "../../contracts/forms/index.js";
import type { ApiFailure, ApiSuccess } from "../../services/http.js";
import { environmentPrefix, withWorkspace } from "../../services/workspaces.js";
import definitions from "./definitions.js";
import submit from "./submit.js";

/** Minimal `VercelRequest`/`VercelResponse` pair `withApi` needs, capturing the response for assertions. */
function makeExchange(body: unknown, headers: Record<string, string> = {}): {
  request: VercelRequest;
  response: VercelResponse;
  result: () => { status: number; body: unknown };
} {
  let status = 200;
  let responseBody: unknown;

  const request = {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
    query: {},
    cookies: {}
  } as unknown as VercelRequest;

  const response = {
    status(code: number) {
      status = code;
      return response;
    },
    setHeader() {
      return response;
    },
    json(payload: unknown) {
      responseBody = payload;
      return response;
    },
    end() {
      return response;
    }
  } as unknown as VercelResponse;

  return { request, response, result: () => ({ status, body: responseBody }) };
}

async function submitForm(body: unknown, headers?: Record<string, string>): Promise<{ status: number; body: ApiSuccess<{ received: true; submissionId: string }> | ApiFailure }> {
  const exchange = makeExchange(body, headers);
  await submit(exchange.request, exchange.response);
  return exchange.result() as { status: number; body: ApiSuccess<{ received: true; submissionId: string }> | ApiFailure };
}

function freshStore(t: import("node:test").TestContext): void {
  setDataStoreForTests(new MemoryDataStore());
  t.after(() => setDataStoreForTests(undefined));
}

function setEnvironment(t: import("node:test").TestContext, assignments: Record<string, string>): void {
  for (const [key, value] of Object.entries(assignments)) {
    const old = process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
    process.env[key] = value;
  }
}

async function readDefinition(id: string, headers?: Record<string, string>) {
  const exchange = makeExchange(undefined, headers);
  exchange.request.method = "GET";
  exchange.request.query = { form: id };
  await definitions(exchange.request, exchange.response);
  return exchange.result() as { status: number; body: ApiSuccess<FormDefinition> | ApiFailure };
}

test("POST /api/forms/submit — contact form stores the right form and score", async (t) => {
  freshStore(t);

  const { status, body } = await submitForm({
    form: "contact",
    name: "Ada Lovelace",
    email: "ada@example.com",
    message: "Do you ship internationally?",
    consent: true
  });

  assert.equal(status, 201);
  assert.equal(body.ok, true);
  const data = (body as ApiSuccess<{ received: true; submissionId: string }>).data;
  assert.equal(data.received, true);
  assert.ok(data.submissionId.startsWith("sub_"), `expected submissionId to start with "sub_", got ${data.submissionId}`);

  const [record] = await findRecords("form-submissions", (candidate) => candidate.values.email === "ada@example.com");
  assert.ok(record, "expected a stored form-submissions record");
  assert.equal(record.values.form, "contact");
  assert.equal(record.values.submittedBy, "Ada Lovelace");
  assert.equal(record.values.submissionId, data.submissionId);
  assert.equal(record.values.score, 30);
  assert.equal(record.values.marketingConsent, "unconfirmed");
});

test("POST /api/forms/submit — inquiry form stores company/phone and a higher score", async (t) => {
  freshStore(t);

  const { status, body } = await submitForm({
    form: "inquiry",
    name: "Wholesale Buyer",
    email: "buyer@example.com",
    message: "Interested in a wholesale account.",
    company: "Roast Co",
    phone: "+27 21 555 0100",
    consent: true
  });

  assert.equal(status, 201);
  const [record] = await findRecords("form-submissions", (candidate) => candidate.values.email === "buyer@example.com");
  assert.ok(record);
  assert.equal(record.values.form, "inquiry");
  assert.equal(record.values.company, "Roast Co");
  assert.equal(record.values.phone, "+27 21 555 0100");
  // inquiry base score (60) + company (15) + phone (10).
  assert.equal(record.values.score, 85);
  assert.equal((body as ApiSuccess<unknown>).ok, true);
});

test("POST /api/forms/submit — newsletter records a request without asserting subscription", async (t) => {
  freshStore(t);

  const { status } = await submitForm({
    form: "newsletter",
    email: "subscriber@example.com"
  });

  assert.equal(status, 201);
  const [record] = await findRecords("form-submissions", (candidate) => candidate.values.email === "subscriber@example.com");
  assert.ok(record);
  assert.equal(record.values.submittedBy, "Newsletter signup request");
  assert.equal(record.values.form, "newsletter");
  // newsletter base score (10), no company/phone/message/consent bonuses.
  assert.equal(record.values.score, 10);
});

test("POST /api/forms/submit — honeypot short-circuits without storing anything", async (t) => {
  freshStore(t);

  const { status, body } = await submitForm({
    form: "contact",
    name: "Bot",
    email: "bot@example.com",
    message: "buy pills",
    website: "http://spam.example"
  });

  assert.equal(status, 200);
  const data = (body as ApiSuccess<{ received: true; submissionId: string }>).data;
  assert.equal(data.received, true);
  assert.equal(data.submissionId, "");

  const matches = await findRecords("form-submissions", (candidate) => candidate.values.email === "bot@example.com");
  assert.equal(matches.length, 0, "expected no record stored for a honeypot-tripped submission");
});

test("POST /api/forms/submit — invalid email is a 400 validation_error with a details map", async (t) => {
  freshStore(t);

  const { status, body } = await submitForm({
    form: "contact",
    name: "Bad Email",
    email: "not-an-email",
    message: "hello"
  });

  assert.equal(status, 400);
  assert.equal(body.ok, false);
  const failure = body as ApiFailure;
  assert.equal(failure.error.code, "validation_error");
  assert.ok(failure.error.message.length > 0);
  assert.ok(failure.error.details && typeof failure.error.details === "object");
  assert.match((failure.error.details as Record<string, string>).email, /valid email/);

  const matches = await findRecords("form-submissions", (candidate) => candidate.values.email === "not-an-email");
  assert.equal(matches.length, 0, "expected no record stored for an invalid submission");
});

test("POST /api/forms/submit — a 6th submission from the same email within 10 minutes is rate limited", async (t) => {
  freshStore(t);

  for (let index = 0; index < 5; index += 1) {
    const { status } = await submitForm({
      form: "newsletter",
      email: "frequent@example.com"
    });
    assert.equal(status, 201, `submission ${index + 1} should succeed`);
  }

  const { status, body } = await submitForm({
    form: "newsletter",
    email: "frequent@example.com"
  });

  assert.equal(status, 429);
  const failure = body as ApiFailure;
  assert.equal(failure.error.code, "rate_limited");

  const matches = await findRecords("form-submissions", (candidate) => candidate.values.email === "frequent@example.com");
  assert.equal(matches.length, 5, "expected exactly the first 5 submissions to be stored");
});

const configuredForm = {
  id: "custom-tour",
  label: "Tour request",
  fields: [
    { key: "groupSize", type: "text", label: "Group size", required: true },
    { key: "time", type: "select", label: "Tour time", options: [{ value: "am", label: "Morning" }] },
    { key: "acceptTerms", type: "boolean", label: "Tour terms", required: true }
  ]
};

test("configured forms keep definitions scoped and enforce the revision before consuming the rate limit", async (t) => {
  freshStore(t);
  const scope = "forms-client";
  setEnvironment(t, {
    CMS_WORKSPACES: JSON.stringify([{
      slug: scope, name: "Forms client", members: [],
      sites: [{ slug: "main", name: "Main" }, { slug: "other", name: "Other" }, { slug: "closed", name: "Closed" }]
    }]),
    [environmentPrefix(scope, "main") + "PLATFORM_FORMS"]: JSON.stringify([configuredForm]),
    [environmentPrefix(scope, "other") + "PLATFORM_FORMS"]: JSON.stringify([{ ...configuredForm, label: "Other request" }]),
    [environmentPrefix(scope, "closed") + "PLATFORM_FEATURES"]: "auth"
  });
  const headers = (site: string) => ({ "x-workspace": scope, "x-site": site });
  const [main, other, closed] = await Promise.all(["main", "other", "closed"].map((site) => readDefinition(configuredForm.id, headers(site))));
  assert.ok(main.body.ok && other.body.ok && !closed.body.ok);
  assert.equal(main.body.data.label, "Tour request");
  assert.equal(other.body.data.label, "Other request");
  assert.notEqual(main.body.data.revision, other.body.data.revision);
  assert.equal(closed.body.error.code, "feature_disabled");
  const request = {
    form: configuredForm.id,
    revision: other.body.data.revision,
    email: "private-visitor@example.test",
    name: "Private Visitor",
    fields: { groupSize: " 12 ", time: "am", acceptTerms: true }
  };
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const mismatch = await submitForm(request, headers("main"));
    assert.equal(mismatch.status, 409);
    assert.ok(!mismatch.body.ok);
    assert.equal(mismatch.body.error.code, "form_changed");
  }

  const valid = { ...request, revision: main.body.data.revision };
  const incorrect = { ...valid, fields: { time: "id-not-in-definition", acceptTerms: false } };
  const invalid = await submitForm(incorrect, headers("main"));
  assert.equal(invalid.status, 400);
  assert.ok(!invalid.body.ok);
  assert.deepEqual(Object.keys(invalid.body.error.details as object).sort(), ["fields.acceptTerms", "fields.groupSize", "fields.time"]);
  assert.deepEqual(validateConfiguredSubmission(main.body.data, incorrect), { ok: false, errors: invalid.body.error.details });
  const injected = await submitForm({ ...valid, fields: JSON.parse('{"__proto__":{"spoof":"1"}}') }, headers("main"));
  assert.equal(injected.status, 400);
  const disabled = await submitForm(valid, headers("closed"));
  assert.equal(disabled.status, 404);

  const submitted = await submitForm(valid, headers("main"));
  assert.equal(submitted.status, 201);
  assert.ok(submitted.body.ok);
  assert.deepEqual(Object.keys(submitted.body.data).sort(), ["received", "submissionId"]);
  const stored = await withWorkspace({ headers: headers("main") }, true, () => findRecords("form-submissions", () => true));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].values.submissionId, submitted.body.data.submissionId);
  assert.equal(stored[0].values.form, configuredForm.id);
  assert.deepEqual(JSON.parse(String(stored[0].values.customFields)), {
    formLabel: "Tour request",
    fields: [
      { key: "groupSize", label: "Group size", value: "12" },
      { key: "time", label: "Tour time", value: "am", optionLabel: "Morning" },
      { key: "acceptTerms", label: "Tour terms", value: true }
    ]
  });
});

test("only a committed exact retry gets its receipt across a definition change", async (t) => {
  freshStore(t);
  setEnvironment(t, { PLATFORM_FORMS: JSON.stringify([configuredForm]) });
  const original = await readDefinition(configuredForm.id);
  assert.ok(original.body.ok);
  const request = {
    form: configuredForm.id, revision: original.body.data.revision, email: "retry@example.test",
    fields: { groupSize: "4", time: "am", acceptTerms: true }
  };
  const accepted = { "idempotency-key": crypto.randomUUID() };
  const lost = await submitForm(request, accepted);
  assert.equal(lost.status, 201);

  process.env.PLATFORM_FORMS = JSON.stringify([{ ...configuredForm, label: "Updated tour" }]);
  const updated = await readDefinition(configuredForm.id);
  assert.ok(updated.body.ok);
  assert.notEqual(request.revision, updated.body.data.revision);
  assert.deepEqual(await submitForm(request, accepted), lost);
  const changed = await submitForm({ ...request, email: "other@example.test" }, accepted);
  assert.ok(!changed.body.ok);
  assert.equal(changed.body.error.code, "submission_conflict");

  const unsaved = { "idempotency-key": crypto.randomUUID() };
  for (const revision of [request.revision, undefined]) {
    const stale = await submitForm({ ...request, revision }, unsaved);
    assert.equal(stale.status, 409);
    assert.ok(!stale.body.ok);
    assert.equal(stale.body.error.code, "form_changed");
  }
  const records = () => findRecords("form-submissions", (record) => record.values.email === request.email);
  assert.equal((await records()).length, 1);
  // A rejection never reserved the key. Even a low-level caller can submit the reviewed revision.
  const second = await submitForm({ ...request, revision: updated.body.data.revision }, unsaved);
  assert.equal(second.status, 201);
  assert.notDeepEqual(second.body, lost.body);
  assert.equal((await records()).length, 2);
});

test("retired form backups restore their answers and malformed configuration leaves built-in forms usable", async (t) => {
  freshStore(t);
  setEnvironment(t, { PLATFORM_FORMS: JSON.stringify([{ ...configuredForm, enabled: false }]) });
  assert.equal((await readDefinition(configuredForm.id)).status, 404);
  const listed = (await listCollections()).find((entry) => entry.id === "form-submissions")?.fields.find((field) => field.key === "form");
  assert.equal(listed?.type === "select" && listed.options.some(({ value }) => value === configuredForm.id), true);

  // Restore a second custom form that no longer appears in this site's definition at all.
  const snapshot = JSON.stringify({ formLabel: "Prior label", fields: [{ key: "time", label: "Earlier question", value: "am", optionLabel: "Morning" }] });
  const obsolete = { form: "custom-retired", email: "restore@example.test", submittedBy: "Historical sender", customFields: snapshot };
  const [restored] = await importRecords("form-submissions", [obsolete]);
  assert.equal(restored.values.form, "custom-retired");
  assert.equal(restored.values.customFields, snapshot);
  await assert.rejects(importRecords("form-submissions", [{ ...obsolete, customFields: '{"privateObject":{}}' }]), /valid form response snapshot/);
  await assert.rejects(importRecords("form-submissions", [{ ...obsolete, form: "contact" }]), /Only a custom form/);
  assert.equal((await readDefinition("custom-retired")).status, 404);

  process.env.PLATFORM_FORMS = '[{"id":"custom-tour","label":"Broken","fields":[{"key":"constructor"}]}]';
  assert.equal((await readDefinition(configuredForm.id)).status, 503);
  assert.equal((await submitForm({ form: "newsletter", email: "still-available@example.test" })).status, 201);
  assert.ok((await listCollections()).some(({ id }) => id === "articles"));
});

test("provider write errors never expose private custom form answers", async (t) => {
  class FailingStore extends MemoryDataStore {
    override async insertRecords(): Promise<never> {
      throw new Error("provider error includes PRIVATE_ANSWER");
    }
  }
  setDataStoreForTests(new FailingStore());
  t.after(() => setDataStoreForTests(undefined));
  setEnvironment(t, { PLATFORM_FORMS: JSON.stringify([configuredForm]) });
  const { body } = await readDefinition(configuredForm.id);
  assert.ok(body.ok);
  const failure = await submitForm({
    form: configuredForm.id, revision: body.data.revision, email: "failed@example.test",
    fields: { groupSize: "PRIVATE_ANSWER", acceptTerms: true }
  });
  assert.equal(failure.status, 503);
  assert.ok(!failure.body.ok);
  assert.equal(failure.body.error.code, "forms_unavailable");
  assert.doesNotMatch(JSON.stringify(failure.body), /PRIVATE_ANSWER/);
});

test("POST /api/forms/submit refuses text that can't be stored instead of reporting an outage", async (t) => {
  freshStore(t);
  const enquiry = { form: "contact", name: "Ada", email: "nul@example.com", message: "Hello" };
  for (const field of ["name", "email", "message", "company", "phone"]) {
    for (const bad of ["a\u0000b@example.com", "a\udc00b@example.com"]) {
      const { status, body } = await submitForm({ ...enquiry, [field]: bad });
      assert.equal(status, 400, field);
      const { error } = body as ApiFailure;
      assert.equal(error.code, "validation_error");
      const label = { name: "name", email: "email address", message: "message", company: "company name", phone: "phone number" }[field];
      assert.equal(error.message, `The ${label} has characters that can't be used. Type it again.`);
      assert.deepEqual(error.details, { [field]: error.message });
    }
  }
  assert.equal((await findRecords("form-submissions", (record) => record.values.email === enquiry.email)).length, 0);
  // Text pasted from office documents and PDFs carries controls the database stores.
  const pasted = "Line one\r\n\tLine two 🙂 soft\u000Bbreak, page\u000Cbreak, \u0002, O\u0092Brien";
  assert.equal((await submitForm({ ...enquiry, name: "O\u0092Brien", message: pasted })).status, 201);
});
