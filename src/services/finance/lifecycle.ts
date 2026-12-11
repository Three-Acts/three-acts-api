import { ApiError } from "../http.js";
import { environmentPrefix } from "../workspaces.js";

/** A retired site can no longer receive money callbacks or reconcile attempts. */
export function requireFinanceUnconfiguredForRetirement(workspaceKey: string, siteSlug: string): void {
  const prefix = environmentPrefix(workspaceKey, siteSlug);
  if (process.env[prefix + "PAYMENT_PROVIDER"] === "stripe" ||
      process.env[prefix + "STRIPE_SECRET_KEY"] ||
      process.env[prefix + "STRIPE_WEBHOOK_SECRET"] ||
      process.env[prefix + "FINANCE_RECONCILE_TOKEN"]) {
    throw new ApiError(409, "finance_site_active", "Drain this site’s payment attempts and remove its Finance configuration before retiring it.");
  }
}
