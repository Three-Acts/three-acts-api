import { authenticate, requireCmsAuth } from "../../services/auth/sessions.js";
import { mayOperate } from "../../services/auth/operations.js";
import type { SiteFeaturesResponse } from "../../contracts/site-contract.js";
import { hasSiteFeatureConfiguration, siteFeatures } from "../../services/features.js";
import { ok, withApi } from "../../services/http.js";
import { canManageShopAtSite } from "../../services/shop/project-binding.js";
import { selectedJournalSource } from "../../services/cms/project-content.js";

export default withApi(["GET"], (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  const features = siteFeatures();
  const journalSource = selectedJournalSource();
  const editor = authenticate(request)?.scope === "cms" ? requireCmsAuth(request) : null;
  ok<SiteFeaturesResponse>(response, {
    features,
    ...(journalSource ? { journalSource } : {}),
    ...(editor ? { operations: mayOperate(editor) } : {}),
    ...((editor && !mayOperate(editor)) || !canManageShopAtSite() ? { managesShopAccounts: false } : {}),
    ...(hasSiteFeatureConfiguration() && !features.includes("analytics") ? { managesAnalytics: false } : {})
  });
}, "required");
