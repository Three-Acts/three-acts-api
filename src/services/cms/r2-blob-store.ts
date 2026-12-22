import { DeleteObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { CmsError } from "../../domains/cms-schema/index.js";
import { MAIN_SITE_SLUG, currentSite, currentWorkspace, siteKey } from "../workspaces.js";
import { ensureSiteBucket, siteFileKey, siteBucket, siteClient, siteObject } from "./site-buckets.js";
import { cmsBuckets, type CmsBlobStore, type StoredBlob } from "./store.js";

const CACHE_CONTROL = "public, max-age=31536000, immutable";
const UPLOAD_EXPIRES_SECONDS = 600;

function publicOrigin(value: string | undefined): string {
  try {
    const url = new URL(value ?? "");
    if (url.protocol === "https:" && url.origin === value?.replace(/\/$/, "")) return url.origin;
  } catch {
    // Handled with the other invalid configuration below.
  }
  throw new CmsError("unavailable", "Set R2_PUBLIC_ORIGIN to the HTTPS origin used to deliver media.");
}

/** Only passive media is served inline. SVG and documents remain downloadable. */
function disposition(contentType: string): "inline" | "attachment" {
  const passiveImage = contentType.startsWith("image/") && contentType !== "image/svg+xml";
  return passiveImage || contentType.startsWith("video/") || contentType.startsWith("audio/") ? "inline" : "attachment";
}

export class R2BlobStore implements CmsBlobStore {
  readonly name = "r2";
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly origin: string;

  constructor() {
    const { R2_ACCOUNT_ID: accountId, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey, R2_BUCKET: bucket } = process.env;
    if (!accountId || !/^[a-f0-9]{32}$/.test(accountId) || !accessKeyId || !secretAccessKey || !bucket) {
      throw new CmsError("unavailable", "Cloudflare R2 is not configured. Set the account ID, bucket, and R2 credentials.");
    }
    this.bucket = bucket;
    this.origin = publicOrigin(process.env.R2_PUBLIC_ORIGIN);
    this.client = new S3Client({
      region: "auto",
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED"
    });
  }

  /** The current site's key prefix. Main keeps existing public URLs; other sites get their own namespace. */
  private sitePrefix(): string {
    const workspace = currentWorkspace()?.key ?? "default";
    const site = currentSite()?.slug ?? MAIN_SITE_SLUG;
    return site === MAIN_SITE_SLUG ? `${workspace}/` : `${workspace}/sites/${site}/`;
  }

  private dedicated?: S3Client;

  private async object(input: { bucket: string; path: string; contentType: string; scope?: "agency" }) {
    if (input.scope !== "agency") {
      const storage = await ensureSiteBucket(siteKey());
      if (storage) {
        const path = siteFileKey(input.path, input.contentType);
        return { path, url: storage.origin + "/" + path, bucket: storage.bucket, client: this.dedicated ??= siteClient() };
      }
    }
    // The agency's own files sit beside the workspaces.
    const prefix = input.scope === "agency" ? "" : this.sitePrefix();
    const path = `${prefix}${input.bucket}/${input.path}`;
    const url = `${this.origin}/${path.split("/").map(encodeURIComponent).join("/")}`;
    return { path, url, bucket: this.bucket, client: this.client };
  }

  async prepareUpload(input: Parameters<NonNullable<CmsBlobStore["prepareUpload"]>>[0]) {
    const { path, url, bucket, client } = await this.object(input);
    const contentDisposition = disposition(input.contentType);
    const headers = {
      "Cache-Control": CACHE_CONTROL,
      "Content-Disposition": contentDisposition,
      "Content-Type": input.contentType,
      "If-None-Match": "*"
    };
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: path,
      CacheControl: CACHE_CONTROL,
      ContentDisposition: contentDisposition,
      ContentLength: input.size,
      ContentType: input.contentType,
      IfNoneMatch: "*"
    });
    const uploadUrl = await getSignedUrl(client, command, {
      expiresIn: UPLOAD_EXPIRES_SECONDS,
      // The browser supplies Content-Length from the File body.
      signableHeaders: new Set([...Object.keys(headers).map((name) => name.toLowerCase()), "content-length"])
    });
    return { path, url, uploadUrl, headers };
  }

  /**
   * Only this site's files in a CMS bucket: the key must be the site prefix,
   * then a CMS bucket. Another site's files (`<workspace>/sites/...` under
   * main) and agency files fail that, so they're never located.
   */
  locate(url: string): StoredBlob | null {
    const storage = siteBucket(siteKey());
    if (storage && url.startsWith(storage.origin + "/")) {
      const path = url.slice(storage.origin.length + 1);
      return siteObject(path) ? { bucket: storage.bucket, path } : null;
    }
    if (!url.startsWith(`${this.origin}/`)) return null;
    let key: string;
    try {
      key = url.slice(this.origin.length + 1).split("/").map(decodeURIComponent).join("/");
    } catch {
      return null;
    }
    const prefix = this.sitePrefix();
    if (!key.startsWith(prefix) || key.split("/").includes("..")) return null;
    const [bucket, ...rest] = key.slice(prefix.length).split("/");
    return cmsBuckets().has(bucket) && rest.length && rest.every(Boolean) ? { bucket: this.bucket, path: key } : null;
  }

  private objectClient(blob: StoredBlob) {
    if (blob.bucket === this.bucket) {
      const url = this.origin + "/" + blob.path.split("/").map(encodeURIComponent).join("/");
      if (this.locate(url)?.path === blob.path) return this.client;
    } else if (blob.bucket === siteBucket(siteKey())?.bucket && siteObject(blob.path)) {
      return this.dedicated ??= siteClient();
    }
    throw new CmsError("validation", "Unknown website file.");
  }

  async exists(blob: StoredBlob): Promise<boolean> {
    try {
      await this.objectClient(blob).send(new HeadObjectCommand({ Bucket: blob.bucket, Key: blob.path }));
      return true;
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) return false;
      throw error;
    }
  }

  async delete(blob: StoredBlob): Promise<void> {
    // S3 and R2 answer a delete of a missing key with success.
    await this.objectClient(blob).send(new DeleteObjectCommand({ Bucket: blob.bucket, Key: blob.path }));
  }

  async upload(input: Parameters<CmsBlobStore["upload"]>[0]) {
    const { path, url, bucket, client } = await this.object(input);
    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: path,
      Body: input.data,
      ContentLength: input.data.length,
      ContentType: input.contentType,
      ContentDisposition: disposition(input.contentType),
      CacheControl: CACHE_CONTROL,
      IfNoneMatch: "*"
    }));
    return { path, url };
  }
}
