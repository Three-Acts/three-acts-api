import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { sharedShopClient } from "./shop/shared-shop.js";
import { sharedCms, requireWorkspace, siteKey, workspaceEnv, workspacesEnabled } from "./workspaces.js";

/**
 * Server-only Supabase client foundation.
 *
 * Uses the SERVICE ROLE key, which bypasses row-level security and must never
 * reach the browser. Use this for privileged, server-side work that is unsafe
 * on the client: CMS writes, moderation, webhook processing, payment callbacks,
 * and validated mutations. The public API returns published snapshots.
 *
 * On a shared installation this reaches only the current site's own shop.
 *
 * Returns `null` when unconfigured so callers can respond cleanly instead of
 * throwing at import time.
 */
const clients = new Map<string, SupabaseClient>();

export function getServiceClient(): SupabaseClient | null {
  if (workspacesEnabled()) requireWorkspace();
  // Never send a site request to a stale dedicated credential.
  if (sharedCms()) return sharedShopClient();
  const key = siteKey();
  const cached = clients.get(key);
  if (cached) return cached;

  const url = workspaceEnv("SUPABASE_URL");
  const serviceRoleKey = workspaceEnv("SUPABASE_SERVICE_ROLE_KEY")?.trim();

  if (!url || !serviceRoleKey) {
    return null;
  }

  const client = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  clients.set(key, client);
  return client;
}
