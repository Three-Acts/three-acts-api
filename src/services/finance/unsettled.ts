import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { environmentPrefix, sharedCms, siteKey, withArchivedSite, withWorkspace, type Site } from "../workspaces.js";

/** PostgREST and PostgreSQL codes for a table that was never installed. */
export const missingTable = (code: string | undefined) => code === "PGRST205" || code === "42P01";

/** A payment that is open for longer won't end by itself. */
export const overdueMs = 2 * 60 * 60 * 1000;

/** A shop's payments that aren't final, by what a person can do about them. */
export type Unsettled = {
  total: number;
  /** Still waiting for the shopper or the provider. */
  open: number;
  /** Ended, but money arrived for them and nobody has handled it. */
  review: number;
  /** Closed by hand, but the customer's payment page may still take money. */
  payable: number;
  /** When the last of those pages is certainly closed. */
  payableUntil: string | null;
};

const none: Unsettled = { total: 0, open: 0, review: 0, payable: 0, payableUntil: null };

/** Shared sites use the agency's database. Others name their own in the environment. */
export function siteDatabaseConfigured(workspaceKey: string, siteSlug: string): boolean {
  const prefix = environmentPrefix(workspaceKey, siteSlug);
  return sharedCms() || Boolean(process.env[`${prefix}SUPABASE_URL`] || process.env[`${prefix}SUPABASE_SERVICE_ROLE_KEY`]);
}

async function readUnsettled(): Promise<Unsettled> {
  const client = getServiceClient();
  if (!client) return none;
  const { data, error, count } = await client.from("finance_checkout_attempts")
    .select("recovery_issue,payable_until,status", { count: "exact" }).eq("site_key", siteKey())
    .or(`status.eq.reserved,status.eq.pending,recovery_issue.not.is.null,payable_until.not.lte.${new Date().toISOString()}`)
    .order("payable_until", { ascending: false, nullsFirst: false }).order("id").limit(1000).abortSignal(AbortSignal.timeout(5000));
  if (missingTable(error?.code)) return none;
  if (error || !data || count === null) throw new Error("Unreadable payment attempts");
  const ended = data.filter(({ status }) => status === "failed" || status === "expired");
  const review = ended.filter(({ recovery_issue }) => recovery_issue).length;
  const payable = ended.length - review;
  return { total: count, open: count - ended.length, review, payable, payableUntil: payable ? data[0].payable_until : null };
}

/**
 * What is left to settle for one site. A site whose shop was never installed has
 * nothing. Any other failure throws, so a caller never mistakes it for "settled".
 */
export async function unsettledPayments(workspaceKey: string, site: Site): Promise<Unsettled> {
  if (!siteDatabaseConfigured(workspaceKey, site.slug)) return none;
  try {
    return site.archived
      ? await withArchivedSite(workspaceKey, site, readUnsettled)
      : await withWorkspace({ headers: { "x-workspace": workspaceKey, "x-site": site.slug } }, true, readUnsettled, true);
  } catch {
    throw new ApiError(503, "payment_attempts_unavailable", "Open payments couldn’t be checked, so nothing was changed. Try again.");
  }
}
