import { createHash } from "node:crypto";
import { ListObjectsV2Command, PutBucketCorsCommand, S3Client } from "@aws-sdk/client-s3";
import { CmsError } from "../../domains/cms-schema/index.js";

const uuid = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const library = new RegExp("^media_library/file/(" + uuid + ")/([a-z0-9.-]+)$");
const field = new RegExp("^[^/]+/[^/]+/(" + uuid + ")-([a-z0-9.-]+)$");
export const libraryKey = new RegExp("^[a-z0-9.-]+_(" + uuid + ")(?:\\.[a-z0-9-]+)?$");
const fieldKey = new RegExp("^[a-z0-9.-]+-" + uuid + "(?:\\.[a-z0-9-]+)?$");

export function siteObject(key: string) {
  return libraryKey.test(key) || fieldKey.test(key);
}

// The underscore distinguishes a staged library receipt from direct field
// uploads. Sanitised names never contain underscores or directory separators.
export function flatKey(path: string) {
  const asset = library.exec(path);
  const match = asset ?? field.exec(path);
  if (!match) throw new CmsError("validation", "Invalid website upload path.");
  const [, id, name] = match;
  const ext = name.match(/\.[a-z0-9-]{1,32}$/)?.[0] ?? "";
  const stem = name.slice(0, name.length - ext.length).replace(/^[-.]+|[-.]+$/g, "").slice(0, 180) || "file";
  return stem + (asset ? "_" : "-") + id + ext;
}

function unavailable(): never {
  throw new CmsError("unavailable", "Website media storage is unavailable. Check Cloudflare R2 permissions, domain and CORS configuration.");
}

export function siteBucket(identity: string) {
  const { R2_SITE_DOMAIN: zone } = process.env;
  if (!zone) return;
  const [, slug] = identity.split("/");
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(identity) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(zone)) unavailable();
  // Workspace keys and site slugs are immutable. Truncation and identical
  // slugs in two workspaces still yield different, deterministic buckets.
  const suffix = createHash("sha256").update(identity).digest("hex").slice(0, 16);
  const bucket = "site-" + slug.slice(0, 41).replace(/-+$/, "") + "-" + suffix;
  if (bucket === process.env.R2_BUCKET || bucket === process.env.R2_PRIVATE_BUCKET) unavailable();
  const domain = bucket + "." + zone;
  return { bucket, domain, origin: "https://" + domain };
}

type Storage = NonNullable<ReturnType<typeof siteBucket>>;
const pending = new Map<string, Promise<void>>();

export function siteClient() {
  const { R2_SITE_TOKEN: token, R2_SITE_TOKEN_ID: accessKeyId, R2_ACCOUNT_ID: account } = process.env;
  if (!token || !accessKeyId || !account || !/^[a-f0-9]{32}$/.test(account)) unavailable();
  return new S3Client({
    region: "auto", endpoint: "https://" + account + ".r2.cloudflarestorage.com",
    forcePathStyle: true, requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
    credentials: { accessKeyId, secretAccessKey: createHash("sha256").update(token).digest("hex") }
  });
}

async function provision({ bucket, domain }: Storage) {
  const { R2_ACCOUNT_ID: account, R2_SITE_TOKEN: token, R2_SITE_ZONE_ID: zoneId, R2_UPLOAD_ORIGIN: editor } = process.env;
  if (!account || !/^[a-f0-9]{32}$/.test(account) || !token || !zoneId || !/^[a-f0-9]{32}$/.test(zoneId) ||
      !editor || URL.parse(editor)?.origin !== editor || !editor.startsWith("https://")) unavailable();
  const base = "https://api.cloudflare.com/client/v4/accounts/" + account + "/r2/buckets";
  async function call(path: string, body?: object) {
    return fetch(base + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined
    });
  }
  const root = "/" + bucket;
  const domains = root + "/domains/custom";
  const lookup = await call(root);
  if (lookup.status === 404) {
    const created = await call("", { name: bucket });
    if (!created.ok && created.status !== 409) unavailable();
  } else if (!lookup.ok) unavailable();
  const current = await call(domains);
  if (!current.ok) unavailable();
  const list = (await current.json()).result?.domains as { domain: string; enabled: boolean; zoneId: string }[];
  if (!Array.isArray(list) || list.some(d => d.domain !== domain || d.zoneId !== zoneId || !d.enabled)) unavailable();
  // CORS is set before the domain is connected. An existing matching domain
  // indicates completed setup, so cold starts need no control-plane writes.
  if (list.length) return;
  const client = siteClient();
  try {
    const contents = await client.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 }));
    if (contents.Contents?.length || contents.IsTruncated) unavailable();
    await client.send(new PutBucketCorsCommand({ Bucket: bucket, CORSConfiguration: { CORSRules: [{
      AllowedOrigins: [editor], AllowedMethods: ["PUT", "GET", "HEAD"],
      AllowedHeaders: ["Content-Type", "Cache-Control", "Content-Disposition", "If-None-Match"], MaxAgeSeconds: 3600
    }] } }));
  } finally { client.destroy(); }
  const connected = await call(domains, { domain, enabled: true, zoneId });
  if (!connected.ok) unavailable();
}

// Concurrent direct uploads share initialization. Failed setup is retryable
// and never falls back to placing a site's data in a shared bucket.
export async function ensureSiteBucket(identity: string) {
  const storage = siteBucket(identity);
  if (!storage) return;
  const key = storage.domain;
  let work = pending.get(key);
  if (!work) {
    work = provision(storage).catch(() => { pending.delete(key); unavailable(); });
    pending.set(key, work);
  }
  await work;
  return storage;
}
