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

async function consume(client: ReturnType<typeof agencyLimitClient>, bucket: string[], maximum: number): Promise<boolean> {
  const bucket_key = createHmac("sha256", getAuthSecret()).update(JSON.stringify(bucket)).digest("hex");
  const { data, error } = await client.rpc("consume_request_limit", { bucket_key, maximum }).abortSignal(AbortSignal.timeout(4000));
  if (error || typeof data !== "boolean") unavailable();
  return data;
}

function siteLimitClient() {
  return (sharedCms() ? agencyLimitClient() : currentWorkspace() && getServiceClient()) || unavailable();
}

export function requestAddress(request: VercelRequest): string | undefined {
  const ip = (process.env.VERCEL && request.headers["x-vercel-forwarded-for"]) || request.socket?.remoteAddress;
  return typeof ip === "string" && ip ? ip : undefined;
}

const LOCAL_WINDOW_MS = 10 * 60 * 1000;
const localBudgets = new Map<string, { hits: number; expires: number }>();

/**
 * Takes one from a named allowance for the selected website and reports
 * whether any was left. Hosted allowances last 10 minutes in the database.
 * Local servers count in memory.
 */
export async function consumeSiteBudget(action: string, kind: string, value: string, maximum: number): Promise<boolean> {
  const bucket = [siteKey(), action, kind, value];
  if (isHosted()) return consume(siteLimitClient(), bucket, maximum);
  const now = Date.now();
  for (const [key, { expires }] of localBudgets) if (expires <= now) localBudgets.delete(key);
  const key = JSON.stringify(bucket);
  const entry = localBudgets.get(key) ?? { hits: 0, expires: now + LOCAL_WINDOW_MS };
  localBudgets.set(key, entry);
  return ++entry.hits <= maximum;
}

/** Server-side budgets shared across replicas. Neither email nor address is stored. */
export async function limitRequest(request: VercelRequest, action: string, subject: unknown, max: number, agency = false) {
  if (!isHosted()) return;
  const client = agency ? agencyLimitClient() : siteLimitClient();
  const scope = agency ? "cms" : siteKey();
  async function limit(kind: string, value: string, maximum: number) {
    if (!(await consume(client, [scope, action, kind, value], maximum))) {
      throw new ApiError(429, "rate_limited", "Too many requests. Try again in a few minutes.");
    }
  }
  const ip = requestAddress(request);
  if (ip) await limit("address", ip, 80);
  if (typeof subject === "string" && subject.trim()) await limit("subject", subject.trim().toLowerCase(), max);
  await limit("site", "*", 1000);
}
