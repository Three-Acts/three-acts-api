import { createHmac } from "node:crypto";
import { collectionRegistry } from "../../domains/cms-schema/index.js";
import { getIdentityStore } from "../auth/identity-store.js";
import { getDataStore } from "../cms/resolve-store.js";
import { siteFeatures } from "../features.js";
import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { currentSite, siteKey, withWorkspace, workspaceEnv } from "../workspaces.js";
import { sharedShopBinding, unconfigured, type SharedShop } from "./project-binding.js";

export { canManageShopAtSite, sharedShopBinding } from "./project-binding.js";

function requireConfiguredOwner(): void {
  const features = siteFeatures();
  if (!features.includes("auth") || !features.includes("commerce")) unconfigured();
}

export function requireShopWriteOwner(): void {
  const shop = sharedShopBinding();
  if (!shop) return;
  if (currentSite()?.slug !== shop.sourceSite) {
    throw new ApiError(404, "feature_disabled", "Manage shopper accounts and orders on the project's shop owner website.");
  }
  requireConfiguredOwner();
}

function bindingFingerprint(shop: SharedShop): string {
  return JSON.stringify(["three-acts/project-shop", shop.workspace, shop.project, shop.sourceSite, shop.sessionVersion, [...shop.memberSites].sort()]);
}

/** Shopper keys follow the effective realm. CMS sessions still use the base secret. */
export function shopSessionSecret(secret: string): string {
  const shop = sharedShopBinding();
  if (shop) return createHmac("sha256", secret).update(bindingFingerprint(shop)).digest("base64url");

  // Give a site a fresh private realm when it returns from project sharing.
  const version = workspaceEnv("SHOP_SESSION_VERSION");
  if (version === undefined) return secret;
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(version)) unconfigured();
  return createHmac("sha256", secret).update(JSON.stringify(["three-acts/site-shop", siteKey(), version])).digest("base64url");
}

async function requireNoLocalShopData(): Promise<void> {
  // Do not redirect an existing account or order population by silently
  // replacing its identity store. An opted-in portal is provisioned empty.
  const client = getServiceClient();
  const collections = collectionRegistry.filter(({ id }) => id === "orders" || id === "customers");
  const rows = collections.map((collection) => getDataStore().countRecords(collection));
  const counts = client
    ? ["shop_identities", "finance_checkout_attempts"].map((table) =>
        client.from(table).select("id", { count: "exact", head: true }).then(({ count, error }) => {
          if (error || count === null) return unconfigured();
          return count;
        })
      )
    : [getIdentityStore().list().then((list) => list.length)];
  if ((await Promise.all([...rows, ...counts])).some((count) => count > 0)) {
    throw new ApiError(409, "project_shop_migration_required", "The portal has existing shopper data. Reconcile it before linking this website.");
  }
}

/**
 * Narrow operational path only. Callers verify the requester-site token and
 * capabilities first. Resolve the owner's context through the normal tenant
 * router, so it keeps its existing dedicated data store and hosted checks.
 */
export async function withProjectShopData<T>(useData: () => T | Promise<T>): Promise<T> {
  const shop = sharedShopBinding();
  if (!shop) return useData();
  if (currentSite()?.slug === shop.sourceSite) {
    requireConfiguredOwner();
    return useData();
  }
  if (siteFeatures().includes("commerce")) unconfigured();
  await requireNoLocalShopData();

  return withWorkspace({ headers: { "x-workspace": shop.workspace, "x-site": shop.sourceSite } }, true, () => {
    const resolved = sharedShopBinding();
    if (!resolved || bindingFingerprint(resolved) !== bindingFingerprint(shop)) unconfigured();
    requireConfiguredOwner();
    return useData();
  });
}
