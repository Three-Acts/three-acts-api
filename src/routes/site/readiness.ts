import { getAuthSecret } from "../../services/auth/config.js";
import { siteCollectionRegistry } from "../../services/cms/site-registry.js";
import { checkEditorLimits } from "../../services/request-limit.js";
import { siteFeatures } from "../../services/features.js";
import { publicPaymentOptions } from "../../services/finance/checkout.js";
import { ApiError, ok, withApi } from "../../services/http.js";
import { publicationMarker, verificationOrigin } from "../../services/publishing/revision.js";
import { sitePricing } from "../../services/shop/checkout.js";
import { sharedShopBinding, withProjectShopData } from "../../services/shop/project-shop.js";
import { getServiceClient } from "../../services/supabase.js";
import { currentSite, isHosted, sharedCms, workspaceEnv } from "../../services/workspaces.js";

async function checkDatabase() {
  if (sharedCms() && !currentSite()?.shop) return; // publicationMarker checks the selected site through the scoped RPC.
  const client = getServiceClient();
  if (!client) throw new Error("No site database");
  const { data, error } = await client.rpc("platform_site_ready").abortSignal(AbortSignal.timeout(4000));
  if (error || data !== true) throw new Error("Site database is not ready");
}

/** Separate from liveness. No credentials, internal errors or database addresses in the result. */
export default withApi(["GET"], async (_request, response) => {
  try {
    getAuthSecret();
    siteCollectionRegistry();
    const features = siteFeatures();
    if (features.includes("commerce")) {
      sitePricing();
      await publicPaymentOptions();
    }
    if (isHosted() && workspaceEnv("VERCEL_DEPLOY_HOOK_URL")) {
      if (workspaceEnv("PUBLISH_VERIFY_ORIGIN")) verificationOrigin(workspaceEnv("PUBLISH_VERIFY_ORIGIN"));
      if (!workspaceEnv("VERCEL_PROJECT_ID") || !workspaceEnv("VERCEL_TOKEN")) throw new Error("Missing deployment checks");
    }
    if (isHosted() || getServiceClient()) {
      await Promise.all([
        checkDatabase(), publicationMarker(), isHosted() && checkEditorLimits(),
        features.includes("auth") && sharedShopBinding() && withProjectShopData(checkDatabase)
      ]);
    }
    ok(response, { ready: true });
  } catch (error) {
    const check = error instanceof ApiError && error.code === "payment_unavailable" ? { check: "payment" } : undefined;
    throw new ApiError(503, "site_unavailable", "Site dependencies are not ready.", check);
  }
}, "required");
