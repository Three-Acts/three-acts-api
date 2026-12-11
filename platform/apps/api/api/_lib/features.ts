import { SITE_FEATURES, type SiteFeature } from "@three-acts/platform-contracts/site";
import { workspaceEnv } from "./workspaces";
import { ApiError } from "./http";

/** Legacy sites have all existing features unless their operator sets a list. */
export function siteFeatures(): SiteFeature[] {
  const configured = workspaceEnv("PLATFORM_FEATURES");
  if (configured === undefined) return [...SITE_FEATURES];
  const selected = configured.split(",").map((feature) => feature.trim()).filter(Boolean);
  if (selected.some((feature) => !SITE_FEATURES.some((known) => feature === known))) {
    throw new ApiError(503, "features_unconfigured", "Check the website's platform feature configuration.");
  }
  return SITE_FEATURES.filter((feature) => selected.includes(feature));
}

/** Preserve legacy public caching until an operator configures site capabilities. */
export function hasSiteFeatureConfiguration(): boolean {
  return workspaceEnv("PLATFORM_FEATURES") !== undefined;
}

const commerceCollections = new Set(["products", "product-categories", "product-reviews", "orders", "discount-codes"]);

export function isCollectionEnabled(collectionId: string): boolean {
  if (commerceCollections.has(collectionId)) return siteFeatures().includes("commerce");
  if (collectionId === "form-submissions") return siteFeatures().includes("forms");
  if (collectionId === "customers") {
    // Account profiles and guest orders both use these records.
    return siteFeatures().some((feature) => feature === "auth" || feature === "commerce");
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
