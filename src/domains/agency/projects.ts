import type { Site, Workspace } from "./model.js";

export type ProjectView = { key: string; name: string; legacy: boolean };

export function projectKeyForSite(site: Pick<Site, "slug" | "projectKey">): string {
  return site.projectKey ?? site.slug;
}

export function projectForSite(
  workspace: Pick<Workspace, "projects">,
  site: Pick<Site, "name" | "slug" | "projectKey">
): ProjectView | undefined {
  if (site.projectKey === undefined) return { key: site.slug, name: site.name, legacy: true };
  const project = workspace.projects?.find(({ key }) => key === site.projectKey);
  return project && { key: project.key, name: project.name, legacy: false };
}

/** Legacy sites each retain their own project identity until explicitly registered. */
export function workspaceProjects(workspace: Pick<Workspace, "projects" | "sites">): ProjectView[] {
  return [
    ...(workspace.projects ?? []).map(({ key, name }) => ({ key, name, legacy: false })),
    ...workspace.sites.flatMap((site) => site.projectKey === undefined ? [{ key: site.slug, name: site.name, legacy: true }] : [])
  ];
}
