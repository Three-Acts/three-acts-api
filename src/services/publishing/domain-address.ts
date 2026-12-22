import { updateCanonical } from "../agency/providers.js";
import { forbidden, workspaceCapabilities, type Command } from "../../domains/agency/index.js";
import { normalizeDomainName, type SitePublishing } from "../../domains/cms-schema/index.js";
import { mutateAgency } from "../agency/service.js";
import { ApiError } from "../http.js";
import { managedHosting, currentAgency, currentSite, currentWorkspace, workspaceEnv } from "../workspaces.js";
import { verificationOrigin, verifyDeployments } from "./revision.js";
import { primaryOrigin } from "./targets.js";
import { getPublishing } from "./service.js";

function configuredOrigin(setting: string): string | null {
  try {
    return verificationOrigin(workspaceEnv(setting)).origin;
  } catch {
    return null;
  }
}

/** Only domain operators see the dependent settings. Never echo an invalid URL. */
export function domainSettings(): NonNullable<SitePublishing["domainSettings"]> {
  return {
    directory: currentAgency() ? "agency" : "environment",
    siteUrl: currentSite()?.siteUrl ?? null,
    ...(verifyDeployments() && (workspaceEnv("PUBLISH_VERIFY_ORIGIN") !== undefined || !workspaceEnv("PUBLISH_CANONICAL_ORIGIN"))
      ? { verificationOrigin: configuredOrigin("PUBLISH_VERIFY_ORIGIN") } : {}),
    ...(workspaceEnv("PAYMENT_RETURN_ORIGIN") ? { paymentReturnOrigin: configuredOrigin("PAYMENT_RETURN_ORIGIN") } : {}),
    ...(workspaceEnv("PUBLISH_CANONICAL_ORIGIN") !== undefined ? { canonicalOverride: configuredOrigin("PUBLISH_CANONICAL_ORIGIN") } : {})
  };
}

type AddressChange = { key: string; slug: string; previous: string | null; next: string | null };
const changeAddress: Command<AddressChange, void> = (doc, { actorId }, { key, slug, previous, next }) => {
  const workspace = doc.workspaces.find((entry) => entry.key === key);
  const site = workspace?.sites.find((entry) => entry.slug === slug);
  if (!workspace || !site || !workspaceCapabilities(doc, actorId, workspace).manageSites) throw forbidden();
  if ((site.siteUrl ?? null) !== previous) throw new ApiError(409, "conflict", "The website address changed. Check the primary domain again.");
  if (next) site.siteUrl = next;
  else delete site.siteUrl;
};

/** Hosting has already changed. Only a confirmed deletion can clear the stored fallback. */
export async function syncDomainAddress(actorId: string, info: SitePublishing, removed?: string): Promise<SitePublishing> {
  const settings = domainSettings();
  const key = currentWorkspace()?.key;
  const slug = currentSite()?.slug;
  const previous = settings.siteUrl;
  const retired = removed && previous === "https://" + removed && !info.domains.some(({ name }) => name === removed);
  const host = managedHosting();
  const next = primaryOrigin(info.domains) ?? (retired ? host?.productionUrl ?? null : previous);
  if (settings.directory === "agency" && key && slug && next !== previous) {
    try {
      if (host && next) await updateCanonical(host, next);
      await mutateAgency(changeAddress, actorId, { key, slug, previous, next });
      settings.siteUrl = next;
      if (host && next) settings.verificationOrigin = next;
    } catch {
      // A second attempt must re-read the current hosting configuration and permissions.
      settings.syncFailed = true;
    }
  }
  return { ...info, domainSettings: settings };
}

/** A separate confirmation retries the directory write only, never the hosting deletion. */
export async function reconcileAddress(actorId: string, name: string): Promise<SitePublishing> {
  if (!currentAgency() || normalizeDomainName(name) !== name || currentSite()?.siteUrl !== "https://" + name) {
    throw new ApiError(409, "address_changed", "The workspace address changed. Check Publishing again.");
  }
  const info = await getPublishing(Date.now(), name);
  if (info.domains.length) {
    throw new ApiError(409, "domains_changed", "Custom domains have changed. Review the primary domain again.");
  }
  return syncDomainAddress(actorId, info, name);
}
