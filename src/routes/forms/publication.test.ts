import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { FormDefinition, FormPublicationResult } from "../../contracts/forms/index.js";
import { issueSession } from "../../services/auth/sessions.js";
import { MemoryDataStore } from "../../services/cms/memory-store.js";
import { resolveSiteDataDir, setDataStoreForTests } from "../../services/cms/resolve-store.js";
import { findRecords } from "../../services/cms/service.js";
import { formBuilderId } from "../../services/forms/publication.js";
import type { ApiHandler, ApiResponse } from "../../services/http.js";
import { environmentPrefix, withWorkspace } from "../../services/workspaces.js";
import builder from "../cms/form-builder.js";
import definitions from "./definitions.js";
import submit from "./submit.js";

const id = "custom-campaign";
const form = { id, label: "Enquiry", fields: [{ key: "choice2", type: "textarea", label: "Project" }] };
const question = { label: "サービス", choices: ["設計", "建築"], required: true };
const scope = { "x-workspace": "pilot", "x-site": "main" };
const prefix = environmentPrefix("pilot", "main");
const other = environmentPrefix("pilot", "other");
const email = "admin@example.test";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "forms-pilot-"));
  const env = {
    CMS_DATA_DIR: dir,
    CMS_WORKSPACES: JSON.stringify([{
      slug: "pilot", name: "Pilot", members: [email],
      sites: [{ slug: "main", name: "Main" }, { slug: "other", name: "Other" }]
    }]),
    [prefix + "PLATFORM_FORMS"]: JSON.stringify([form]),
    [other + "PLATFORM_FORMS"]: JSON.stringify([form]),
    [prefix + "PLATFORM_FORM_BUILDER"]: id,
    [other + "PLATFORM_FORM_BUILDER"]: id,
    [prefix + "CMS_ADMINS"]: email,
    [other + "FORM_RESPONDERS"]: email
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  setDataStoreForTests(new MemoryDataStore());
  t.after(async () => {
    setDataStoreForTests(undefined);
    await rm(dir, { force: true, recursive: true });
  });
  const { token } = issueSession({ scope: "cms", email, id: "cms:" + email, name: "Editor", role: "editor" });
  return { authorization: "Bearer " + token };
}

async function call<T>(route: ApiHandler, body?: unknown, headers: Record<string, string> = {}) {
  let status = 0;
  let result!: ApiResponse<T>;
  const request = {
    headers: { ...scope, ...headers }, query: { form: id }, method: body ? "POST" : "GET", body
  } as unknown as VercelRequest;
  const response = {
    status(code: number) { status = code; return response; },
    setHeader() { return response; },
    json(data: ApiResponse<T>) { result = data; }
  } as unknown as VercelResponse;
  await route(request, response);
  return { status, result };
}

async function success<T>(route: ApiHandler, body?: unknown, headers?: Record<string, string>) {
  const { result } = await call<T>(route, body, headers);
  assert.ok(result.ok, JSON.stringify(result));
  return result.data;
}

test("publication stays scoped, preserves old records and only accepts new answers against the reviewed revision", async (t) => {
  const admin = await fixture(t);
  const first = await success<FormDefinition>(builder, undefined, admin);
  assert.deepEqual(await success(definitions), first);
  const payload = { form: id, revision: first.revision, email: "visitor@example.test", fields: { choice2: "Brief" } };
  const attempt = { "idempotency-key": randomUUID() };
  const receipt = await success(submit, payload, attempt);
  const publish = { id, baseRevision: first.revision, question };
  assert.equal((await call(builder, publish)).status, 401);
  assert.equal((await call(builder, publish, { ...admin, "x-site": "other" })).status, 403);
  const { current } = await success<FormPublicationResult>(builder, publish, admin);
  assert.equal(current.fields[1].key, "choice3");
  assert.equal(current.fields[1].label, question.label);
  assert.deepEqual(await success(definitions), current);
  assert.deepEqual(await success(definitions, undefined, { "x-site": "other" }), first);
  assert.deepEqual(await success(submit, payload, attempt), receipt);
  const stale = await call(submit, payload);
  assert.equal(stale.status, 409);
  assert.ok(!stale.result.ok && stale.result.error.code === "form_changed");
  const currentPayload = { ...payload, revision: current.revision };
  assert.equal((await call(submit, currentPayload)).status, 400);
  await success(submit, { ...currentPayload, fields: { choice2: "Brief", choice3: "option-2" } });
  const saved = await withWorkspace({ headers: scope }, true, () => findRecords("form-submissions", () => true));
  assert.equal(saved.length, 2);
  const answers = (revision: string) => JSON.parse(String(saved.find(({ values }) => values.formRevision === revision)?.values.customFields)).fields;
  assert.equal(answers(first.revision).length, 1);
  assert.equal(answers(current.revision)[1].optionLabel, question.choices[1]);
});

test("concurrent additions arbitrate once, a lost acknowledgement replays its own successor even after another publication", async (t) => {
  const admin = await fixture(t);
  const baseRevision = (await success<FormDefinition>(definitions)).revision;
  const proposals = [question, { ...question, label: "Another question" }].map((question) => ({ id, baseRevision, question }));
  const responses = await Promise.all(proposals.map((proposal) => call<FormPublicationResult>(builder, proposal, admin)));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
  const winner = proposals[responses.findIndex(({ status }) => status === 200)];
  const replay = await success<FormPublicationResult>(builder, winner, admin);
  assert.equal(replay.alreadyPublished, true);
  assert.equal(replay.current.fields.length, 2);
  const second = await success<FormPublicationResult>(builder, {
    id, baseRevision: replay.current.revision, question: { ...question, label: "Location" }
  }, admin);
  const late = await success<FormPublicationResult>(builder, winner, admin);
  assert.equal(late.publishedRevision, replay.publishedRevision);
  assert.deepEqual(late.current, second.current);
  assert.equal(late.current.fields.length, 3);
});

test("invalid choices never publish and the pilot is disabled unless explicitly selected in local configuration", async (t) => {
  const admin = await fixture(t);
  const first = await success<FormDefinition>(definitions);
  for (const choices of [[], [" "], ["A", "a "], ["x".repeat(81)], [12], Array.from({ length: 25 }, (_, i) => String(i))]) {
    assert.equal((await call(builder, { id, baseRevision: first.revision, question: { ...question, choices } }, admin)).status, 400);
  }
  assert.deepEqual(await success(definitions), first);
  delete process.env[prefix + "PLATFORM_FORM_BUILDER"];
  assert.equal((await call(builder, undefined, admin)).status, 404);
  process.env[prefix + "PLATFORM_FORM_BUILDER"] = id;
  await withWorkspace({ headers: scope }, true, () => {
    assert.equal(formBuilderId(), id);
    const prior = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      assert.equal(formBuilderId(), undefined);
    } finally {
      if (prior === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prior;
    }
  });
});

test("the final slot remains replayable and an unreadable history never falls back to the old form", async (t) => {
  const admin = await fixture(t);
  process.env[prefix + "PLATFORM_FORMS"] = JSON.stringify([{
    ...form, fields: Array.from({ length: 15 }, (_, index) => ({ key: "question" + index, label: "Question " + index, type: "text" }))
  }]);
  const { revision } = await success<FormDefinition>(definitions);
  const last = { id, baseRevision: revision, question };
  const { current } = await success<FormPublicationResult>(builder, last, admin);
  assert.equal(current.fields.length, 16);
  assert.equal((await success<FormPublicationResult>(builder, last, admin)).alreadyPublished, true);
  assert.equal((await call(builder, { ...last, baseRevision: current.revision }, admin)).status, 400);
  const dir = await withWorkspace({ headers: scope }, true, resolveSiteDataDir);
  await writeFile(join(dir, "form-revisions", revision + ".json"), "{");
  assert.equal((await call(definitions)).status, 503);
  assert.equal((await call(builder, last, admin)).status, 503);
});
