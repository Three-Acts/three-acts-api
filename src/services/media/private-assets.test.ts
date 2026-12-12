import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { type PrivateAsset, type PrivateAssetDownload, type PrivateAssetPage } from "../../contracts/cms/private-media.js";
import type { Session } from "../../domains/auth/index.js";
import { sampleAgency, SAMPLE_PEOPLE } from "../../domains/agency/sample.js";
import { setAgencyStoreForTests } from "../agency/service.js";
import { MemoryAgencyStore } from "../agency/store.js";
import { signSessionToken } from "../../domains/auth/server/index.js";
import { dispatch } from "../../http/dispatch.js";
import type { ApiResponse } from "../http.js";
import { R2PrivateAssets, parsePrivateAssetId, readPrivateAssetUpload } from "./private-assets.js";

const secret = "private-media-local-test-secret-random";
const accountId = "0123456789abcdef0123456789abcdef";
const alphaEditor = "alpha-editor@example.test";
const betaEditor = "beta-editor@example.test";
const upload = { name: "Café notes.txt", size: 5, data: Buffer.from("hello").toString("base64") };

test("the actual HTTP surface keeps private media files outside publish and sibling or tenant delivery", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "three-acts-private-media-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = [
    { slug: "alpha", name: "Alpha", members: [alphaEditor], sites: [{ slug: "main", name: "Main" }, { slug: "portal", name: "Portal" }] },
    { slug: "beta", name: "Beta", members: [betaEditor] }
  ];
  t.mock.method(console, "info", () => {});
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  for (const key of ["AGENCY_SUPABASE_URL", "AGENCY_SUPABASE_SERVICE_ROLE_KEY", "AGENCY_STORE", "VERCEL", "VERCEL_ENV", "NODE_ENV"]) {
    delete process.env[key];
  }
  Object.assign(process.env, {
    AUTH_SECRET: secret, CMS_DATA_DIR: root, CMS_WORKSPACES: JSON.stringify(workspace), PRIVATE_MEDIA_LOCAL: "1",
    CMS_AUTH_MODE: "env", CMS_EDITORS: `${alphaEditor}:test-phrase,${betaEditor}:test-phrase`, PUBLISH_TOKEN: "legacy-token"
  });
  const server = createServer((request, response) => void dispatch(request, response));
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const privatePath = "/api/cms/media/private";
  const request = (path: string, options: { token?: string; workspace?: string; site?: string; body?: unknown; method?: string } = {}) =>
    fetch(origin + path, {
      method: options.method ?? (options.body === undefined ? "GET" : "POST"),
      headers: {
        "x-workspace": options.workspace ?? "alpha",
        "x-site": options.site ?? "main",
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.body === undefined ? {} : { "content-type": "application/json" })
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    });
  async function data<T>(response: Response, status = 200): Promise<T> {
    assert.equal(response.status, status);
    const payload = (await response.json()) as ApiResponse<T>;
    assert.ok(payload.ok);
    return payload.data;
  }
  const signIn = async (email: string, workspace: string) => (await data<Session>(await request("/api/auth/sign-in", {
    workspace, body: { email, password: "test-phrase", scope: "cms" }
  }))).token;
  const alpha = await signIn(alphaEditor, "alpha");
  const beta = await signIn(betaEditor, "beta");
  const shopper = signSessionToken({ sub: "shopper", email: "shopper@example.test", name: "Shopper", scope: "shop", workspace: "alpha", site: "main" }, secret).token;

  for (const token of [undefined, "legacy-token", shopper]) {
    assert.equal((await request(privatePath, { token })).status, 401);
  }
  assert.equal((await request(privatePath, { token: beta })).status, 403);
  assert.equal((await request(privatePath, { token: alpha, body: { ...upload, name: "../private.txt" } })).status, 400);
  assert.equal((await request(privatePath, { token: alpha, body: { ...upload, size: 3_145_729 } })).status, 400);
  assert.equal((await request(privatePath, { token: alpha, body: { ...upload, data: "aGVsbG8!" } })).status, 400);
  assert.equal((await request(privatePath, { token: alpha, body: { ...upload, size: 6 } })).status, 400);

  const first = await data<PrivateAsset>(await request(privatePath, { token: alpha, body: upload }), 201);
  const second = await data<PrivateAsset>(await request(privatePath, { token: alpha, body: upload }), 201);
  assert.notEqual(first.id, second.id, "re-upload creates a new object key");
  assert.deepEqual(
    await readFile(join(root, "private-media", "alpha", "main", first.id)),
    Buffer.from("hello")
  );
  const available = await data<PrivateAssetPage>(await request(`${privatePath}?availability=1`, { token: alpha }));
  assert.deepEqual(available, { available: true, assets: [] });
  const list = await data<PrivateAssetPage>(await request(privatePath, { token: alpha }));
  assert.ok(list.available && list.assets.some(({ id }) => id === first.id));
  assert.equal(list.downloadAccess, "editors");
  const next = await data<PrivateAssetPage>(await request(`${privatePath}?cursor=${list.assets[0].id}`, { token: alpha }));
  assert.ok(next.available && next.assets.length === 1 && list.assets[0].id !== next.assets[0].id);

  const assetPath = `${privatePath}/${first.id}`;
  assert.equal((await request(assetPath, { token: alpha, site: "portal" })).status, 404);
  assert.equal((await request(assetPath, { token: beta, workspace: "beta" })).status, 404);
  assert.equal((await request(assetPath, { token: beta })).status, 403);
  assert.equal((await request(`${privatePath}/bad%2Fpath`, { token: alpha })).status, 400);
  assert.deepEqual(await data(await request(assetPath, { token: alpha, site: "portal", method: "DELETE" })), { deleted: true });
  const response = await request(assetPath, { token: alpha });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await data<PrivateAssetDownload>(response), { mode: "inline", name: upload.name, data: upload.data });
  assert.equal((await request(`/api/uploads/private-media/alpha/main/${first.id}`)).status, 404);
  assert.equal((await request(`/api/uploads/..%2Fprivate-media/alpha/main/${first.id}`)).status, 404);
  assert.equal((await request("/api/content/collections/private-media/records")).status, 404);

  assert.deepEqual(await data(await request(assetPath, { token: alpha, method: "DELETE" })), { deleted: true });
  assert.equal((await request(assetPath, { token: alpha })).status, 404);
  process.env.AGENCY_STORE = "memory";
  setAgencyStoreForTests(new MemoryAgencyStore(sampleAgency()));
  t.after(() => setAgencyStoreForTests(undefined));
  const member = (person: typeof SAMPLE_PEOPLE.hannah | typeof SAMPLE_PEOPLE.daniel) => ({
    workspace: "cedar-house",
    token: signSessionToken({ sub: person.id, name: person.name, email: person.email, scope: "cms" }, secret).token
  });
  const admin = member(SAMPLE_PEOPLE.hannah);
  const editor = member(SAMPLE_PEOPLE.daniel);
  const privateFile = await data<PrivateAsset>(await request(privatePath, { ...admin, body: upload }), 201);
  const adminList = await data<PrivateAssetPage>(await request(privatePath, admin));
  assert.ok(adminList.available && adminList.downloadAccess === "administrators");
  assert.equal((await request(`${privatePath}/${privateFile.id}`, admin)).status, 200);
  assert.equal((await request(`${privatePath}?availability=1`, editor)).status, 403);
  assert.equal((await request(`${privatePath}/${privateFile.id}`, editor)).status, 403);
  delete process.env.AGENCY_STORE;
  setAgencyStoreForTests(undefined);
  delete process.env.PRIVATE_MEDIA_LOCAL;
  assert.deepEqual(await data(await request(privatePath, { token: alpha })), { available: false });

  // Even a previously issued valid CMS session cannot open private R2 in an
  // open-mode preview. Configure closed auth and then revoke the account.
  delete process.env.CMS_WORKSPACES;
  Object.assign(process.env, {
    VERCEL_ENV: "preview", CMS_AUTH_MODE: "open", R2_PRIVATE_MEDIA: "1",
    R2_PRIVATE_BUCKET: "private-test-bucket", R2_PRIVATE_ACCOUNT_ID: accountId,
    R2_PRIVATE_ACCESS_KEY_ID: "private-key", R2_PRIVATE_SECRET_ACCESS_KEY: "private-secret"
  });
  assert.equal((await request(`${privatePath}?availability=1`, { token: alpha, workspace: "default" })).status, 503);
  process.env.CMS_WORKSPACES = JSON.stringify([{ slug: "default", name: "Default", members: [alphaEditor] }]);
  process.env.CMS_ADMINS = alphaEditor;
  process.env.SUPABASE_URL = "https://private-fixture.example.test";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
  process.env.CMS_AUTH_MODE = "env";
  process.env.CMS_EDITORS = `${betaEditor}:test-phrase`;
  assert.equal((await request(`${privatePath}?availability=1`, { token: alpha, workspace: "default" })).status, 401);
  assert.equal((await request("/api/cms/collections", { token: alpha, workspace: "default" })).status, 401);
  process.env.CMS_EDITORS = `${alphaEditor}:test-phrase`;
  assert.deepEqual(await data(await request(`${privatePath}?availability=1`, { token: alpha, workspace: "default" })), {
    available: true, assets: []
  });
  process.env.R2_BUCKET = process.env.R2_PRIVATE_BUCKET;
  assert.equal((await request(`${privatePath}?availability=1`, { token: alpha, workspace: "default" })).status, 503);
});

test("the R2 adapter uses the private namespace, immutable attachments and 60-second exact-object URLs", async () => {
  type R2Request = { method: string; path: string; headers: Record<string, string>; query?: Record<string, unknown> };
  const requests: R2Request[] = [];
  let existing = true;
  let cachedMetadata = true;
  const { asset, bytes } = readPrivateAssetUpload(upload);
  const listXml = `<ListBucketResult>
    <Contents><Key>private-media/alpha/portal/${asset.id}</Key><Size>5</Size></Contents>
    <Contents><Key>private-media/alpha/main/${asset.id}</Key><Size>5</Size></Contents>
    <IsTruncated>false</IsTruncated>
  </ListBucketResult>`;
  const settings = { accountId, bucket: "private-test-bucket", accessKeyId: "fake-key", secretAccessKey: "fake-secret" };
  const client = new S3Client({
    region: "auto", endpoint: `https://${accountId}.r2.cloudflarestorage.com`, forcePathStyle: true,
    credentials: settings, maxAttempts: 1, requestChecksumCalculation: "WHEN_REQUIRED",
    requestHandler: {
      async handle(request: R2Request) {
        requests.push(request);
        if (request.query?.["list-type"] === "2") {
          return { response: { statusCode: 200, headers: {}, body: Readable.from([Buffer.from(listXml)]) } };
        }
        const stored = requests[0]?.headers;
        const headers = request.method === "HEAD" && existing ? {
          "content-type": stored["content-type"],
          "content-length": stored["content-length"],
          "content-disposition": stored["content-disposition"],
          "cache-control": cachedMetadata ? stored["cache-control"] : "public"
        } : {};
        return { response: { statusCode: request.method === "HEAD" && !existing ? 404 : 200, headers, body: undefined } };
      }
    }
  });
  const store = new R2PrivateAssets("private-media/alpha/portal/", settings, client);
  await store.upload(asset, bytes);
  assert.equal(requests[0].method, "PUT");
  assert.equal(requests[0].path, `/private-test-bucket/private-media/alpha/portal/${asset.id}`);
  assert.equal(requests[0].headers["if-none-match"], "*");
  assert.equal(requests[0].headers["content-type"], "application/octet-stream");
  assert.match(requests[0].headers["content-disposition"], /^attachment; .*filename\*=UTF-8''Caf%C3%A9%20notes.txt$/);
  assert.equal(requests[0].headers["cache-control"], "private, no-store");

  const signed = await store.download(parsePrivateAssetId(asset.id));
  assert.equal(requests[1].method, "HEAD");
  assert.ok(signed.mode === "link");
  assert.equal(signed.name, upload.name);
  const url = new URL(signed.url);
  assert.equal(url.origin, `https://${accountId}.r2.cloudflarestorage.com`);
  assert.equal(url.pathname, requests[0].path);
  assert.equal(url.searchParams.get("X-Amz-Expires"), "60");
  assert.ok(url.searchParams.get("X-Amz-Signature"));

  assert.deepEqual(await store.list(asset.id), { available: true, assets: [asset], downloadAccess: "editors" });
  assert.equal(requests.at(-1)?.query?.prefix, "private-media/alpha/portal/");
  assert.equal(requests.at(-1)?.query?.["start-after"], `private-media/alpha/portal/${asset.id}`);

  cachedMetadata = false;
  await assert.rejects(store.download(asset), { code: "private_asset_not_found" });
  existing = false;
  await assert.rejects(store.download(asset), { code: "private_asset_not_found" });
  await store.delete(asset);
  assert.equal(requests.at(-1)?.method, "DELETE");
  assert.equal(requests.at(-1)?.path, requests[0].path);
});
