import { isSlug, workspaceRole, type AgencyDocument, type ProjectSharingView, type Site, type Workspace } from "../../domains/agency/index.js";
import { hasPublishWorkflow, type ListRecordsOptions } from "../../domains/cms-schema/index.js";
import { isCollectionEnabled, requireCollectionFeature } from "../features.js";
import { ApiError } from "../http.js";
import { currentAgency, currentProject, currentSite, currentWorkspace, isHosted, withWorkspace } from "../workspaces.js";
import { siteCollectionRegistry } from "./site-registry.js";

const asEnvName = (key: string) => key.replaceAll("-", "_").toUpperCase();
export const journalCollections = ["articles", "authors", "article-categories"];

function projectSetting(key: string, projectKey: string) {
  return process.env[`WORKSPACE_${asEnvName(key)}__PROJECT_${asEnvName(projectKey)}_SHARED_CONTENT`];
}

export function projectSharingConfigured(key: string, projectKey: string) {
  return Boolean(projectSetting(key, projectKey));
}

export function requireUnboundContentSite(workspace: Workspace, site: Site) {
  if (!site.projectKey) return;
  const binding = projectBinding(workspace, site.projectKey);
  if (binding?.sourceSite === site.slug) {
    throw new ApiError(409, "project_content_bound", "Move the shared collections and rebuild dependent websites before moving or retiring the source.");
  }
  if (binding?.journalReaders.includes(site.slug)) {
    throw new ApiError(409, "project_content_bound", "Remove this website from the shared journal before retiring it.");
  }
}

function unavailable(): never {
  throw new ApiError(404, "project_content_unavailable", "Published project content is unavailable for this website.");
}

function projectBinding(workspace: Workspace, projectKey: string): { sourceSite: string; collections: string[]; journalReaders: string[] } | undefined {
  const raw = projectSetting(workspace.key, projectKey);
  if (!raw) return;
  const members = new Set(workspace.sites.filter((site) => site.projectKey === projectKey).map(({ slug }) => slug));
  try {
    const { sourceSite, collections, journalReaders = [] } = JSON.parse(raw);
    if (!isSlug(sourceSite) || !members.has(sourceSite) || !Array.isArray(collections) ||
      !collections.length || collections.length > 50 ||
      !collections.every(isSlug) || new Set(collections).size !== collections.length ||
      !Array.isArray(journalReaders) || new Set(journalReaders).size !== journalReaders.length ||
      !journalReaders.every((slug) => slug !== sourceSite && members.has(slug)) ||
      (journalReaders.length && !journalCollections.every((id) => collections.includes(id)))) {
      throw new Error("invalid project content configuration");
    }
    return { sourceSite, collections, journalReaders };
  } catch {
    throw new ApiError(503, "project_content_unconfigured", "Check this project's published content configuration.");
  }
}

function sharedContent() {
  const workspace = currentWorkspace();
  const project = currentProject();
  const agency = currentAgency();
  if (!workspace || !project || project.legacy || !agency) return;

  const registered = agency.workspaces.find(({ key }) => key === workspace.key);
  if (!registered) unavailable();
  const binding = projectBinding(registered, project.key);
  if (!binding) return;
  const { sourceSite } = binding;

  const workspaceKey = workspace.key;
  const projectKey = project.key;
  function readSource<T>(read: () => Promise<T>) {
    return withWorkspace({ headers: { "x-workspace": workspaceKey, "x-site": sourceSite } }, true, () => {
      const sourceProject = currentProject();
      if (!sourceProject || sourceProject.legacy || sourceProject.key !== projectKey) unavailable();
      return read();
    });
  }

  return { ...binding, readSource };
}

export function selectedJournalSource() {
  const shared = sharedContent();
  return shared?.journalReaders.includes(currentSite()?.slug ?? "") ? shared.sourceSite : undefined;
}

/** Only public editorial collections that both ends can read. Project membership alone doesn't imply usage. */
export async function projectSharing(doc: AgencyDocument, personId: string, key: string, projectKey: string): Promise<ProjectSharingView> {
  const workspace = doc.workspaces.find((entry) => entry.key === key);
  if (!workspace || workspaceRole(doc, personId, workspace) !== "admin" ||
      !workspace.projects?.some((project) => project.key === projectKey)) unavailable();
  const shared = projectBinding(workspace, projectKey);
  if (!shared) return null;
  const { sourceSite, collections, journalReaders } = shared;
  const sites = workspace.sites.filter((site) => site.projectKey === projectKey);
  const source = sites.find((site) => site.slug === sourceSite)!;
  function inSite<T>(slug: string, read: () => T) {
    return withWorkspace({ headers: { "x-workspace": key, "x-site": slug } }, true, () => {
      if (currentProject()?.key !== projectKey || currentProject()?.legacy) unavailable();
      return read();
    });
  }
  const editorial = await inSite(sourceSite, () => siteCollectionRegistry()
    .filter((collection) => collections.includes(collection.id) && hasPublishWorkflow(collection) && isCollectionEnabled(collection.id))
    .map(({ id, label }) => ({ id, label })));
  const readers = await Promise.all(sites.filter(({ slug }) => slug !== sourceSite).map(({ slug, name }) => inSite(slug, () => ({
    slug, name, journal: journalReaders.includes(slug),
    collectionIds: editorial.map(({ id }) => id).filter(isCollectionEnabled)
  }))));
  return { source: { slug: source.slug, name: source.name }, collections: editorial, readers };
}

/** The caller must be the registered source. Recheck the reader's membership before deployment. */
export function journalDependents() {
  const shared = sharedContent();
  if (!shared || shared.sourceSite !== currentSite()?.slug || !shared.journalReaders.length) return [];
  const workspace = currentWorkspace()!;
  return shared.journalReaders.map((slug) => ({
    slug, name: workspace.sites.find((site) => site.slug === slug)!.name
  }));
}

/** Capture the dependency in each consumer's build marker even when no page requested the source yet. */
export async function sharedContentRevision(readRevision: () => Promise<string | undefined>) {
  const shared = sharedContent();
  if (!shared || shared.sourceSite === currentSite()?.slug) return;
  const revision = await shared.readSource(readRevision);
  if (revision) return {
    sourceSite: shared.sourceSite, revision,
    ...(shared.journalReaders.includes(currentSite()?.slug ?? "") ? { journal: true as const } : {})
  };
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
  const { listPublishedRecords, siteSettingsAnalyticsDisabled } = await import("./service.js");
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
