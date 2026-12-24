import { createClient } from "@supabase/supabase-js";
import { ApiError } from "../http.js";
import { requestScope, sharedCms, type Scope } from "../workspaces.js";

function unavailable(): never {
  throw new ApiError(503, "membership_billing_unavailable", "The membership database is unavailable. Retry with the same ID.");
}

/** Never put session material inside an order, checkout payload or provider request. */
async function memberBilling({ workspace, site, agency }: Scope, method: "source_member_reserve" | "source_member_subscription", args: object) {
  const url = process.env.AGENCY_SUPABASE_URL;
  const key = process.env.AGENCY_SUPABASE_SERVICE_ROLE_KEY;
  if (!sharedCms() || !agency || !url || !key) unavailable();
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return db.rpc(method, { ws: workspace.key, website: site.slug, ...args }).abortSignal(AbortSignal.timeout(8000));
}

export async function reserveMemberCheckout(scope: Scope, input: object, nonce?: string) {
  const result = await memberBilling(scope, "source_member_reserve", { member_nonce: nonce ?? null, input });
  if (result.error?.code === "PT401") {
    throw new ApiError(401, "membership_signin_required", "Sign in to purchase a membership.");
  }
  return result;
}

export async function recordSubscription(input: object) {
  const { data, error } = await memberBilling(requestScope(), "source_member_subscription", { input });
  switch (error?.code) {
    case undefined: break;
    case "PT400": throw new ApiError(400, "invalid_subscription", "Invalid subscription notice.");
    case "PT404": throw new ApiError(404, "not_found", "Site or membership unavailable.");
    case "PT409": throw new ApiError(409, "subscription_conflict", "Check the subscription, event ID and revision.");
    default: unavailable();
  }
  if (!data?.received || !["stored", "duplicate", "outdated", "unmapped"].includes(data.result)) unavailable();
  return { received: true, result: data.result };
}
