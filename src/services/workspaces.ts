import { createHmac } from "node:crypto";
import type { SiteFeature } from "../contracts/site-contract.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { VercelRequest } from "@vercel/node";
import { projectKeyForSite, type AgencyDocument, type ProjectView, type SiteConfig, type SiteForms } from "../domains/agency/index.js";
import { ApiError } from "./http.js";

export type Site = { collections?: unknown[]; slug: string; name: string; siteUrl?: string; previewImageUrl?: string; features?: SiteFeature[]; forms?: SiteForms; config?: SiteConfig; shop?: true; archived?: true };
/**
 * `key` is the workspace's immutable identity: environment prefixes, storage
 * paths, the `X-Workspace` header and shop sessions all use it. `slug` is
 * its address in CMS links, which can change when the agency store manages
 * workspaces. Env-configured workspaces have `key === slug`.
 */
export type Workspace = { key: string; slug: string; name: string; members: string[]; sites: Site[] };
type WorkspaceConfig = Omit<Workspace, "sites" | "key"> & Partial<Pick<Site, "siteUrl" | "previewImageUrl">> & { sites?: Site[] };
export type Scope = { editor?: { id: string; sessionVersion?: string }; workspace: Workspace; project: ProjectView; site: Site; agency?: AgencyDocument };

export const MAIN_SITE_SLUG = "main";
export const DEFAULT_WORKSPACE = "default";
const slugFormat = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const context = new AsyncLocalStorage<Scope | undefined>();
const legacy: Workspace = {
  key: DEFAULT_WORKSPACE,
  slug: DEFAULT_WORKSPACE,
  name: "Workspace",
  members: [],
  sites: [{ slug: MAIN_SITE_SLUG, name: "Workspace" }]
};
let cached: { raw: string; hosted: boolean; workspaces: Workspace[] } | undefined;

/** The agency store manages people, roles and workspaces when it's configured. */
export function agencyEnabled(): boolean {
  return Boolean(process.env.AGENCY_SUPABASE_URL || process.env.AGENCY_SUPABASE_SERVICE_ROLE_KEY || process.env.AGENCY_STORE);
}

/**
 * Multi-client mode: on with `CMS_WORKSPACES` or the agency store. Every
 * hosted safety switch (signed sessions, durable shop identities, R2, Vercel
 * project pinning, no shared CDN caching) keys off this, so removing
 * `CMS_WORKSPACES` after the agency store imports it changes nothing.
 */
export function workspacesEnabled(): boolean {
  return Boolean(process.env.CMS_WORKSPACES) || agencyEnabled();
}

export function isHosted(): boolean {
  return Boolean(process.env.VERCEL || process.env.VERCEL_ENV || process.env.NODE_ENV === "production");
}

function isSlug(value: unknown): value is string {
  return typeof value === "string" && value.length <= 48 && slugFormat.test(value);
}

function workspaceWebUrl(value: unknown, hosted: boolean): URL {
  if (typeof value !== "string") throw new Error("invalid workspace URL");

  const url = new URL(value);
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  const localHttp = !hosted && url.protocol === "http:" && loopback;
  if ((url.protocol !== "https:" && !localHttp) || url.username || url.password) throw new Error("invalid workspace URL");
  return url;
}

export function environmentPrefix(workspaceKey: string, siteSlug: string): string {
  const workspace = workspaceKey.replaceAll("-", "_").toUpperCase();
  if (siteSlug === MAIN_SITE_SLUG) return workspaceKey === DEFAULT_WORKSPACE ? "" : `WORKSPACE_${workspace}_`;
  const site = siteSlug.replaceAll("-", "_").toUpperCase();
  // Slugs never produce consecutive underscores, so this cannot overlap a main-site prefix.
  return `WORKSPACE_${workspace}__SITE_${site}_`;
}

function workspaceSites(config: WorkspaceConfig, hosted: boolean): Site[] {
  const mainMetadata = { siteUrl: config.siteUrl, previewImageUrl: config.previewImageUrl };
  const sites = config.sites === undefined
    ? [{ slug: MAIN_SITE_SLUG, name: config.name, ...mainMetadata }]
    : config.sites;

  if (!Array.isArray(sites)) throw new Error("invalid workspace sites");
  const slugs = new Set<string>();
  return sites.map((site) => {
    if (!isSlug(site.slug) || slugs.has(site.slug) || typeof site.name !== "string" || !site.name.trim()) {
      throw new Error("invalid or duplicate site");
    }
    slugs.add(site.slug);
    const main = site.slug === MAIN_SITE_SLUG;
    const siteUrl = main && site.siteUrl === undefined ? mainMetadata.siteUrl : site.siteUrl;
    const previewImageUrl = main && site.previewImageUrl === undefined ? mainMetadata.previewImageUrl : site.previewImageUrl;
    if (siteUrl !== undefined && workspaceWebUrl(siteUrl, hosted).origin !== siteUrl) {
      throw new Error("invalid site origin");
    }
    return {
      slug: site.slug,
      name: site.name,
      siteUrl,
      previewImageUrl: previewImageUrl === undefined ? undefined : workspaceWebUrl(previewImageUrl, hosted).href
    };
  });
}

/**
 * A site's database URL, checked for shape. Throws when hosted and missing,
 * or when only one of the URL and key is set.
 */
export function siteDatabaseOrigin(workspaceKey: string, siteSlug: string, hosted: boolean): string | undefined {
  const prefix = environmentPrefix(workspaceKey, siteSlug);
  const url = process.env[`${prefix}SUPABASE_URL`];
  const key = process.env[`${prefix}SUPABASE_SERVICE_ROLE_KEY`]?.trim();
  if (Boolean(url) !== Boolean(key) || (hosted && !url)) throw new Error("invalid database configuration");
  if (!url) return undefined;
  const database = new URL(url);
  // Neon Data API includes the database name before /rest/v1. Compare
  // origins as before so one endpoint cannot be reused across sites.
  const neonDefault = database.protocol === "https:" && !database.port &&
    /^ep-[a-z0-9-]+\.apirest\.[a-z0-9.-]+\.neon\.tech$/.test(database.hostname) &&
    database.pathname === "/neondb";
  if (
    (database.protocol !== "https:" && (hosted || database.protocol !== "http:")) ||
    database.username || database.password || (database.pathname !== "/" && !neonDefault) || database.search || database.hash
  ) throw new Error("invalid database URL");
  return database.origin;
}

/** Workspaces from `CMS_WORKSPACES`, validated. Also the agency store's import source. */
export function configuredWorkspaces(selected?: { key: string; site: string }): Workspace[] {
  const raw = process.env.CMS_WORKSPACES;
  if (!raw) return [legacy];
  const hosted = isHosted();
  if (!selected && cached?.raw === raw && cached.hosted === hosted) return cached.workspaces;

  try {
    const configured = JSON.parse(raw) as WorkspaceConfig[];
    if (!Array.isArray(configured) || !configured.length) throw new Error("empty registry");
    const slugs = new Set<string>();
    const databases = new Set<string>();
    const serviceKeys = new Set<string>();
    const workspaces = configured.map((workspace) => {
      if (
        !isSlug(workspace.slug) || slugs.has(workspace.slug) ||
        typeof workspace.name !== "string" || !workspace.name.trim() ||
        !Array.isArray(workspace.members) ||
        workspace.members.some((email) => typeof email !== "string" || !email.includes("@"))
      ) {
        throw new Error("invalid workspace");
      }

      const sites = workspaceSites(workspace, hosted);
      for (const site of sites) {
        let origin: string | undefined;
        try {
          origin = siteDatabaseOrigin(workspace.slug, site.slug, hosted);
        } catch (error) {
          // A missing sibling database must not take this site offline. Still
          // check every valid origin and key for accidental sharing.
          if ((selected?.key === workspace.slug && selected.site === site.slug) || (!selected && !hosted)) throw error;
          continue;
        }
        if (origin) {
          const key = process.env[`${environmentPrefix(workspace.slug, site.slug)}SUPABASE_SERVICE_ROLE_KEY`]?.trim() ?? "";
          if (databases.has(origin) || (hosted && serviceKeys.has(key))) throw new Error("database is shared");
          databases.add(origin);
          serviceKeys.add(key);
        }
      }

      slugs.add(workspace.slug);
      return {
        key: workspace.slug,
        slug: workspace.slug,
        name: workspace.name,
        members: workspace.members.map((email) => email.trim().toLowerCase()),
        sites
      };
    });
    if (!selected) cached = { raw, hosted, workspaces };
    return workspaces;
  } catch {
    throw new ApiError(503, "workspaces_unconfigured", "Check the server's workspace, database, and site configuration.");
  }
}

export function sharedCms() {
  return process.env.SOURCE_SHARED_CMS === "1";
}

export function requestScope() {
  const scope = context.getStore();
  if (!scope) throw new ApiError(400, "workspace_required", "Select a website.");
  return scope;
}

export function currentWorkspace(): Workspace | undefined {
  return context.getStore()?.workspace;
}

export function currentProject(): ProjectView | undefined {
  return context.getStore()?.project;
}

export function currentSite(): Site | undefined {
  return context.getStore()?.site;
}

/** The agency document the current request was resolved against, when the agency store is on. */
export function currentAgency(): AgencyDocument | undefined {
  return context.getStore()?.agency;
}

/** Identifies the selected site for caches, data directories and rate limits. Uses the immutable workspace key. */
export function siteKey(): string {
  return `${currentWorkspace()?.key ?? DEFAULT_WORKSPACE}/${currentSite()?.slug ?? MAIN_SITE_SLUG}`;
}

export function managedHosting() {
  const host = sharedCms() ? currentAgency()?.hosting?.[siteKey()] : undefined;
  if (!host || host.team !== process.env.SOURCE_VERCEL_TEAM_ID || host.org !== process.env.SOURCE_GITHUB_ORG) return;
  return host;
}

export function buildCredential(identity: string, project: string) {
  const root = process.env.SOURCE_STAGING_KEY;
  if (!root || root.length < 32) return;
  return createHmac("sha256", root).update(identity + ":" + project).digest("hex");
}

/** Signs payment messages between the API and a managed site's production website. */
export function paymentCredential(site: string, productionId: string) {
  return buildCredential(site + "/payments", productionId);
}

/** A site's own setting: saved in Source first, then its environment. */
export function siteEnv(workspaceKey: string, site: Pick<Site, "slug" | "config">, name: string): string | undefined {
  if (name === "SHOP_PRICING" && site.config?.shop) return JSON.stringify(site.config.shop);
  return process.env[environmentPrefix(workspaceKey, site.slug) + name];
}

/** Main sites preserve legacy settings. Additional sites have independent credentials and deploy hooks. */
export function workspaceEnv(name: string): string | undefined {
  const binding = managedHosting();
  if (!binding && currentAgency()?.hosting?.[siteKey()] && /^(VERCEL_|STAGING_CONTENT_SECRET|PAYMENT_SITE_SECRET|PUBLISH_VERIFY_ORIGIN)/.test(name)) return;
  if (binding) {
    switch (name) {
      case "VERCEL_API_BASE": return "https://api.vercel.com";
      case "VERCEL_TOKEN": return binding.state === "ready" ? process.env.SOURCE_VERCEL_TOKEN : undefined;
      case "VERCEL_TEAM_ID": return binding.team;
      case "VERCEL_PROJECT_ID": return binding.productionId;
      case "VERCEL_STAGING_PROJECT_ID": return binding.stagingId;
      case "STAGING_CONTENT_SECRET": return binding.stagingId && buildCredential(siteKey(), binding.stagingId);
      case "PAYMENT_SITE_SECRET": return binding.productionId && paymentCredential(siteKey(), binding.productionId);
      case "PUBLISH_VERIFY_ORIGIN": return currentSite()?.siteUrl ?? binding.productionUrl;
      case "VERCEL_DEPLOY_HOOK_URL":
      case "VERCEL_STAGING_DEPLOY_HOOK_URL": return undefined;
    }
  }
  return siteEnv(currentWorkspace()?.key ?? DEFAULT_WORKSPACE, currentSite() ?? { slug: MAIN_SITE_SLUG }, name);
}

/** `CMS_WORKSPACES` membership. The agency store answers this itself when it's on. */
export function editorWorkspaces(email: string) {
  return configuredWorkspaces(currentWorkspace() ? { key: currentWorkspace()!.key, site: currentSite()!.slug } : undefined)
    .filter((workspace) => !workspacesEnabled() || workspace.members.includes(email.toLowerCase()))
    .map(({ slug, name, sites }) => ({
      key: slug, slug, name,
      projects: sites.map((site): ProjectView => ({ key: site.slug, name: site.name, legacy: true })),
      sites: sites.map((site) => ({ ...site, projectKey: projectKeyForSite(site) }))
    }));
}

export function requireWorkspace(): Workspace {
  const workspace = currentWorkspace();
  if (!workspace) throw new ApiError(400, "workspace_required", "Select a client workspace.");
  return workspace;
}

/**
 * Runs for an archived site, which no request can select. Only for the check of
 * its payments before the workspace is deleted.
 */
export function withArchivedSite<T>(workspaceKey: string, site: Site, run: () => T): T {
  return context.run({
    workspace: { key: workspaceKey, slug: workspaceKey, name: workspaceKey, members: [], sites: [site] },
    project: { key: site.slug, name: site.name, legacy: true }, site
  }, run);
}

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function withWorkspace<T>(
  request: Pick<VercelRequest, "headers">,
  required: boolean,
  run: () => T | Promise<T>,
  fresh = false
): T | Promise<T> {
  if (isHosted() && !workspacesEnabled()) {
    throw new ApiError(503, "workspaces_unconfigured", "Hosted platform routes require a registered workspace.");
  }
  const workspaceKey = header(request.headers["x-workspace"]);
  const siteSlug = header(request.headers["x-site"]);
  if (workspaceKey === undefined && siteSlug === undefined && !required) {
    return context.run(undefined, run);
  }
  if (workspaceKey === undefined && workspacesEnabled()) {
    throw new ApiError(400, "workspace_required", "Select a client workspace.");
  }

  if (agencyEnabled()) {
    // Loaded on demand: most deployments without the agency store never need it.
    return import("./agency/service.js")
      .then(({ resolveAgencyScope }) => resolveAgencyScope(workspaceKey ?? DEFAULT_WORKSPACE, siteSlug ?? MAIN_SITE_SLUG, fresh || Boolean(request.headers.authorization)))
      .then((scope) => context.run(scope, run));
  }

  const workspace = configuredWorkspaces({ key: workspaceKey ?? DEFAULT_WORKSPACE, site: siteSlug ?? MAIN_SITE_SLUG }).find((candidate) => candidate.key === (workspaceKey ?? DEFAULT_WORKSPACE));
  if (!workspace) throw new ApiError(404, "workspace_not_found", "Workspace not found.");

  const site = workspace.sites.find((candidate) => candidate.slug === (siteSlug ?? MAIN_SITE_SLUG));
  if (!site) throw new ApiError(404, "site_not_found", "Site not found in this workspace.");

  const project: ProjectView = { key: site.slug, name: site.name, legacy: true };
  return context.run({ workspace, project, site }, run);
}
