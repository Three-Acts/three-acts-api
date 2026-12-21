import { checkLink } from "../agency/providers.js";
import { managedHosting } from "../workspaces.js";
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
  type SiteDeployState,
  type SiteDomain,
  type SiteDomainAction,
  type SitePublishing
} from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { projectHookReady, stagingDestination, productionDestination } from "./targets.js";
import { currentPublication } from "./revision.js";
import { countPublishedContent } from "../cms/service.js";
import { deployHookConfigured, vercelProject, vercelRequest, type VercelFailure } from "../vercel.js";

/**
 * The site's publishing setup, read from and written to its Vercel project:
 * the staging (`*.vercel.app`) address, the custom domains and their DNS,
 * and the latest production build. Credentials come from the site's env only.
 */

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

function requireProject(): { projectId: string } {
  const project = vercelProject();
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
  return domains.filter((domain) => !domain.gitBranch && !domain.customEnvironmentId);
}

async function toSiteDomain(domain: VercelProjectDomain, projectId: string, primary: string | null, now: number): Promise<SiteDomain> {
  const config = await vercel<VercelDomainConfig>(`/v6/domains/${encodeURIComponent(domain.name)}/config`, { params: { projectIdOrName: projectId } }, domain.name).catch(
    // A domain whose config can't be read still lists, as not pointing to Vercel yet.
    (): VercelDomainConfig => ({ misconfigured: true })
  );
  const addedAt = new Date(domain.createdAt ?? now).toISOString();
  // A redirect only works once the domain's DNS points to Vercel too, so it's judged the same way.
  const status = domainStatus({ verified: domain.verified, misconfigured: config.misconfigured, addedAt }, now);
  return {
    name: domain.name,
    primary: domain.name === primary,
    redirectTo: domain.redirect ?? null,
    status,
    records:
      status === "valid"
        ? []
        : dnsRecords({
            name: domain.name,
            apexName: domain.apexName,
            verified: domain.verified,
            misconfigured: config.misconfigured,
            verification: domain.verification,
            recommendedIp: [...(config.recommendedIPv4 ?? [])].sort((a, b) => a.rank - b.rank)[0]?.value[0],
            recommendedCname: [...(config.recommendedCNAME ?? [])].sort((a, b) => a.rank - b.rank)[0]?.value
          }),
    addedAt
  };
}

const links = (domains: VercelProjectDomain[], now: number) =>
  domains.map(({ name, redirect, createdAt }) => ({ name, redirect: redirect ?? null, addedAt: new Date(createdAt ?? now).toISOString() }));

async function stagingAddress(): Promise<string | null> {
  const project = vercelProject("staging");
  const host = managedHosting();
  if (host && project && !await checkLink(host, project.projectId).catch(() => null)) return null;
  if (!project || !projectHookReady("staging")) return null;
  // A disconnected staging project should not prevent checking production.
  return stagingDestination(await listProjectDomains(project.projectId).catch(() => []));
}

async function customDomains(all: VercelProjectDomain[], project: string, now: number) {
  const custom = all.filter(({ name }) => !isVercelAddress(name)).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const primary = primaryDomain(links(custom, now));
  return Promise.all(custom.map((domain) => toSiteDomain(domain, project, primary, now)));
}

/** Check the chosen address again before writing content or firing a hook. */
export async function requireDestination(target: PublishTarget): Promise<string> {
  const project = vercelProject();
  const host = managedHosting();
  if (host && project && target === "production") await checkLink(host, project.projectId);
  const address = target === "staging" ? await stagingAddress()
    : project && productionDestination(await customDomains(await listProjectDomains(project.projectId), project.projectId, Date.now()));
  if (!address) throw new ApiError(409, "destination_unavailable", target === "staging"
    ? "Connect a separate staging project before publishing." : "Connect and verify a custom domain before publishing to production.");
  return address;
}

export async function getPublishing(now = Date.now(), retired?: string): Promise<SitePublishing> {
  const rebuild = deployHookConfigured();
  const project = retired ? requireProject() : vercelProject();
  if (!project) {
    const stagingUrl = await stagingAddress();
    return {
      connected: false, rebuild, stagingUrl, status: "none", lastPublish: null, domains: [],
      ...(stagingUrl ? { prepareDeployment: true, destinations: { staging: stagingUrl, production: null } } : {})
    };
  }

  const host = managedHosting();
  if (host) await checkLink(host, project.projectId);
  const [all, deployments, content, stagingUrl] = await Promise.all([
    listProjectDomains(project.projectId, retired),
    vercel<{ deployments?: VercelDeployment[] }>("/v6/deployments", { params: { projectId: project.projectId, target: "production", limit: "20" } }),
    countPublishedContent(),
    stagingAddress()
  ]);
  const staging = all.find(({ name, redirect }) => isVercelAddress(name) && !redirect);
  const domains = await customDomains(all, project.projectId, now);
  const builds = (deployments.deployments ?? []).map((deployment) => ({ ...deployment, state: (deployment.readyState ?? deployment.state ?? "unknown").toUpperCase() as SiteDeployState }));
  const candidate = builds.find(({ state, ready }) => state === "READY" && ready);
  const publication = await currentPublication(candidate?.uid);
  const live = publication.live ? candidate : undefined;
  const status = stagingStatus(builds);

  return {
    connected: true,
    prepareDeployment: true,
    ...(publication.homepageSource ? { homepageSource: publication.homepageSource } : {}),
    ...(publication.rebuildCanonical ? { rebuildCanonical: publication.rebuildCanonical } : {}),
    rebuild,
    stagingUrl: stagingUrl ?? (staging && !managedHosting() ? `https://${staging.name}` : null),
    destinations: { staging: stagingUrl, production: productionDestination(domains) },
    status: status === "live" && !live ? "none" : status,
    lastPublish: live?.ready && !publication.homepageSource ? { at: new Date(live.ready).toISOString(), ...content } : null,
    domains
  };
}

export async function addDomain(input: unknown): Promise<SitePublishing> {
  const { projectId } = requireProject();
  const host = managedHosting();
  if (host) await checkLink(host, projectId);
  if (typeof input !== "string") throw new CmsError("validation", "Enter a domain, like example.com.");
  const name = normalizeDomainName(input);
  const existing = await listProjectDomains(projectId);
  if (existing.some((domain) => domain.name === name)) throw new CmsError("conflict", `${name} is already one of this site’s domains.`);
  await vercel(`/v10/projects/${encodeURIComponent(projectId)}/domains`, { method: "POST", body: { name } }, name);
  return getPublishing();
}

async function setRedirect(projectId: string, name: string, redirect: string | null) {
  await vercel(`/v9/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(name)}`, { method: "PATCH", body: redirect ? { redirect, redirectStatusCode: 308 } : { redirect: null } }, name);
}

async function findCustomDomain(projectId: string, name: string) {
  const domains = (await listProjectDomains(projectId)).filter((domain) => !isVercelAddress(domain.name));
  if (!domains.some((domain) => domain.name === name)) throw new CmsError("not_found", `${name} isn’t one of this site’s domains.`);
  return domains;
}

export async function domainAction(name: string, action: SiteDomainAction): Promise<SitePublishing> {
  const { projectId } = requireProject();
  const host = managedHosting();
  if (host) await checkLink(host, projectId);
  if (action === "verify") {
    await findCustomDomain(projectId, name);
    // Vercel answers 400 while the records are still missing; the refreshed status says so.
    await vercelRequest(`/v9/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(name)}/verify`, { method: "POST" }).catch(() => undefined);
    return getPublishing();
  }
  const { domains } = await getPublishing();
  const domain = domains.find((candidate) => candidate.name === name);
  if (!domain) throw new CmsError("not_found", `${name} isn’t one of this site’s domains.`);
  if (domain.status !== "valid") throw new CmsError("validation", `${name} doesn’t point to Vercel yet, so it can’t be the primary domain.`);
  // Ordered so each step leaves no loop or chain, even if a later one fails.
  const changes = primaryChanges(domains.map(({ addedAt, name: domainName, redirectTo }) => ({ name: domainName, redirect: redirectTo, addedAt })), name);
  for (const change of changes) await setRedirect(projectId, change.name, change.redirect);
  return getPublishing();
}

export async function removeDomain(name: string): Promise<SitePublishing> {
  const { projectId } = requireProject();
  const host = managedHosting();
  if (host) await checkLink(host, projectId);
  const domains = await findCustomDomain(projectId, name);
  for (const change of removalChanges(links(domains, Date.now()), name)) await setRedirect(projectId, change.name, change.redirect);
  await vercel(`/v9/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(name)}`, { method: "DELETE" }, name);
  return getPublishing(Date.now(), name);
}
