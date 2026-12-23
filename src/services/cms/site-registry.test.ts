import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ApiResponse } from "../http.js";
import type { CmsCollectionSummary, CmsRecord, ListRecordsResult } from "../../domains/cms-schema/index.js";
import { validateFieldValue } from "../../domains/cms-schema/index.js";
import { fullSchemaSql, selectCheckConstraintName } from "../../../scripts/schema/sql.js";
import { parseEditorialCollections } from "./site-registry.js";
import type { RecordVersion } from "./versions.js";

const extensionId = "custom-courses";
const descriptor = {
  id: extensionId,
  label: "Courses",
  fields: [
    { key: "summary", label: "Summary", type: "textarea", required: true, format: "rich-text" },
    { key: "startsAt", label: "Starts at", type: "datetime" }
  ]
};
const lessons = {
  id: "custom-lessons",
  label: "Lessons",
  fields: [
    { key: "course", label: "Course", type: "reference", collectionId: extensionId, required: true },
    { key: "relatedCourses", label: "Related courses", type: "reference", collectionId: extensionId, cardinality: "multiple" },
    { key: "article", label: "Article", type: "reference", collectionId: "articles" }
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

test("descriptors provision single and ordered references to declared editorial collections", () => {
  // Forward references use the entire set of declarations for the current site.
  const [collection] = parseEditorialCollections(JSON.stringify([lessons, descriptor]));
  assert.deepEqual(collection.fields.slice(2), lessons.fields);
  const sql = fullSchemaSql([collection]);
  assert.match(sql, /"course" text/);
  assert.match(sql, /"related_courses" text/);
  assert.match(sql, /'relatedCourses', "related_courses"/);
  const full = fullSchemaSql(parseEditorialCollections(JSON.stringify([lessons, descriptor])));
  assert.ok(full.includes("cms_guard_reference('cms_extra_lessons', 'cms_extra_courses', 'related_courses', 'relatedCourses', true)"));
  assert.ok(full.includes("cms_guard_reference('cms_extra_lessons', 'articles', 'article', 'article', false)"));

  const [course] = lessons.fields;
  const rejected = [
    [lessons],
    [{ ...lessons, fields: [{ ...course, collectionId: "orders" }] }],
    [{ ...lessons, fields: [{ ...course, collectionId: "form-submissions" }] }],
    [{ ...lessons, fields: [{ ...course, collectionId: undefined }] }],
    [{ ...lessons, fields: [{ ...course, collectionId: "articles", cardinality: "unordered" }] }],
    [{ ...lessons, fields: [{ ...course, type: "text", collectionId: "articles" }] }],
    [{ ...lessons, fields: [{ key: "course", label: "Course", type: "text", cardinality: "multiple" }] }],
    [{ ...lessons, fields: [{ ...course, collectionId: "articles", format: "rich-text" }] }]
  ];
  for (const input of rejected) assert.throws(() => parseEditorialCollections(JSON.stringify(input)));
});

test("media, link and select descriptors use the built-in field kinds and validation", () => {
  const options = [{ value: "easy", label: "Easy" }, { value: "very-hard", label: "Very hard" }];
  const fields = [
    { key: "photo", label: "Photo", type: "image", required: true },
    { key: "clip", label: "Clip", type: "video" },
    { key: "brochure", label: "Brochure", type: "file" },
    { key: "booking", label: "Booking", type: "link" },
    { key: "level", label: "Level", type: "select", options }
  ];
  const parse = (list: unknown[]) => parseEditorialCollections(JSON.stringify([{ ...descriptor, fields: list }]))[0];
  const collection = parse(fields);
  assert.deepEqual(collection.fields.slice(2), [
    { ...fields[0], bucket: "cms-assets", accept: "image/*" },
    { ...fields[1], bucket: "cms-assets", accept: "video/*" },
    { ...fields[2], bucket: "cms-assets" },
    { ...fields[3], fragments: false },
    fields[4]
  ]);
  const [, , photo, clip, brochure, booking, level] = collection.fields;

  for (const value of ["https://example.com/a?b=c", "http://example.com", "mailto:hello@example.com", "tel:+27215550100", "/contact", "/contact#map"]) {
    assert.ok(validateFieldValue(booking, value, true), value);
  }
  const unsafe = [
    "javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\nscript:alert(1)", "vbscript:x", "data:text/html,<script>", "file:///etc/passwd",
    "ftp://example.com", "blob:https://example.com/1", "//evil.example", "/\\evil.example", "#top"
  ];
  for (const href of unsafe) {
    assert.throws(() => validateFieldValue(booking, href, false), href);
    for (const type of ["url", "file", "page", "section", "collection"]) {
      assert.throws(() => validateFieldValue(booking, JSON.stringify({ type, href, destinationId: "x", collectionId: "x", recordId: "x" }), false), type + href);
    }
  }
  for (const field of [photo, clip, brochure]) {
    assert.throws(() => validateFieldValue(field, "javascript:alert(1)", false), /uploaded file/);
    assert.throws(() => validateFieldValue(field, JSON.stringify({ src: "java\tscript:alert(1)" }), false), /uploaded file/);
    assert.match(String(validateFieldValue(field, JSON.stringify({ src: "https://media.example.com/x" }), true)), /media\.example\.com/);
  }
  assert.throws(() => validateFieldValue(photo, "", true), /required/);
  assert.equal(validateFieldValue(level, "very-hard", true), "very-hard");
  assert.throws(() => validateFieldValue(level, "Easy", false), /configured options/);

  const sql = fullSchemaSql([collection]);
  for (const column of ["photo", "clip", "brochure", "booking", "level"]) assert.match(sql, new RegExp(`"${column}" text`));
  assert.match(sql, /"level" in \('easy', 'very-hard'\)/);

  const select = { key: "level", label: "Level", type: "select" };
  const option = { value: "a", label: "A" };
  const rejected = [
    select,
    { ...select, options: [] },
    { ...select, options: [option, option] },
    { ...select, options: [{ value: "Not Allowed", label: "A" }] },
    { ...select, options: [{ value: "-a", label: "A" }] },
    { ...select, options: [{ value: "a".repeat(41), label: "A" }] },
    { ...select, options: [{ value: "a", label: "" }] },
    { ...select, options: [{ ...option, color: "red" }] },
    { ...select, options: Array.from({ length: 25 }, (_, index) => ({ value: "v" + index, label: "V" })) },
    { ...select, type: "text", options: [option] },
    { key: "photo", label: "Photo", type: "image", bucket: "private" },
    { key: "photo", label: "Photo", type: "image", cardinality: "multiple" },
    { key: "photo", label: "Photo", type: "image-gallery" },
    { key: "photo", label: "Photo", type: "constructor" }
  ];
  for (const field of rejected) assert.throws(() => parse([field]), JSON.stringify(field));
});

test("long select columns keep separate constraint names within PostgreSQL's limit", () => {
  const table = "cms_extra_" + "a".repeat(32);
  const names = ["difficulty_for_new_students", "difficulty_for_new_teachers"].map(column => selectCheckConstraintName(table, column));
  assert.equal(new Set(names).size, 2);
  for (const name of names) assert.ok(name.length <= 63);
  assert.equal(selectCheckConstraintName("site_settings", "analytics_provider"), "site_settings_analytics_provider_check");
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
      WORKSPACE_ALPHA_CMS_EDITORIAL_COLLECTIONS: JSON.stringify([lessons, descriptor]),
      WORKSPACE_ALPHA__SITE_PORTAL_CMS_EDITORIAL_COLLECTIONS: JSON.stringify([{
        ...descriptor, fields: [{ key: "durationMinutes", label: "Duration", type: "number" }]
      }, lessons]),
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
  async function request<T>(path: string, options: { site?: string; workspace?: string; body?: unknown; token?: string; method?: string } = {}) {
    const { site = "main", workspace = "alpha", body, token, method = body === undefined ? "GET" : "POST" } = options;
    const response = await fetch(`${apiOrigin}${path}`, {
      method,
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

  assert.deepEqual(data(main).find(({ id }) => id === lessons.id)?.fields.slice(2), lessons.fields);
  const lessonRecords = `/cms/collections/${lessons.id}/records`;
  const publishedLessons = `/content/collections/${lessons.id}/records`;
  const pending = data(await request<CmsRecord>(`${cms}/records`, {
    token, body: { values: { title: "Draft course", slug: "draft-course", summary: "Draft only" } }
  }));
  const otherSite = data(await request<CmsRecord>(`${cms}/records`, {
    site: "portal", token, body: { values: { title: "Portal course", slug: "portal-course", durationMinutes: 45 } }
  }));
  const lessonValues = { title: "Introduction", slug: "introduction", course: record.id };
  const foreign = await request(lessonRecords, {
    token, body: { values: { ...lessonValues, course: otherSite.id } }
  });
  assert.equal(foreign.status, 400);
  assert.ok(!foreign.envelope.ok);
  assert.match(foreign.envelope.error.message, /referenced record is missing/);
  const duplicate = await request(lessonRecords, {
    token, body: { values: { ...lessonValues, relatedCourses: JSON.stringify([record.id, record.id]) } }
  });
  assert.equal(duplicate.status, 400);
  assert.ok(!duplicate.envelope.ok);
  assert.match(duplicate.envelope.error.message, /duplicate references/);

  const relatedCourses = JSON.stringify([pending.id, record.id]);
  const lesson = data(await request<CmsRecord>(lessonRecords, {
    token, body: { values: { ...lessonValues, relatedCourses } }
  }));
  assert.deepEqual(data(await request<ListRecordsResult>(publishedLessons)).records, []);
  data(await request(`/cms/collections/${lessons.id}/status`, {
    token, body: { recordIds: [lesson.id], publishStatus: "queued_to_publish" }
  }));
  // The pending course exists in this site but has no public version yet.
  const blocked = await request("/cms/publish", { token, body: { collectionId: lessons.id } });
  assert.equal(blocked.status, 400);
  assert.ok(!blocked.envelope.ok);
  assert.match(blocked.envelope.error.message, /Related courses/);
  assert.deepEqual(data(await request<ListRecordsResult>(publishedLessons)).records, []);
  assert.deepEqual(data(await request<ListRecordsResult>(published)).records.map(row => row.id), [record.id]);
  data(await request(`${cms}/status`, { token, body: { recordIds: [pending.id], publishStatus: "queued_to_publish" } }));
  data(await request("/cms/publish", { token, body: { collectionId: extensionId } }));
  data(await request("/cms/publish", { token, body: { collectionId: lessons.id } }));
  const publicLesson = data(await request<ListRecordsResult>(publishedLessons)).records[0];
  assert.equal(publicLesson.values.course, record.id);
  assert.equal(publicLesson.values.relatedCourses, relatedCourses);
  const publicCourses = data(await request<ListRecordsResult>(published)).records;
  assert.deepEqual(new Set(publicCourses.map(({ id }) => id)), new Set([pending.id, record.id]));
  assert.deepEqual(data(await request<ListRecordsResult>(publishedLessons, { site: "portal" })).records, []);

  // Editing or reordering the working relationship does not mutate the published relationship.
  const editing = data(await request<CmsRecord>(`${lessonRecords}/${lesson.id}`, { token }));
  const updated = data(await request<CmsRecord>(`${lessonRecords}/${lesson.id}`, {
    method: "PUT", token, body: { record: {
      ...editing, values: { ...editing.values, relatedCourses: JSON.stringify([record.id, pending.id]) }
    }, expectedModifiedAt: editing.modifiedAt }
  }));
  assert.equal(updated.publishStatus, "draft");
  assert.equal(data(await request<ListRecordsResult>(publishedLessons)).records[0].values.relatedCourses, relatedCourses);

  const history = `${lessonRecords}/${lesson.id}/history`;
  assert.equal((await request(history)).status, 401);
  assert.equal((await request(history, { token, workspace: "beta" })).status, 403);
  assert.equal((await request(history, { token, site: "portal" })).status, 404);
  const { versions, hasMore } = data(await request<{ versions: RecordVersion[]; hasMore: boolean }>(history, { token }));
  assert.equal(hasMore, false);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].values.relatedCourses, relatedCourses);
  assert.equal(versions[0].createdAt, editing.modifiedAt);
  const body = { versionId: versions[0].id, expectedModifiedAt: updated.modifiedAt };
  assert.equal((await request(history, { token, body: { ...body, expectedModifiedAt: editing.modifiedAt } })).status, 409);
  assert.equal((await request(history, { token, body, site: "portal" })).status, 404);
  const restored = data(await request<{ record: CmsRecord }>(history, { token, body }));
  assert.equal(restored.record.values.relatedCourses, relatedCourses);
  assert.deepEqual(restored.record.liveValues, updated.liveValues);
  assert.equal((await request(history, { token, body })).status, 409);
});
