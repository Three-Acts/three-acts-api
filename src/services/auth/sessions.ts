import type { VercelRequest } from "@vercel/node";
import { timingSafeEqual } from "node:crypto";
import type { AuthUser, Session } from "../../domains/auth/index.js";
import { signSessionToken, verifySessionToken } from "../../domains/auth/server/index.js";
import { canOpenSite, canSignIn, findPerson, workspaceCapabilities, workspaceRole, type AgencyDocument, type Person } from "../../domains/agency/index.js";
import { requireFeature, siteFeatures } from "../features.js";
import { ApiError } from "../http.js";
import { shopSessionSecret, withProjectShopData } from "../shop/project-shop.js";
import {
  MAIN_SITE_SLUG,
  agencyEnabled,
  currentAgency,
  currentSite,
  currentWorkspace,
  editorWorkspaces,
  isHosted,
  requireWorkspace,
  requestScope,
  siteKey,
  workspacesEnabled
} from "../workspaces.js";
import { getAuthSecret, getCmsEditors, getTokenTtlSeconds } from "./config.js";
import { getIdentityStore } from "./identity-store.js";

/** Signs a `Session` for `user`, using the configured secret and TTL (see `config.ts`). */
export function issueSession(user: AuthUser): Session {
  const baseSecret = getAuthSecret();
  const secret = user.scope === "shop" ? shopSessionSecret(baseSecret) : baseSecret;
  const ttlSeconds = getTokenTtlSeconds();

  if (user.scope === "shop" && workspacesEnabled()) {
    user = { ...user, workspace: requireWorkspace().key, site: currentSite()?.slug ?? MAIN_SITE_SLUG };
  }

  const signed = signSessionToken(
    {
      sub: user.id,
      email: user.email,
      name: user.name,
      scope: user.scope,
      customerId: user.customerId,
      sessionVersion: user.sessionVersion,
      role: user.role,
      workspace: user.workspace,
      site: user.site,
      ttlSeconds
    },
    secret
  );

  return { token: signed.token, user, expiresAt: signed.expiresAt };
}

/** `Authorization: Bearer <token>` -> `<token>`, or `null` when absent/malformed. */
export function readBearer(request: VercelRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    return null;
  }
  const token = header.slice("Bearer ".length).trim();
  return token ? token : null;
}

/**
 * Verifies the request's bearer token, if any. Never throws — a missing,
 * malformed, expired, or (in production) unverifiable-because-unconfigured
 * token all yield `null`, same as an absent header. Used by routes that
 * behave differently for a signed-in caller but never require one (session
 * check, checkout's optional customer attribution).
 */
export function authenticate(request: VercelRequest): AuthUser | null {
  const token = readBearer(request);
  if (!token) {
    return null;
  }
  try {
    const baseSecret = getAuthSecret();
    const legacy = verifySessionToken(token, baseSecret);
    if (legacy?.scope === "cms") {
      if (isHosted() && !agencyEnabled() && (!workspacesEnabled() ||
          !getCmsEditors().some(({ email }) => email === legacy.email.toLowerCase()))) return null;
      return legacy;
    }

    if (workspacesEnabled() && !currentWorkspace()) return null;
    const secret = shopSessionSecret(baseSecret);
    const user = secret === baseSecret ? legacy : verifySessionToken(token, secret);
    if (user?.scope !== "shop") return null;
    // Sessions issued before sites were introduced still belong to main.
    const sessionSiteKey = `${user.workspace ?? "default"}/${user.site ?? MAIN_SITE_SLUG}`;
    if (sessionSiteKey !== siteKey() || !siteFeatures().includes("auth")) return null;
    return user;
  } catch {
    return null;
  }
}

/**
 * The person behind a CMS session, checked against the agency document: the
 * token's subject is the person's id, its email must still match, and the
 * person must still be able to sign in. Tokens from before the agency store
 * (subject `cms:<email>`) never match a person id, so they sign out.
 */
export function cmsPerson(doc: AgencyDocument, user: AuthUser | null): Person | null {
  if (!user || user.scope !== "cms") return null;
  const person = findPerson(doc, user.id);
  if (!person || user.sessionVersion !== person.sessionVersion || person.email !== user.email.trim().toLowerCase() || !canSignIn(doc, person.id)) return null;
  return person;
}

/**
 * Site routes with the agency store on: a signed-in person who can open the
 * selected workspace right now. The role in the token is never trusted, and
 * the publish token and the local dev stand-in never pass.
 */
function requireAgencySiteAuth(request: VercelRequest): AuthUser {
  const user = authenticate(request);
  if (user?.scope !== "cms") throw new ApiError(401, "unauthorized", "Sign in required.");
  const doc = currentAgency();
  const scope = currentWorkspace();
  if (!doc || !scope) throw new ApiError(400, "workspace_required", "Select a client workspace.");
  const person = cmsPerson(doc, user);
  if (!person) throw new ApiError(401, "unauthorized", "Sign in again to continue.");
  const workspace = doc.workspaces.find(({ key }) => key === scope.key);
  if (!workspace || !workspaceCapabilities(doc, person.id, workspace).open) {
    throw new ApiError(403, "forbidden", "You do not have access to this workspace.");
  }
  const selected = requestScope();
  if (!canOpenSite(doc, person.id, workspace, selected.site.slug)) {
    throw new ApiError(403, "forbidden", "You do not have access to this site.");
  }
  selected.editor = { id: person.id, sessionVersion: person.sessionVersion };
  return { ...user, name: person.name, role: workspaceRole(doc, person.id, workspace) ?? "editor" };
}

/** Requires a valid `scope: "shop"` session. Throws 401 `unauthorized` otherwise. */
export function requireShopAuth(request: VercelRequest): AuthUser {
  requireFeature("auth");
  const user = authenticate(request);
  if (!user || user.scope !== "shop") {
    throw new ApiError(401, "unauthorized", "Sign in required.");
  }
  return user;
}

async function isActive(user: AuthUser): Promise<boolean> {
  const identity = await getIdentityStore().findByEmail(user.email);
  return Boolean(identity?.passwordHash && !identity.disabledAt && identity.customerId === user.customerId && identity.sessionVersion === user.sessionVersion);
}

/** Returns a verified shopper whose account still exists and is enabled. */
export async function activeShopUser(request: VercelRequest): Promise<AuthUser | null> {
  const user = authenticate(request);
  if (user?.scope !== "shop") return null;
  return withProjectShopData(async () => await isActive(user) ? user : null);
}

/** Use for protected shopper data, after checking the requester's site and its enabled features. */
export async function withActiveShopAuth<T>(request: VercelRequest, run: (user: AuthUser) => T | Promise<T>): Promise<T> {
  const user = requireShopAuth(request);
  return withProjectShopData(async () => {
    if (!(await isActive(user))) throw new ApiError(401, "unauthorized", "Sign in required.");
    return run(user);
  });
}

const PUBLISH_TOKEN_USER: AuthUser = {
  id: "cms:publish-token",
  email: "publish-token@local",
  name: "Publish token",
  scope: "cms",
  role: "editor"
};

const DEV_STOPGAP_USER: AuthUser = {
  id: "cms:dev-stopgap",
  email: "dev@local",
  name: "Dev (no auth configured)",
  scope: "cms",
  role: "editor"
};

/**
 * Requires CMS access: accepts either a valid `scope: "cms"` session token,
 * or — for backwards compatibility with deploy scripts/CI that predate
 * login — the legacy `PUBLISH_TOKEN` bearer, compared in constant time.
 *
 * A bearer that verifies as a *valid* session for a different scope (e.g. a
 * signed-in shopper's `scope: "shop"` token) is rejected outright rather
 * than falling through to the `PUBLISH_TOKEN` comparison: it's a real,
 * authenticated caller who simply isn't a CMS editor, not "no token sent".
 *
 * When no bearer is sent at all (or it's garbage that doesn't verify as any
 * session), this falls back to the original `requireAuth`'s exact rule: an
 * unconfigured `PUBLISH_TOKEN` allows the request outside production (the
 * long-standing local-dev stopgap) and returns 503 in production; a
 * configured `PUBLISH_TOKEN` requires the bearer to match it.
 */
export function requireCmsAuth(request: VercelRequest): AuthUser {
  if (agencyEnabled()) return requireAgencySiteAuth(request);
  if (workspacesEnabled()) {
    const user = authenticate(request);
    if (user?.scope !== "cms") throw new ApiError(401, "unauthorized", "Sign in required.");
    const { slug } = requireWorkspace();
    if (!editorWorkspaces(user.email).some((workspace) => workspace.slug === slug)) {
      throw new ApiError(403, "forbidden", "You do not have access to this workspace.");
    }
    return user;
  }

  const bearer = readBearer(request);

  if (bearer) {
    let sessionUser: AuthUser | null = null;
    try {
      sessionUser = verifySessionToken(bearer, getAuthSecret());
    } catch {
      sessionUser = null;
    }

    if (sessionUser) {
      if (sessionUser.scope === "cms") {
        return sessionUser;
      }
      throw new ApiError(401, "unauthorized", "Unauthorized.");
    }
  }

  const publishToken = process.env.PUBLISH_TOKEN;

  if (!publishToken) {
    if (!isHosted()) {
      return DEV_STOPGAP_USER;
    }
    throw new ApiError(503, "publishing_unconfigured", "Set PUBLISH_TOKEN to enable publishing.");
  }

  const provided = bearer ?? "";
  const expected = Buffer.from(publishToken);
  const actual = Buffer.from(provided);
  const isAuthorized = expected.length === actual.length && timingSafeEqual(expected, actual);

  if (!isAuthorized) {
    throw new ApiError(401, "unauthorized", "Unauthorized.");
  }

  return PUBLISH_TOKEN_USER;
}
