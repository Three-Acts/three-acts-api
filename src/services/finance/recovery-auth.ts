import { timingSafeEqual } from "node:crypto";
import type { VercelRequest } from "@vercel/node";
import { requireOperator } from "../auth/operations.js";
import { authenticate, readBearer } from "../auth/sessions.js";
import { ApiError } from "../http.js";
import { agencyEnabled, siteKey, workspaceEnv } from "../workspaces.js";

/** Checks are open to signed-in administrators and the site's service credential. */
export function requireFinanceOperator(request: VercelRequest): void {
  const expected = Buffer.from(workspaceEnv("FINANCE_RECONCILE_TOKEN") ?? "");
  const actual = Buffer.from(readBearer(request) ?? "");
  if (expected.length >= 32 && actual.length === expected.length && timingSafeEqual(expected, actual)) {
    console.info("[operations]", { actor: "finance-service", action: "finance", site: siteKey(), method: request.method });
    return;
  }
  requireFinanceAdministrator(request);
}

/** The review list names customers, and closing a payment or marking it as handled is a person's decision. Returns who it is. */
export function requireFinanceAdministrator(request: VercelRequest): string {
  if (authenticate(request)?.scope !== "cms") throw new ApiError(401, "unauthorized", "Sign in as an administrator.");
  const actor = requireOperator(request, "finance");
  if (!agencyEnabled() && !workspaceEnv("CMS_ADMINS")?.split(",").some((email) => email.trim().toLowerCase() === actor.email.toLowerCase())) {
    throw new ApiError(403, "forbidden", "Finance requires a site administrator.");
  }
  return actor.email;
}
