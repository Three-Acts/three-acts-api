import { ApiError } from "../http.js";
import { hostedProviders } from "./registry.js";
import { environmentPrefix } from "../workspaces.js";

/** A retired site can no longer receive money callbacks or reconcile attempts. */
export function requireFinanceUnconfiguredForRetirement(workspaceKey: string, siteSlug: string): void {
  const prefix = environmentPrefix(workspaceKey, siteSlug);
  const selected = process.env[prefix + "PAYMENT_PROVIDER"];
  if ((selected && selected !== "mock") || hostedProviders.credentialKeys.some((key) => process.env[prefix + key]) ||
      process.env[prefix + "FINANCE_RECONCILE_TOKEN"]) {
    throw new ApiError(409, "finance_site_active", "Drain this site’s payment attempts and remove its Finance configuration before retiring it.");
  }
}
