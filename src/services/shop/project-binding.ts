import { isSlug, type Site, type Workspace } from "../../domains/agency/index.js";
import { ApiError } from "../http.js";
import { currentAgency, currentSite, currentWorkspace } from "../workspaces.js";

export type SharedShop = {
  workspace: string;
  project: string;
  sourceSite: string;
  memberSites: string[];
  sessionVersion: string;
};

const envKey = (value: string) => value.replaceAll("-", "_").toUpperCase();

export function unconfigured(): never {
  throw new ApiError(503, "project_shop_unconfigured", "Check this project's shop ownership, website settings, and migration.");
}

/**
 * An explicit operator setting may link only sites in the same previously
 * registered project. This resolver also supports validating a proposed site
 * update before committing the agency document.
 */
export function shopBindingForSite(workspace: Workspace, site: Site): SharedShop | null {
  const project = workspace.projects?.find(({ key }) => key === site.projectKey);
  if (!project) return null;
  const raw = process.env[`WORKSPACE_${envKey(workspace.key)}__PROJECT_${envKey(project.key)}_SHARED_SHOP`];
  if (raw === undefined) return null;

  let config: Partial<SharedShop>;
  try {
    config = JSON.parse(raw);
  } catch {
    unconfigured();
  }
  if (!config || !isSlug(config.sourceSite) || !Array.isArray(config.memberSites) ||
    config.memberSites.length === 0 || config.memberSites.length > 40 ||
    !config.memberSites.every(isSlug) || new Set(config.memberSites).size !== config.memberSites.length ||
    config.memberSites.includes(config.sourceSite) ||
    typeof config.sessionVersion !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(config.sessionVersion)) {
    unconfigured();
  }

  const sites = new Set(workspace.sites.filter(({ projectKey }) => projectKey === project.key).map(({ slug }) => slug));
  if (!sites.has(config.sourceSite) || config.memberSites.some((member) => !sites.has(member))) unconfigured();
  if (site.slug !== config.sourceSite && !config.memberSites.includes(site.slug)) return null;
  return {
    workspace: workspace.key,
    project: project.key,
    sourceSite: config.sourceSite,
    memberSites: config.memberSites,
    sessionVersion: config.sessionVersion
  };
}

export function sharedShopBinding(): SharedShop | null {
  const workspace = currentAgency()?.workspaces.find(({ key }) => key === currentWorkspace()?.key);
  const site = workspace?.sites.find(({ slug }) => slug === currentSite()?.slug);
  return workspace && site ? shopBindingForSite(workspace, site) : null;
}

export function canManageShopAtSite(): boolean {
  const shop = sharedShopBinding();
  return !shop || currentSite()?.slug === shop.sourceSite;
}

export function shopFeatureConflict(shop: SharedShop | null, siteSlug: string, features: readonly string[]): string | null {
  if (!shop) return null;
  if (siteSlug === shop.sourceSite) {
    return features.includes("auth") && features.includes("commerce")
      ? null
      : "The project shop owner requires Auth and Commerce.";
  }
  return features.includes("commerce") ? "A linked account portal cannot enable Commerce." : null;
}

export function requireUnboundShopSite(workspace: Workspace, site: Site): void {
  if (shopBindingForSite(workspace, site)) {
    throw new ApiError(409, "project_shop_site_bound", "Reconcile the project shop binding before moving or retiring this website.");
  }
}
