import { createHash } from "node:crypto";
import { ListObjectsV2Command, PutBucketCorsCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { currentAgency } from "../workspaces.js";
import { CmsError } from "../../domains/cms-schema/index.js";

const uuid = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const library = new RegExp("^media_library/file/(" + uuid + ")/([a-z0-9.-]+)$");
const field = new RegExp("^[^/]+/[^/]+/(" + uuid + ")-([a-z0-9.-]+)$");
export const folders = ["cms-images", "media", "pdf", "videos"] as const;
const prefix = "^(?:(?:" + folders.join("|") + ")/)?";
export const libraryKey = new RegExp(prefix + "[a-z0-9.-]+_(" + uuid + ")(?:\\.[a-z0-9-]+)?$");
const fieldKey = new RegExp(prefix + "[a-z0-9.-]+-" + uuid + "(?:\\.[a-z0-9-]+)?$");

export function siteObject(key: string) {
  return libraryKey.test(key) || fieldKey.test(key);
}

// The underscore distinguishes a staged library receipt from direct field
// uploads. Sanitised names never contain underscores or directory separators.
export function siteFileKey(path: string, contentType: string) {
  const asset = library.exec(path);
  const match = asset ?? field.exec(path);
  if (!match) throw new CmsError("validation", "Invalid website upload path.");
  const [, id, name] = match;
  const ext = name.match(/\.[a-z0-9-]{1,32}$/)?.[0] ?? "";
  const stem = name.slice(0, name.length - ext.length).replace(/^[-.]+|[-.]+$/g, "").slice(0, 180) || "file";
  const type = contentType.split(";")[0].trim().toLowerCase();
  const folder = type === "application/pdf" || ext === ".pdf" ? "pdf" :
    type.startsWith("video/") ? "videos" :
    !asset && type.startsWith("image/") ? "cms-images" : "media";
  return folder + "/" + stem + (asset ? "_" : "-") + id + ext;
}

function unavailable(): never {
  throw new CmsError("unavailable", "Website media storage is unavailable. Check Cloudflare R2 permissions, domain and CORS configuration.");
}

// R2 requires at least three characters. Two consecutive dashes cannot
// occur in a managed slug, so legacy workspace names remain distinct.
export function managedBucketName(slug: string) {
  return slug.length < 3 ? slug + "-site" : slug;
}

export function siteBucket(identity: string, managed = Boolean(currentAgency()?.hosting?.[identity])) {
  const { R2_SITE_DOMAIN: zone } = process.env;
  if (!zone) return;
  const [, slug] = identity.split("/");
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(identity) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(zone)) unavailable();
  // Managed names are reserved globally across the agency. Legacy sites
  // can repeat a slug across workspaces, so keep a separate namespace.
  const legacy = identity.replace("/", "--");
  const name = managed ? managedBucketName(slug) : legacy;
  const bucket = name.length > 56
    ? name.slice(0, 39).replace(/-+$/, "") + "-" + createHash("sha256").update(identity).digest("hex").slice(0, 16)
    : name;
  if (bucket === process.env.R2_BUCKET || bucket === process.env.R2_PRIVATE_BUCKET) unavailable();
  const domain = bucket + "-assets." + zone;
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

/** The bucket a managed site would use, or `undefined` when Cloudflare has none by that name. */
async function managedBucket(slug: string): Promise<Response | undefined> {
  const { R2_SITE_TOKEN: token, R2_ACCOUNT_ID: account } = process.env;
  if (!token || !account || !/^[a-f0-9]{32}$/.test(account)) unavailable();
  const storage = siteBucket("managed/" + slug, true)!;
  const result = await fetch("https://api.cloudflare.com/client/v4/accounts/" + account + "/r2/buckets/" + storage.bucket,
    { method: "GET", redirect: "error", signal: AbortSignal.timeout(8000), headers: { authorization: "Bearer " + token } });
  if (result.status === 404) return;
  if (!result.ok) unavailable();
  return result;
}

/** Include Cloudflare in the existing name suggestions before any GitHub write. */
export async function bucketAvailable(slug: string) {
  if (!process.env.R2_SITE_DOMAIN) return true;
  const name = managedBucketName(slug);
  if (name === process.env.R2_BUCKET || name === process.env.R2_PRIVATE_BUCKET) return false;
  return !await managedBucket(slug);
}

/** When an existing managed bucket was created ("" if Cloudflare doesn't say), or `undefined` without one. */
export async function managedBucketCreated(slug: string): Promise<string | undefined> {
  const found = await managedBucket(slug);
  if (!found) return;
  const { result } = await found.json() as { result?: { creation_date?: string } };
  return result?.creation_date ?? "";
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
    const contents = await client.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: folders.length + 1 }));
    if (contents.Contents?.some(item => item.Size !== 0 || !folders.some(folder => item.Key === folder + "/")) ||
        contents.IsTruncated) unavailable();
    await client.send(new PutBucketCorsCommand({ Bucket: bucket, CORSConfiguration: { CORSRules: [{
      AllowedOrigins: [editor], AllowedMethods: ["PUT", "GET", "HEAD"],
      AllowedHeaders: ["Content-Type", "Cache-Control", "Content-Disposition", "If-None-Match"], MaxAgeSeconds: 3600
    }] } }));
    // R2 uses empty objects ending in a slash to display empty folders.
    await Promise.all(folders.filter(folder => !contents.Contents?.some(item => item.Key === folder + "/")).map(folder =>
      client.send(new PutObjectCommand({ Bucket: bucket, Key: folder + "/", Body: Buffer.alloc(0), ContentLength: 0, IfNoneMatch: "*" }))));
  } finally { client.destroy(); }
  const connected = await call(domains, { domain, enabled: true, zoneId });
  if (!connected.ok) unavailable();
}

// Concurrent direct uploads share initialization. Failed setup is retryable
// and never falls back to placing a site's data in a shared bucket.
export async function ensureSiteBucket(identity: string, managed?: boolean) {
  const storage = siteBucket(identity, managed);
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
