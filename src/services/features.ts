import { LEGACY_SITE_FEATURES, SITE_FEATURES, parseSiteFeatures, type SiteFeature } from "../contracts/site-contract.js";
import { sharedCms, currentAgency, currentSite, currentWorkspace, environmentPrefix, MAIN_SITE_SLUG, DEFAULT_WORKSPACE } from "./workspaces.js";
import { ApiError } from "./http.js";
import { canManageShopAtSite, sharedShopBinding, shopFeatureConflict, unconfigured } from "./shop/project-binding.js";

/** Accounts and commerce need a dedicated database. */
export const sharedSiteFeatures: ReadonlySet<SiteFeature> = new Set(["analytics", "forms"]);

/** What the current installation can turn on for a website. */
export function availableSiteFeatures(): SiteFeature[] {
  return SITE_FEATURES.filter((feature) => !sharedCms() || sharedSiteFeatures.has(feature));
}

function configuredEnvironmentFeatures(workspaceKey: string, siteSlug: string): string | undefined {
  return process.env[`${environmentPrefix(workspaceKey, siteSlug)}PLATFORM_FEATURES`];
}

function scopedEnvironmentFeatures(): string | undefined {
  return configuredEnvironmentFeatures(currentWorkspace()?.key ?? DEFAULT_WORKSPACE, currentSite()?.slug ?? MAIN_SITE_SLUG);
}

function resolveFeatureConfiguration(value: unknown): SiteFeature[] {
  try {
    return parseSiteFeatures(value);
  } catch {
    throw new ApiError(503, "features_unconfigured", "Check the website's platform feature configuration.");
  }
}

export function inheritedSiteFeatures(workspaceKey: string, siteSlug: string): SiteFeature[] {
  const value = configuredEnvironmentFeatures(workspaceKey, siteSlug);
  return value === undefined
    ? (sharedCms() ? [] : [...LEGACY_SITE_FEATURES])
    : resolveFeatureConfiguration([...new Set(value.split(",").map((part) => part.trim()).filter(Boolean))]);
}

function effectiveSiteFeatures(workspaceKey: string, site: { slug: string; features?: SiteFeature[] }): SiteFeature[] {
  return site.features === undefined
    ? inheritedSiteFeatures(workspaceKey, site.slug)
    : resolveFeatureConfiguration(site.features);
}

export function siteFeatures(): SiteFeature[] {
  const workspaceKey = currentWorkspace()?.key ?? DEFAULT_WORKSPACE;
  const site = currentSite() ?? { slug: MAIN_SITE_SLUG };
  const features = effectiveSiteFeatures(workspaceKey, site);
  if (sharedCms() && features.some((feature) => !sharedSiteFeatures.has(feature))) {
    throw new ApiError(503, "features_unconfigured", "This site requires a dedicated transactional backend.");
  }
  const shop = sharedShopBinding();
  if (shopFeatureConflict(shop, site.slug, features)) unconfigured();

  if (shop && site.slug !== shop.sourceSite && features.includes("auth")) {
    const ownerSite = currentAgency()?.workspaces.find((workspace) => workspace.key === workspaceKey)
      ?.sites.find((candidate) => candidate.slug === shop.sourceSite);
    if (!ownerSite || shopFeatureConflict(shop, ownerSite.slug, effectiveSiteFeatures(workspaceKey, ownerSite))) {
      unconfigured();
    }
  }
  return features;
}

/** Configured feature sets may change and must not leak through legacy CDN caches. */
export function hasSiteFeatureConfiguration(): boolean {
  return currentSite()?.features !== undefined || scopedEnvironmentFeatures() !== undefined;
}

const commerceCollections = new Set(["products", "product-categories", "product-reviews", "orders", "discount-codes"]);

export function isCollectionEnabled(collectionId: string): boolean {
  if (commerceCollections.has(collectionId)) return siteFeatures().includes("commerce");
  if (collectionId === "form-submissions") return siteFeatures().includes("forms");
  if (collectionId === "customers") {
    // Account profiles and guest orders both use these records.
    return siteFeatures().some((feature) => feature === "auth" || feature === "commerce") && canManageShopAtSite();
  }
  return true;
}

function disabledFeature(): never {
  throw new ApiError(404, "feature_disabled", "This feature is unavailable for the selected website.");
}

export function requireFeature(feature: SiteFeature): void {
  if (!siteFeatures().includes(feature)) disabledFeature();
}

export function requireCollectionFeature(collectionId: string): void {
  if (!isCollectionEnabled(collectionId)) disabledFeature();
}
