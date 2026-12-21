import { createHmac } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import type { VercelRequest } from "@vercel/node";
import { getAuthSecret } from "./auth/config.js";
import { ApiError } from "./http.js";
import { getServiceClient } from "./supabase.js";
import { sharedCms, agencyEnabled, currentWorkspace, isHosted, siteKey } from "./workspaces.js";

function unavailable(): never {
  throw new ApiError(503, "limits_unavailable", "Request protection is temporarily unavailable.");
}

function agencyLimitClient() {
  const prefix = agencyEnabled() ? "AGENCY" : "CMS_LIMITS";
  const url = process.env[prefix + "_SUPABASE_URL"];
  const key = process.env[prefix + "_SUPABASE_SERVICE_ROLE_KEY"];
  if (!url || !key) unavailable();
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

export async function checkEditorLimits() {
  const { data, error } = await agencyLimitClient().rpc("platform_limits_ready").abortSignal(AbortSignal.timeout(4000));
  if (error || data !== true) unavailable();
}

/** Server-side budgets shared across replicas. Neither email nor address is stored. */
export async function limitRequest(request: VercelRequest, action: string, subject: unknown, max: number, agency = false) {
  if (!isHosted()) return;
  const client = (agency || sharedCms() ? agencyLimitClient() : currentWorkspace() && getServiceClient()) || unavailable();
  const scope = agency ? "cms" : siteKey();
  async function consume(kind: string, value: string, maximum: number) {
    const bucket_key = createHmac("sha256", getAuthSecret()).update(JSON.stringify([scope, action, kind, value])).digest("hex");
    const { data, error } = await client.rpc("consume_request_limit", { bucket_key, maximum }).abortSignal(AbortSignal.timeout(4000));
    if (error || typeof data !== "boolean") unavailable();
    if (!data) throw new ApiError(429, "rate_limited", "Too many requests. Try again in a few minutes.");
  }
  const ip = (process.env.VERCEL && request.headers["x-vercel-forwarded-for"]) || request.socket?.remoteAddress;
  if (typeof ip === "string" && ip) await consume("address", ip, 80);
  if (typeof subject === "string" && subject.trim()) await consume("subject", subject.trim().toLowerCase(), max);
  await consume("site", "*", 1000);
}
