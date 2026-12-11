import { CmsError } from "./errors.js";
import type { SiteDeployState, SiteDnsRecord, SiteDomainStatus, SiteStagingStatus } from "./types.js";

/**
 * The publishing rules the API (against Vercel) and the mock backend share, so
 * a domain reads the same wherever it comes from.
 */

/** A new domain reads as "Waiting for DNS" this long before it reads as invalid. */
export const DOMAIN_PENDING_MS = 60 * 60 * 1000;

/** Vercel's defaults when its domain config doesn't recommend a value. */
export const VERCEL_APEX_IP = "76.76.21.21";
export const VERCEL_CNAME = "cname.vercel-dns.com";

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * A domain as typed ("https://Shop.Example.com/", "example.com.") to the bare
 * host Vercel expects, or a validation error that says what's wrong.
 */
export function normalizeDomainName(input: string): string {
  const host = input
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/\.$/, "");
  if (!host) throw new CmsError("validation", "Enter a domain, like example.com.");
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label)) || !/^[a-z]{2,63}$/.test(labels[labels.length - 1])) {
    throw new CmsError("validation", `“${input.trim()}” isn’t a domain. Enter one like example.com.`);
  }
  if (host.endsWith(".vercel.app")) {
    throw new CmsError("validation", "Vercel addresses are the staging address. Add a domain you own instead.");
  }
  return host;
}

/** Valid once Vercel has verified the domain and its DNS points to Vercel; until then pending for a while, then invalid. */
export function domainStatus(domain: { verified: boolean; misconfigured: boolean; addedAt: string }, now = Date.now()): SiteDomainStatus {
  if (domain.verified && !domain.misconfigured) return "valid";
  return now - Date.parse(domain.addedAt) < DOMAIN_PENDING_MS ? "pending" : "invalid";
}

export type DomainDnsInput = {
  name: string;
  /** The registrable domain (`example.com` for `shop.example.com`). */
  apexName: string;
  verified: boolean;
  misconfigured: boolean;
  /** Ownership checks Vercel asks for, usually a TXT record on `_vercel`. */
  verification?: Array<{ type: string; domain: string; value: string }>;
  recommendedIp?: string;
  recommendedCname?: string;
};

/**
 * The records to add at the domain provider: an A record for an apex domain,
 * a CNAME for a subdomain, and any ownership TXT records Vercel asks for.
 */
export function dnsRecords(domain: DomainDnsInput): SiteDnsRecord[] {
  const records: SiteDnsRecord[] = [];
  if (domain.misconfigured) {
    records.push(
      domain.name === domain.apexName
        ? { type: "A", name: "@", value: domain.recommendedIp ?? VERCEL_APEX_IP }
        : { type: "CNAME", name: relativeName(domain.name, domain.apexName), value: (domain.recommendedCname ?? VERCEL_CNAME).replace(/\.$/, "") }
    );
  }
  if (!domain.verified) {
    for (const check of domain.verification ?? []) {
      if (check.type.toUpperCase() !== "TXT") continue;
      records.push({ type: "TXT", name: relativeName(check.domain, domain.apexName), value: check.value });
    }
  }
  return records;
}

function relativeName(host: string, apexName: string): string {
  if (host === apexName) return "@";
  return host.endsWith(`.${apexName}`) ? host.slice(0, -(apexName.length + 1)) : host;
}

export type DomainLink = { name: string; redirect: string | null; addedAt: string };

/**
 * The site's primary domain: of the domains that serve the site (no
 * redirect), the one most others redirect to, then the oldest. Null when
 * every domain redirects or there are none.
 */
export function primaryDomain(domains: readonly DomainLink[]): string | null {
  const serving = domains.filter(({ redirect }) => !redirect);
  if (serving.length === 0) return null;
  const inbound = (name: string) => domains.filter(({ redirect }) => redirect === name).length;
  return [...serving].sort((a, b) => inbound(b.name) - inbound(a.name) || Date.parse(a.addedAt) - Date.parse(b.addedAt) || a.name.localeCompare(b.name))[0].name;
}

/**
 * The redirect changes that make `name` the primary domain: it stops
 * redirecting, and the old primary and everything that redirected to it now
 * redirect to `name`. Domains serving on their own are left alone.
 */
export function primaryChanges(domains: readonly DomainLink[], name: string): Array<{ name: string; redirect: string | null }> {
  const target = domains.find((domain) => domain.name === name);
  if (!target) throw new CmsError("not_found", `${name} isn’t one of this site’s domains.`);
  const current = primaryDomain(domains);
  if (current === name) return [];
  // In this order, every step leaves no loop or chain, so a failure part-way
  // leaves a working setup: the target serves first, then the domains that
  // redirected to the old primary move, then the old primary itself.
  const changes: Array<{ name: string; redirect: string | null }> = [];
  if (target.redirect) changes.push({ name, redirect: null });
  if (current) {
    for (const domain of domains) {
      if (domain.name !== name && domain.redirect === current) changes.push({ name: domain.name, redirect: name });
    }
    changes.push({ name: current, redirect: name });
  }
  return changes;
}

/**
 * Before a domain is removed, the domains redirecting to it redirect to the
 * oldest of them instead, which serves the site (it becomes the primary when
 * the removed domain was). The new target is changed first, so no step chains.
 */
export function removalChanges(domains: readonly DomainLink[], name: string): Array<{ name: string; redirect: string | null }> {
  const inbound = domains
    .filter((domain) => domain.redirect === name)
    .sort((a, b) => Date.parse(a.addedAt) - Date.parse(b.addedAt) || a.name.localeCompare(b.name));
  if (inbound.length === 0) return [];
  const [next, ...rest] = inbound;
  return [{ name: next.name, redirect: null }, ...rest.map((domain) => ({ name: domain.name, redirect: next.name }))];
}

const BUILDING_STATES = new Set<SiteDeployState>(["QUEUED", "INITIALIZING", "BUILDING", "pending"]);

/** The staging status from production deployments, newest first. */
export function stagingStatus(deployments: ReadonlyArray<{ state: SiteDeployState }>): SiteStagingStatus {
  const latest = deployments[0];
  if (!latest) return "none";
  if (BUILDING_STATES.has(latest.state)) return "building";
  if (latest.state === "READY") return "live";
  if (latest.state === "ERROR" || latest.state === "CANCELED") return "failed";
  return deployments.some(({ state }) => state === "READY") ? "live" : "none";
}
