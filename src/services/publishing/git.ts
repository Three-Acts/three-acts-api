import { CmsError } from "../../domains/cms-schema/index.js";
import { vercelRequest } from "../vercel.js";
import { workspaceEnv } from "../workspaces.js";

export type ProjectGit = {
  name: string;
  repository: string;
  branch: string;
  repoId?: number;
};

type Project = {
  id: string;
  name: string;
  link?: { type: string; org?: string; repo?: string; repoId?: number; productionBranch?: string };
};

/** Never expose the project response. It also includes credentials and deploy hooks. */
export async function readProjectGit(projectId: string): Promise<ProjectGit | null> {
  const project = await vercelRequest<Project>(`/v9/projects/${encodeURIComponent(projectId)}`).catch(() => {
    throw new CmsError("unavailable", "Couldn’t read the Vercel project. Check its ID and token.");
  });
  if (project.id !== projectId || !project.name) throw new CmsError("unavailable", "Couldn’t confirm the Vercel project.");
  const link = project.link;
  if (link?.type !== "github") return null;
  if (!link.org || !link.repo || !link.productionBranch || !/^[\w-]+$/.test(link.org) || !/^[\w.-]+$/.test(link.repo) || /^\.{1,2}$/.test(link.repo)) {
    throw new CmsError("unavailable", "Check this project’s GitHub connection in Vercel.");
  }
  return { name: project.name, repository: link.org + "/" + link.repo, branch: link.productionBranch, repoId: link.repoId };
}

/** Only the repository linked to this site's project can be queried with this credential. */
export async function githubBranches(git: ProjectGit | null): Promise<string[]> {
  if (!git) throw new CmsError("validation", "Connect this project to GitHub in Vercel first.");
  const token = workspaceEnv("PUBLISH_GITHUB_TOKEN");
  const names = new Set<string>();
  const signal = AbortSignal.timeout(6500);
  for (let page = 1; page <= 20; page++) {
    const response = await fetch(`https://api.github.com/repos/${git.repository}/branches?per_page=100&page=${page}`, {
      signal, redirect: "error",
      headers: { Accept: "application/vnd.github+json", "User-Agent": "Three-Acts-Source", ...(token ? { Authorization: "Bearer " + token } : {}) }
    }).catch(() => null);
    if (!response?.ok) throw new CmsError("unavailable", "Couldn’t list branches. Check GitHub read access for " + git.repository + ".");
    const rows: { name: string }[] = await response.json();
    if (!Array.isArray(rows)) throw new CmsError("unavailable", "GitHub returned an invalid branch list.");
    for (const row of rows) if (typeof row.name === "string" && row.name) names.add(row.name);
    if (rows.length < 100 || !response.headers.get("link")?.includes('rel="next"')) return [...names];
  }
  throw new CmsError("unavailable", "This repository has too many branches to list.");
}

export async function changeProjectBranch(projectId: string, git: ProjectGit, branch: string) {
  if (!(await githubBranches(git)).includes(branch)) throw new CmsError("validation", "Choose an existing GitHub branch.");
  // Same operation as Vercel's Terraform provider (client/project.go, UpdateProductionBranch).
  // The general project PATCH does not accept productionBranch.
  await vercelRequest(`/v9/projects/${encodeURIComponent(projectId)}/branch`, { method: "PATCH", body: { branch } }).catch(() => {
    throw new CmsError("unavailable", "Couldn’t confirm the branch change. Refresh and check the project in Vercel.");
  });
}
