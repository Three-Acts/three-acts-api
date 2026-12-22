import type { SiteHosting } from "../../domains/agency/index.js";
import { bucketAvailable, ensureSiteBucket } from "../cms/site-buckets.js";
import { ApiError } from "../http.js";
import { buildCredential, sharedCms } from "../workspaces.js";

type Repository = { id: number; full_name: string; private: boolean; is_template?: boolean; default_branch: string };
type Project = {
  id: string; accountId: string; name: string;
  link?: { type: string; org: string; repo: string; repoId: number; productionBranch: string };
};

/** Only definite rejections allow a fresh create on a subsequent attempt. */
export class RejectedWrite extends Error {}

function unavailable(): never {
  throw new ApiError(503, "hosting_unavailable", "Check Source’s GitHub template, Vercel team and hosting credentials.");
}

export const managedSites = () => process.env.SOURCE_MANAGED_SITES === "1";

export function policy() {
  const { SOURCE_GITHUB_ORG: org, SOURCE_WEB_TEMPLATE: template, SOURCE_VERCEL_TEAM_ID: team,
    SOURCE_REPO_VISIBILITY: visibility, SOURCE_API_ORIGIN: api, R2_PUBLIC_ORIGIN: media } = process.env;
  const name = /^[a-zA-Z0-9][a-zA-Z0-9-]*$/;
  if (!managedSites() || !sharedCms() || !org || !name.test(org) || !template || !name.test(template) ||
      !team || !/^team_[A-Za-z0-9]+$/.test(team) || (visibility !== "public" && visibility !== "private") ||
      !process.env.SOURCE_GITHUB_TOKEN || !process.env.SOURCE_VERCEL_TOKEN ||
      !buildCredential("test", "test") || !api || !media ||
      ![api, media].every(value => URL.parse(value)?.origin === value && value.startsWith("https://"))) unavailable();
  return { org, template, team, visibility: visibility as SiteHosting["visibility"], api, media };
}

// Credentials never follow redirects and provider error bodies never reach clients.
async function call<T>(provider: "github" | "vercel", path: string, body?: object, optional = false): Promise<T | undefined> {
  const github = provider === "github";
  const url = new URL((github ? "https://api.github.com" : "https://api.vercel.com") + path);
  if (!github) url.searchParams.set("teamId", process.env.SOURCE_VERCEL_TEAM_ID!);
  const token = github ? process.env.SOURCE_GITHUB_TOKEN : process.env.SOURCE_VERCEL_TOKEN;
  if (!token) unavailable();
  const response = await fetch(url, {
    method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(8500),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "User-Agent": "Three-Acts-Source" },
    ...(body && { body: JSON.stringify(body) })
  }).catch(unavailable);
  if (optional && response.status === 404) return;
  if (!response.ok) {
    console.warn("[hosting]", provider, body ? "write" : "read", response.status, response.headers.get("x-vercel-id") ?? response.headers.get("x-github-request-id"));
    if (body && [400, 401, 403, 404, 409, 422, 429].includes(response.status)) throw new RejectedWrite();
    unavailable();
  }
  return await response.json() as T;
}

export async function verifyTemplate() {
  const { org, template } = policy();
  const repo = await call<Repository>("github", "/repos/" + org + "/" + template);
  if (repo?.full_name !== org + "/" + template || !repo.is_template || repo.default_branch !== "main") unavailable();
}

async function aliasFree(slug: string) {
  // Only the edge's missing-deployment response counts. An app's own 404 is taken.
  const res = await fetch("https://" + slug + ".vercel.app/", {
    method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(4000)
  }).catch(unavailable);
  return res.status === 404 && res.headers.get("x-vercel-error") === "DEPLOYMENT_NOT_FOUND";
}

export async function freeNames(slug: string) {
  const { org } = policy();
  const [repo, project, stage, alias, stagingAlias, storage] = await Promise.all([
    call("github", "/repos/" + org + "/" + slug, undefined, true),
    call("vercel", "/v9/projects/" + slug, undefined, true),
    call("vercel", "/v9/projects/" + slug + "-staging", undefined, true),
    aliasFree(slug), aliasFree(slug + "-staging"), bucketAvailable(slug)
  ]);
  return { github: !repo, vercel: !project && !stage, domain: alias && stagingAlias, ...(process.env.R2_SITE_DOMAIN && { storage }) };
}

function checkRepo(host: SiteHosting, repo?: Repository) {
  if (!repo || !Number.isSafeInteger(repo.id) || repo.full_name !== host.org + "/" + host.repo ||
      repo.private !== (host.visibility === "private") || (host.repoId && repo.id !== host.repoId)) unavailable();
  return repo;
}

export async function generate(host: SiteHosting) {
  const { org, template } = policy();
  const repo = await call<Repository>("github", "/repos/" + org + "/" + template + "/generate",
    { owner: org, name: host.repo, private: host.visibility === "private", include_all_branches: false });
  return checkRepo(host, repo).id;
}

export async function repositoryReady(host: SiteHosting) {
  const path = "/repos/" + host.org + "/" + host.repo;
  const repo = checkRepo(host, await call<Repository>("github", path));
  if (repo.default_branch !== "main") unavailable();
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await call("github", path + "/branches/main", undefined, true)) return;
    await new Promise(resolve => setTimeout(resolve, 700));
  }
  unavailable();
}

export async function createProject(host: SiteHosting, name: string) {
  const p = await call<Project>("vercel", "/v11/projects", {
    name, framework: "astro", installCommand: "npm run bootstrap",
    gitRepository: { type: "github", repo: host.org + "/" + host.repo }
  });
  if (!p || p.accountId !== host.team || p.name !== name || !/^prj_[A-Za-z0-9]+$/.test(p.id)) unavailable();
  return p.id;
}

export async function checkLink(host: SiteHosting, id: string) {
  if (!/^prj_[A-Za-z0-9]+$/.test(id) || !host.repoId || host.team !== process.env.SOURCE_VERCEL_TEAM_ID ||
      host.org !== process.env.SOURCE_GITHUB_ORG) unavailable();
  const p = await call<Project>("vercel", "/v9/projects/" + id);
  if (!p || p.id !== id || p.accountId !== host.team || p.link?.type !== "github" ||
      p.link.org !== host.org || p.link.repo !== host.repo || Number(p.link.repoId) !== host.repoId ||
      p.link.productionBranch !== "main") unavailable();
  return p.name;
}

async function setEnv(id: string, key: string, value: string, target: string[], sensitive = false) {
  const result = await call<{ failed?: unknown[] }>("vercel", "/v10/projects/" + id + "/env?upsert=true",
    { key, value, type: sensitive ? "sensitive" : "encrypted", target });
  if (!result || result.failed?.length) unavailable();
}

export async function updateCanonical(host: SiteHosting, origin: string) {
  if (!host.productionId) unavailable();
  await checkLink(host, host.productionId);
  await setEnv(host.productionId, "VITE_SITE_URL", origin, ["production", "preview"]);
}

export async function configureProject(host: SiteHosting, workspace: string, slug: string, staging: boolean) {
  const id = staging ? host.stagingId : host.productionId;
  if (!id || host.productionId === host.stagingId) unavailable();
  const name = await checkLink(host, id);
  if (name !== slug + (staging ? "-staging" : "")) unavailable();
  const result = await call<{ domains: { name: string; verified: boolean; redirect?: string }[] }>("vercel", "/v9/projects/" + id + "/domains");
  const alias = name + ".vercel.app";
  if (!result?.domains?.some(d => d.name === alias && d.verified && !d.redirect) ||
      (staging && result.domains.some(d => !d.name.endsWith(".vercel.app")))) unavailable();
  const origin = "https://" + alias;
  const { api, media } = policy();
  const storage = await ensureSiteBucket(workspace + "/" + slug, true);
  const values = { API_ORIGIN: api, PUBLIC_WORKSPACE: workspace, PUBLIC_SITE: slug, PUBLIC_MEDIA_ORIGIN: storage?.origin ?? media, VITE_SITE_URL: origin };
  await Promise.all(Object.entries(values).map(([key, value]) => setEnv(id, key, value, ["production", "preview"])));
  if (staging) {
    const secret = buildCredential(workspace + "/" + slug, id);
    if (!secret) unavailable();
    await setEnv(id, "STAGING_CONTENT_SECRET", secret, ["production"], true);
    await setEnv(id, "CONTENT_SOURCE", "staging", ["production"]);
    await setEnv(id, "CONTENT_SOURCE", "api", ["preview"]);
  } else await setEnv(id, "CONTENT_SOURCE", "api", ["production", "preview"]);
  return origin;
}

type Deployment = { id: string; projectId?: string; meta?: Record<string, string> };

async function deploymentDetails(project: string, id: string) {
  if (!/^dpl_[a-zA-Z0-9]+$/.test(id)) unavailable();
  const result = await call<Deployment>("vercel", "/v13/deployments/" + id);
  if (result?.projectId !== project || result.id !== id) unavailable();
  return result;
}

/** A Git push builds the last approved snapshot. A Source-triggered build is
 * additionally bound to its reviewed revision in Vercel deployment metadata. */
export async function checkBuild(host: SiteHosting, id: unknown, revision: string) {
  if (!host.stagingId || typeof id !== "string") unavailable();
  await checkLink(host, host.stagingId);
  const deployment = await deploymentDetails(host.stagingId, id);
  if (deployment.meta?.sourceRevision && deployment.meta.sourceRevision !== revision) {
    throw new ApiError(409, "publication_changed", "Staging changed after this build was requested.");
  }
}

export async function recoverBuild(host: SiteHosting, staging: boolean, token: string) {
  const project = staging ? host.stagingId : host.productionId;
  if (!project) unavailable();
  await checkLink(host, project);
  const list = await call<{ deployments: { uid: string; meta?: Record<string, string> }[] }>("vercel",
    "/v6/deployments?target=production&limit=100&projectId=" + project);
  const matches = list?.deployments.filter(d => d.meta?.sourceSetup === token);
  if (!matches || matches.length !== 1) unavailable();
  const d = await deploymentDetails(project, matches[0].uid);
  if (d.meta?.sourceSetup !== token) unavailable();
  return d.id;
}

export async function deployGit(host: SiteHosting, staging: boolean, revision?: string, setup?: string) {
  const id = staging ? host.stagingId : host.productionId;
  if (!id || !host.repoId || host.productionId === host.stagingId) unavailable();
  const name = await checkLink(host, id).catch(error => {
    // No deployment request has been sent, so a retry is safe.
    if (setup) throw new RejectedWrite();
    throw error;
  });
  const deployment = await call<Deployment>("vercel", "/v13/deployments?forceNew=1", {
    name, project: id, target: "production",
    gitSource: { type: "github", repoId: host.repoId, ref: "main" },
    ...((setup || !host.stagingBuild && staging) && { projectSettings: { framework: "astro" } }),
    meta: { ...(setup && { sourceSetup: setup }), ...(staging && revision && { sourceRevision: revision }) }
  });
  if (!deployment || !/^dpl_[a-zA-Z0-9]+$/.test(deployment.id)) unavailable();
  const confirmed = deployment.projectId ? deployment : await deploymentDetails(id, deployment.id);
  if (confirmed.projectId !== id) unavailable();
  return deployment.id;
}
