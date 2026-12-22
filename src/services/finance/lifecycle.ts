import type { Site, Workspace } from "../../domains/agency/index.js";
import { effectiveSiteFeatures } from "../features.js";
import { ApiError } from "../http.js";
import { sharedCms } from "../workspaces.js";
import { siteDatabaseConfigured, unsettledPayments, type Unsettled } from "./unsettled.js";

/** Long enough for other API instances to see the change and for checkouts already in progress to reserve. */
const SHOP_CLOSES_MS = 60_000;

type ShopSite = Pick<Site, "slug" | "name" | "features" | "shop" | "shopOffAt"> & { archived?: true };

/** An archived site takes no checkouts, but money may have arrived for one before a person looked. */
export function archivedShops({ archivedSites = [] }: Workspace): ShopSite[] {
  return archivedSites.map(({ site }) => ({ ...site, archived: true }));
}

/** A shared site has a shop once one was installed. Any other site can only have one in its own database. */
export function mayHaveShop(workspaceKey: string, { slug, shop }: Pick<Site, "slug" | "shop">): boolean {
  return sharedCms() ? Boolean(shop) : siteDatabaseConfigured(workspaceKey, slug);
}

/** Refuses until new checkouts have been stopped for long enough that the list of open payments is final. */
function requireShopClosed(workspaceKey: string, site: ShopSite, now = Date.now()): void {
  if (site.archived) return;
  if (effectiveSiteFeatures(workspaceKey, site).includes("commerce")) {
    throw new ApiError(409, "shop_active", `Turn off the shop on ${site.name} first. Then wait a minute and try again.`);
  }
  if (site.shopOffAt && now - Date.parse(site.shopOffAt) < SHOP_CLOSES_MS) {
    throw new ApiError(409, "shop_closing",
      `The shop on ${site.name} was turned off less than a minute ago. Wait a minute so checkouts already in progress can finish, then try again.`);
  }
}

/** Everything that is left, each with what to do about it. */
function unsettledMessage({ name, archived }: ShopSite, { open, review, payable, payableUntil }: Unsettled): string {
  const reasons: string[] = [];
  if (open) {
    reasons.push(open === 1
      ? `1 payment is still open on ${name}. Wait for it to finish, or check it in the payment review list.`
      : `${open} payments are still open on ${name}. Wait for them to finish, or check them in the payment review list.`);
  }
  if (review) {
    reasons.push(review === 1
      ? `Money arrived for 1 checkout on ${name} after it ended. Check it in the payment review list, then mark it as handled.`
      : `Money arrived for ${review} checkouts on ${name} after they ended. Check them in the payment review list, then mark them as handled.`);
  }
  if (payableUntil) {
    const minutes = Math.max(1, Math.ceil((Date.parse(payableUntil) - Date.now()) / 60_000));
    reasons.push((payable === 1
      ? `1 payment on ${name} was closed, but the customer’s payment page may still be open. `
      : `${payable} payments on ${name} were closed, but the customers’ payment pages may still be open. `) +
      `Wait up to ${minutes === 1 ? "a minute" : `${minutes} minutes`}, then try again.`);
  }
  if (archived) reasons.push(`${name} is archived, so restore it first.`);
  return reasons.join(" ");
}

/**
 * Run before a site is archived or its workspace deleted. A retired site can
 * no longer settle a payment. Returns the sites whose shops are closed with
 * nothing left to settle, and throws for any that aren't.
 */
export async function settledShops(workspaceKey: string, sites: readonly ShopSite[]): Promise<ReadonlySet<string>> {
  const settled = new Set<string>();
  for (const site of sites) {
    if (!mayHaveShop(workspaceKey, site)) continue;
    requireShopClosed(workspaceKey, site);
    const unsettled = await unsettledPayments(workspaceKey, site);
    if (unsettled.total) {
      throw new ApiError(409, "payments_unsettled", unsettledMessage(site, unsettled), { unsettled: unsettled.total });
    }
    settled.add(site.slug);
  }
  return settled;
}

/** Repeats the shop check inside the retirement command, because the shop may have been turned on since. */
export function requireSettledShop(workspaceKey: string, site: ShopSite, settled: ReadonlySet<string>): void {
  if (!mayHaveShop(workspaceKey, site)) return;
  requireShopClosed(workspaceKey, site);
  if (!settled.has(site.slug)) throw new ApiError(409, "conflict", "This site changed while its payments were being checked. Try again.");
}
