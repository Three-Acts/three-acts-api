import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import handler from "../../../api/index.js";
import { signSessionToken } from "../../domains/auth/server/index.js";
import type { CmsRecord } from "../../domains/cms-schema/index.js";
import { FileDataStore } from "../../services/cms/file-store.js";
import { MemoryDataStore } from "../../services/cms/memory-store.js";
import { setDataStoreForTests } from "../../services/cms/resolve-store.js";
import { siteKey } from "../../services/workspaces.js";

const secret = "local-renderer-fixture-123456789012345";
const email = "editor@example.test";
const mediaOrigin = "https://media.example.test";
const rendered = { html: "<main>Draft page</main>", path: "/blog/story", paths: ["/", "/blog/story"], mediaOrigin };
const prefix = "WORKSPACE_ALPHA__SITE_BLOG_DRAFT_PREVIEW_";
const timestamp = "2026-12-12T10:00:00Z";

function row(id: string, publishStatus: CmsRecord["publishStatus"] = "draft", title = id): CmsRecord {
  return {
    id, publishStatus, createdAt: timestamp, modifiedAt: timestamp,
    values: { title, slug: id, extra: "outside-schema" },
    liveValues: { title: "public snapshot" }
  };
}

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type Snapshot = {
  workspace: string; site: string; features: string[]; path?: string;
  target?: { collectionId: string; recordId: string };
  collections: Record<string, CmsRecord[]>;
  faqBaseline?: CmsRecord;
};

async function fixture(t: TestContext) {
  const env = process.env;
  process.env = {
    NODE_ENV: "test", CMS_AUTH_MODE: "open", AUTH_SECRET: "local-preview-auth-secret", PUBLISH_TOKEN: "automation",
    CMS_WORKSPACES: JSON.stringify([
      { slug: "alpha", name: "Example", members: [email], sites: [
        { slug: "main", name: "Home" }, { slug: "blog", name: "Blog" }
      ] },
      { slug: "other", name: "Other", members: ["other@example.test"] }
    ]),
    WORKSPACE_ALPHA__SITE_BLOG_PLATFORM_FEATURES: "commerce,analytics",
    WORKSPACE_ALPHA__SITE_BLOG_CMS_EDITORIAL_COLLECTIONS: JSON.stringify([{ id: "custom-guides", label: "Guides", fields: [] }])
  };
  t.after(() => {
    process.env = env;
    setDataStoreForTests(undefined);
  });
  const store = new MemoryDataStore(() => ({
    faqs: [
      { ...row("a"), values: { question: "Private original" }, liveValues: { question: "Live original", extra: "outside-schema" } },
      {
        ...row("fr", "queued_to_publish"), values: { question: "Private translation", language: "fr", translationOf: "a" },
        liveValues: { question: "Live translation", language: "fr", translationOf: "a" }
      },
      { ...row("b"), values: { question: "Selected draft" }, liveValues: null },
      { ...row("withdrawn", "not_published"), values: { question: "Withdrawn" }, liveValues: null }
    ],
    articles: [
      ...Array.from({ length: 101 }, (_, i) => row(`story-${i}`)),
      row("queued", "queued_to_publish"), row("published", "published"), row("hidden", "not_published"),
      row("second-hidden", "not_published")
    ],
    "site-settings": [{ ...row("settings"), values: {
      siteName: "Example", analyticsProvider: "plausible", analyticsId: "tracker.example.test", analyticsConsent: true
    } }],
    "custom-guides": [row("guide")], products: [row("product")],
    "redirect-rules": [row("redirect")], customers: [row("customer")], orders: [row("purchase")],
    "form-submissions": [row("contact")], "media-library": [row("private-file")]
  }));
  setDataStoreForTests(store);
  const scopes: string[] = [];
  const list = store.listRecords.bind(store);
  t.mock.method(store, "listRecords", (...args: Parameters<typeof list>) => {
    scopes.push(siteKey());
    return list(...args);
  });
  const calls: Array<{ input: Snapshot; url?: string; authorization?: string; cookie?: string }> = [];
  let reply = (res: ServerResponse) => { res.end(JSON.stringify({ ...rendered, internal: "server only" })); };
  const origin = await listen(t, createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    calls.push({ input: JSON.parse(text), url: request.url, authorization: request.headers.authorization, cookie: request.headers.cookie });
    response.setHeader("content-type", "application/json");
    reply(response);
  }));
  process.env[prefix + "ORIGIN"] = origin;
  process.env[prefix + "SECRET"] = secret;
  const api = await listen(t, createServer(handler));
  const signed = await fetch(api + "/api/auth/sign-in", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope: "cms", email, password: "local" })
  });
  const token: string = (await signed.json()).data.token;
  const headers = { "X-Workspace": "alpha", "X-Site": "blog", "Content-Type": "application/json", Authorization: `Bearer ${token}`, Cookie: "browser=session" };
  const preview = (body: unknown = {}, changes: Record<string, string> = {}) => fetch(api + "/api/cms/preview", {
    method: "POST", headers: { ...headers, ...changes }, body: JSON.stringify(body)
  });
  return { origin, api, headers, preview, calls, scopes, respond: (fn: typeof reply) => { reply = fn; } };
}

test("saved draft previews send only the selected website's editorial working values and never publish them", async (t) => {
  const { origin, api, headers, preview, calls, scopes } = await fixture(t);
  const target = { collectionId: "articles", recordId: "hidden" };
  const response = await preview({ target, path: "/blog/story" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), { ok: true, data: { ...rendered, assetOrigin: origin } });
  assert.deepEqual(new Set(scopes), new Set(["alpha/blog"]));
  const [{ input, authorization, cookie, url }] = calls;
  assert.equal(authorization, `Bearer ${secret}`);
  assert.equal(cookie, undefined);
  assert.equal(url, "/render");
  assert.equal(input.workspace, "alpha");
  assert.equal(input.site, "blog");
  assert.deepEqual(input.features, ["commerce"]);
  assert.equal(input.path, "/blog/story");
  assert.deepEqual(input.target, target);
  const { collections } = input;
  assert.equal(collections.articles.length, 104);
  assert.equal(collections.articles.find((item) => item.id === "story-98")?.values.title, "story-98");
  assert.equal(collections.articles.some((item) => item.id === "second-hidden"), false);
  assert.equal(collections.articles.some((item) => item.id === "hidden"), true);
  assert.equal(collections.articles.some((item) => item.publishStatus === "queued_to_publish"), true);
  assert.equal(collections.products[0].id, "product");
  assert.equal(collections["custom-guides"][0].id, "guide");
  assert.deepEqual(collections["site-settings"][0].values, { siteName: "Example" });
  for (const key of ["orders", "customers", "discount-codes", "product-reviews", "redirect-rules", "media-library", "form-submissions"]) {
    assert.equal(key in collections, false, key);
  }
  assert.doesNotMatch(JSON.stringify(input), /public snapshot|liveValues|outside-schema|analytics|tracker.example.test/);
  const published = await fetch(api + "/api/content/collections/articles/records?limit=200", { headers });
  assert.equal((await published.json()).data.records.find((record: CmsRecord) => record.id === "story-98").values.title, "public snapshot");

  process.env.WORKSPACE_ALPHA__SITE_BLOG_PLATFORM_FEATURES = "forms";
  const privateTarget = { collectionId: "orders", recordId: "private" };
  for (const unsupported of [privateTarget, { collectionId: "products", recordId: "product" }]) {
    const unavailable = await preview({ target: unsupported });
    assert.equal(unavailable.status, 404);
    assert.equal((await unavailable.json()).error.code, "preview_page_missing");
  }
  assert.equal(calls.length, 1);
  assert.equal((await preview({ target: privateTarget, path: "/blog/story" })).status, 200);
  assert.equal(calls[1].input.path, "/blog/story");
  assert.equal(calls[1].input.target, undefined);
  assert.equal(calls[1].input.collections.products, undefined);
  assert.equal(calls[1].input.collections.articles.length, 103);
  assert.equal((await preview({ target: { collectionId: "articles", recordId: "missing" } })).status, 404);
  assert.equal(calls.length, 2);
  const otherPage = await preview({ target: { collectionId: "articles", recordId: "missing" }, path: "/blog/story" });
  assert.equal(otherPage.status, 200);
  assert.equal(calls[2].input.target, undefined);
  assert.equal(calls[2].input.path, "/blog/story");
});

test("only the selected FAQ overlays its own projected live snapshot in a scoped saved preview", async t => {
  const { preview, calls, scopes } = await fixture(t);
  const target = (recordId: string) => ({ collectionId: "faqs", recordId });
  assert.equal((await preview({ target: target("b") })).status, 200);
  const unrelated = calls[0].input;
  assert.deepEqual(new Set(scopes), new Set(["alpha/blog"]));
  assert.equal(unrelated.faqBaseline, undefined);
  assert.deepEqual(unrelated.collections.faqs.map(row => [row.id, row.publishStatus, row.values.question]).sort(), [
    ["a", "published", "Live original"], ["b", "draft", "Selected draft"], ["fr", "published", "Live translation"]
  ]);
  assert.doesNotMatch(JSON.stringify(unrelated), /Private original|Private translation|liveValues|outside-schema|Withdrawn/);

  assert.equal((await preview({ target: target("a") })).status, 200);
  const selected = calls[1].input;
  assert.equal(selected.collections.faqs.find(row => row.id === "a")?.values.question, "Private original");
  assert.equal(selected.faqBaseline?.publishStatus, "published");
  assert.deepEqual(selected.faqBaseline?.values, { question: "Live original" });
  assert.doesNotMatch(JSON.stringify(selected), /Private translation|liveValues|outside-schema|Selected draft|Withdrawn/);

  assert.equal((await preview({ path: "/faq/fr" })).status, 200);
  assert.deepEqual(calls[2].input.collections.faqs.map(row => row.id).sort(), ["a", "fr"]);
});

test("only signed CMS members can preview, with server-selected site credentials and safe paths", async (t) => {
  const { preview, calls, scopes } = await fixture(t);
  const shopper = signSessionToken({
    scope: "shop", sub: "shopper", email, name: "Shopper", workspace: "alpha", site: "blog"
  }, process.env.AUTH_SECRET!).token;
  for (const authorization of ["", "Bearer automation", "Bearer " + shopper]) {
    assert.equal((await preview({}, { Authorization: authorization })).status, 401);
  }
  assert.equal((await preview({}, { "X-Workspace": "other", "X-Site": "main" })).status, 403);
  assert.equal((await preview({}, { "X-Site": "main" })).status, 503);
  for (const body of [
    { origin: "https://untrusted.test" }, { workspace: "other" }, { target: { recordId: "../x", collectionId: "articles" } },
    ...["https://example.test", "//other", "/../x", "/%2fother", "/a?token=private", "/x#anchor", "/a\\b"].map((path) => ({ path }))
  ]) assert.equal((await preview(body)).status, 400);
  assert.equal((await preview({ path: "/".repeat(4200) })).status, 413);
  process.env[prefix + "SECRET"] = "short";
  assert.equal((await preview()).status, 503);
  process.env[prefix + "SECRET"] = secret;
  for (const bad of ["http://remote.example", "https://example.test/path", "https://user@example.test", "https://router.internal"]) {
    process.env[prefix + "ORIGIN"] = bad;
    const error = await preview();
    assert.equal((await error.json()).error.code, "preview_unconfigured");
  }
  assert.deepEqual(scopes, []);
  assert.deepEqual(calls, []);
});

test("preview names and statuses are resolved only from the scoped editorial snapshot", async (t) => {
  const { preview, respond } = await fixture(t);
  setDataStoreForTests(new MemoryDataStore(() => ({
    "page-settings": [{ ...row("home", "published"), values: { pageName: "Welcome", metaTitle: "Search title", pagePath: "/" } }],
    articles: [row("story", "draft", "From the coast"), row("hidden", "not_published", "Private draft")],
    authors: [{ ...row("writer", "queued_to_publish"), values: { name: "Alex", slug: "alex" } }]
  })));
  const home = { path: "/", collectionId: "page-settings", recordId: "home" };
  const story = { path: "/blog/story", collectionId: "articles", recordId: "story" };
  const writer = { path: "/authors/alex", collectionId: "authors", recordId: "writer" };
  const hidden = { path: "/blog/hidden", collectionId: "articles", recordId: "hidden" };
  const reply = (pageRecords: unknown[]) => respond(res => {
    res.end(JSON.stringify({ ...rendered, paths: ["/", "/blog/story", "/authors/alex", "/blog/hidden"], pageRecords }));
  });
  reply([home, { ...story, label: "Wrong", collectionLabel: "Invented", publishStatus: "published" }, writer]);
  const { data } = await (await preview()).json();
  assert.deepEqual(data.pages, [
    { path: "/", kind: "page", label: "Welcome", publishStatus: "published" },
    { path: "/blog/story", kind: "cms", label: "From the coast", collectionId: "articles", collectionLabel: "Articles", publishStatus: "draft" },
    { path: "/authors/alex", kind: "cms", label: "Alex", collectionId: "authors", collectionLabel: "Authors", publishStatus: "queued_to_publish" }
  ]);
  assert.doesNotMatch(JSON.stringify(data), /Search title|Private draft|recordId|pageRecords/);
  for (const invalid of [[hidden], [home, home], [{ ...home, path: "/unknown" }], [{ ...home, collectionId: "orders" }]]) {
    reply(invalid);
    assert.equal((await preview()).status, 502);
  }
  reply([hidden]);
  const targeted = await preview({ target: { collectionId: "articles", recordId: "hidden" } });
  assert.deepEqual((await targeted.json()).data.pages, [
    { path: "/blog/hidden", kind: "cms", label: "Private draft", collectionId: "articles", collectionLabel: "Articles", publishStatus: "not_published" }
  ]);
});

test("renderer failures are private, redirects refused, oversized HTML and unsafe metadata rejected", async (t) => {
  const { preview, calls, origin, respond } = await fixture(t);
  for (const [status, expected, code] of [
    [404, 404, "preview_page_missing"], [429, 429, "preview_busy"], [500, 502, "preview_failed"],
    [401, 503, "preview_unconfigured"], [307, 502, "preview_failed"]
  ] as const) {
    respond((res) => {
      res.statusCode = status;
      if (status === 307) res.setHeader("location", origin + "/second-request");
      res.end(JSON.stringify({ error: secret }));
    });
    const response = await preview();
    assert.equal(response.status, expected);
    const result = await response.json();
    assert.equal(result.error.code, code);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  assert.equal(calls.length, 5);
  for (const change of [
    { html: secret }, { html: "x".repeat(2 * 1024 * 1024 + 1) }, { path: "//outside" },
    { paths: ["/", "https://example.test/"] }, { mediaOrigin: "http://media.example.test" },
    { mediaOrigin: "https://media.example.test/assets" }
  ]) {
    respond((res) => { res.end(JSON.stringify({ ...rendered, ...change })); });
    const response = await preview();
    assert.equal((await response.json()).error.code, "preview_failed");
  }
  respond((res) => { res.write("{"); res.end(" ".repeat(4 * 1024 * 1024)); });
  assert.equal((await preview()).status, 502);
});

test("one in-flight render per site, including large snapshots and renderer capacity errors", async (t) => {
  const { preview, calls, respond } = await fixture(t);
  const started = new Promise<ServerResponse>((resolve) => respond(resolve));
  const first = preview();
  const response = await started;
  try {
    assert.equal((await preview()).status, 429);
  } finally {
    response.end(JSON.stringify(rendered));
  }
  assert.equal((await first).status, 200);
  respond(res => res.end(JSON.stringify(rendered)));
  setDataStoreForTests(new MemoryDataStore(() => ({ articles: Array.from({ length: 3001 }, (_, i) => row(String(i))) })));
  assert.equal((await preview()).status, 200);
  setDataStoreForTests(new MemoryDataStore(() => ({ articles: [row("large", "draft", "x".repeat(4 * 1024 * 1024))] })));
  assert.equal((await preview()).status, 200);
  assert.equal(calls[1].input.collections.articles.length, 3001);
  assert.equal(String(calls[2].input.collections.articles[0].values.title).length, 4 * 1024 * 1024);
  respond(res => res.writeHead(413).end());
  assert.equal((await preview()).status, 413);
});

test("preview and public pages share creation order with stable IDs across pagination in memory and on disk", async (t) => {
  const { api, headers, preview, calls } = await fixture(t);
  const dir = await mkdtemp(join(tmpdir(), "preview-order-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ids = Array.from({ length: 101 }, (_, i) => `story-${String(i).padStart(3, "0")}`);
  const loadSeed = () => ({
    articles: [
      { ...row("a-old"), createdAt: "2026-12-10T10:00:00Z", modifiedAt: "2026-12-15T10:00:00Z" },
      ...ids.slice().reverse().map((id) => row(id)),
      { ...row("z-new"), createdAt: "2026-12-13T10:00:00Z" }
    ]
  });
  const expected = ["z-new", ...ids, "a-old"];
  for (const store of [new MemoryDataStore(loadSeed), new FileDataStore({ dir, loadSeed })]) {
    setDataStoreForTests(store);
    assert.equal((await preview()).status, 200);
    const draft = calls.at(-1)!.input.collections.articles.map(({ id }) => id);
    const live = await fetch(api + "/api/content/collections/articles/records?limit=200", { headers });
    assert.deepEqual(draft, expected, store.name);
    assert.deepEqual((await live.json()).data.records.map(({ id }: CmsRecord) => id), draft, store.name);
  }
});

test("only the site's authenticated preview response carries a bounded client module bundle", async (t) => {
  const { preview, respond } = await fixture(t);
  const source = Buffer.from("export const title = 'Shop'").toString("base64");
  const modules = { "/_astro/site.ABC.js": source };
  const scripts = ["customElements.get('astro-island')"];
  const runtime = { modules, scripts };
  respond(res => { res.end(JSON.stringify({ ...rendered, runtime: { ...runtime, debug: "omit" } })); });
  const response = await preview();
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual((await response.json()).data.runtime, runtime);
  for (const invalid of [
    { modules: { "https://other.example.com/site.js": source }, scripts },
    { modules: { "/_astro/../private.js": source }, scripts },
    { modules: { "/_astro/entry.js": Buffer.from(secret).toString("base64") }, scripts },
    { modules: { "/_astro/entry.js": "arbitrary javascript" }, scripts },
    { modules: { "/_astro/entry.js": "a".repeat(1536 * 1024 + 4) }, scripts },
    { modules, scripts: ["</script>"] }, { modules, scripts: [null] }, { modules, scripts: Array(12).fill("x") }
  ]) {
    respond(res => { res.end(JSON.stringify({ ...rendered, runtime: invalid })); });
    const failure = await preview();
    assert.ok([413, 502].includes(failure.status));
    assert.equal((await failure.json()).error.code, "preview_failed");
  }
});
