import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { VercelRequest } from "@vercel/node";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { PRIVATE_MEDIA_MAX_BYTES, type PrivateAsset, type PrivateAssetDownload, type PrivateAssetPage } from "../../contracts/cms/private-media.js";
import { getCmsAuthMode, getCmsEditors } from "../auth/config.js";
import { requireOperator } from "../auth/operations.js";
import { authenticate } from "../auth/sessions.js";
import { resolveDataDir } from "../cms/file-store.js";
import { ApiError } from "../http.js";
import { agencyEnabled, isHosted, siteKey, workspaceEnv, workspacesEnabled } from "../workspaces.js";

const downloadTtl = 60;
const pageSize = 50;
const maxTime = 9_999_999_999_999;
const assetIdPattern = /^(\d{13})-[0-9a-f-]{36}\.([A-Za-z0-9_-]{1,240})$/;

interface PrivateAssetsStore {
  list(cursor?: string): Promise<PrivateAssetPage>;
  upload(asset: PrivateAsset, bytes: Buffer): Promise<void>;
  download(asset: PrivateAsset): Promise<PrivateAssetDownload>;
  delete(asset: PrivateAsset): Promise<void>;
}

function isSafeName(name: string): boolean {
  return name !== "" && name === name.trim() && name !== "." && name !== ".." &&
    Buffer.byteLength(name) <= 180 && !/[/\\\p{Cc}\p{Cf}\p{Cs}]/u.test(name);
}

function assetFromKey(id: string, size = 0): PrivateAsset | undefined {
  const match = assetIdPattern.exec(id);
  if (!match) return;
  const encoded = Buffer.from(match[2], "base64url");
  if (encoded.toString("base64url") !== match[2]) return;
  const name = encoded.toString("utf8");
  if (!Buffer.from(name, "utf8").equals(encoded) || !isSafeName(name)) return;
  const uploadedAt = new Date(maxTime - Number(match[1])).toISOString();
  return { id, name, size, uploadedAt };
}

export function parsePrivateAssetId(raw: unknown): PrivateAsset {
  const asset = typeof raw === "string" ? assetFromKey(raw) : undefined;
  if (!asset) throw new ApiError(400, "invalid_private_asset", "Choose a valid private file.");
  return asset;
}

export function readPrivateAssetUpload(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_private_asset", "Choose a file to upload.");
  }
  const { name, size, data } = body as Record<string, unknown>;
  if (typeof name !== "string" || !isSafeName(name)) {
    throw new ApiError(400, "invalid_private_asset", "Use a file name with up to 180 UTF-8 bytes and no path separators.");
  }
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > PRIVATE_MEDIA_MAX_BYTES) {
    throw new ApiError(400, "invalid_private_asset", "Private files must be between 1 byte and 3 MiB.");
  }
  if (typeof data !== "string" || data.length !== Math.ceil(size / 3) * 4) {
    throw new ApiError(400, "invalid_private_asset", "The file does not match its declared size.");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.length !== size || bytes.toString("base64") !== data) {
    throw new ApiError(400, "invalid_private_asset", "The file does not match its declared size.");
  }
  const now = Date.now();
  const id = `${String(maxTime - now).padStart(13, "0")}-${randomUUID()}.${Buffer.from(name).toString("base64url")}`;
  return { asset: { id, name, size, uploadedAt: new Date(now).toISOString() }, bytes };
}

function privatePage(assets: PrivateAsset[]): PrivateAssetPage {
  const shown = assets.slice(0, pageSize);
  const nextCursor = assets.length > pageSize ? shown.at(-1)?.id : undefined;
  return {
    available: true,
    assets: shown,
    downloadAccess: agencyEnabled() || isHosted() ? "administrators" : "editors",
    ...(nextCursor ? { nextCursor } : {})
  };
}

function missingFile() {
  return new ApiError(404, "private_asset_not_found", "Private file not found.");
}

function isMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const failure = error as { code?: string; $metadata?: { httpStatusCode?: number } };
  return failure.code === "ENOENT" || failure.$metadata?.httpStatusCode === 404;
}

class LocalPrivateAssets implements PrivateAssetsStore {
  constructor(private readonly directory: string) {}

  async list(cursor?: string): Promise<PrivateAssetPage> {
    const entries = await readdir(this.directory, { withFileTypes: true }).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    const keys = entries.filter((entry) => entry.isFile() && (!cursor || entry.name > cursor) && assetFromKey(entry.name))
      .map(({ name }) => name).sort().slice(0, pageSize + 1);
    const assets = await Promise.all(keys.map(async (id) => {
      const stat = await lstat(path.join(this.directory, id)).catch((error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      });
      return stat?.isFile() ? assetFromKey(id, stat.size) : undefined;
    }));
    return privatePage(assets.filter((asset): asset is PrivateAsset => Boolean(asset)));
  }

  async upload(asset: PrivateAsset, bytes: Buffer): Promise<void> {
    await mkdir(this.directory, { mode: 0o700, recursive: true });
    const temporary = path.join(this.directory, `${asset.id}.tmp`);
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      await rename(temporary, path.join(this.directory, asset.id));
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async download(asset: PrivateAsset): Promise<PrivateAssetDownload> {
    const file = await open(path.join(this.directory, asset.id), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch((error: unknown) => {
      if (isMissing(error)) throw missingFile();
      throw error;
    });
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > PRIVATE_MEDIA_MAX_BYTES) throw missingFile();
      return { mode: "inline", name: asset.name, data: (await file.readFile()).toString("base64") };
    } finally {
      await file.close();
    }
  }

  async delete(asset: PrivateAsset): Promise<void> {
    await rm(path.join(this.directory, asset.id), { force: true });
  }
}

type R2Settings = { accountId: string; bucket: string; accessKeyId: string; secretAccessKey: string };

function attachment(name: string): string {
  const ascii = name.replace(/[^\w .-]/g, "_");
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

export class R2PrivateAssets implements PrivateAssetsStore {
  private readonly client: S3Client;

  constructor(
    private readonly prefix: string,
    private readonly settings: R2Settings,
    client?: S3Client
  ) {
    this.client = client ?? new S3Client({
      region: "auto",
      endpoint: `https://${settings.accountId}.r2.cloudflarestorage.com`,
      forcePathStyle: true,
      credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED"
    });
  }

  private object(asset: PrivateAsset) {
    return { Bucket: this.settings.bucket, Key: this.prefix + asset.id };
  }

  async list(cursor?: string): Promise<PrivateAssetPage> {
    const result = await this.client.send(new ListObjectsV2Command({
      Bucket: this.settings.bucket,
      Prefix: this.prefix,
      StartAfter: cursor ? this.prefix + cursor : undefined,
      MaxKeys: pageSize + 1
    }));
    const assets = (result.Contents ?? []).flatMap(({ Key, Size }) => {
      if (!Key?.startsWith(this.prefix) || Size === undefined) return [];
      const asset = assetFromKey(Key.slice(this.prefix.length), Size);
      return asset ? [asset] : [];
    });
    return privatePage(assets);
  }

  async upload(asset: PrivateAsset, bytes: Buffer): Promise<void> {
    await this.client.send(new PutObjectCommand({
      ...this.object(asset),
      Body: bytes,
      ContentLength: bytes.length,
      ContentType: "application/octet-stream",
      ContentDisposition: attachment(asset.name),
      CacheControl: "private, no-store",
      IfNoneMatch: "*"
    }));
  }

  async download(asset: PrivateAsset): Promise<PrivateAssetDownload> {
    const object = this.object(asset);
    const head = await this.client.send(new HeadObjectCommand(object)).catch((error: unknown) => {
      if (isMissing(error)) throw missingFile();
      throw error;
    });
    if (head.CacheControl !== "private, no-store" || head.ContentType !== "application/octet-stream" ||
      head.ContentDisposition !== attachment(asset.name) || !head.ContentLength || head.ContentLength > PRIVATE_MEDIA_MAX_BYTES) {
      throw missingFile();
    }
    const url = await getSignedUrl(this.client, new GetObjectCommand(object), { expiresIn: downloadTtl });
    return { mode: "link", name: asset.name, url };
  }

  async delete(asset: PrivateAsset): Promise<void> {
    await this.client.send(new DeleteObjectCommand(this.object(asset)));
  }
}

/** Existing publishing automation and local anonymous fallback cannot authorize private files. */
export function privateAssetsForEditor(request: VercelRequest): PrivateAssetsStore | undefined {
  if (authenticate(request)?.scope !== "cms") {
    throw new ApiError(401, "unauthorized", "Sign in as an editor to access private files.");
  }
  const editor = requireOperator(request, "private-media");
  const scope = siteKey();
  if (!isHosted() && process.env.PRIVATE_MEDIA_LOCAL === "1") {
    return new LocalPrivateAssets(path.join(resolveDataDir(), "private-media", scope));
  }
  if (workspaceEnv("R2_PRIVATE_MEDIA") !== "1") return;

  const accountId = process.env.R2_PRIVATE_ACCOUNT_ID ?? process.env.R2_ACCOUNT_ID;
  const bucket = process.env.R2_PRIVATE_BUCKET;
  const accessKeyId = process.env.R2_PRIVATE_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_PRIVATE_SECRET_ACCESS_KEY;
  if (!accountId || !/^[a-f0-9]{32}$/.test(accountId) || !bucket || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    bucket === process.env.R2_BUCKET || !accessKeyId || accessKeyId === process.env.R2_ACCESS_KEY_ID || !secretAccessKey) {
    throw new ApiError(503, "private_media_unconfigured", "Private files require a separate R2 bucket and credentials.");
  }
  const closedAuth = (isHosted() && workspacesEnabled()) || getCmsAuthMode() === "env";
  if ((process.env.AUTH_SECRET?.trim().length ?? 0) < 32 || !closedAuth) {
    throw new ApiError(503, "private_media_unconfigured", "Private files require closed editor sign-in and a strong authentication secret.");
  }
  if (!agencyEnabled() && !getCmsEditors().some(({ email }) => email === editor.email.trim().toLowerCase())) {
    throw new ApiError(403, "forbidden", "You no longer have access to private files.");
  }
  return new R2PrivateAssets(`private-media/${scope}/`, { accountId, bucket, accessKeyId, secretAccessKey });
}
