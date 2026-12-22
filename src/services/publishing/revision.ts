import { sharedRevision } from "../cms/shared-store.js";
import { sharedCms } from "../workspaces.js";
import { createHash, randomUUID } from "node:crypto";
import { request } from "node:https";
import { isIP } from "node:net";
import { sharedContentRevision } from "../cms/project-content.js";
import { isPrivateImageHost, publicLookup } from "../cms/service.js";
import { siteFeatures } from "../features.js";
import { ApiError } from "../http.js";
import { getServiceClient } from "../supabase.js";
import { getLiveDeploymentCreatedAt } from "../vercel.js";
import { isHosted, siteKey, workspaceEnv } from "../workspaces.js";

export type PublicationMarker = {
  site: string;
  revision: string;
  featureDigest: string;
  canonicalOrigin?: string;
  sharedContent?: { sourceSite: string; revision: string; journal?: true };
};

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function unavailable(): never {
  throw new ApiError(503, "publication_unavailable", "Check the publication migration and the public verification origin for this site.");
}

/** The URL must come from server configuration or verified project domains. Never accept a destination from an editor or a status query. */
export function verificationOrigin(raw: string | undefined): URL {
  if (!raw) unavailable();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    unavailable();
  }
  if (url.origin !== raw || url.protocol !== "https:" || url.port || isIP(url.hostname.replace(/^\[|\]$/g, "")) || isPrivateImageHost(url.hostname)) {
    unavailable();
  }
  return url;
}

export function verifyDeployments() {
  return isHosted() || Boolean(workspaceEnv("PUBLISH_VERIFY_ORIGIN"));
}

export async function readRevision(): Promise<string | undefined> {
  if (sharedCms()) return sharedRevision();
  const client = getServiceClient();
  if (!client) {
    if (isHosted()) unavailable();
    return undefined;
  }
  const { data, error } = await client.from("cms_publication").select("revision").eq("id", 1)
    .abortSignal(AbortSignal.timeout(3500)).single();
  if (error || typeof data?.revision !== "string" || !uuid.test(data.revision)) unavailable();
  return data.revision;
}

/** SHA-256 of the sorted JSON feature list, shared with the Astro build check. */
export function publicationFeatureDigest(features: readonly string[]) {
  return createHash("sha256").update(JSON.stringify([...features].sort())).digest("hex");
}

export async function publicationMarker(): Promise<PublicationMarker> {
  const revision = await readRevision();
  if (!revision) unavailable();
  const sharedContent = await sharedContentRevision(readRevision);
  const canonical = workspaceEnv("PUBLISH_CANONICAL_ORIGIN") ?? workspaceEnv("PUBLISH_VERIFY_ORIGIN");
  return {
    site: siteKey(), revision, featureDigest: publicationFeatureDigest(siteFeatures()),
    ...(canonical !== undefined ? { canonicalOrigin: verificationOrigin(canonical).origin } : {}),
    ...(sharedContent ? { sharedContent } : {})
  };
}

/** The deploy token covers the requested site and its configured project dependency. */
export function buildRevision(marker: PublicationMarker): string {
  return createHash("sha256").update(JSON.stringify([
    marker.site, marker.revision, marker.featureDigest, marker.canonicalOrigin, marker.sharedContent?.sourceSite, marker.sharedContent?.revision,
    ...(marker.sharedContent?.journal ? ["journal"] : [])
  ])).digest("hex");
}

export async function deploymentRevision(requested: unknown, address?: string): Promise<string> {
  verificationOrigin(address ?? workspaceEnv("PUBLISH_VERIFY_ORIGIN"));
  const current = await publicationMarker();
  // Publishing returns the content UUID, preparation returns the build token.
  // Both refer to the same live data and either can be used once rechecked.
  const token = buildRevision(current);
  if (requested !== undefined && requested !== current.revision && requested !== token) {
    throw new ApiError(409, "publication_changed", "New content was published. Review the latest changes before rebuilding.");
  }
  return token;
}

export async function readLiveMarker(origin: URL, file: "three-acts-publication.json" | "three-acts-staging.json" | "three-acts-pages.json" = "three-acts-publication.json"): Promise<unknown> {
  const maxMarkerBytes = file === "three-acts-pages.json" ? 256 * 1024 : 1024;
  // No redirects or credentials. Resolve only public addresses at connection
  // time and bound a chunked response just as strictly as a declared length.
  const url = new URL("/" + file, origin);
  url.searchParams.set("check", randomUUID());
  const signal = AbortSignal.timeout(3500);
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const req = request(url, {
      method: "GET", lookup: publicLookup, signal, agent: false,
      headers: { accept: "application/json", "cache-control": "no-cache" }
    }, resolve);
    req.on("error", reject);
    req.end();
  });
  try {
    if (response.statusCode !== 200 || !/^application\/json(?:;|$)/i.test(response.headers["content-type"] ?? "") ||
        Number(response.headers["content-length"]) > maxMarkerBytes) return undefined;
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > maxMarkerBytes) return undefined;
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    response.destroy();
  }
}

export function samePublication(value: unknown, current: PublicationMarker): boolean {
  if (!value || typeof value !== "object") return false;
  const marker = value as Partial<PublicationMarker>;
  return marker.site === current.site && marker.revision === current.revision && marker.featureDigest === current.featureDigest &&
    marker.canonicalOrigin === current.canonicalOrigin &&
    marker.sharedContent?.sourceSite === current.sharedContent?.sourceSite &&
    marker.sharedContent?.revision === current.sharedContent?.revision &&
    marker.sharedContent?.journal === current.sharedContent?.journal;
}

/** Compare only after the expected project, aliases and revision have been confirmed. */
export async function inspectPublication(
  id: string | undefined, expected: string | undefined,
  { address, read = publicationMarker, live = getLiveDeploymentCreatedAt, fetchMarker = readLiveMarker }: {
    address?: string;
    read?: typeof publicationMarker;
    live?: typeof getLiveDeploymentCreatedAt;
    fetchMarker?: typeof readLiveMarker;
  } = {}
): Promise<{ since?: string; rebuildCanonical?: string; homepageSource?: "launch" } | undefined> {
  if (!id || !expected || !/^[a-f0-9]{64}$/.test(expected)) return undefined;
  try {
    const origin = verificationOrigin(address ?? workspaceEnv("PUBLISH_VERIFY_ORIGIN"));
    const current = await read();
    if (buildRevision(current) !== expected) return undefined;
    const when = await live({ id, host: origin.hostname });
    if (!when) return undefined;
    const served = await fetchMarker(origin);
    if (samePublication(served, current)) {
      // A build can serve its bundled launch copy before the first CMS publish.
      // Treat this only as display metadata on a verified deployment.
      if (served && typeof served === "object" && "homepageSource" in served && served.homepageSource === "launch") {
        return { since: when, homepageSource: "launch" };
      }
      return { since: when };
    }
    if (current.canonicalOrigin && served && typeof served === "object" &&
        samePublication({ ...served, canonicalOrigin: current.canonicalOrigin }, current)) {
      return { rebuildCanonical: current.canonicalOrigin };
    }
    return undefined;
  } catch {
    // A network error is inconclusive. Source can poll again after alias propagation.
    return undefined;
  }
}

/** A READY build can still be waiting for aliases, rolled back, or stale. */
export async function verifiedLiveSince(...args: Parameters<typeof inspectPublication>): Promise<string | undefined> {
  return (await inspectPublication(...args))?.since;
}

/** Settings opened outside a publish run must also confirm the current revision. */
export async function currentPublication(id: string | undefined, address?: string) {
  if (!verifyDeployments()) return { live: true };
  if (!id) return { live: false };
  try {
    const current = await publicationMarker();
    const result = await inspectPublication(id, buildRevision(current), { address, read: async () => current });
    return { live: Boolean(result?.since), rebuildCanonical: result?.rebuildCanonical, homepageSource: result?.homepageSource };
  } catch {
    return { live: false };
  }
}
