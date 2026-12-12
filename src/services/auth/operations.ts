import type { VercelRequest } from "@vercel/node";
import type { AuthUser } from "../../domains/auth/index.js";
import { ApiError } from "../http.js";
import { agencyEnabled, isHosted, siteKey, workspaceEnv } from "../workspaces.js";
import { requireCmsAuth } from "./sessions.js";

const operationsCollections = new Set(["customers", "orders", "discount-codes"]);

export function mayViewCollection(id: string, actor: AuthUser) {
  return !operationsCollections.has(id) || mayOperate(actor);
}

export function mayOperate(user: AuthUser) {
  if (agencyEnabled()) return user.role === "admin";
  if (!isHosted()) return true;
  return workspaceEnv("CMS_ADMINS")?.split(",").some((email) => email.trim().toLowerCase() === user.email.toLowerCase()) ?? false;
}

export function requireOperator(request: VercelRequest, action: "people" | "domains" | "private-media" | "finance" | "commerce") {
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
  if (typeof id === "string" && operationsCollections.has(id)) return requireOperator(request, id === "customers" ? "people" : "commerce");
  return requireCmsAuth(request);
}
