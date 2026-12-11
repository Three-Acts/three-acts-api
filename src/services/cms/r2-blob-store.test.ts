import assert from "node:assert/strict";
import test from "node:test";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { MAX_DIRECT_ASSET_UPLOAD_BYTES, type PreparedAssetUpload } from "../../domains/cms-schema/index.js";
import { signSessionToken } from "../../domains/auth/server/index.js";
import assetHandler from "../../routes/cms/collections/[collectionId]/assets/[fieldKey].js";
import { setBlobStoreForTests } from "./resolve-store.js";
import type { ApiResponse } from "../http.js";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const SECRET = "local-upload-test-session-secret";
const MEDIA_ORIGIN = "https://media.example.test";

async function prepare(workspace: string, email: string, overrides?: Record<string, unknown>, site?: string) {
  const { token } = signSessionToken({ sub: email, email, name: email, scope: "cms" }, SECRET);
  const request = {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "x-workspace": workspace, "x-site": site },
    query: { collectionId: "products", fieldKey: "productVideo" },
    body: { mode: "prepare", fileName: "A little film.mp4", contentType: "video/mp4", size: MAX_DIRECT_ASSET_UPLOAD_BYTES, ...overrides }
  } as unknown as VercelRequest;
  let status = 0;
  let body: ApiResponse<PreparedAssetUpload> | undefined;
  const response = {
    headersSent: false,
    setHeader() { return this; },
    status(code: number) { status = code; return this; },
    json(value: ApiResponse<PreparedAssetUpload>) { body = value; return this; }
  } as unknown as VercelResponse;

  await assetHandler(request, response);
  assert.ok(body);
  return { status, body };
}

test("workspace editors receive a Cloudflare PUT scoped to the site, validated field, and upload metadata", async (t) => {
  const editor = "editor@example.test";
  const env = {
    AUTH_SECRET: SECRET,
    CMS_WORKSPACES: JSON.stringify([
      {
        slug: "client-one",
        name: "Client One",
        members: [editor],
        sites: [{ slug: "main", name: "Main Site" }, { slug: "launch", name: "Launch page" }]
      },
      { slug: "client-two", name: "Client Two", members: ["client-two@example.test"] }
    ]),
    R2_ACCOUNT_ID: ACCOUNT,
    R2_ACCESS_KEY_ID: "fake-access-key",
    R2_SECRET_ACCESS_KEY: "fake-secret",
    R2_PUBLIC_ORIGIN: MEDIA_ORIGIN,
    R2_BUCKET: "site-media"
  };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  t.after(() => setBlobStoreForTests(undefined));

  const [allowed, duplicate, forbidden, wrongType, oversized, landing] = await Promise.all([
    prepare("client-one", editor),
    prepare("client-one", editor),
    prepare("client-two", editor),
    prepare("client-one", editor, { contentType: "image/png" }),
    prepare("client-one", editor, { size: MAX_DIRECT_ASSET_UPLOAD_BYTES + 1 }),
    prepare("client-one", editor, undefined, "launch")
  ]);

  assert.equal(allowed.status, 200);
  assert.ok(allowed.body.ok && allowed.body.data.mode === "direct");
  const { asset, headers, uploadUrl } = allowed.body.data;
  assert.match(asset.path, /^client-one\/cms-assets\/products\/productVideo\/[\da-f-]+-a-little-film\.mp4$/);
  assert.equal(asset.url, `${MEDIA_ORIGIN}/${asset.path}`);
  assert.equal(asset.size, MAX_DIRECT_ASSET_UPLOAD_BYTES);
  assert.equal(headers["Content-Type"], "video/mp4");
  assert.equal(headers["If-None-Match"], "*");

  const signed = new URL(uploadUrl);
  assert.equal(signed.origin, `https://${ACCOUNT}.r2.cloudflarestorage.com`);
  assert.equal(signed.pathname, `/site-media/${asset.path}`);
  assert.equal(signed.searchParams.get("X-Amz-Expires"), "600");
  assert.equal(signed.searchParams.get("X-Amz-SignedHeaders"), "cache-control;content-disposition;content-length;content-type;host;if-none-match");

  assert.ok(duplicate.body.ok && duplicate.body.data.mode === "direct");
  assert.notEqual(duplicate.body.data.asset.path, asset.path, "two uploads never sign the same object key");
  assert.equal(landing.status, 200);
  assert.ok(landing.body.ok && landing.body.data.mode === "direct");
  assert.match(landing.body.data.asset.path, /^client-one\/sites\/launch\/cms-assets\/products\/productVideo\//);
  assert.equal(new URL(landing.body.data.uploadUrl).pathname, `/site-media/${landing.body.data.asset.path}`);
  assert.equal(landing.body.data.asset.url, `${MEDIA_ORIGIN}/${landing.body.data.asset.path}`);
  assert.equal(forbidden.status, 403);
  assert.equal(wrongType.status, 400);
  assert.equal(oversized.status, 400);
});
