import type { RecoveryAttempt, RecoveryQueueResponse } from "../../contracts/site-contract.js";
import { parseOrderItems } from "../../domains/ecommerce/mappers.js";
import { ApiError } from "../http.js";
import { eachSite } from "../site-worker.js";
import { getServiceClient } from "../supabase.js";
import { siteKey } from "../workspaces.js";
import { hostedCheckout } from "./checkout.js";
import { mayHaveShop } from "./lifecycle.js";
import { missingTable, overdueMs } from "./unsettled.js";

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

const nothing = { checked: 0, paid: 0, failed: 0, expired: 0, pending: 0, credentials: 0, mismatch: 0, unavailable: 0 };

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
  const summary = { ...nothing, checked: leases.length };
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

type AttemptRow = {
  id: string; provider: string; provider_reference: string | null; status: RecoveryAttempt["status"]; created_at: string;
  mode: string | null; order_number: string; amount_minor: number; currency: string;
  reported_minor: number | null; reported_currency: string | null;
  checkout_payload: { order?: StoredOrder } | null; unpaid_order: StoredOrder | null;
  recovery_count: number; recovery_after: string | null; recovery_issue: RecoveryAttempt["issue"];
};
type StoredOrder = { customer_name?: string | null; customer_email?: string | null; items?: unknown };

const hasEnded = ({ status }: Pick<RecoveryAttempt, "status">) => status === "failed" || status === "expired";

/** The order's own amount is no news, so a payment that only belongs elsewhere has none. */
function reportedPayment(row: AttemptRow): RecoveryAttempt["paid"] {
  const { reported_minor: minor, reported_currency: currency } = row;
  if (row.recovery_issue !== "mismatch" || minor === null || !currency) return null;
  return minor === row.amount_minor && currency === row.currency ? null : { amount: minor / 100, currency: currency.toUpperCase() };
}

function reviewed(row: AttemptRow, now: number): RecoveryAttempt {
  const order = row.unpaid_order ?? row.checkout_payload?.order;
  return {
    id: row.id, provider: row.provider, reference: row.provider_reference, status: row.status, createdAt: row.created_at,
    overdue: !hasEnded(row) && now - Date.parse(row.created_at) >= overdueMs,
    checks: row.recovery_count, nextCheck: hasEnded(row) ? null : row.recovery_after, issue: row.recovery_issue,
    orderNumber: row.order_number, amount: row.amount_minor / 100, currency: row.currency.toUpperCase(),
    customerName: order?.customer_name ?? "", customerEmail: order?.customer_email ?? "",
    items: parseOrderItems(order?.items).map(({ title, quantity }) => ({ name: title, quantity })),
    paid: reportedPayment(row),
    ...(row.mode === "demo" ? { test: true as const } : {})
  };
}

/**
 * Ended attempts a person has to look at, then open ones, oldest first. An
 * ended attempt keeps an issue only until then, and only it has late money.
 */
export async function recoveryQueue(): Promise<RecoveryQueueResponse> {
  const client = getServiceClient();
  if (!client) return { available: false };
  const { data, error } = await client.from("finance_checkout_attempts")
    .select("id,provider,provider_reference,status,created_at,mode,order_number,amount_minor,currency,reported_minor,reported_currency,checkout_payload,unpaid_order,recovery_count,recovery_after,recovery_issue")
    .eq("site_key", siteKey()).or("status.eq.reserved,status.eq.pending,recovery_issue.not.is.null")
    .order("late_payment_at", { nullsFirst: false }).order("created_at").order("id").limit(pageSize + 1).abortSignal(AbortSignal.timeout(5000));
  if (missingTable(error?.code)) return { available: false };
  if (error || !data) unavailable();
  const now = Date.now();
  const attempts = (data as AttemptRow[]).slice(0, pageSize).map((row) => reviewed(row, now));
  return { available: true, attempts, more: data.length > pageSize };
}

/** One pass for the current site. `review` means a person has to look: an attempt is overdue, or money arrived after it ended. */
export async function recoverSite() {
  // A database without payment tables never had a shop.
  if (!(await recoveryQueue()).available) return { ...nothing, review: false };
  const result = await recoverPayments();
  const queue = await recoveryQueue();
  return { ...result, review: queue.available && queue.attempts.some((attempt) => attempt.overdue || hasEnded(attempt)) };
}

/** The scheduled pass over every shop, including shops that are switched off or whose site is archived. */
export async function recoverEverySite() {
  const total = { ...nothing };
  const review: string[] = [];
  const { sites, errors } = await eachSite("payment worker", mayHaveShop, async () => {
    const { review: needed, ...counts } = await recoverSite();
    for (const name of Object.keys(nothing) as (keyof typeof nothing)[]) total[name] += counts[name];
    if (needed) review.push(siteKey());
  }, true);
  if (errors) throw new ApiError(503, "payment_check_failed", "Could not check all shops. Check the payment worker logs.");
  return { sites, ...total, review: review.sort() };
}
