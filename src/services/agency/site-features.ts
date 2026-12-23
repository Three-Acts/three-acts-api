import { SHOP_FEATURES, type SiteFeature, type SiteFeatureSettings } from "../../contracts/site-contract.js";
import { invalid, setSiteFeatures, siteFeatureSettings, type AgencyDocument } from "../../domains/agency/index.js";
import { defaultSiteFeatures, inheritedSiteFeatures, needsShop } from "../features.js";
import { shopBindingForSite, shopFeatureConflict } from "../shop/project-binding.js";
import { installShop } from "../shop/shared-shop.js";
import { ApiError } from "../http.js";
import { sharedCms } from "../workspaces.js";
import { requireUnusedFeatures } from "./feature-use.js";
import { mutateAgency, queryAgency } from "./service.js";

type Actor = { id: string; sessionVersion?: string };

/**
 * A feature that still holds something stays on, whether it is switched off
 * here or by returning to the platform's defaults.
 *
 * On a shared installation, a site's first shop feature installs its shop
 * before anything is saved. If that fails, the features stay as they were. If
 * saving fails, the empty shop is found again on the next attempt.
 */
export async function saveSiteFeatures(doc: AgencyDocument, person: Actor, key: string, siteSlug: string, features: unknown): Promise<SiteFeatureSettings> {
  let switchedOff: readonly SiteFeature[] | undefined;
  const input: Parameters<typeof setSiteFeatures>[2] = {
    key, siteSlug, features,
    inherited: () => inheritedSiteFeatures(key, siteSlug),
    validate: (workspace, site, selected, removed) => {
      const conflict = shopFeatureConflict(shopBindingForSite(workspace, site), site.slug, selected);
      if (conflict) throw invalid("features", conflict);
      switchedOff ??= removed;
      // The save runs on the latest settings, which may have more switched on than was checked.
      if (removed.some((feature) => !switchedOff?.includes(feature))) {
        throw new ApiError(409, "conflict", "This site’s features changed while they were being checked. Reload and try again.");
      }
    }
  };
  // The same permission and value checks as the save below, before the database is touched.
  const settings = queryAgency(doc, setSiteFeatures, person.id, input);
  if (switchedOff?.length) await requireUnusedFeatures(person, { key, siteSlug }, switchedOff);
  const shopInstalled = sharedCms() && needsShop(settings.features);
  if (shopInstalled) await installShop(key, siteSlug, person);
  const { result } = await mutateAgency(setSiteFeatures, person.id, { ...input, shopInstalled });
  return { ...result, ...defaultSiteFeatures(key, siteSlug) };
}

/**
 * Gives a copied site its own empty shop when the original had one. The copy
 * already exists, so a failure leaves these features off for an administrator
 * to turn on. It never shares the original's shop.
 */
export async function copyShopFeatures(doc: AgencyDocument, person: Actor, key: string, source: string, copy: string): Promise<void> {
  const original = doc.workspaces.find((workspace) => workspace.key === key)?.sites.find(({ slug }) => slug === source);
  if (!sharedCms() || !original?.shop) return;
  const read = (siteSlug: string): SiteFeature[] =>
    queryAgency(doc, siteFeatureSettings, person.id, { key, siteSlug, inherited: () => inheritedSiteFeatures(key, siteSlug) }).features;
  const shopFeatures = read(source).filter((feature) => SHOP_FEATURES.has(feature));
  if (!shopFeatures.length) return;
  try {
    await saveSiteFeatures(doc, person, key, copy, [...read(copy), ...shopFeatures]);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "unavailable";
    console.warn(`[agency] ${key}/${copy} was copied without a shop (${code})`);
  }
}
