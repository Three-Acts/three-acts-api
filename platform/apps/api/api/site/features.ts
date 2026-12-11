import type { SiteFeaturesResponse } from "@three-acts/platform-contracts/site";
import { siteFeatures } from "../_lib/features";
import { ok, withApi } from "../_lib/http";

export default withApi(["GET"], (_request, response) => {
  ok<SiteFeaturesResponse>(response, { features: siteFeatures() });
}, "required");
