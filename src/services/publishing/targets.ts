import { normalizeDomainName, type PublishTarget, type SiteDomain } from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { getLiveDeploymentCreatedAt, hookFor, projectIdFor } from "../vercel.js";
import { isHosted, siteKey, workspaceEnv } from "../workspaces.js";
import { readLiveMarker, verificationOrigin } from "./revision.js";
import { stagingConfigured } from "./staging.js";

/** Legacy API clients can only omit the target on a site without split publishing. */
export function parseTarget(value: unknown): PublishTarget | undefined {
  if (value === "staging" || value === "production") return value;
  if (value === undefined && !projectIdFor("staging") && !hookFor("staging") && !stagingConfigured()) return undefined;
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

/** A verified, directly serving alias on the independently configured project. */
export function publishingAddress(target: PublishTarget, domains: SiteDomain[], github: boolean): string | null {
  if (target === "staging" && (!stagingConfigured() || projectIdFor("staging") === projectIdFor())) return null;
  if (!github && !projectHookReady(target)) return null;
  const primary = domains.find((d) => d.primary && !d.redirectTo && d.status === "valid");
  if (!primary) return null;
  try {
    const host = primary.name;
    if (!/^[a-z0-9][a-z0-9-]*\.vercel\.app$/.test(host) && normalizeDomainName(host) !== host) return null;
    return localAddress(target) ?? verificationOrigin("https://" + host).origin;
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
