import type { Site, Workspace } from "../../domains/agency/index.js";
import { effectiveSiteFeatures } from "../features.js";
import { ApiError } from "../http.js";
import { sharedCms } from "../workspaces.js";
import { siteDatabaseConfigured, unsettledPayments, type Unsettled } from "./unsettled.js";

/** Long enough for other API instances to see the change and for checkouts already in progress to reserve. */
const SHOP_CLOSES_MS = 60_000;

type ShopSite = Pick<Site, "slug" | "name" | "features" | "shop" | "shopOffAt"> & { archivedAt?: string };

/** An archived shop still settles its open payments. After a deletion nothing does. */
type Retirement = "archive" | "delete";

/** Every site that goes when a workspace is deleted. */
export function allSites({ sites, archivedSites = [] }: Workspace): ShopSite[] {
  return [...sites, ...archivedSites.map(({ site, archivedAt }) => ({ ...site, archivedAt }))];
}

/** A shared site has a shop once one was installed. Any other site can only have one in its own database. */
export function mayHaveShop(workspaceKey: string, { slug, shop }: Pick<Site, "slug" | "shop">): boolean {
  return sharedCms() ? Boolean(shop) : siteDatabaseConfigured(workspaceKey, slug);
}

/** Refuses until new checkouts have been stopped for long enough that the list of open payments is final. */
function requireShopClosed(workspaceKey: string, site: ShopSite, now = Date.now()): void {
  const { name, archivedAt, shopOffAt } = site;
  const selling = effectiveSiteFeatures(workspaceKey, site).includes("commerce");
  if (selling && !archivedAt) {
    throw new ApiError(409, "shop_active", `Archive ${name} first. Then wait a minute and try again.`);
  }
  // A shop that was already off when its site was archived closed earlier.
  const closedAt = selling ? archivedAt : shopOffAt;
  if (closedAt && now - Date.parse(closedAt) < SHOP_CLOSES_MS) {
    throw new ApiError(409, "shop_closing", (selling ? `${name} was archived` : `The shop on ${name} was turned off`) +
      " less than a minute ago. Wait a minute so checkouts already in progress can finish, then try again.");
  }
}

/** Everything that is left, each with what to do about it. */
function unsettledMessage({ name, archivedAt }: ShopSite, { open, overdue, review, payable, payableUntil }: Unsettled): string {
  const reasons: string[] = [];
  if (open) {
    // Nobody can look at an archived site's payments, so don't suggest it unless waiting won't help.
    const look = archivedAt && !overdue ? "" : `, or check ${open === 1 ? "it" : "them"} at the top of Orders`;
    reasons.push(open === 1
      ? `1 payment is still open on ${name}. Wait for it to finish${look}.`
      : `${open} payments are still open on ${name}. Wait for them to finish${look}.`);
  }
  if (review) {
    reasons.push(review === 1
      ? `Money arrived for 1 checkout on ${name} after it ended. Check it at the top of Orders, then mark it as handled.`
      : `Money arrived for ${review} checkouts on ${name} after they ended. Check them at the top of Orders, then mark them as handled.`);
  }
  if (payableUntil) {
    const minutes = Math.max(1, Math.ceil((Date.parse(payableUntil) - Date.now()) / 60_000));
    reasons.push((payable === 1
      ? `1 payment on ${name} was closed, but the customer’s payment page may still be open. `
      : `${payable} payments on ${name} were closed, but the customers’ payment pages may still be open. `) +
      `Wait up to ${minutes === 1 ? "a minute" : `${minutes} minutes`}, then try again.`);
  }
  if (archivedAt && (review || overdue)) reasons.push(`${name} is archived, so restore it first.`);
  return reasons.join(" ");
}

/**
 * Run before a site is archived or its workspace deleted. Returns the sites
 * whose payments allow it, and throws for any that don't. Archiving only waits
 * for what a person has to do. Deleting waits for everything.
 */
export async function settledShops(workspaceKey: string, sites: readonly ShopSite[], retirement: Retirement): Promise<ReadonlySet<string>> {
  const settled = new Set<string>();
  for (const site of sites) {
    if (!mayHaveShop(workspaceKey, site)) continue;
    if (retirement === "delete") requireShopClosed(workspaceKey, site);
    const found = await unsettledPayments(workspaceKey, site.slug);
    const left = retirement === "archive" ? { ...found, open: 0 } : found;
    const unsettled = left.open + left.review + left.payable;
    if (unsettled) throw new ApiError(409, "payments_unsettled", unsettledMessage(site, left), { unsettled });
    settled.add(site.slug);
  }
  return settled;
}

/** Repeats the shop check inside the retirement command, because the shop may have been turned on since. */
export function requireSettledShop(workspaceKey: string, site: ShopSite, settled: ReadonlySet<string>, retirement: Retirement): void {
  if (!mayHaveShop(workspaceKey, site)) return;
  if (retirement === "delete") requireShopClosed(workspaceKey, site);
  if (!settled.has(site.slug)) throw new ApiError(409, "conflict", "This site changed while its payments were being checked. Try again.");
}
