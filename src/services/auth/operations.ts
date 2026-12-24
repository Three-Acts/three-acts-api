import type { VercelRequest } from "@vercel/node";
import type { AuthUser } from "../../domains/auth/index.js";
import { ApiError } from "../http.js";
import { agencyEnabled, isHosted, siteKey, workspaceEnv, workspacesEnabled } from "../workspaces.js";
import { requireCmsAuth } from "./sessions.js";

const operationsCollections = new Set(["customers", "orders", "discount-codes"]);

export function mayViewCollection(id: string, actor: AuthUser) {
  if (id === "form-submissions") return mayManageSubmissions(actor) || (actor.scope === "cms" && actor.id !== "cms:publish-token" && grants("FORM_RESPONDERS", actor.email));
  return !operationsCollections.has(id) || mayOperate(actor);
}

function grants(setting: "CMS_ADMINS" | "FORM_RESPONDERS", email: string) {
  return Boolean(email && workspaceEnv(setting)?.split(",").some((entry) => entry.trim().toLowerCase() === email.toLowerCase()));
}

/** Called with an actor whose active workspace membership was just checked. */
export function mayManageSubmissions(actor: AuthUser) {
  if (actor.scope !== "cms" || actor.id === "cms:publish-token") return false;
  if (agencyEnabled()) return actor.role === "admin";
  if (!isHosted() && !workspacesEnabled() && actor.id === "cms:dev-stopgap" && actor.email === "dev@local") return true;
  return grants("CMS_ADMINS", actor.email);
}

export function requireSubmissionReader(request: VercelRequest) {
  const actor = requireCmsAuth(request);
  if (!mayViewCollection("form-submissions", actor)) throw new ApiError(403, "forbidden", "You do not have access to this inbox.");
  return actor;
}

export function mayOperate(user: AuthUser) {
  if (agencyEnabled()) return user.role === "admin";
  if (!isHosted()) return true;
  return grants("CMS_ADMINS", user.email);
}

export function requireOperator(request: VercelRequest, action: "history" | "activity" | "site-services" | "people" | "domains" | "private-media" | "finance" | "commerce") {
  const actor = requireCmsAuth(request);
  const allowed = mayOperate(actor);
  const target = request.query?.recordId ?? request.query?.collectionId ?? request.query?.path ?? request.query?.fileId;
  console.info("[operations]", { actor: actor.id, site: siteKey(), action, method: request.method, allowed,
    target: typeof target === "string" || Array.isArray(target) ? String(target).slice(0, 160) : undefined });
  if (!allowed) throw new ApiError(403, "forbidden", "A site administrator is required.");
  return actor;
}

/** Customer deletion cascades to the identity, even via a generic collection route. */
export function requireCollectionAccess(request: VercelRequest) {
  const id = request.query.collectionId;
  if (id === "form-submissions") {
    const actor = requireSubmissionReader(request);
    if ((request.method !== "GET" || request.query.purpose !== undefined) && !mayManageSubmissions(actor)) {
      throw new ApiError(403, "forbidden", "Only a site administrator can export, import or delete submissions.");
    }
    return actor;
  }
  if (typeof id === "string" && operationsCollections.has(id)) return requireOperator(request, id === "customers" ? "people" : "commerce");
  return requireCmsAuth(request);
}
