import { createClient } from "@supabase/supabase-js";
import type { VercelRequest } from "@vercel/node";
import { isAgencyAdmin } from "../../domains/agency/index.js";
import { ApiError, readJsonBody } from "../http.js";
import { requireShopWriteOwner } from "../shop/project-shop.js";
import { currentAgency, requestScope, sharedCms } from "../workspaces.js";
import { memberAssignment, memberConfiguration, memberKey } from "./member-policy.js";
import { requireOperator } from "./operations.js";
import { activeShopUser } from "./sessions.js";

type Operation = "policy" | "configure" | "list" | "assign" | "access" | "resource";

function unavailable(): never {
  throw new ApiError(503, "members_unavailable", "Website membership is temporarily unavailable.");
}

async function rpc(operation: Operation, input: object = {}) {
  const { workspace, site, editor } = requestScope();
  const url = process.env.AGENCY_SUPABASE_URL;
  const key = process.env.AGENCY_SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) unavailable();
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await db.rpc("source_members", {
    ws: workspace.key, website: site.slug, actor_id: editor?.id ?? null, session_nonce: editor?.sessionVersion ?? null,
    operation, input
  }).abortSignal(AbortSignal.timeout(8000));
  // Database errors can quote the values being protected.
  switch (error?.code) {
    case undefined: break;
    case "PT400": throw new ApiError(400, "invalid_membership", "Choose only roles assigned by your site administrator.");
    case "PT401": throw new ApiError(401, "unauthorized", "Sign in required.");
    case "PT403": throw new ApiError(403, "forbidden", "Access denied.");
    case "PT404": throw new ApiError(404, "not_found", "Site or account unavailable.");
    case "PT409": throw new ApiError(409, "membership_changed",
      error.message === "Role retired" ? "A retired role ID cannot be reused." : "Membership changed. Refresh and try again.");
    default: unavailable();
  }
  if (data == null) unavailable();
  return data;
}

function requireMembershipSite() {
  if (!sharedCms() || !currentAgency()) throw new ApiError(404, "feature_disabled", "Membership is unavailable on this site.");
  // A shared identity never authorises a portal admin to list the owner's roster.
  requireShopWriteOwner();
}

export function manageMembership(request: VercelRequest, policy: boolean) {
  const actor = requireOperator(request, "people");
  requireMembershipSite();
  if (policy) {
    if (!isAgencyAdmin(currentAgency()!, actor.id)) {
      throw new ApiError(403, "forbidden", "Only an agency administrator can configure membership.");
    }
    return request.method === "GET" ? rpc("policy") : rpc("configure", memberConfiguration(readJsonBody(request)));
  }
  return request.method === "GET" ? rpc("list") : rpc("assign", memberAssignment(readJsonBody(request)));
}

export async function readMemberAccess(request: VercelRequest, resource: boolean) {
  requireMembershipSite();
  const user = await activeShopUser(request);
  if (!user?.customerId) throw new ApiError(401, "unauthorized", "Sign in required.");
  const claims = { customer: user.customerId, nonce: user.sessionVersion ?? null };
  if (!resource) return rpc("access", claims);
  const key = memberKey.safeParse(request.query.key);
  if (!key.success) throw new ApiError(403, "forbidden", "Access denied.");
  return rpc("resource", { ...claims, key: key.data });
}
