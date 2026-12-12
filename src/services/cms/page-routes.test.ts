import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import test from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { listRecordsQuery, type CmsRecord, type ListRecordsResult } from "../../domains/cms-schema/index.js";
import records from "../../routes/cms/collections/[collectionId]/records.js";
import type { ApiResponse } from "../http.js";
import { readLiveMarker } from "../publishing/revision.js";
import { MemoryDataStore } from "./memory-store.js";
import { parsePageRoutes } from "./page-routes.js";
import { setDataStoreForTests } from "./resolve-store.js";
import { importRecords, importUpdates, saveRecord } from "./service.js";

const route = { path: "/services", title: "Our services", description: "What we offer" };
const manifest = {
  version: 1, site: "default/main", builtAt: "2026-12-01T00:00:00.000Z", source: "api",
  canonicalOrigin: "https://brand.example", titleTemplate: "%s · Studio", routes: [route]
};

test("only deployed defaults for this website are accepted, without passthrough fields", () => {
  assert.equal(listRecordsQuery({ pageRoutes: true }), "?pageRoutes=1");
  assert.deepEqual(parsePageRoutes({ ...manifest, routes: [{ ...route, extra: true }] }, manifest.site, manifest.canonicalOrigin).routes, [route]);
  for (const invalid of [
    { site: "default/store" }, { version: 2 }, { builtAt: "today" }, { source: "draft" }, { source: "staging" }, { source: "mock" },
    { canonicalOrigin: "https://shop.example" }, { canonicalOrigin: "https://brand.example/path" }, { canonicalOrigin: undefined },
    { routes: [route, { ...route, path: "/Services" }] },
    ...["//external", "/article?x", "/services/", "/../a", "/a#b", "path"].map(path => ({ routes: [{ ...route, path }] }))
  ]) assert.throws(() => parsePageRoutes({ ...manifest, ...invalid }, manifest.site, manifest.canonicalOrigin), { code: "unavailable" });
});

async function request<T>(values?: Record<string, string>, pageRoutes = true) {
  let status: number | undefined;
  let body: ApiResponse<T> | undefined;
  const response = {
    setHeader() { return this; },
    status(code: number) { status = code; return this; },
    json(value: ApiResponse<T>) { body = structuredClone(value); return this; },
    end() { return this; }
  };
  const query = { collectionId: "page-settings", ...(pageRoutes && { pageRoutes: "1" }) };
  await records({ method: values ? "POST" : "GET", headers: {}, query, body: { values } } as unknown as VercelRequest, response as unknown as VercelResponse);
  return { status, data: body?.ok ? body.data : undefined };
}

test("scoped discovery, add, repeat, rename, stale creation, immutable paths and recovery", async (t) => {
  const original = { ...process.env };
  const origin = "https://shop.example";
  Object.assign(process.env, { PUBLISH_VERIFY_ORIGIN: origin, PUBLISH_CANONICAL_ORIGIN: manifest.canonicalOrigin, AUTH_SECRET: "routes-fixture", CMS_AUTH_MODE: "open" });
  setDataStoreForTests(new MemoryDataStore());
  let document = JSON.stringify({ ...manifest, padding: "a".repeat(1500) });
  const calls: string[] = [];
  const stub = t.mock.method(https, "request", (url: URL, options: { headers: Record<string, string> }, receive: (value: unknown) => void) => {
    assert.equal(url.origin, origin);
    assert.equal(options.headers.authorization, undefined);
    calls.push(url.pathname);
    const chunks = [Buffer.from(document.slice(0, 100)), Buffer.from(document.slice(100))];
    const req = new EventEmitter();
    return Object.assign(req, { end() {
      receive(Object.assign(Readable.from(chunks), { statusCode: 200, headers: { "content-type": "application/json" } }));
    } });
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
    process.env = original;
    setDataStoreForTests(undefined);
  });

  process.env.PUBLISH_TOKEN = "test-only";
  assert.equal((await request()).status, 401);
  assert.equal((await request({ pagePath: "/services" })).status, 401);
  assert.deepEqual(calls, []);
  delete process.env.PUBLISH_TOKEN;
  const load = () => request<ListRecordsResult>();
  const discovery = await load();
  assert.deepEqual(discovery.data?.pageRoutes?.routes, [route]);
  assert.equal(discovery.data?.pageRoutes?.canonicalOrigin, "https://brand.example");
  assert.deepEqual(calls, ["/three-acts-pages.json"]);
  assert.equal(await readLiveMarker(new URL(origin)), undefined, "publication marker still limited to 1 KiB");

  const create = () => request<CmsRecord>({ pageName: "Services", pagePath: route.path });
  delete process.env.PUBLISH_CANONICAL_ORIGIN;
  assert.equal((await load()).status, 503, "a mismatched canonical cannot drive previews");
  assert.equal((await create()).status, 503, "the old canonical cannot authorise new routes");
  document = JSON.stringify({ ...manifest, canonicalOrigin: origin });
  assert.equal((await load()).data?.pageRoutes?.canonicalOrigin, origin);
  process.env.PUBLISH_CANONICAL_ORIGIN = manifest.canonicalOrigin;
  document = JSON.stringify(manifest);
  const added = (await create()).data;
  assert.ok(added);
  assert.equal(added.publishStatus, "not_published");
  assert.equal((await create()).status, 400);
  assert.equal((await request({ pagePath: "/invented" })).status, 400);
  await assert.rejects(importRecords("page-settings", [{ pagePath: "/invented" }]), { code: "validation" });
  await assert.rejects(saveRecord("page-settings", added.id, { ...added, values: { ...added.values, pagePath: "/" } }), /website sets/);
  await importUpdates("page-settings", "pagePath", [{ pagePath: route.path, metaTitle: "Keep this title" }]);
  document = JSON.stringify({ ...manifest, routes: [{ ...route, path: "/consulting" }] });
  for (let i = 0; i < 2; i++) {
    const { data } = await load();
    assert.equal(data?.pageRoutes?.routes[0].path, "/consulting");
    assert.equal(data?.total, 1);
    assert.equal(data?.records[0].values.metaTitle, "Keep this title");
  }
  assert.equal((await create()).status, 400, "no longer a recognised route");
  document = JSON.stringify({ ...manifest, padding: "a".repeat(256 * 1024) });
  assert.equal((await load()).status, 503);
  assert.equal((await request({ pagePath: "/consulting" })).status, 503);
  assert.equal((await request<ListRecordsResult>(undefined, false)).data?.total, 1, "ordinary record reads remain independent");
});
