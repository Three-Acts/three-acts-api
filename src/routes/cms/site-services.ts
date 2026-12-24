import { createClient } from "@supabase/supabase-js";
import { requireOperator } from "../../services/auth/operations.js";
import { automationsConfigured } from "../../services/automation/config.js";
import { siteFeatures } from "../../services/features.js";
import { ApiError, ok, withApi } from "../../services/http.js";
import { canManageShopAtSite } from "../../services/shop/project-binding.js";
import { requestScope, sharedCms } from "../../services/workspaces.js";

const none = { members: false, activity: false, live: false };

/** Only disclose enabled operational sections. Every underlying operation
 * independently enforces its own access and site boundaries. */
export default withApi(["GET"], async (request, response) => {
  response.setHeader("Cache-Control", "private, no-store");
  requireOperator(request, "site-services");
  const { workspace, site, editor } = requestScope();
  if (!sharedCms() || !editor) return ok(response, none);
  const url = process.env.AGENCY_SUPABASE_URL;
  const key = process.env.AGENCY_SUPABASE_SERVICE_ROLE_KEY;
  const unavailable = new ApiError(503, "services_unavailable", "Couldn’t check the settings available on this website.");
  if (!url || !key) throw unavailable;
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await db.rpc("source_site_services", {
    ws: workspace.key, website: site.slug, actor_id: editor.id, session_nonce: editor.sessionVersion ?? null
  }).abortSignal(AbortSignal.timeout(5000));
  if (error?.code === "PT403") throw new ApiError(403, "forbidden", "Site access was revoked.");
  if (error?.code === "PT404") throw new ApiError(404, "not_found", "Website unavailable.");
  if (error || !data) throw unavailable;
  ok(response, {
    members: data.members === true && canManageShopAtSite() && siteFeatures().includes("auth"),
    activity: data.activity === true || automationsConfigured(),
    live: data.live === true
  });
}, "required");
