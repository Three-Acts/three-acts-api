import type { SiteFeaturesResponse } from "../../contracts/site-contract.js";
import { hasSiteFeatureConfiguration, siteFeatures } from "../../services/features.js";
import { ok, withApi } from "../../services/http.js";
import { canManageShopAtSite } from "../../services/shop/project-binding.js";

export default withApi(["GET"], (_request, response) => {
  response.setHeader("Cache-Control", "no-store");
  const features = siteFeatures();
  ok<SiteFeaturesResponse>(response, {
    features,
    ...(!canManageShopAtSite() ? { managesShopAccounts: false } : {}),
    ...(hasSiteFeatureConfiguration() && !features.includes("analytics") ? { managesAnalytics: false } : {})
  });
}, "required");
