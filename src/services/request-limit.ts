import { createHmac } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import type { VercelRequest } from "@vercel/node";
import { getAuthSecret } from "./auth/config.js";
import { ApiError } from "./http.js";
import { getServiceClient } from "./supabase.js";
import { currentWorkspace, isHosted, siteKey } from "./workspaces.js";

function unavailable(): never {
  throw new ApiError(503, "limits_unavailable", "Request protection is temporarily unavailable.");
}

/** Server-side budgets shared across replicas. Neither email nor address is stored. */
export async function limitRequest(request: VercelRequest, action: string, subject: unknown, max: number, agency = false) {
  if (!isHosted()) return;
  const url = process.env.AGENCY_SUPABASE_URL || process.env.CMS_LIMITS_SUPABASE_URL;
  const key = process.env.AGENCY_SUPABASE_SERVICE_ROLE_KEY || process.env.CMS_LIMITS_SUPABASE_SERVICE_ROLE_KEY;
  const client = agency && url && key
    ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
    : !agency && currentWorkspace() ? getServiceClient() : null;
  if (!client) unavailable();
  const scope = agency ? "cms" : siteKey();
  async function consume(kind: string, value: string, maximum: number) {
    const bucket_key = createHmac("sha256", getAuthSecret()).update(JSON.stringify([scope, action, kind, value])).digest("hex");
    const { data, error } = await client!.rpc("consume_request_limit", { bucket_key, maximum }).abortSignal(AbortSignal.timeout(4000));
    if (error || typeof data !== "boolean") unavailable();
    if (!data) throw new ApiError(429, "rate_limited", "Too many requests. Try again in a few minutes.");
  }
  const ip = (process.env.VERCEL && request.headers["x-vercel-forwarded-for"]) || request.socket?.remoteAddress;
  if (typeof ip === "string" && ip) await consume("address", ip, 80);
  if (typeof subject === "string" && subject.trim()) await consume("subject", subject.trim().toLowerCase(), max);
}
