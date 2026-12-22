import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import handler from "../../../api/index.js";
import { cmsApiPaths, type CmsRecord } from "../../domains/cms-schema/index.js";
import { MemoryDataStore } from "./memory-store.js";
import { listRecordVersions, restoreRecordVersion } from "./history.js";
import { createSlugRedirect, liveRedirects, publicRedirects } from "./redirects.js";
import { setDataStoreForTests } from "./resolve-store.js";
import { createRecord, getRecord, importRecords, importUpdates, listRecords, publishQueued, saveRecord, setPublishStatus } from "./service.js";

const collection = "article-categories";
const id = "category";
const now = "2026-12-18T08:00:00.000Z";
const category: CmsRecord = {
  id, publishStatus: "draft", createdAt: now, modifiedAt: now,
  values: { name: "Recipes", slug: "recipes" },
  liveValues: { name: "Recipes", slug: "food" }
};
const change = { liveSlug: "food", slug: "recipes" };
const expected = { sourcePath: "blog/category/food", targetUrl: "/blog/category/recipes", statusCode: 301, permanent: true };

function fixture(t: TestContext) {
  const env = process.env;
  process.env = { NODE_ENV: "test" };
  setDataStoreForTests(new MemoryDataStore(() => ({ [collection]: [category] })));
  t.after(() => {
    process.env = env;
    setDataStoreForTests(undefined);
  });
}

test("a scoped editor can opt in once, and only the snapshot containing the new route exposes the redirect", async t => {
  fixture(t);
  const email = "editor@example.test";
  process.env.CMS_AUTH_MODE = "open";
  process.env.AUTH_SECRET = "redirect-auth-fixture";
  process.env.CMS_WORKSPACES = JSON.stringify([
    { slug: "alpha", name: "Alpha", members: [email] },
    { slug: "beta", name: "Beta", members: ["other@example.test"] }
  ]);
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const api = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api";
  const signin = await fetch(api + "/auth/sign-in", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope: "cms", email, password: "local" })
  });
  const auth = "Bearer " + (await signin.json()).data.token;
  const headers = { "X-Workspace": "alpha", "Content-Type": "application/json", Authorization: auth };
  const create = (body: unknown = change, overrides: Record<string, string> = {}) => fetch(api + cmsApiPaths.slugRedirect(collection, id), {
    method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(body)
  });
  assert.equal((await create(change, { Authorization: "" })).status, 401);
  assert.equal((await create(change, { "X-Workspace": "beta" })).status, 403);
  assert.equal((await create({ ...change, liveSlug: "wrong" })).status, 409);
  assert.equal((await create({ ...change, slug: "../outside" })).status, 400);
  const created = await create({ ...change, sourcePath: "ignored", targetUrl: "https://wrong.test" });
  assert.equal(created.status, 200);
  const rule: CmsRecord = (await created.json()).data;
  assert.equal(rule.values.targetUrl, expected.targetUrl);
  assert.equal(rule.values.sourcePath, expected.sourcePath);
  assert.equal(rule.values.statusCode, "301");
  assert.equal((await (await create()).json()).data.id, rule.id);
  const list = await fetch(api + cmsApiPaths.records("redirect-rules"), { headers });
  assert.equal((await list.json()).data.total, 1);
  const live = await fetch(api + "/content/redirects", { headers: { "X-Workspace": "alpha" } });
  assert.deepEqual((await live.json()).data.redirects, []);
  assert.deepEqual(publicRedirects([rule], { [collection]: [category] }), [expected]);
  const stranger = { ...category, id: "another" };
  assert.deepEqual(publicRedirects([rule], { [collection]: [stranger] }), []);
  const reused = { ...stranger, values: { slug: "food" } };
  assert.deepEqual(publicRedirects([rule], { [collection]: [category, reused] }), []);
});

test("linked endpoints are protected from edits, imported updates and restores while slug actions can revise dotted URLs", async t => {
  fixture(t);
  const rule = await createSlugRedirect(collection, id, change);
  const rules = "redirect-rules";
  for (const patch of [{ sourcePath: "older/alias" }, { targetUrl: "/new" }]) {
    await assert.rejects(saveRecord(rules, rule.id, { ...rule, values: { ...rule.values, ...patch } }), /manual redirect/);
  }
  await assert.rejects(importUpdates(rules, "sourcePath", [{ sourcePath: expected.sourcePath, targetUrl: "/new" }]), /manual redirect/);
  const noted = await saveRecord(rules, rule.id, { ...rule, values: { ...rule.values, notes: "Updated" } });
  const { versions } = await listRecordVersions(rules, rule.id);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].values.targetUrl, undefined);
  assert.equal(versions[0].values.sourcePath, undefined);
  for (const slug of [".", ".."]) {
    await assert.rejects(createSlugRedirect(collection, id, { ...change, slug }), { code: "validation" });
  }
  const slug = "release.v1";
  await saveRecord(collection, id, { ...category, values: { ...category.values, slug } });
  const updated = await createSlugRedirect(collection, id, { ...change, slug, replaceModifiedAt: noted.modifiedAt });
  const restored = await restoreRecordVersion(rules, rule.id, versions[0].id, updated.modifiedAt);
  assert.equal(restored.values.notes, "");
  assert.equal(restored.values.targetUrl, "/blog/category/release.v1");
  await setPublishStatus(collection, [id], "queued_to_publish");
  await publishQueued(collection);
  assert.deepEqual(await liveRedirects(), [{ ...expected, targetUrl: restored.values.targetUrl }]);
});

test("consecutive published renames flatten to one hop and withdrawing the item removes both public rules", async t => {
  fixture(t);
  await createSlugRedirect(collection, id, change);
  await setPublishStatus(collection, [id], "queued_to_publish");
  await publishQueued(collection);
  assert.deepEqual(await liveRedirects(), [expected]);
  const current = await getRecord(collection, id);
  await saveRecord(collection, id, { ...current, values: { ...current.values, slug: "cooking" } });
  await createSlugRedirect(collection, id, { liveSlug: "recipes", slug: "cooking" });
  assert.deepEqual(await liveRedirects(), [expected]);
  await setPublishStatus(collection, [id], "queued_to_publish");
  await publishQueued(collection);
  const rules = await liveRedirects();
  assert.equal(rules.length, 2);
  assert.ok(rules.every(rule => rule.targetUrl === "/blog/category/cooking"));
  await setPublishStatus(collection, [id], "not_published");
  assert.deepEqual(await liveRedirects(), []);
  await assert.rejects(createSlugRedirect(collection, id, { liveSlug: "recipes", slug: "cooking" }), { code: "conflict" });
});

test("changing a pending target requires another opt-in against the current rule version", async t => {
  fixture(t);
  const rule = await createSlugRedirect(collection, id, change);
  const current = await getRecord(collection, id);
  await saveRecord(collection, id, { ...current, values: { ...current.values, slug: "cooking" } });
  const next = { ...change, slug: "cooking" };
  await assert.rejects(createSlugRedirect(collection, id, next), { code: "conflict" });
  await assert.rejects(createSlugRedirect(collection, id, { ...next, replaceModifiedAt: "stale" }), { code: "conflict" });
  const updated = await createSlugRedirect(collection, id, { ...next, replaceModifiedAt: rule.modifiedAt });
  assert.equal(updated.id, rule.id);
  assert.equal(updated.values.targetUrl, "/blog/category/cooking");
  assert.equal((await listRecords("redirect-rules", {})).total, 1);
});

test("canonical aliases conflict and imports, creates and saves cannot forge a generated rule", async t => {
  fixture(t);
  const forged = { sourcePath: "/blog/category/food/", targetUrl: "/new", statusCode: "301", ruleId: "slug:article-categories:category:food" };
  const [imported] = await importRecords("redirect-rules", [forged]);
  assert.notEqual(imported.values.ruleId, forged.ruleId);
  const manual = await createRecord("redirect-rules", { ...forged, sourcePath: "old" });
  assert.notEqual(manual.values.ruleId, forged.ruleId);
  const updated = await saveRecord("redirect-rules", manual.id, { ...manual, values: { ...manual.values, ruleId: forged.ruleId } });
  assert.notEqual(updated.values.ruleId, forged.ruleId);
  await assert.rejects(createSlugRedirect(collection, id, change), { code: "conflict" });
  await assert.rejects(createSlugRedirect("faqs", id, change), { code: "validation" });
  assert.equal((await liveRedirects()).length, 2);
});

test("a schema-only site ignores stale links to absent collections and still serves manual redirects", async t => {
  fixture(t);
  const rule = await createSlugRedirect(collection, id, change);
  await createRecord("redirect-rules", { sourcePath: "old", targetUrl: "/new" });
  process.env.SOURCE_SHARED_CMS = "1";
  assert.deepEqual(await liveRedirects(), [{ ...expected, sourcePath: "old", targetUrl: "/new" }]);
  assert.deepEqual(publicRedirects([rule], { [collection]: [category] }), []);
  await assert.rejects(createSlugRedirect(collection, id, change), { code: "validation" });
});
