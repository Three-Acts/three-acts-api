import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { ApiError } from "./http.js";

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
let derived: { root: string; key: Buffer } | undefined;

function encryptionKey(): Buffer | undefined {
  const root = process.env.SOURCE_SECRETS_KEY;
  if (!root || root.length < 32) return;
  if (derived?.root !== root) {
    derived = { root, key: Buffer.from(hkdfSync("sha256", root, "", "three-acts/site-secrets/v1", 32)) };
  }
  return derived.key;
}

export function secretsEnabled(): boolean {
  return encryptionKey() !== undefined;
}

/** The site and name are authenticated, so a value copied to another site or name cannot be opened. */
function boundTo(site: string, name: string): Buffer {
  return Buffer.from(`${site}:${name}`);
}

export function sealSecret(site: string, name: string, value: string): string {
  const key = encryptionKey();
  if (!key) {
    throw new ApiError(503, "secrets_unconfigured", "Credentials can’t be saved yet. Set SOURCE_SECRETS_KEY (32 characters or more) on the API first.");
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(boundTo(site, name));
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `${VERSION}.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}

/** A stored value that cannot be opened stops the feature. Falling back could use another account. */
export function openSecret(site: string, name: string, sealed: string): string {
  const key = encryptionKey();
  const [version, data, ...rest] = sealed.split(".");
  if (key && version === VERSION && data && !rest.length) {
    try {
      const bytes = Buffer.from(data, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
      decipher.setAAD(boundTo(site, name));
      decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
    } catch {
      // Report the same safe error for a wrong key, a changed value and a copied value.
    }
  }
  throw new ApiError(503, "secret_unreadable", `The saved ${name} can’t be read. Check SOURCE_SECRETS_KEY on the API, or save the credential again.`);
}
