import { createHmac } from "node:crypto";
import { isIPv6 } from "node:net";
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

/** One connection usually holds a whole IPv6 /64, so it counts as one address. */
function addressBlock(ip: string): string {
  const bare = ip.split("%")[0];
  if (!isIPv6(bare)) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare)?.[1];
  if (mapped) return mapped;
  const [head, tail] = bare.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  // A trailing dotted quad stands for two groups. "::" stands for the groups left out.
  const written = left.length + right.length + (bare.includes(".") ? 1 : 0);
  const groups = [...left, ...Array<string>(8 - written).fill("0"), ...right];
  return groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(":") + "::/64";
}

export function requestAddress(request: VercelRequest): string | undefined {
  const ip = (process.env.VERCEL && request.headers["x-vercel-forwarded-for"]) || request.socket?.remoteAddress;
  return typeof ip === "string" && ip ? addressBlock(ip) : undefined;
}

/** Customers are often given a whole /48, so anyone can move between its /64s. */
function network(block: string): string {
  return block.endsWith("::/64") ? block.split(":").slice(0, 3).join(":") + "::/48" : block;
}

/** The old refusal point for a website. Passing it is only worth a note. */
const BUSY = 1000;
const noted = new Map<string, number>();

/** Once per window in each process. Never says who or from where. */
function noteBusy(scope: string, action: string) {
  const key = JSON.stringify([scope, action]);
  if ((noted.get(key) ?? 0) > Date.now()) return;
  noted.set(key, Date.now() + LOCAL_WINDOW_MS);
  console.warn(`[limits] more than ${BUSY} ${action} requests in 10 minutes for ${scope}`);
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

type Limits = {
  /** Count in the agency's database, across all its sites. */
  agency?: boolean;
  /**
   * For routes where anyone can name someone else's email: `max` then applies to
   * that email from one address (an IPv6 /48), so a stranger can't use up its
   * owner's attempts, and this higher number caps it across every address.
   * Without an address, `max` is all there is.
   */
  subjectCeiling?: number;
  /**
   * False where the shared allowance would let strangers refuse everyone. Keep it
   * where an anonymous caller can create records or send email.
   */
  siteWide?: boolean;
  /** Requests from one address, whoever they name. An IPv6 /48 gets five times as many. */
  perAddress?: number;
  /** What to tell a person who is refused. */
  refusal?: string;
};

/** Server-side budgets shared across replicas. Neither email nor address is stored. */
export async function limitRequest(
  request: VercelRequest, action: string, subject: unknown, max: number,
  { agency = false, subjectCeiling, siteWide = true, perAddress = 80,
    refusal = "Too many requests. Try again in a few minutes." }: Limits = {}
) {
  if (!isHosted()) return;
  const client = agency ? agencyLimitClient() : siteLimitClient();
  const scope = agency ? "cms" : siteKey();
  async function limit(kind: string, value: string, maximum: number) {
    if (!(await consume(client, [scope, action, kind, value], maximum))) {
      throw new ApiError(429, "rate_limited", refusal);
    }
  }
  const ip = requestAddress(request);
  const wider = ip && network(ip);
  if (ip) await limit("address", ip, perAddress);
  if (ip && wider && wider !== ip) await limit("network", wider, Math.min(perAddress * 5, 1000));
  const who = typeof subject === "string" ? subject.trim().toLowerCase() : "";
  if (who) {
    // Order matters: an address that is refused here adds nothing to the ceiling.
    if (subjectCeiling && wider) await limit("subject-address", JSON.stringify([who, wider]), max);
    await limit("subject", who, (wider && subjectCeiling) || max);
  }
  if (siteWide) await limit("site", "*", BUSY);
  else if (!(await consume(client, [scope, action, "total", "*"], BUSY))) noteBusy(scope, action);
}

/** Quotes and checkout both reveal whether a code exists, so naming one draws on a single allowance. */
export async function limitDiscountGuesses(
  request: VercelRequest, code: unknown,
  refusal = "Too many discount code checks. Remove the discount code to check out without it, or try again in a few minutes."
) {
  if (typeof code !== "string" || !code.trim()) return;
  await limitRequest(request, "quote-discount", undefined, 300, { siteWide: false, perAddress: 300, refusal });
}
