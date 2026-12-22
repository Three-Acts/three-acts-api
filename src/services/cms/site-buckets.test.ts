import assert from "node:assert/strict";
import test from "node:test";
import { S3Client, ListObjectsV2Command, PutBucketCorsCommand } from "@aws-sdk/client-s3";
import { ensureSiteBucket, flatKey, libraryKey, siteBucket, siteObject } from "./site-buckets.js";
import { R2BlobStore } from "./r2-blob-store.js";
import { siteKey } from "../workspaces.js";
import { imageKey } from "./image-replacements.js";

const id = "42b16320-8808-480b-8231-83302a784bae";
const path = "media_library/file/" + id + "/hero.home.webp";

test("one root file with the upload id, preserving the useful part of the name", () => {
  assert.equal(flatKey(path), "hero.home_" + id + ".webp");
  assert.equal(libraryKey.exec(flatKey(path))?.[1], id);
  assert.equal(flatKey("products/video/" + id + "-tour.mp4"), "tour-" + id + ".mp4");
  assert.ok(siteObject("tour-" + id + ".mp4"));
  assert.ok(!libraryKey.test("tour-" + id + ".mp4"));
  assert.ok(!siteObject("../" + flatKey(path)));
  assert.throws(() => flatKey("bad/path"));
});

test("bucket and origin isolation, concurrent setup, direct uploads and failed provisioning", async t => {
  const old = process.env;
  process.env = { ...old, R2_SITE_DOMAIN: "example.org", R2_SITE_TOKEN: "mock", R2_SITE_TOKEN_ID: "a".repeat(32),
    R2_SITE_ZONE_ID: "b".repeat(32), R2_ACCOUNT_ID: "c".repeat(32), R2_ACCESS_KEY_ID: "old", R2_SECRET_ACCESS_KEY: "old",
    R2_PUBLIC_ORIGIN: "https://assets.example.org", R2_BUCKET: "legacy", R2_UPLOAD_ORIGIN: "https://source.example.org" };
  t.after(() => { process.env = old; });
  const storage = siteBucket(siteKey())!;
  assert.notEqual(siteBucket("client/a")?.bucket, siteBucket("other/a")?.bucket);
  assert.notEqual(siteBucket("client/main")?.bucket, siteBucket("client/a")?.bucket);
  assert.ok(siteBucket("client/" + "a".repeat(100))!.bucket.length <= 63);
  let connect = 0;
  let denied = true;
  let occupied = false;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.ok(input.startsWith("https://api.cloudflare.com/"));
    assert.equal(init.redirect, "error");
    if (denied) return new Response(null, { status: 403 });
    if (input.endsWith("/domains/custom")) {
      if (init.method === "POST") connect++;
      return Response.json({ result: { domains: [] } });
    }
    return new Response(null, { status: init.method === "GET" ? 404 : 200 });
  });
  let cors = 0;
  t.mock.method(S3Client.prototype, "send", async (command: unknown) => {
    if (command instanceof ListObjectsV2Command) return { Contents: occupied ? [{ Key: "private" }] : [] };
    assert.ok(command instanceof PutBucketCorsCommand);
    assert.deepEqual(command.input.CORSConfiguration?.CORSRules?.[0].AllowedOrigins, [process.env.R2_UPLOAD_ORIGIN]);
    cors++;
    return {};
  });
  const store = new R2BlobStore();
  const upload = () => store.prepareUpload({ bucket: "cms-assets", path, contentType: "image/webp", size: 36 });
  await assert.rejects(upload, /unavailable/);
  denied = false;
  occupied = true;
  await assert.rejects(upload, /unavailable/);
  assert.equal(connect, 0);
  occupied = false;
  const [asset] = await Promise.all([upload(), ensureSiteBucket(siteKey())]);
  assert.equal(connect, 1);
  assert.equal(cors, 1);
  assert.equal(new URL(asset.uploadUrl).pathname, "/" + storage.bucket + "/" + flatKey(path));
  assert.equal(asset.url, storage.origin + "/" + flatKey(path));
  assert.equal(imageKey(asset.url), "/" + flatKey(path));
  assert.deepEqual(store.locate(asset.url), { bucket: storage.bucket, path: flatKey(path) });
  const other = siteBucket("another/website")!.origin + "/" + flatKey(path);
  assert.equal(store.locate(other), null);
  assert.equal(imageKey(other), undefined);
  assert.equal(store.locate(storage.origin + "/../" + flatKey(path)), null);
  assert.equal(imageKey("https://assets.example.org/client/sites/a/cms-assets/" + path, "client/a"), "/client/sites/a/cms-assets/" + path);
});
