import type { RecoveryAttempt, RecoveryQueueResponse } from "../../contracts/site-contract.js";
import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { siteKey } from "../workspaces.js";
import { hostedCheckout } from "./checkout.js";

type Lease = { attempt_id: string; lease_id: string };
type Issue = Exclude<RecoveryAttempt["issue"], "late_payment" | null>;
type Outcome = "paid" | "expired" | "failed" | "pending";
type RecoveryWork = {
  claim: () => Promise<Lease[]>;
  check: (row: Lease) => Promise<Outcome>;
  defer: (row: Lease, issue: Issue | null) => Promise<void>;
};

function unavailable(): never {
  throw new ApiError(503, "recovery_unavailable", "Payment recovery is temporarily unavailable.");
}

function issueFor(error: unknown): Issue {
  if (error instanceof ApiError) {
    if (error.code === "payment_credentials_changed") return "credentials";
    if (["payment_mismatch", "payment_conflict"].includes(error.code)) return "mismatch";
  }
  return "unavailable";
}

/** One bounded claim per call. Settlement decisions stay in the checkout service. */
export async function runRecovery({ claim, check, defer }: RecoveryWork) {
  const leases = await claim();
  const results = await Promise.allSettled(leases.map(async (row) => {
    let outcome: Outcome;
    try {
      outcome = await check(row);
    } catch (error) {
      const issue = issueFor(error);
      await defer(row, issue);
      return issue;
    }
    if (outcome === "pending") await defer(row, null);
    return outcome;
  }));
  const summary = { checked: leases.length, paid: 0, failed: 0, expired: 0, pending: 0, credentials: 0, mismatch: 0, unavailable: 0 };
  for (const result of results) {
    if (result.status === "rejected") unavailable();
    summary[result.value]++;
  }
  return summary;
}

export async function recoverPayments() {
  const client = getServiceClient();
  if (!client) unavailable();
  const p_site_key = siteKey();
  return runRecovery({
    async claim() {
      const { data, error } = await client.rpc("finance_claim_recovery", { p_site_key }).abortSignal(AbortSignal.timeout(5000));
      if (error || !Array.isArray(data) || data.length > 3) unavailable();
      return data as Lease[];
    },
    async check(row) {
      return (await hostedCheckout().reconcile(row.attempt_id)).payment.status;
    },
    async defer(row, issue) {
      const { error } = await client.rpc("finance_defer_recovery", {
        p_site_key, p_id: row.attempt_id, p_lease: row.lease_id, p_issue: issue
      }).abortSignal(AbortSignal.timeout(5000));
      if (error) unavailable();
    }
  });
}

const pageSize = 25;
const overdueMs = 2 * 60 * 60 * 1000;

export async function recoveryQueue(): Promise<RecoveryQueueResponse> {
  const client = getServiceClient();
  if (!client) return { available: false };
  const { data, error } = await client.from("finance_checkout_attempts")
    .select("id,provider,provider_reference,status,created_at,recovery_count,recovery_after,recovery_issue")
    .eq("site_key", siteKey()).or("status.eq.reserved,status.eq.pending,recovery_issue.eq.late_payment")
    .order("created_at").order("id").limit(pageSize + 1).abortSignal(AbortSignal.timeout(5000));
  if (error || !data) unavailable();
  const now = Date.now();
  const attempts = data.slice(0, pageSize).map((row) => ({
    id: row.id, provider: row.provider, reference: row.provider_reference, status: row.status, createdAt: row.created_at,
    overdue: row.recovery_issue !== "late_payment" && now - Date.parse(row.created_at) >= overdueMs,
    checks: row.recovery_count, nextCheck: row.recovery_after, issue: row.recovery_issue
  }));
  return { available: true, attempts, more: data.length > pageSize };
}
