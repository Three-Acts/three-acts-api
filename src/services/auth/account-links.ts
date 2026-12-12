import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Identity } from "./identity-store.js";

/**
 * Signed links that let a site's account holder choose a password: a reset
 * for an active account, or the first password for an invited one.
 *
 * A link names the account, the site it belongs to, and a fingerprint of the
 * password it was issued against. Setting a password changes the fingerprint,
 * so each link works once; it also stops working when it expires.
 */
export type AccountLinkPurpose = "password-reset" | "invite";

type AccountLinkPayload = {
  purpose: AccountLinkPurpose;
  /** Identity id. */
  sub: string;
  /** The site the account belongs to (`siteKey()`). */
  site: string;
  /** Fingerprint of the password hash when issued. */
  pw: string;
  /** Expiry, seconds since the epoch. */
  exp: number;
};

export const ACCOUNT_LINK_TTL_SECONDS: Record<AccountLinkPurpose, number> = {
  "password-reset": 60 * 60,
  invite: 7 * 24 * 60 * 60
};

function passwordFingerprint(passwordHash: string | null, version?: string): string {
  return createHash("sha256").update(passwordHash ?? "no-password").update(version ?? "").digest("base64url").slice(0, 16);
}

function sign(input: string, secret: string): string {
  // A purpose-specific key keeps these from ever verifying as session tokens.
  return createHmac("sha256", `account-link:${secret}`).update(input).digest("base64url");
}

export function signAccountLink(
  identity: Pick<Identity, "id" | "passwordHash" | "sessionVersion">,
  purpose: AccountLinkPurpose,
  site: string,
  secret: string,
  now = Date.now()
): { token: string; expiresAt: string } {
  const exp = Math.floor(now / 1000) + ACCOUNT_LINK_TTL_SECONDS[purpose];
  const payload: AccountLinkPayload = { purpose, sub: identity.id, site, pw: passwordFingerprint(identity.passwordHash, identity.sessionVersion), exp };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return { token: `${body}.${sign(body, secret)}`, expiresAt: new Date(exp * 1000).toISOString() };
}

/** The account id a link names, once its signature, site and expiry check out. Null otherwise. */
export function readAccountLink(token: string, site: string, secret: string, now = Date.now()): { identityId: string; purpose: AccountLinkPurpose; fingerprint: string } | null {
  const [body, signature, extra] = token.split(".");
  if (!body || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(body, secret));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

  let payload: Partial<AccountLinkPayload>;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<AccountLinkPayload>;
  } catch {
    return null;
  }
  if (payload.purpose !== "password-reset" && payload.purpose !== "invite") return null;
  if (typeof payload.sub !== "string" || typeof payload.pw !== "string" || typeof payload.exp !== "number") return null;
  if (payload.site !== site || payload.exp * 1000 <= now) return null;
  return { identityId: payload.sub, purpose: payload.purpose, fingerprint: payload.pw };
}

/** Whether a link was issued against the account's current password (so hasn't been used). */
export function linkMatchesPassword(fingerprint: string, passwordHash: string | null, version?: string): boolean {
  return fingerprint === passwordFingerprint(passwordHash, version);
}
