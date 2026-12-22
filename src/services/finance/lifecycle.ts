import type { Site, SiteConfig } from "../../domains/agency/index.js";
import { ApiError } from "../http.js";
import { environmentPrefix } from "../workspaces.js";
import { hostedProviders } from "./registry.js";
import { unsettledPayments } from "./unsettled.js";

/** Long enough for other API instances to see the pause and for checkouts already in progress to reserve. */
const PAUSE_SETTLES_MS = 60_000;

/** Refuses until new checkouts have been stopped for long enough that the list of open payments is final. */
export function requirePaymentsPaused(config: SiteConfig | undefined, now = Date.now()): void {
  const { paused, pausedAt } = config?.payments ?? {};
  if (!paused || !pausedAt) {
    throw new ApiError(409, "payments_active", "Pause payments for this site first, then try again once open payments have settled.");
  }
  if (now - Date.parse(pausedAt) < PAUSE_SETTLES_MS) {
    throw new ApiError(409, "payments_pausing", "Payments were paused less than a minute ago. Wait a minute so checkouts already in progress can finish.");
  }
}

export function openPaymentsError(total: number): ApiError {
  return new ApiError(409, "payments_unsettled",
    `${total} ${total === 1 ? "payment is" : "payments are"} still open. Wait for ${total === 1 ? "it" : "them"} to settle or reconcile ${total === 1 ? "it" : "them"} first.`,
    { unsettled: total });
}

/** A shared site's shop can hold open payments even after its payment settings are gone, so it is always checked. */
function mayHoldPayments({ config, shop }: Pick<Site, "config" | "shop">): boolean {
  return Boolean(shop || config?.payments || hostedProviders.credentialKeys.some((key) => config?.secrets && Object.hasOwn(config.secrets, key)));
}

/**
 * Run before the retirement command. Returns the sites whose saved payments
 * are paused with none open, and throws for any that aren't.
 */
export async function settledFinanceSites(workspaceKey: string, sites: readonly Pick<Site, "slug" | "config" | "shop">[]): Promise<Set<string>> {
  const settled = new Set<string>();
  for (const { slug, config, shop } of sites) {
    if (!mayHoldPayments({ config, shop })) continue;
    if (config?.payments) requirePaymentsPaused(config);
    const { total } = await unsettledPayments(workspaceKey, slug);
    if (total) throw openPaymentsError(total);
    settled.add(slug);
  }
  return settled;
}

/**
 * A retired site can no longer receive money callbacks or reconcile attempts.
 * Environment settings must be removed first. Settings saved in Source stay
 * with the site, so they only need to be in `settled` and still paused.
 */
export function requireFinanceUnconfiguredForRetirement(
  workspaceKey: string, site: Pick<Site, "slug" | "config" | "shop">, settled: ReadonlySet<string> = new Set()
): void {
  const prefix = environmentPrefix(workspaceKey, site.slug);
  const selected = process.env[prefix + "PAYMENT_PROVIDER"];
  if ((selected && selected !== "mock") || hostedProviders.credentialKeys.some((key) => process.env[prefix + key]) ||
      process.env[prefix + "FINANCE_RECONCILE_TOKEN"]) {
    throw new ApiError(409, "finance_site_active", "Drain this site’s payment attempts and remove its Finance configuration before retiring it.");
  }
  if (!mayHoldPayments(site)) return;
  if (site.config?.payments) requirePaymentsPaused(site.config);
  if (!settled.has(site.slug)) {
    throw new ApiError(409, "finance_site_active", "Check that this site’s payments have settled before retiring it.");
  }
}
