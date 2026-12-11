import { isSlug } from "../../domains/agency/index.js";
import type { ListRecordsOptions } from "../../domains/cms-schema/index.js";
import { requireCollectionFeature } from "../features.js";
import { ApiError } from "../http.js";
import { currentAgency, currentProject, currentWorkspace, withWorkspace } from "../workspaces.js";
import { listPublishedRecords, siteSettingsAnalyticsDisabled } from "./service.js";

const asEnvName = (key: string) => key.replaceAll("-", "_").toUpperCase();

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

/**
 * Project readers opt in to an allowlisted collection on a designated sibling
 * site. Switch scopes only for the existing published-content read, so no
 * sessions, operational data, writes, or storage credentials cross the boundary.
 */
export async function listProjectPublishedRecords(collectionId: string, options: ListRecordsOptions) {
  const workspace = currentWorkspace();
  const project = currentProject();
  const agency = currentAgency();
  if (!workspace || !project || project.legacy || !agency) unavailable();

  const raw = process.env[`WORKSPACE_${asEnvName(workspace.key)}__PROJECT_${asEnvName(project.key)}_SHARED_CONTENT`];
  if (!raw) unavailable();
  const { sourceSite, collections } = config(raw);
  if (!collections.includes(collectionId)) unavailable();
  requireCollectionFeature(collectionId);

  const registeredSource = agency.workspaces.find(({ key }) => key === workspace.key)?.sites
    .some(({ slug, projectKey }) => slug === sourceSite && projectKey === project.key);
  if (!registeredSource) {
    throw new ApiError(503, "project_content_unconfigured", "Check this project's published content configuration.");
  }

  const omitAnalyticsSettings = siteSettingsAnalyticsDisabled(collectionId);
  return withWorkspace({ headers: { "x-workspace": workspace.key, "x-site": sourceSite } }, true, () => {
    const sourceProject = currentProject();
    if (!sourceProject || sourceProject.legacy || sourceProject.key !== project.key) unavailable();
    return listPublishedRecords(collectionId, options, { omitAnalyticsSettings });
  });
}
