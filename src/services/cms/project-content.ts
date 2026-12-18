import { isSlug, type Site, type Workspace } from "../../domains/agency/index.js";
import type { ListRecordsOptions } from "../../domains/cms-schema/index.js";
import { requireCollectionFeature } from "../features.js";
import { ApiError } from "../http.js";
import { currentAgency, currentProject, currentSite, currentWorkspace, isHosted, withWorkspace } from "../workspaces.js";
import { siteCollectionRegistry } from "./site-registry.js";
import { listPublishedRecords, siteSettingsAnalyticsDisabled } from "./service.js";

const asEnvName = (key: string) => key.replaceAll("-", "_").toUpperCase();

export function requireUnboundContentSite(workspace: Workspace, site: Site) {
  if (!site.projectKey) return;
  const raw = process.env[`WORKSPACE_${asEnvName(workspace.key)}__PROJECT_${asEnvName(site.projectKey)}_SHARED_CONTENT`];
  if (raw && config(raw).sourceSite === site.slug) {
    throw new ApiError(409, "project_content_bound", "Move the shared collections and rebuild dependent websites before moving or retiring the source.");
  }
}

function unavailable(): never {
  throw new ApiError(404, "project_content_unavailable", "Published project content is unavailable for this website.");
}

function config(raw: string): { sourceSite: string; collections: string[] } {
  try {
    const { sourceSite, collections } = JSON.parse(raw);
    if (!isSlug(sourceSite) || !Array.isArray(collections) ||
      !collections.length || collections.length > 50 ||
      !collections.every(isSlug) || new Set(collections).size !== collections.length) {
      throw new Error("invalid project content configuration");
    }
    return { sourceSite, collections };
  } catch {
    throw new ApiError(503, "project_content_unconfigured", "Check this project's published content configuration.");
  }
}

function sharedContent() {
  const workspace = currentWorkspace();
  const project = currentProject();
  const agency = currentAgency();
  if (!workspace || !project || project.legacy || !agency) return;

  const raw = process.env[`WORKSPACE_${asEnvName(workspace.key)}__PROJECT_${asEnvName(project.key)}_SHARED_CONTENT`];
  if (!raw) return;
  const { sourceSite, collections } = config(raw);
  const registeredSource = agency.workspaces.find(({ key }) => key === workspace.key)?.sites
    .some(({ slug, projectKey }) => slug === sourceSite && projectKey === project.key);
  if (!registeredSource) {
    throw new ApiError(503, "project_content_unconfigured", "Check this project's published content configuration.");
  }

  const workspaceKey = workspace.key;
  const projectKey = project.key;
  function readSource<T>(read: () => Promise<T>) {
    return withWorkspace({ headers: { "x-workspace": workspaceKey, "x-site": sourceSite } }, true, () => {
      const sourceProject = currentProject();
      if (!sourceProject || sourceProject.legacy || sourceProject.key !== projectKey) unavailable();
      return read();
    });
  }

  return { sourceSite, collections, readSource };
}

/** Capture the dependency in each consumer's build marker even when no page requested the source yet. */
export async function sharedContentRevision(readRevision: () => Promise<string | undefined>) {
  const shared = sharedContent();
  if (!shared || shared.sourceSite === currentSite()?.slug) return;
  const revision = await shared.readSource(readRevision);
  if (revision) return { sourceSite: shared.sourceSite, revision };
  if (isHosted()) throw new ApiError(503, "project_revision_unavailable", "The shared website revision is unavailable.");
}

/**
 * Only the approved source supplies media field names. The SDK keeps them
 * separate from editable values, so a text field cannot extend the allowlist.
 */
export async function listProjectPublishedRecords(collectionId: string, options: ListRecordsOptions) {
  const shared = sharedContent();
  if (!shared?.collections.includes(collectionId)) unavailable();
  requireCollectionFeature(collectionId);
  const omitAnalyticsSettings = siteSettingsAnalyticsDisabled(collectionId);
  return shared.readSource(async () => {
    const page = await listPublishedRecords(collectionId, options, { omitAnalyticsSettings });
    const collection = siteCollectionRegistry().find(({ id }) => id === collectionId);
    const mediaFields = collection?.fields
      .filter(({ type }) => ["image", "image-gallery", "asset", "video", "file"].includes(type))
      .map(({ key }) => key) ?? [];
    return { ...page, sourceSite: shared.sourceSite, mediaFields };
  });
}

async function readerIsLive(sourceSite: string): Promise<boolean> {
  const { buildRevision, publicationMarker, verifiedLiveSince } = await import("../publishing/revision.js");
  const { getDeploymentStatus } = await import("../vercel.js");
  const status = await getDeploymentStatus();
  if (status.state !== "READY" || !status.id) return false;
  const marker = await publicationMarker();
  if (marker.sharedContent?.sourceSite !== sourceSite) return false;
  const { requireDestination } = await import("../publishing/service.js");
  return Boolean(await verifiedLiveSince(status.id, buildRevision(marker), {
    address: await requireDestination("production"), read: async () => marker
  }));
}

/**
 * A source can finish publishing before its readers rebuild. Keep the queued
 * objects until every dependent's live deployment includes the current source.
 */
export async function sharedReadersReady(check = readerIsLive): Promise<boolean> {
  const shared = sharedContent();
  if (!shared || currentSite()?.slug !== shared.sourceSite) return true;
  const workspace = currentWorkspace()!;
  const project = currentProject()!;
  const readers = currentAgency()!.workspaces.find(({ key }) => key === workspace.key)!.sites
    .filter(({ projectKey, slug }) => projectKey === project.key && slug !== shared.sourceSite);

  // Limit fan-out to the deployment service and stop on an unverified batch.
  for (let index = 0; index < readers.length; index += 3) {
    const batch = await Promise.all(readers.slice(index, index + 3).map(async ({ slug }) => {
      try {
        return await withWorkspace({ headers: { "x-workspace": workspace.key, "x-site": slug } }, true,
          () => currentProject()?.key === project.key && check(shared.sourceSite));
      } catch {
        return false;
      }
    }));
    if (!batch.every(Boolean)) return false;
  }
  return true;
}
