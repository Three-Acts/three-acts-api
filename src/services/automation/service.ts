import { createClient } from "@supabase/supabase-js";
import { ApiError } from "../http.js";
import { eachSite } from "../site-worker.js";
import { requestScope, sharedCms } from "../workspaces.js";
import { automationsConfigured, binding, configuredRoutes } from "./config.js";
import { deliver, type Delivery } from "./delivery.js";

type Operation = "history" | "retry" | "claim" | "finish";

function unavailable(): never {
  throw new ApiError(503, "activity_unavailable", "Website activity is temporarily unavailable.");
}

async function rpc<T>(operation: Operation, input: object = {}): Promise<T> {
  const { workspace, site, editor } = requestScope();
  const url = process.env.AGENCY_SUPABASE_URL;
  const key = process.env.AGENCY_SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key || !sharedCms()) unavailable();
  const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await client.rpc("source_automation", {
    ws: workspace.key, website: site.slug, actor_id: editor?.id ?? null,
    session_nonce: editor?.sessionVersion ?? null, operation, input
  }).abortSignal(AbortSignal.timeout(8000));
  if (error?.code === "PT403") throw new ApiError(403, "forbidden", "Access denied.");
  if (error?.code === "PT404") throw new ApiError(404, "not_found", "Site unavailable.");
  if (error?.code === "PT409") throw new ApiError(409, "retry_unavailable", "This action can’t be retried. Refresh the activity list.");
  if (error || data == null) unavailable();
  return data;
}

export async function activity() {
  const events = await rpc<unknown[]>("history");
  return { events, configured: events.length > 0 || automationsConfigured() };
}

export async function retry(id: string) {
  const bindings = Object.fromEntries((configuredRoutes() ?? []).map(rule => [rule.id, binding(rule)]));
  await rpc("retry", { id, bindings });
  return { queued: true };
}

export async function runAutomations() {
  // Include active sites even after the last rule was removed so outstanding
  // work can be marked blocked and old failed payloads can be discarded.
  const totals = { delivered: 0, retry: 0, blocked: 0 };
  const summary = await eachSite("automations", () => sharedCms(), async () => {
    const routes = configuredRoutes();
    const jobs = await rpc<Delivery[]>("claim");
    const results = await Promise.allSettled(jobs.map(async job => {
      const outcome = await deliver(job, routes ?? []);
      if (await rpc<boolean>("finish", { id: job.id, lease: job.lease, outcome })) totals[outcome]++;
    }));
    if (!routes || results.some(result => result.status === "rejected")) unavailable();
  });
  return { ...summary, ...totals };
}
