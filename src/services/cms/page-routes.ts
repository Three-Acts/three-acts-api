import { CmsError, type CmsRecordValue, type PageRouteManifest } from "../../domains/cms-schema/index.js";
import { siteKey, workspaceEnv } from "../workspaces.js";

function unavailable(): never {
  throw new CmsError("unavailable", "Couldn’t verify this website’s routes. Check the live build and refresh Pages.");
}

function validPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && (value === "/" || /^\/[\w-]+(?:\/[\w-]+)*$/.test(value));
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Accept only static defaults published by this site's API-backed build. Never echo extra fields. */
export function parsePageRoutes(value: unknown, site: string, canonicalOrigin: string): PageRouteManifest {
  if (!record(value) || value.version !== 1 || value.source !== "api" || value.site !== site ||
      value.canonicalOrigin !== canonicalOrigin ||
      typeof value.builtAt !== "string" || !Number.isFinite(Date.parse(value.builtAt)) ||
      new Date(value.builtAt).toISOString() !== value.builtAt ||
      typeof value.titleTemplate !== "string" || !Array.isArray(value.routes) || value.routes.length > 4096) unavailable();

  const seen = new Set<string>();
  const routes = value.routes.map((route: unknown) => {
    if (!record(route) || !validPath(route.path) || seen.has(route.path.toLowerCase()) ||
        typeof route.title !== "string" || !route.title.trim() || typeof route.description !== "string") unavailable();
    seen.add(route.path.toLowerCase());
    return { path: route.path, title: route.title, description: route.description };
  });
  return { routes, titleTemplate: value.titleTemplate, builtAt: value.builtAt, canonicalOrigin };
}

export async function readPageRoutes(): Promise<PageRouteManifest | null> {
  const origin = workspaceEnv("PUBLISH_VERIFY_ORIGIN");
  if (!origin) return null;
  try {
    // This verifier depends on the CMS's guarded DNS lookup. Load it only for discovery.
    const { readLiveMarker, verificationOrigin } = await import("../publishing/revision.js");
    // Always fetch from the serving site, even when published links use a separate brand domain.
    const canonical = verificationOrigin(workspaceEnv("PUBLISH_CANONICAL_ORIGIN") ?? origin);
    return parsePageRoutes(await readLiveMarker(verificationOrigin(origin), "three-acts-pages.json"), siteKey(), canonical.origin);
  } catch {
    unavailable();
  }
}

/** The client may still be displaying the route list from before a rename or retirement. */
export async function requirePageRoute(path: CmsRecordValue | undefined) {
  if (!validPath(path) || !(await readPageRoutes())?.routes.some((route) => route.path === path)) {
    throw new CmsError("validation", "Choose a current website route. Refresh Pages to check the live build.");
  }
}
