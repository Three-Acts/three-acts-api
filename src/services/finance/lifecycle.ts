import type { Site } from "../../domains/agency/index.js";
import { effectiveSiteFeatures } from "../features.js";
import { ApiError } from "../http.js";
import { sharedCms } from "../workspaces.js";
import { siteDatabaseConfigured, unsettledPayments } from "./unsettled.js";

/** Long enough for other API instances to see the change and for checkouts already in progress to reserve. */
const SHOP_CLOSES_MS = 60_000;

type ShopSite = Pick<Site, "slug" | "name" | "features" | "shop" | "shopOffAt">;

/** A shared site has a shop once one was installed. Any other site can only have one in its own database. */
export function mayHaveShop(workspaceKey: string, { slug, shop }: Pick<Site, "slug" | "shop">): boolean {
  return sharedCms() ? Boolean(shop) : siteDatabaseConfigured(workspaceKey, slug);
}

/** Refuses until new checkouts have been stopped for long enough that the list of open payments is final. */
function requireShopClosed(workspaceKey: string, site: ShopSite, now = Date.now()): void {
  if (effectiveSiteFeatures(workspaceKey, site).includes("commerce")) {
    throw new ApiError(409, "shop_active", `Turn off the shop on ${site.name} first. Then wait a minute and try again.`);
  }
  if (site.shopOffAt && now - Date.parse(site.shopOffAt) < SHOP_CLOSES_MS) {
    throw new ApiError(409, "shop_closing",
      `The shop on ${site.name} was turned off less than a minute ago. Wait a minute so checkouts already in progress can finish, then try again.`);
  }
}

/**
 * Run before a site is archived or its workspace deleted. A retired site can
 * no longer settle a payment. Returns the sites whose shops are closed with
 * nothing open, and throws for any that aren't.
 */
export async function settledShops(workspaceKey: string, sites: readonly ShopSite[]): Promise<ReadonlySet<string>> {
  const settled = new Set<string>();
  for (const site of sites) {
    if (!mayHaveShop(workspaceKey, site)) continue;
    requireShopClosed(workspaceKey, site);
    const { total } = await unsettledPayments(workspaceKey, site.slug);
    if (total) {
      const [verb, them] = total === 1 ? ["payment is", "it"] : ["payments are", "them"];
      throw new ApiError(409, "payments_unsettled",
        `${total} ${verb} still open on ${site.name}. Wait for ${them} to finish, or check ${them} in the payment review list.`, { unsettled: total });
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
