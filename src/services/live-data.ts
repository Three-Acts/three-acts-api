import { createClient } from "@supabase/supabase-js";
import type { VercelRequest } from "@vercel/node";
import { z } from "zod";
import { isAgencyAdmin } from "../domains/agency/index.js";
import type { AuthUser } from "../domains/auth/index.js";
import { memberKey } from "./auth/member-policy.js";
import { mayOperate } from "./auth/operations.js";
import { activeShopUser, requireCmsAuth } from "./auth/sessions.js";
import { ApiError, readJsonBody } from "./http.js";
import { limitRequest } from "./request-limit.js";
import { canManageShopAtSite } from "./shop/project-binding.js";
import { typedTextProblem } from "./typed-text.js";
import { currentAgency, requestScope, sharedCms } from "./workspaces.js";

const key = z.string().max(80).regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/);
const count = z.int().min(0).max(2147483647);
const version = z.int().nonnegative();
const scalar = z.union([
  z.string().refine(text => !typedTextProblem(text, 4096)),
  z.number().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  z.boolean()
]);

// Structured values are published whole by the agency. Limit depth before
// serialising to avoid unbounded recursion on malformed input.
function validValue(value: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  if (typeof value === "string") return !typedTextProblem(value);
  return typeof value === "object" && Object.entries(value).every(([name, child]) =>
    !typedTextProblem(name) && validValue(child, depth + 1));
}

const definition = z.strictObject({
  key, label: z.string().trim().min(1).max(120).refine(text => !typedTextProblem(text)),
  value: z.unknown().refine(value => validValue(value) && Buffer.byteLength(JSON.stringify(value)) <= 65536),
  capacity: count.nullable(), version, editable: z.boolean(), permission: memberKey.nullable().optional()
}).refine(input => !input.editable || typeof input.value !== "string" || input.value.length <= 4096);
const edit = z.strictObject({
  key, version: version.positive(), value: scalar.optional(), capacity: count.optional()
}).refine(input => input.value !== undefined || input.capacity !== undefined);
const reservation = z.strictObject({
  action: z.enum(["reserve", "release"]), requestId: z.uuidv4(), quantity: count.positive()
});
const recovery = reservation.extend({ action: z.literal("release"), key, version: version.positive() });
const receipts = z.strictObject({ reservations: key, after: z.uuidv4().optional() });

function invalid(): never {
  throw new ApiError(400, "invalid_live_data", "Check the live data and try again.");
}

function unavailable(): never {
  throw new ApiError(503, "live_unavailable", "Live data is temporarily unavailable.");
}

type Operation = "list" | "definitions" | "define" | "edit" | "read" | "reserve" | "release" | "reservations" | "recover";

async function rpc(operation: Operation, input: object, user?: AuthUser | null) {
  const { workspace, site, editor } = requestScope();
  const url = process.env.AGENCY_SUPABASE_URL;
  const secret = process.env.AGENCY_SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !secret) unavailable();
  const db = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await db.rpc("source_live", {
    ws: workspace.key, website: site.slug, actor_id: editor?.id ?? null, customer: user?.customerId ?? null,
    session_nonce: editor?.sessionVersion ?? user?.sessionVersion ?? null, operation, input
  }).abortSignal(AbortSignal.timeout(8000));
  // Database diagnostics may contain submitted or protected values.
  switch (error?.code) {
    case undefined: return data ?? unavailable();
    case "PT400": return invalid();
    case "PT401": throw new ApiError(401, "unauthorized", "Sign in to continue.");
    case "PT403": throw new ApiError(403, "forbidden", "You don’t have access to this live data.");
    case "PT404": throw new ApiError(404, "not_found", "This live item is unavailable.");
    case "PT409": {
      if (error.message === "Full") throw new ApiError(409, "unavailable_quantity", "There isn’t enough availability. Refresh and try again.");
      if (error.message === "Reserved") throw new ApiError(409, "reserved_capacity", "Capacity can’t be less than the amount already reserved.");
      if (error.message === "Wrong request") throw new ApiError(409, "reservation_conflict", "This request doesn’t match an active reservation.");
      throw new ApiError(409, "conflict", "This item changed. Refresh before saving.");
    }
    default: unavailable();
  }
}

function requireLiveSite() {
  if (!sharedCms() || !currentAgency()) throw new ApiError(404, "feature_disabled", "Live data isn’t set up on this site.");
}

export async function manageLiveData(request: VercelRequest) {
  requireLiveSite();
  const actor = requireCmsAuth(request);
  if (!mayOperate(actor)) throw new ApiError(403, "forbidden", "A site administrator is required.");
  if (request.method === "GET" && Object.keys(request.query).length === 0) return rpc("list", {});
  if (request.method === "PATCH") {
    const parsed = edit.safeParse(readJsonBody(request));
    return rpc("edit", parsed.success ? parsed.data : invalid());
  }
  if (!isAgencyAdmin(currentAgency()!, actor.id)) throw new ApiError(403, "forbidden", "Only the agency can manage live settings and receipts.");
  if (request.method === "GET") {
    if (request.query.definitions === "1" && Object.keys(request.query).length === 1) return rpc("definitions", {});
    const parsed = receipts.safeParse(request.query);
    if (!parsed.success) invalid();
    return rpc("reservations", { key: parsed.data.reservations, after: parsed.data.after });
  }
  if (request.method === "POST") {
    const parsed = recovery.safeParse(readJsonBody(request));
    return rpc("recover", parsed.success ? parsed.data : invalid());
  }
  const parsed = definition.safeParse(readJsonBody(request));
  return rpc("define", parsed.success ? parsed.data : invalid());
}

export async function websiteLiveData(request: VercelRequest) {
  requireLiveSite();
  const name = key.safeParse(request.query.key);
  if (!name.success) invalid();
  // The local shop's identity is the authority for this site's memberships.
  // Do not carry another site's credentials or privileges across a binding.
  const user = canManageShopAtSite() ? await activeShopUser(request) : null;
  if (request.method === "GET") return rpc("read", { key: name.data }, user);
  if (!user?.customerId) throw new ApiError(401, "unauthorized", "Sign in to reserve or release availability.");
  await limitRequest(request, "live-reservations", user.customerId, 100, { siteWide: false, perAddress: 300 });
  const parsed = reservation.safeParse(readJsonBody(request));
  if (!parsed.success) invalid();
  const { action, requestId, quantity } = parsed.data;
  return rpc(action, { key: name.data, requestId, quantity }, user);
}
