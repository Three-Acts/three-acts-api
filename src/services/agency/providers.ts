import type { HostingProvider, SiteHosting } from "../../domains/agency/index.js";
import { bucketAvailable, ensureSiteBucket, managedBucketCreated } from "../cms/site-buckets.js";
import { ApiError } from "../http.js";
import { buildCredential, paymentCredential, sharedCms } from "../workspaces.js";

type Repository = {
  id: number; full_name: string; private: boolean; is_template?: boolean; default_branch: string;
  visibility?: string; fork?: boolean; created_at?: string; owner?: { login?: string };
  template_repository?: { full_name?: string } | null;
};
type Project = {
  id: string; accountId: string; name: string; createdAt?: number; framework?: string | null; installCommand?: string | null;
  link?: { type: string; org: string; repo: string; repoId: number; productionBranch: string };
};
type ProjectDomains = { domains?: { name: string; verified: boolean; redirect?: string | null }[]; pagination?: { next?: number | null } };

const labels: Record<HostingProvider, string> = { github: "GitHub", vercel: "Vercel", cloudflare: "Cloudflare" };

/** Which provider stopped setup and what to do about it. The message is always written here, never by the provider. */
export class HostingError extends ApiError {
  readonly provider: HostingProvider;
  constructor(provider: HostingProvider, message: string) {
    super(503, "hosting_unavailable", message, { provider });
    this.provider = provider;
  }
}

/** Only definite rejections allow a fresh create on a subsequent attempt. */
export class RejectedWrite extends HostingError {}

function stop(provider: HostingProvider, message: string): never {
  throw new HostingError(provider, message);
}

export const managedSites = () => process.env.SOURCE_MANAGED_SITES === "1";

export function policy() {
  const { SOURCE_GITHUB_ORG: org, SOURCE_WEB_TEMPLATE: template, SOURCE_VERCEL_TEAM_ID: team,
    SOURCE_REPO_VISIBILITY: visibility, SOURCE_API_ORIGIN: api, R2_PUBLIC_ORIGIN: media } = process.env;
  const name = /^[a-zA-Z0-9][a-zA-Z0-9-]*$/;
  if (!org || !name.test(org) || !template || !name.test(template) || !process.env.SOURCE_GITHUB_TOKEN ||
      (visibility !== "public" && visibility !== "private")) {
    stop("github", "GitHub isn’t set up for new sites. Check SOURCE_GITHUB_ORG, SOURCE_WEB_TEMPLATE, SOURCE_REPO_VISIBILITY and SOURCE_GITHUB_TOKEN on the API.");
  }
  if (!team || !/^team_[A-Za-z0-9]+$/.test(team) || !process.env.SOURCE_VERCEL_TOKEN) {
    stop("vercel", "Vercel isn’t set up for new sites. Check SOURCE_VERCEL_TEAM_ID and SOURCE_VERCEL_TOKEN on the API.");
  }
  if (!managedSites() || !sharedCms() || !buildCredential("test", "test") || !api || !media ||
      ![api, media].every(value => URL.parse(value)?.origin === value && value.startsWith("https://"))) {
    throw new ApiError(503, "hosting_unavailable", "Check SOURCE_SHARED_CMS, SOURCE_STAGING_KEY, SOURCE_API_ORIGIN and R2_PUBLIC_ORIGIN on the API.");
  }
  return { org, template, team, visibility: visibility as SiteHosting["visibility"], api, media };
}

/** An actionable cause from the status alone. Provider error bodies can hold tokens and private names. */
function cause(provider: "github" | "vercel", status: number, limited: boolean, refused?: string): string {
  const label = labels[provider];
  const setting = provider === "github" ? "SOURCE_GITHUB_TOKEN" : "SOURCE_VERCEL_TOKEN";
  if (status === 429 || limited) return `${label} is limiting requests from Source. Wait a few minutes, then retry.`;
  if (status === 401) return `${label} didn’t accept Source’s access token. Replace ${setting} on the API, then retry.`;
  if (status === 403) return `${label} refused access. Check what the token in ${setting} is allowed to do, then retry.`;
  if (status === 402) return `${label} needs a payment method or a plan change before it can continue.`;
  if (status >= 500) return `${label} is having problems right now. Wait a few minutes, then retry.`;
  if (status >= 300 && status < 400) return `${label} says this was renamed or moved. Restore its original name, then retry.`;
  if (status === 404) return `${label} couldn’t find what setup needs. Check that the token in ${setting} can see the ${provider === "github" ? "template and organization" : "team and its projects"}.`;
  return refused ?? `${label} refused a setup step. Check this site’s ${provider === "github" ? "repository" : "project"} there, then retry.`;
}

type CallOptions = { optional?: boolean; empty?: boolean; refused?: string };

// Credentials never follow redirects and provider error bodies never reach clients.
async function call<T>(provider: "github" | "vercel", path: string, body?: object, { optional, empty, refused }: CallOptions = {}): Promise<T | undefined> {
  const github = provider === "github";
  const url = new URL((github ? "https://api.github.com" : "https://api.vercel.com") + path);
  if (!github) url.searchParams.set("teamId", process.env.SOURCE_VERCEL_TEAM_ID!);
  const token = github ? process.env.SOURCE_GITHUB_TOKEN : process.env.SOURCE_VERCEL_TOKEN;
  if (!token) stop(provider, `${labels[provider]} isn’t connected. Set its access token on the API, then retry.`);
  const response = await fetch(url, {
    method: body ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(8500),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "User-Agent": "Three-Acts-Source" },
    ...(body && { body: JSON.stringify(body) })
  }).catch(() => stop(provider, `${labels[provider]} couldn’t be reached. Wait a few minutes, then retry.`));
  if ((optional && response.status === 404) || (empty && response.status === 409)) return;
  if (!response.ok) {
    console.warn("[hosting]", provider, body ? "write" : "read", response.status, response.headers.get("x-vercel-id") ?? response.headers.get("x-github-request-id"));
    const message = cause(provider, response.status, response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0", refused);
    if (body && [400, 401, 402, 403, 404, 409, 422, 428, 429].includes(response.status)) throw new RejectedWrite(provider, message);
    stop(provider, message);
  }
  return await response.json().catch(() => stop(provider, `${labels[provider]} sent an incomplete reply. Retry to check what it did.`)) as T;
}

export async function verifyTemplate() {
  const { org, template } = policy();
  const repo = await call<Repository>("github", "/repos/" + org + "/" + template);
  if (repo?.full_name !== org + "/" + template || !repo.is_template || repo.default_branch !== "main") {
    stop("github", `${org}/${template} must be a GitHub template repository with a main branch.`);
  }
}

async function aliasFree(slug: string) {
  // Only the edge's missing-deployment response counts. An app's own 404 is taken.
  const res = await fetch("https://" + slug + ".vercel.app/", {
    method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(4000)
  }).catch(() => stop("vercel", "Vercel couldn’t be reached to check this address. Wait a few minutes, then retry."));
  return res.status === 404 && res.headers.get("x-vercel-error") === "DEPLOYMENT_NOT_FOUND";
}

export async function freeNames(slug: string) {
  const { org } = policy();
  const [repo, project, stage, alias, stagingAlias, storage] = await Promise.all([
    call("github", "/repos/" + org + "/" + slug, undefined, { optional: true }),
    call("vercel", "/v9/projects/" + slug, undefined, { optional: true }),
    call("vercel", "/v9/projects/" + slug + "-staging", undefined, { optional: true }),
    aliasFree(slug), aliasFree(slug + "-staging"),
    bucketAvailable(slug).catch(() => stop("cloudflare", "Cloudflare R2 couldn’t be checked. Check R2_SITE_TOKEN and R2_ACCOUNT_ID on the API, then retry."))
  ]);
  return { github: !repo, vercel: !project && !stage, domain: alias && stagingAlias, ...(process.env.R2_SITE_DOMAIN && { storage }) };
}

function checkRepo(host: SiteHosting, repo?: Repository) {
  if (!repo || !Number.isSafeInteger(repo.id) || repo.full_name !== host.org + "/" + host.repo ||
      repo.private !== (host.visibility === "private") || (host.repoId && repo.id !== host.repoId)) {
    stop("github", `${host.org}/${host.repo} on GitHub isn’t the repository Source set up. Check whether it was replaced, renamed or changed visibility.`);
  }
  return repo;
}

/** Clocks can differ this much between Source and a provider. */
const CLOCK_MARGIN_MS = 2 * 60_000;
/** Our own request had ended long before this. Anything newer was made by someone else. */
const WRITE_LIMIT_MS = 5 * 60_000;

function createdByAttempt(created: number, startedAt: string): boolean {
  const started = Date.parse(startedAt);
  return created >= started - CLOCK_MARGIN_MS && created <= started + WRITE_LIMIT_MS;
}

/** Says what blocks setup without claiming the existing resource, and leaves the decision to a person. */
function notOurs(provider: "github" | "vercel", name: string, reason: string): never {
  stop(provider, `${name} already exists on ${labels[provider]}, but Source can’t confirm that this setup created it: ${reason}. ` +
    "Check who owns it. Rename it, or delete it if nobody needs it, then retry.");
}

const undated = "this attempt has no recorded start time";
const older = "it wasn’t created during this attempt";

/** `undefined` when no repository has this name. */
async function lookUpRepository(host: SiteHosting) {
  return call<Repository>("github", "/repos/" + host.org + "/" + host.repo, undefined, { optional: true });
}

/**
 * The repository a lost reply was about, or `undefined` when there's none.
 * A name proves nothing: anything short of full evidence is refused.
 */
export async function recoverRepository(host: SiteHosting, startedAt?: string): Promise<number | undefined> {
  const repo = await lookUpRepository(host);
  if (!repo) return;
  const { org, template } = policy();
  const refuse = (reason: string) => notOurs("github", host.org + "/" + host.repo, reason);
  if (!startedAt || !Number.isFinite(Date.parse(startedAt))) refuse(undated);
  if (repo.full_name !== host.org + "/" + host.repo || repo.owner?.login !== host.org || !Number.isSafeInteger(repo.id)) refuse("its owner or name is different");
  if (repo.fork !== false || repo.template_repository?.full_name !== org + "/" + template) refuse("it wasn’t generated from Source’s website template");
  if (repo.private !== (host.visibility === "private") || repo.visibility !== host.visibility) refuse("its visibility is different");
  if (!createdByAttempt(Date.parse(repo.created_at ?? ""), startedAt!)) refuse(older);
  // GitHub starts a repository generated from a template with a single commit.
  const commits = await call<unknown[]>("github", "/repos/" + host.org + "/" + host.repo + "/commits?sha=main&per_page=2", undefined, { empty: true, optional: true });
  if (!commits?.length) stop("github", "GitHub is still copying the template. Wait a minute, then retry.");
  if (commits.length !== 1) refuse("it has commits that Source didn’t make");
  return repo.id;
}

/** Checked right before a create, so anything that appears afterwards can only come from that create. */
export async function requireNoRepository(host: SiteHosting) {
  if (await lookUpRepository(host)) notOurs("github", host.org + "/" + host.repo, "it was there before this attempt");
}

export async function generate(host: SiteHosting) {
  const { org, template } = policy();
  const repo = await call<Repository>("github", "/repos/" + org + "/" + template + "/generate",
    { owner: org, name: host.repo, private: host.visibility === "private", include_all_branches: false },
    { refused: `GitHub refused to create ${org}/${host.repo}. The name may already be used in the organization.` });
  return checkRepo(host, repo).id;
}

export async function repositoryReady(host: SiteHosting) {
  const path = "/repos/" + host.org + "/" + host.repo;
  const repo = checkRepo(host, await call<Repository>("github", path));
  if (repo.default_branch !== "main") stop("github", `${host.org}/${host.repo} must use main as its default branch.`);
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await call("github", path + "/branches/main", undefined, { optional: true })) return;
    await new Promise(resolve => setTimeout(resolve, 700));
  }
  stop("github", "GitHub is still copying the template. Wait a minute, then retry.");
}

const INSTALL_COMMAND = "npm run bootstrap";

export async function createProject(host: SiteHosting, name: string) {
  const p = await call<Project>("vercel", "/v11/projects", {
    name, framework: "astro", installCommand: INSTALL_COMMAND,
    gitRepository: { type: "github", repo: host.org + "/" + host.repo }
  }, { refused: `Vercel refused to create the project ${name}. Check that the name is free and that Vercel’s GitHub app can open new repositories in ${host.org}.` });
  if (!p || p.accountId !== host.team || p.name !== name || !/^prj_[A-Za-z0-9]+$/.test(p.id)) {
    stop("vercel", `Vercel’s reply about the project ${name} didn’t match the request. Retry to check what it did.`);
  }
  return p.id;
}

function linked(host: SiteHosting, p: Project) {
  return Boolean(host.repoId && p.link?.type === "github" && p.link.org === host.org && p.link.repo === host.repo &&
    Number(p.link.repoId) === host.repoId && p.link.productionBranch === "main");
}

async function lookUpProject(name: string) {
  return call<Project>("vercel", "/v9/projects/" + name, undefined, { optional: true });
}

/** The project a lost reply was about, or `undefined` when there's none. Refused unless every fact matches. */
export async function recoverProject(host: SiteHosting, name: string, startedAt?: string): Promise<string | undefined> {
  const p = await lookUpProject(name);
  if (!p) return;
  const refuse = (reason: string) => notOurs("vercel", `The project ${name}`, reason);
  if (!startedAt || !Number.isFinite(Date.parse(startedAt))) refuse(undated);
  if (p.name !== name || !/^prj_[A-Za-z0-9]+$/.test(p.id)) refuse("its name is different");
  if (p.accountId !== host.team) refuse("it belongs to another team");
  if (!linked(host, p)) refuse(`it isn’t connected to ${host.org}/${host.repo} on main`);
  if (p.framework !== "astro" || p.installCommand !== INSTALL_COMMAND) refuse("its build settings aren’t the ones Source uses");
  if (typeof p.createdAt !== "number" || !createdByAttempt(p.createdAt, startedAt!)) refuse(older);
  const list = await call<ProjectDomains>("vercel", "/v9/projects/" + p.id + "/domains?limit=100");
  if (!Array.isArray(list?.domains) || list.pagination?.next != null || list.domains.some(d => !d.name.endsWith(".vercel.app"))) {
    refuse("it already serves another domain");
  }
  return p.id;
}

export async function requireNoProject(name: string) {
  if (await lookUpProject(name)) notOurs("vercel", `The project ${name}`, "it was there before this attempt");
}

export async function checkLink(host: SiteHosting, id: string) {
  if (!/^prj_[A-Za-z0-9]+$/.test(id) || !host.repoId || host.team !== process.env.SOURCE_VERCEL_TEAM_ID ||
      host.org !== process.env.SOURCE_GITHUB_ORG) {
    stop("vercel", "This site was set up with another Vercel team or GitHub organization.");
  }
  const p = await call<Project>("vercel", "/v9/projects/" + id);
  if (!p || p.id !== id || p.accountId !== host.team || !linked(host, p)) {
    stop("vercel", `The site’s Vercel project is no longer connected to ${host.org}/${host.repo} on main. Reconnect it in Vercel, then retry.`);
  }
  return p.name;
}

async function setEnv(id: string, key: string, value: string, target: string[], sensitive = false) {
  const result = await call<{ failed?: unknown[] }>("vercel", "/v10/projects/" + id + "/env?upsert=true",
    { key, value, type: sensitive ? "sensitive" : "encrypted", target });
  if (!result || result.failed?.length) stop("vercel", `Vercel didn’t save the ${key} setting. Retry to set it again.`);
}

export async function updateCanonical(host: SiteHosting, origin: string) {
  if (!host.productionId) stop("vercel", "This site has no production project on Vercel yet.");
  await checkLink(host, host.productionId);
  await setEnv(host.productionId, "VITE_SITE_URL", origin, ["production", "preview"]);
}

/** A bucket older than the site can't be the site's, whatever its name. */
async function siteStorage(workspace: string, slug: string, staging: boolean, siteCreatedAt: string) {
  if (!process.env.R2_SITE_DOMAIN) return;
  const failed = () => stop("cloudflare", "Cloudflare R2 storage for this site couldn’t be set up. Check the R2 token, zone and upload origin on the API, and that a bucket with this name has no other files.");
  // Production is set up first, so by the staging step the bucket has been checked.
  const created = staging ? undefined : await managedBucketCreated(slug).catch(failed);
  if (created !== undefined && !(Date.parse(created) >= Date.parse(siteCreatedAt) - CLOCK_MARGIN_MS)) {
    stop("cloudflare", "A Cloudflare R2 bucket with this site’s name was there before the site. Check who owns it. Delete it if nobody needs it, then retry.");
  }
  return ensureSiteBucket(workspace + "/" + slug, true).catch(failed);
}

/** Lets a site install the private SDK package. Vercel writes these lines to `.npmrc` before installing. */
function packageAccess(): string | undefined {
  const token = process.env.SOURCE_PACKAGES_TOKEN?.trim();
  if (!token) return;
  // A line break or space would change the file's meaning. Never repeat the value.
  if (!/^[A-Za-z0-9_]+$/.test(token)) stop("github", "SOURCE_PACKAGES_TOKEN on the API isn’t a valid GitHub token. Replace or remove it, then retry.");
  return [
    "registry=https://registry.npmjs.org",
    "@three-acts:registry=https://npm.pkg.github.com/",
    "//npm.pkg.github.com/:_authToken=" + token
  ].join("\n");
}

export async function configureProject(host: SiteHosting, workspace: string, slug: string, staging: boolean, siteCreatedAt: string) {
  const id = staging ? host.stagingId : host.productionId;
  if (!id || host.productionId === host.stagingId) stop("vercel", "Production and staging need separate Vercel projects.");
  const name = await checkLink(host, id);
  if (name !== slug + (staging ? "-staging" : "")) stop("vercel", `The Vercel project ${slug}${staging ? "-staging" : ""} was renamed. Restore its name, then retry.`);
  const result = await call<ProjectDomains>("vercel", "/v9/projects/" + id + "/domains");
  const alias = name + ".vercel.app";
  if (!result?.domains?.some(d => d.name === alias && d.verified && !d.redirect)) {
    stop("vercel", `Vercel didn’t give ${name} the address ${alias}. It may belong to another team.`);
  }
  if (staging && result.domains.some(d => !d.name.endsWith(".vercel.app"))) {
    stop("vercel", `Remove the custom domains from the Vercel project ${name}. Staging only uses ${alias}.`);
  }
  const origin = "https://" + alias;
  const { api, media } = policy();
  const storage = await siteStorage(workspace, slug, staging, siteCreatedAt);
  const values = { API_ORIGIN: api, PUBLIC_WORKSPACE: workspace, PUBLIC_SITE: slug, PUBLIC_MEDIA_ORIGIN: storage?.origin ?? media, VITE_SITE_URL: origin };
  await Promise.all(Object.entries(values).map(([key, value]) => setEnv(id, key, value, ["production", "preview"])));
  const npmrc = packageAccess();
  if (npmrc) await setEnv(id, "NPM_RC", npmrc, ["production", "preview"], true);
  const secret = staging ? buildCredential(workspace + "/" + slug, id) : paymentCredential(workspace + "/" + slug, id);
  if (!secret) throw new ApiError(503, "hosting_unavailable", "Set SOURCE_STAGING_KEY on the API.");
  if (staging) {
    await setEnv(id, "STAGING_CONTENT_SECRET", secret, ["production"], true);
    await setEnv(id, "CONTENT_SOURCE", "staging", ["production"]);
    await setEnv(id, "CONTENT_SOURCE", "api", ["preview"]);
  } else {
    // Previews and staging get no key, so nobody can pay there.
    await setEnv(id, "PAYMENT_SITE_SECRET", secret, ["production"], true);
    await setEnv(id, "CONTENT_SOURCE", "api", ["production", "preview"]);
  }
  return origin;
}

type Deployment = { id: string; projectId?: string; meta?: Record<string, string> };

function unconfirmed(): never {
  stop("vercel", "Vercel couldn’t confirm this site’s build. Check the project’s deployments in Vercel, then retry.");
}

async function deploymentDetails(project: string, id: string) {
  if (!/^dpl_[a-zA-Z0-9]+$/.test(id)) unconfirmed();
  const result = await call<Deployment>("vercel", "/v13/deployments/" + id);
  if (result?.projectId !== project || result.id !== id) unconfirmed();
  return result;
}

/** A Git push builds the last approved snapshot. A Source-triggered build is
 * additionally bound to its reviewed revision in Vercel deployment metadata. */
export async function checkBuild(host: SiteHosting, id: unknown, revision: string) {
  if (!host.stagingId || typeof id !== "string") unconfirmed();
  await checkLink(host, host.stagingId);
  const deployment = await deploymentDetails(host.stagingId, id);
  if (deployment.meta?.sourceRevision && deployment.meta.sourceRevision !== revision) {
    throw new ApiError(409, "publication_changed", "Staging changed after this build was requested.");
  }
}

/** The build carrying this attempt's token, or `undefined` when Vercel never received the request. */
export async function recoverBuild(host: SiteHosting, staging: boolean, token: string): Promise<string | undefined> {
  const project = staging ? host.stagingId : host.productionId;
  if (!project) unconfirmed();
  await checkLink(host, project);
  const list = await call<{ deployments?: { uid: string; meta?: Record<string, string> }[] }>("vercel",
    "/v6/deployments?target=production&limit=100&projectId=" + project);
  if (!Array.isArray(list?.deployments)) unconfirmed();
  const matches = list.deployments.filter(d => d.meta?.sourceSetup === token);
  if (!matches.length) return;
  if (matches.length > 1) unconfirmed();
  const d = await deploymentDetails(project, matches[0].uid);
  if (d.meta?.sourceSetup !== token) unconfirmed();
  return d.id;
}

export async function deployGit(host: SiteHosting, staging: boolean, revision?: string, setup?: string) {
  const id = staging ? host.stagingId : host.productionId;
  if (!id || !host.repoId || host.productionId === host.stagingId) stop("vercel", "Production and staging need separate Vercel projects connected to the site’s repository.");
  const name = await checkLink(host, id).catch(error => {
    // No deployment request has been sent, so a retry is safe.
    if (setup && error instanceof HostingError) throw new RejectedWrite(error.provider, error.message);
    throw error;
  });
  const deployment = await call<Deployment>("vercel", "/v13/deployments?forceNew=1", {
    name, project: id, target: "production",
    gitSource: { type: "github", repoId: host.repoId, ref: "main" },
    ...((setup || !host.stagingBuild && staging) && { projectSettings: { framework: "astro" } }),
    meta: { ...(setup && { sourceSetup: setup }), ...(staging && revision && { sourceRevision: revision }) }
  }, { refused: `Vercel refused to build ${name}. Check that Vercel’s GitHub app can open ${host.org}/${host.repo}.` });
  if (!deployment || !/^dpl_[a-zA-Z0-9]+$/.test(deployment.id)) unconfirmed();
  const confirmed = deployment.projectId ? deployment : await deploymentDetails(id, deployment.id);
  if (confirmed.projectId !== id) unconfirmed();
  return deployment.id;
}
