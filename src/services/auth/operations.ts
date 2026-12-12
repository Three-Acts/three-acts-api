import type { VercelRequest } from "@vercel/node";
import type { AuthUser } from "../../domains/auth/index.js";
import { ApiError } from "../http.js";
import { agencyEnabled, isHosted, siteKey, workspaceEnv } from "../workspaces.js";
import { requireCmsAuth } from "./sessions.js";

export function mayOperate(user: AuthUser) {
  if (agencyEnabled()) return user.role === "admin";
  if (!isHosted()) return true;
  return workspaceEnv("CMS_ADMINS")?.split(",").some((email) => email.trim().toLowerCase() === user.email.toLowerCase()) ?? false;
}

export function requireOperator(request: VercelRequest, action: "people" | "domains" | "private-media" | "finance") {
  const actor = requireCmsAuth(request);
  const allowed = mayOperate(actor);
  console.info("[operations]", { actor: actor.id, site: siteKey(), action, method: request.method, allowed });
  if (!allowed) throw new ApiError(403, "forbidden", "A site administrator is required.");
  return actor;
}
