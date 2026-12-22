import { withWorkspace, requestScope } from "../workspaces.js";
import { getDataStore } from "./resolve-store.js";
import { createSystemRecord, getCollectionOrThrow } from "./service.js";

/** One settings record per site, so a repeated or concurrent creation can only ever address this one. */
export const INITIAL_SETTINGS_ID = "5e771965-0000-4000-8000-000000000001";

/**
 * Gives a new site its published settings, before its first build. Safe to
 * repeat: any existing settings record is left alone. A site without a usable
 * database yet is skipped, because Source creates the record on first save.
 * Creating the site never fails because of this step.
 */
export async function writeInitialSiteSettings(workspaceKey: string, siteSlug: string, actorId: string): Promise<void> {
  try {
    await withWorkspace({ headers: { "x-workspace": workspaceKey, "x-site": siteSlug } }, true, async () => {
      const scope = requestScope();
      // The caller has just created this site. The shared database checks this person's access again.
      const actor = scope.agency?.people.find(({ id }) => id === actorId);
      if (!actor) return;
      scope.editor = { id: actor.id, sessionVersion: actor.sessionVersion };
      const settings = getCollectionOrThrow("site-settings");
      if (await getDataStore().countRecords(settings)) return;
      await createSystemRecord(settings.id, { ...settings.createDefaults, siteName: scope.site.name }, "published", INITIAL_SETTINGS_ID);
    }, true);
  } catch (error) {
    // Name the reason only. A provider's message can hold connection details.
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "unavailable";
    console.warn(`[cms] settings for ${workspaceKey}/${siteSlug} will be created on first save (${code})`);
  }
}
