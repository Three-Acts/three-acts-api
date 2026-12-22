import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { currentSite, isHosted, siteKey } from "../workspaces.js";

/** PostgREST and PostgreSQL codes for a table that was never installed. */
export const missingTable = (code: string | undefined) => code === "PGRST205" || code === "42P01";
const ready = new Set<string>();

/**
 * Test payments must be marked on the order, so a hosted site needs the
 * database columns first. A shop that isn't installed has nothing to check.
 */
export async function requireTestPaymentColumns(): Promise<void> {
  const site = siteKey();
  if (!isHosted() || ready.has(site)) return;
  const client = getServiceClient();
  if (!client) return;
  const { error } = await client.from("finance_checkout_attempts").select("mode").limit(1).abortSignal(AbortSignal.timeout(5000));
  if (!error) {
    ready.add(site);
    return;
  }
  if (missingTable(error.code)) return;
  if (error.code === "42703" || error.code === "PGRST204") {
    throw new ApiError(503, "test_payments_unavailable", "Test payments need the test payments database migration for this site first.");
  }
  throw new ApiError(503, "payment_store_unavailable", "The checkout database is unavailable. Try again.");
}

/** Checks that apply to new checkouts only. Callbacks, status and reconciliation never run them. */
export async function admitNewCheckout(): Promise<void> {
  const payments = currentSite()?.config?.payments;
  if (payments?.paused) throw new ApiError(503, "payment_paused", "Online payment is paused. Try again later.");
  if (payments?.mode !== "test") return;
  try {
    await requireTestPaymentColumns();
  } catch {
    // The settings route explains the cause to an administrator. Shoppers get the public message.
    throw new ApiError(503, "payment_unavailable", "Online payment is currently unavailable.");
  }
}
