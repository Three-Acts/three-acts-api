import { checkLink } from "../agency/providers.js";
import { currentSite, managedHosting, sharedCms } from "../workspaces.js";
import { createHash } from "node:crypto";
import {
  CmsError,
  dnsRecords,
  domainStatus,
  normalizeDomainName,
  primaryChanges,
  primaryDomain,
  removalChanges,
  stagingStatus,
  type PublishTarget,
  type PublishingEnvironment,
  type SiteDeployState,
  type SiteDomain,
  type SiteDomainAction,
  type SitePublishing
} from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { publishingAddress } from "./targets.js";
import { changeProjectBranch, githubBranches, readProjectGit } from "./git.js";
import { currentPublication } from "./revision.js";
import { countPublishedContent } from "../cms/service.js";
import { deployHookConfigured, vercelProject, vercelRequest, type VercelFailure } from "../vercel.js";

type VercelProjectDomain = {
  name: string;
  apexName: string;
  redirect?: string | null;
  verified: boolean;
  verification?: Array<{ type: string; domain: string; value: string }>;
  createdAt?: number;
  /** Set on domains that serve a git branch or a custom environment, not production. */
  gitBranch?: string | null;
  customEnvironmentId?: string | null;
};

type VercelDomainConfig = {
  misconfigured: boolean;
  recommendedIPv4?: Array<{ rank: number; value: string[] }>;
  recommendedCNAME?: Array<{ rank: number; value: string }>;
};

type VercelDeployment = { uid?: string; state?: string; readyState?: string; ready?: number; createdAt?: number };

const isVercelAddress = (name: string) => name.endsWith(".vercel.app");

/** Vercel's refusals in the CMS's words. */
function toCmsError(failure: unknown, domain?: string): CmsError {
  const { status, code, message } = (failure ?? {}) as Partial<VercelFailure>;
  if (status === 409 || code === "domain_already_in_use" || code === "domain_taken") {
    return new CmsError("conflict", `${domain ?? "That domain"} is already used by another Vercel project. Remove it there first.`);
  }
  if (status === 400) return new CmsError("validation", message ?? "Vercel refused that change.");
  if (status === 404) return new CmsError("not_found", domain ? `${domain} isn’t on this site’s Vercel project.` : "The site’s Vercel project wasn’t found.");
  if (status === 401 || status === 403) return new CmsError("forbidden", "Vercel refused the request. Ask your agency to check the site’s Vercel token.");
  return new CmsError("unavailable", "Vercel didn’t respond. Try again in a moment.");
}

async function vercel<T>(path: string, init?: Parameters<typeof vercelRequest>[1], domain?: string): Promise<T> {
  try {
    return await vercelRequest<T>(path, init);
  } catch (failure) {
    throw toCmsError(failure, domain);
  }
}

function siteProject(target: PublishTarget) {
  const project = vercelProject(target);
  if (!project || !/^prj_[A-Za-z0-9_-]+$/.test(project.projectId)) return null;
  if (target === "staging" && project.projectId === vercelProject()?.projectId) return null;
  return project;
}

function requireProject(target: PublishTarget): { projectId: string } {
  const project = siteProject(target);
  if (!project) throw new CmsError("unavailable", "This site isn’t connected to a Vercel project yet. Ask your agency to finish setup.");
  return project;
}

/** The project's production domains. Domains for a git branch or a custom environment are left alone. */
async function listProjectDomains(projectId: string, retired?: string): Promise<VercelProjectDomain[]> {
  const { domains, pagination } = await vercel<{ domains?: VercelProjectDomain[]; pagination?: { next?: number | null } }>(
    `/v9/projects/${encodeURIComponent(projectId)}/domains`, { params: { limit: "100" } });
  if (!Array.isArray(domains) || domains.some((domain) => !domain?.name || typeof domain.name !== "string")) {
    throw new CmsError("unavailable", "The hosting domain list couldn’t be confirmed.");
  }
  // An incomplete list, including a branch alias filtered out below, cannot prove absence.
  if (retired && (pagination?.next != null || domains.length >= 100 || domains.some(({ name }) => name.toLowerCase() === retired))) {
    throw new CmsError("validation", "The domain may still be connected. Check hosting before clearing the address.");
  }
  if (pagination?.next != null || domains.length >= 100) throw new CmsError("unavailable", "Couldn’t read the full set of Vercel domains.");
  return domains.filter((domain) => !domain.gitBranch && !domain.customEnvironmentId && !domain.name.startsWith("*."));
}

async function toSiteDomain(domain: VercelProjectDomain, projectId: string, now: number): Promise<SiteDomain> {
  const config: VercelDomainConfig = isVercelAddress(domain.name) ? { misconfigured: false } : await vercel<VercelDomainConfig>(`/v6/domains/${encodeURIComponent(domain.name)}/config`, { params: { projectIdOrName: projectId } }, domain.name).catch(
    // A domain whose config can't be read still lists, as not pointing to Vercel yet.
    (): VercelDomainConfig => ({ misconfigured: true })
  );
  const addedAt = new Date(domain.createdAt ?? now).toISOString();
  // A redirect only works once the domain's DNS points to Vercel too, so it's judged the same way.
  const status = domainStatus({ verified: domain.verified, misconfigured: config.misconfigured !== false, addedAt }, now);
  return {
    name: domain.name,
    primary: false,
    redirectTo: domain.redirect ?? null,
    status,
    records:
      status === "valid"
        ? []
        : dnsRecords({
            name: domain.name,
            apexName: domain.apexName,
            verified: domain.verified,
            misconfigured: config.misconfigured !== false,
            verification: domain.verification,
            recommendedIps: [...(config.recommendedIPv4 ?? [])].sort((a, b) => a.rank - b.rank)[0]?.value,
            recommendedCname: [...(config.recommendedCNAME ?? [])].sort((a, b) => a.rank - b.rank)[0]?.value
          }),
    addedAt
  };
}

const links = (domains: VercelProjectDomain[], now: number) =>
  domains.map(({ name, redirect, createdAt }) => ({ name, redirect: redirect ?? null, addedAt: new Date(createdAt ?? now).toISOString() }));

function addressIssue(target: PublishTarget, primary: string | null): string {
  if (!primary) return "Connect a verified domain.";
  // A domain that just became valid isn't the website's address until an administrator confirms it.
  if (target === "production" && managedHosting()?.state === "ready" && !isVercelAddress(primary) && currentSite()?.siteUrl !== "https://" + primary) {
    return `${primary} is ready. Check it in the domain settings to make it the website’s address.`;
  }
  return "Finish deployment setup for this project.";
}

/** Prefer the serving custom domain, unless redirects explicitly point at a managed alias. */
async function environment(target: PublishTarget, now = Date.now(), retired?: string) {
  const { projectId } = requireProject(target);
  const managed = managedHosting();
  const git = managed ? {
    name: await checkLink(managed, projectId), repository: managed.org + "/" + managed.repo, branch: "main", repoId: managed.repoId
  } : await readProjectGit(projectId);
  const all = await listProjectDomains(projectId, retired);
  const domains = await Promise.all(all.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    .map((domain) => toSiteDomain(domain, projectId, now)));
  const candidates = links(all, now).filter((entry, index) => entry.redirect || domains[index].status === "valid");
  let primary: string | null;
  if (managed) {
    // Provisioning binds each target to one alias. Production uses its alias
    // only until a custom domain is ready to serve the site.
    const bound = target === "staging" ? managed.stagingUrl : managed.productionUrl;
    const alias = candidates.find(({ name, redirect }) => !redirect && bound === "https://" + name)?.name ?? null;
    const custom = target === "staging" ? null : primaryDomain(candidates.filter(({ name }) => !isVercelAddress(name)));
    primary = custom ?? alias;
  } else {
    primary = primaryDomain(candidates.filter(({ name, redirect }) =>
      redirect || !isVercelAddress(name) || candidates.some((other) => other.redirect === name))) ?? primaryDomain(candidates);
  }
  for (const domain of domains) domain.primary = domain.name === primary;
  const address = publishingAddress(target, domains, Boolean(git));
  const version = createHash("sha256").update(JSON.stringify([projectId, git, primary, address])).digest("hex");
  const settings: PublishingEnvironment = {
    domains, branch: git?.branch ?? null, repository: git?.repository ?? null, version,
    ...(managed && { managed: true as const }),
    ...(!address ? { issue: addressIssue(target, primary) } : {})
  };
  return { projectId, address, settings, git };
}

/** Guard both the content mutation and the build with the setup reviewed in Source. */
export async function requireEnvironment(target: PublishTarget, version?: unknown) {
  if (!siteProject(target)) throw new ApiError(409, "destination_unavailable", "Connect the publishing project first.");
  const current = await environment(target).catch(error => {
    if (target === "staging" && managedHosting()) throw new ApiError(409, "destination_unavailable", "Check the staging project connection.");
    throw error;
  });
  if (!current.address) throw new ApiError(409, "destination_unavailable", current.settings.issue ?? "Check the publishing setup.");
  if (version !== undefined && version !== current.settings.version) {
    throw new CmsError("conflict", "The publishing destination changed. Refresh and review it again.");
  }
  return { address: current.address, git: current.git };
}

export async function requireDestination(target: PublishTarget, version?: unknown) {
  return (await requireEnvironment(target, version)).address;
}

export async function branches(target: PublishTarget) {
  const { projectId } = requireProject(target);
  const managed = managedHosting();
  if (managed) {
    await checkLink(managed, projectId);
    return ["main"];
  }
  return githubBranches(await readProjectGit(projectId));
}

export async function setBranch(target: PublishTarget, branch: unknown, version: unknown) {
  if (managedHosting()) throw new CmsError("validation", "Source-managed projects always deploy from main.");
  if (typeof branch !== "string" || !branch || typeof version !== "string") throw new CmsError("validation", "Choose a GitHub branch.");
  const { projectId, git, settings } = await environment(target);
  if (!git) throw new CmsError("validation", "Connect this Vercel project to GitHub first.");
  if (settings.version !== version) throw new CmsError("conflict", "The project changed. Refresh and select the branch again.");
  if (branch !== git.branch) await changeProjectBranch(projectId, git, branch);
  const next = await getPublishing();
  if (next.environments?.[target]?.branch !== branch) throw new CmsError("conflict", "Vercel hasn’t confirmed this branch. Refresh to check again.");
  return next;
}

async function readEnvironment(target: PublishTarget, now: number, retired?: string) {
  // Absence must be proved from a complete response, never from a failed read.
  if (retired) return environment(target, now, retired);
  if (!siteProject(target)) return null;
  // An unavailable project must not prevent publishing the other environment.
  try {
    return await environment(target, now);
  } catch {
    return { address: null, settings: {
      ...(managedHosting() && { managed: true as const }),
      domains: [], branch: null, repository: null, version: "", issue: "Couldn’t read this Vercel project. Refresh to try again."
    } satisfies PublishingEnvironment };
  }
}

export async function getPublishing(now = Date.now(), retired?: string, retiredTarget: PublishTarget = "production"): Promise<SitePublishing> {
  const project = siteProject("production");
  const [stage, production, deployments, content] = await Promise.all([
    readEnvironment("staging", now, retiredTarget === "staging" ? retired : undefined),
    readEnvironment("production", now, retiredTarget === "production" ? retired : undefined),
    project ? vercel<{ deployments?: VercelDeployment[] }>("/v6/deployments", {
      params: { projectId: project.projectId, target: "production", limit: "20" }
    }).catch(() => null) : null,
    project ? countPublishedContent() : null
  ]);
  const builds = (deployments?.deployments ?? []).map((deployment) => ({
    ...deployment, state: (deployment.readyState ?? deployment.state ?? "unknown").toUpperCase() as SiteDeployState
  }));
  const candidate = builds.find(({ state, ready }) => state === "READY" && ready);
  const publication = await currentPublication(production?.settings.version ? candidate?.uid : undefined, production?.address ?? undefined);
  const live = publication.live ? candidate : undefined;
  const status = stagingStatus(builds);
  const domains = production?.settings.domains ?? [];
  const stagingUrl = stage?.address ?? null;
  const scheduling = !sharedCms() && (stagingUrl || production?.address) && (await import("./schedules.js")).schedulingConfigured();
  return {
    connected: Boolean(project),
    ...(scheduling && { scheduling: true as const }),
    ...(publication.homepageSource ? { homepageSource: publication.homepageSource } : {}),
    ...(publication.rebuildCanonical ? { rebuildCanonical: publication.rebuildCanonical } : {}),
    rebuild: Boolean(production?.address || deployHookConfigured()),
    stagingUrl,
    ...(stage || production ? {
      prepareDeployment: true,
      destinations: { staging: stagingUrl, production: production?.address ?? null },
      environments: { ...(stage && { staging: stage.settings }), ...(production && { production: production.settings }) }
    } : {}),
    status: status === "live" && !live ? "none" : status,
    lastPublish: live?.ready && content && !publication.homepageSource ? { at: new Date(live.ready).toISOString(), ...content } : null,
    domains: domains.filter(({ name }) => !isVercelAddress(name))
  };
}

async function domainProject(target: PublishTarget) {
  const { projectId } = requireProject(target);
  const managed = managedHosting();
  if (managed) {
    if (target === "staging") throw new CmsError("validation", "Source manages this staging address.");
    await checkLink(managed, projectId);
  }
  return projectId;
}

export async function addDomain(input: unknown, target: PublishTarget = "production"): Promise<SitePublishing> {
  const projectId = await domainProject(target);
  if (typeof input !== "string") throw new CmsError("validation", "Enter a domain, like example.com.");
  const name = normalizeDomainName(input);
  const existing = await listProjectDomains(projectId);
  if (existing.some((domain) => domain.name === name)) throw new CmsError("conflict", `${name} is already one of this site’s domains.`);
  const added = await vercel<VercelProjectDomain>(`/v10/projects/${encodeURIComponent(projectId)}/domains`, { method: "POST", body: { name } }, name);
  const next = await getPublishing();
  const domain = next.environments?.[target]?.domains.find((entry) => entry.name === name);
  if (!domain) throw new CmsError("unavailable", "Refresh to check whether Vercel added this domain before trying again.");
  // The initial add can include an ownership challenge before it appears in the list.
  if (added.name === name && !added.verified && added.verification && domain.status !== "valid" &&
      !domain.records.some((record) => record.type === "TXT")) {
    domain.records.push(...dnsRecords({ ...added, misconfigured: false }));
  }
  return next;
}

async function setRedirect(projectId: string, name: string, redirect: string | null) {
  await vercel(`/v9/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(name)}`, { method: "PATCH", body: redirect ? { redirect, redirectStatusCode: 308 } : { redirect: null } }, name);
}

async function findCustomDomain(projectId: string, name: string) {
  const domains = await listProjectDomains(projectId);
  if (isVercelAddress(name) || !domains.some((domain) => domain.name === name)) throw new CmsError("not_found", `${name} isn’t one of this site’s custom domains.`);
  return managedHosting() ? domains.filter(domain => !isVercelAddress(domain.name)) : domains;
}

export async function domainAction(name: string, action: SiteDomainAction, target: PublishTarget = "production"): Promise<SitePublishing> {
  const projectId = await domainProject(target);
  if (action === "verify") {
    await findCustomDomain(projectId, name);
    await vercelRequest(`/v9/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(name)}/verify`, { method: "POST" }).catch((error: VercelFailure) => {
      if (error.status !== 400) throw toCmsError(error, name);
    });
    return getPublishing();
  }
  const { settings } = await environment(target);
  const domains = settings.managed ? settings.domains.filter(domain => !isVercelAddress(domain.name)) : settings.domains;
  const domain = domains.find((candidate) => candidate.name === name);
  if (!domain) throw new CmsError("not_found", `${name} isn’t one of this site’s domains.`);
  if (domain.status !== "valid") throw new CmsError("validation", `${name} doesn’t point to Vercel yet, so it can’t be the primary domain.`);
  const current = domains.find((entry) => entry.primary)?.name ?? null;
  const entries = domains.map((entry) => ({ name: entry.name, redirect: entry.redirectTo, addedAt: entry.addedAt }));
  for (const change of primaryChanges(entries, name, current)) await setRedirect(projectId, change.name, change.redirect);
  const next = await getPublishing();
  if (!next.environments?.[target]?.domains.some((entry) => entry.name === name && entry.primary)) {
    throw new CmsError("conflict", "Vercel hasn’t confirmed the new address. Refresh to check again.");
  }
  return next;
}

export async function removeDomain(name: string, target: PublishTarget = "production"): Promise<SitePublishing> {
  const projectId = await domainProject(target);
  const domains = await findCustomDomain(projectId, name);
  for (const change of removalChanges(links(domains, Date.now()), name)) await setRedirect(projectId, change.name, change.redirect);
  await vercel(`/v9/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(name)}`, { method: "DELETE" }, name);
  return getPublishing(Date.now(), name, target);
}
