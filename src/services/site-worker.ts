import type { Site } from "../domains/agency/index.js";
import { loadAgency } from "./agency/service.js";
import { agencyEnabled, configuredWorkspaces, withWorkspace } from "./workspaces.js";

type ScheduledSite = Pick<Site, "slug" | "shop">;

async function siteDirectory(includeArchived: boolean): Promise<{ key: string; sites: ScheduledSite[] }[]> {
  if (!agencyEnabled()) return configuredWorkspaces();
  const { workspaces } = (await loadAgency({ fresh: true })).doc;
  if (!includeArchived) return workspaces;
  return workspaces.map(({ key, sites, archivedSites = [] }) => ({ key, sites: [...sites, ...archivedSites.map(({ site }) => site)] }));
}

/**
 * Runs one scheduled job for every site that needs it, four at a time. Sites
 * come from the authoritative directory. Caller headers never choose a tenant.
 * One site's failure is logged and leaves the others alone. Archived sites are
 * left out, unless the job is about payments that were already under way.
 */
export async function eachSite(
  worker: string, needed: (workspaceKey: string, site: ScheduledSite) => boolean, run: () => Promise<void>,
  includeArchived = false
): Promise<{ sites: number; errors: number }> {
  const pending = (await siteDirectory(includeArchived)).flatMap((workspace) => workspace.sites
    .filter((site) => needed(workspace.key, site))
    .map((site) => ({ "x-workspace": workspace.key, "x-site": site.slug })));
  const sites = pending.length;
  let errors = 0;
  async function work() {
    for (let headers = pending.shift(); headers; headers = pending.shift()) {
      try {
        await withWorkspace({ headers }, true, run, true, includeArchived);
      } catch {
        ++errors;
        console.error(`[${worker}] Could not check site`, headers["x-workspace"], headers["x-site"]);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, sites) }, work));
  return { sites, errors };
}
