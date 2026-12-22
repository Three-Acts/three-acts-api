import { normalizeDomainName, type PublishTarget, type SiteDomain } from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { getLiveDeploymentCreatedAt, hookFor, projectIdFor } from "../vercel.js";
import { currentAgency, managedHosting, isHosted, siteKey, workspaceEnv } from "../workspaces.js";
import { readLiveMarker, verificationOrigin } from "./revision.js";
import { stagingConfigured } from "./staging.js";

/** Legacy API clients can only omit the target on a site without split publishing. */
export function parseTarget(value: unknown): PublishTarget | undefined {
  if (currentAgency()?.hosting?.[siteKey()] && !managedHosting()) {
    throw new ApiError(409, "destination_unavailable", "Restore the original hosting team before publishing.");
  }
  if (value === "staging" || value === "production") return value;
  if (value === undefined && !managedHosting() && !projectIdFor("staging") && !hookFor("staging") && !stagingConfigured()) return undefined;
  throw new ApiError(400, "invalid_destination", "Choose staging or production before publishing.");
}

function localAddress(target: PublishTarget): string | null {
  if (isHosted()) return null;
  const address = workspaceEnv(target === "staging" ? "LOCAL_STAGING_ORIGIN" : "LOCAL_PRODUCTION_ORIGIN");
  if (!address || !/^http:\/\/127\.0\.0\.1:\d+$/.test(address)) return null;
  return address;
}

/** A deploy hook must belong to the project whose addresses and build IDs we verify. */
export function projectHookReady(target: PublishTarget): boolean {
  const project = projectIdFor(target);
  const host = managedHosting();
  if (host) return Boolean(host.state === "ready" && host.repoId && host.productionId && host.stagingId &&
    host.productionId !== host.stagingId && workspaceEnv("VERCEL_TOKEN") && (target === "production" || stagingConfigured()));
  const hook = hookFor(target);
  if (!project || !hook || !/^prj_[A-Za-z0-9_-]+$/.test(project)) return false;
  if (target === "staging" && (!stagingConfigured() || project === projectIdFor() || hook === hookFor())) return false;
  try {
    const url = new URL(hook);
    if (url.username || url.password) return false;
    if (localAddress(target) && url.hostname === "127.0.0.1" && url.protocol === "http:") return true;
    return url.origin === "https://api.vercel.com" &&
      url.pathname.startsWith("/v1/integrations/deploy/" + encodeURIComponent(project) + "/") &&
      url.pathname.split("/").length === 6 && Boolean(url.pathname.split("/").at(-1));
  } catch {
    return false;
  }
}

/** Only a verified custom domain can change the agency directory and checkout return address. */
export function primaryOrigin(domains: SiteDomain[]): string | null {
  const primary = domains.find((d) => d.primary && !d.redirectTo && d.status === "valid");
  if (!primary) return null;
  try {
    if (normalizeDomainName(primary.name) !== primary.name) return null;
    return verificationOrigin("https://" + primary.name).origin;
  } catch {
    return null;
  }
}

/**
 * Until a site has a valid custom domain, production is the one address
 * provisioning recorded. No other Vercel alias is ever a production address.
 */
function managedAliasAllowed(productionUrl: string | undefined, origin: string, domains: SiteDomain[]): boolean {
  return productionUrl === origin && !domains.some((d) => !d.name.endsWith(".vercel.app") && !d.redirectTo && d.status === "valid");
}

/** A verified, directly serving alias on the independently configured project. */
export function publishingAddress(target: PublishTarget, domains: SiteDomain[], github: boolean): string | null {
  const managed = managedHosting();
  if (target === "staging" && (!stagingConfigured() || projectIdFor("staging") === projectIdFor())) return null;
  if ((managed || !github) && !projectHookReady(target)) return null;
  const primary = domains.find((d) => d.primary && !d.redirectTo && d.status === "valid");
  if (!primary) return null;
  try {
    const alias = /^[a-z0-9][a-z0-9-]*\.vercel\.app$/.test(primary.name);
    const origin = alias ? verificationOrigin("https://" + primary.name).origin : primaryOrigin(domains);
    if (!origin) return null;
    if (target === "production") {
      if (managed && alias && !managedAliasAllowed(managed.productionUrl, origin, domains)) return null;
      const canonical = workspaceEnv("PUBLISH_CANONICAL_ORIGIN");
      if (canonical !== undefined) verificationOrigin(canonical);
      const configured = workspaceEnv("PUBLISH_VERIFY_ORIGIN");
      // The Web release compares the canonical marker before reading content.
      // Keep production gated until the API can issue that marker.
      if (configured === undefined && isHosted() && canonical === undefined) return null;
      if ((configured !== undefined || managed) && verificationOrigin(configured).origin !== origin) return null;
    } else if (managed && (!alias || managed.stagingUrl !== origin || domains.some(d => !d.name.endsWith(".vercel.app")))) {
      return null;
    }
    return localAddress(target) ?? origin;
  } catch {
    return null;
  }
}

/** A successful hook is not proof of which snapshot the staging hostname serves. */
export async function stagingLive(id: string | undefined, revision: unknown, address: string | null): Promise<boolean> {
  if (!id || !address || typeof revision !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(revision)) return false;
  try {
    let marker: unknown;
    if (address === localAddress("staging")) {
      const response = await fetch(address + "/three-acts-staging.json", { redirect: "error", signal: AbortSignal.timeout(2500) });
      if (!response.ok) return false;
      marker = await response.json();
    } else {
      const origin = verificationOrigin(address);
      if (!await getLiveDeploymentCreatedAt({ id, host: origin.hostname }, "staging")) return false;
      marker = await readLiveMarker(origin, "three-acts-staging.json");
    }
    return Boolean(marker && typeof marker === "object" && "site" in marker && "revision" in marker &&
      marker.site === siteKey() && marker.revision === revision);
  } catch {
    return false;
  }
}
