import type { Site } from "../domains/agency/index.js";
import { loadAgency } from "./agency/service.js";
import { agencyEnabled, configuredWorkspaces, withWorkspace } from "./workspaces.js";

/**
 * Runs one scheduled job for every site that needs it, four at a time. Sites
 * come from the authoritative directory. Caller headers never choose a tenant.
 * One site's failure is logged and leaves the others alone.
 */
export async function eachSite(
  worker: string, needed: (workspaceKey: string, site: Pick<Site, "slug" | "shop">) => boolean, run: () => Promise<void>
): Promise<{ sites: number; errors: number }> {
  const workspaces = agencyEnabled() ? (await loadAgency({ fresh: true })).doc.workspaces : configuredWorkspaces();
  const pending = workspaces.flatMap((workspace) => workspace.sites
    .filter((site) => needed(workspace.key, site))
    .map((site) => ({ "x-workspace": workspace.key, "x-site": site.slug })));
  const sites = pending.length;
  let errors = 0;
  async function work() {
    for (let headers = pending.shift(); headers; headers = pending.shift()) {
      try {
        await withWorkspace({ headers }, true, run, true);
      } catch {
        ++errors;
        console.error(`[${worker}] Could not check site`, headers["x-workspace"], headers["x-site"]);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, sites) }, work));
  return { sites, errors };
}
