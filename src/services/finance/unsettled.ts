import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { environmentPrefix, sharedCms, siteKey, withWorkspace } from "../workspaces.js";

/** PostgREST and PostgreSQL codes for a table that was never installed. */
export const missingTable = (code: string | undefined) => code === "PGRST205" || code === "42P01";

export type UnsettledAttempt = {
  attemptId: string;
  provider: string;
  /** The provider's payment reference, when one was recorded. */
  reference: string | null;
  status: "reserved" | "pending";
  createdAt: string;
};

/** `total` can exceed the listed attempts. */
export type Unsettled = { attempts: UnsettledAttempt[]; total: number };

const none: Unsettled = { attempts: [], total: 0 };

/** Shared sites use the agency's database. Others name their own in the environment. */
export function siteDatabaseConfigured(workspaceKey: string, siteSlug: string): boolean {
  const prefix = environmentPrefix(workspaceKey, siteSlug);
  return sharedCms() || Boolean(process.env[`${prefix}SUPABASE_URL`] || process.env[`${prefix}SUPABASE_SERVICE_ROLE_KEY`]);
}

/**
 * Payments still open for one site. A site whose shop was never installed has
 * none. Any other failure throws, so a caller never mistakes it for "settled".
 */
export async function unsettledPayments(workspaceKey: string, siteSlug: string): Promise<Unsettled> {
  if (!siteDatabaseConfigured(workspaceKey, siteSlug)) return none;
  try {
    return await withWorkspace({ headers: { "x-workspace": workspaceKey, "x-site": siteSlug } }, true, async () => {
      const client = getServiceClient();
      if (!client) return none;
      const { data, error, count } = await client.from("finance_checkout_attempts")
        .select("id,provider,provider_reference,status,created_at", { count: "exact" })
        .eq("site_key", siteKey()).in("status", ["reserved", "pending"])
        .order("created_at").order("id").limit(1000).abortSignal(AbortSignal.timeout(5000));
      if (missingTable(error?.code)) return none;
      if (error || !data || count === null) throw new Error("Unreadable payment attempts");
      return {
        total: count,
        attempts: data.map((row): UnsettledAttempt => ({
          attemptId: row.id, provider: row.provider, reference: row.provider_reference, status: row.status, createdAt: row.created_at
        }))
      };
    }, true);
  } catch {
    throw new ApiError(503, "payment_attempts_unavailable", "Open payments couldn’t be checked, so nothing was changed. Try again.");
  }
}
