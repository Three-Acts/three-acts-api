import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { environmentPrefix, sharedCms, siteKey, withWorkspace } from "../workspaces.js";

/** PostgREST and PostgreSQL codes for a table that was never installed. */
export const missingTable = (code: string | undefined) => code === "PGRST205" || code === "42P01";

/** A payment that is open for longer won't end by itself. */
export const overdueMs = 2 * 60 * 60 * 1000;

/** A shop's payments that aren't final, by what a person can do about them. */
export type Unsettled = {
  /** Still waiting for the shopper or the provider. */
  open: number;
  /** One of those has waited too long, so somebody has to look at it. */
  overdue: boolean;
  /** Ended, but money arrived for them and nobody has handled it. */
  review: number;
  /** Closed by hand, but the customer's payment page may still take money. */
  payable: number;
  /** When the last of those pages is certainly closed. */
  payableUntil: string | null;
};

const none: Unsettled = { open: 0, overdue: false, review: 0, payable: 0, payableUntil: null };

/** Shared sites use the agency's database. Others name their own in the environment. */
export function siteDatabaseConfigured(workspaceKey: string, siteSlug: string): boolean {
  const prefix = environmentPrefix(workspaceKey, siteSlug);
  return sharedCms() || Boolean(process.env[`${prefix}SUPABASE_URL`] || process.env[`${prefix}SUPABASE_SERVICE_ROLE_KEY`]);
}

const hasEnded = ({ status }: { status: string }) => status === "failed" || status === "expired";

async function readUnsettled(): Promise<Unsettled> {
  const client = getServiceClient();
  if (!client) return none;
  // Ended payments sort before open ones, so a busy shop's open payments can't push them off the page.
  const { data, error, count } = await client.from("finance_checkout_attempts")
    .select("recovery_issue,payable_until,status,created_at", { count: "exact" }).eq("site_key", siteKey())
    .or(`status.eq.reserved,status.eq.pending,recovery_issue.not.is.null,payable_until.not.lte.${new Date().toISOString()}`)
    .order("payable_until", { ascending: false, nullsFirst: false }).order("status").order("created_at")
    .limit(1000).abortSignal(AbortSignal.timeout(5000));
  if (missingTable(error?.code)) return none;
  if (error || !data || count === null) throw new Error("Unreadable payment attempts");
  const ended = data.filter(hasEnded);
  const review = ended.filter(({ recovery_issue }) => recovery_issue).length;
  const payable = ended.length - review;
  return {
    open: count - ended.length,
    overdue: data.some((attempt) => !hasEnded(attempt) && Date.now() - Date.parse(attempt.created_at) >= overdueMs),
    review, payable, payableUntil: payable ? data[0].payable_until : null
  };
}

/**
 * What is left to settle for one site, archived or not. A site whose shop was
 * never installed has nothing. Any other failure throws, so a caller never
 * mistakes it for "settled".
 */
export async function unsettledPayments(workspaceKey: string, siteSlug: string): Promise<Unsettled> {
  if (!siteDatabaseConfigured(workspaceKey, siteSlug)) return none;
  try {
    return await withWorkspace({ headers: { "x-workspace": workspaceKey, "x-site": siteSlug } }, true, readUnsettled, true, true);
  } catch {
    throw new ApiError(503, "payment_attempts_unavailable", "Open payments couldn’t be checked, so nothing was changed. Try again.");
  }
}
