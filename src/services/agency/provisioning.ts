import { randomUUID } from "node:crypto";
import {
  conflict, createSite, duplicateSite, forbidden, invalid, isAgencyAdmin, isAgencyError, requireSlug, workspaceCapabilities,
  type AgencyDocument, type Command, type SiteHosting, type WorkspaceView
} from "../../domains/agency/index.js";
import { inheritedSiteFeatures } from "../features.js";
import {
  HostingError, RejectedWrite, recoverBuild, recoverProject, recoverRepository, requireNoProject, requireNoRepository,
  configureProject, createProject, deployGit, freeNames, generate, managedSites, policy, repositoryReady, verifyTemplate
} from "./providers.js";
import { writeInitialSiteSettings } from "../cms/initial-settings.js";
import { managedBucketName } from "../cms/site-buckets.js";
import { mutateAgency, queryAgency } from "./service.js";
import { copyShopFeatures } from "./site-features.js";

type Request = { doc: AgencyDocument; person: { id: string }; body: Record<string, unknown>; params: Record<string, string> };

function authorize(doc: AgencyDocument, actor: string, key: string) {
  const workspace = doc.workspaces.find(w => w.key === key);
  if (!workspace || !isAgencyAdmin(doc, actor) || !workspaceCapabilities(doc, actor, workspace).manageSites) {
    throw forbidden("An agency administrator must set up hosting.");
  }
  return workspace;
}

// Do not spread the internal binding into directory views.
export function hostingView(doc: AgencyDocument, actor: string, view: WorkspaceView): WorkspaceView {
  if (!managedSites() || !view.capabilities.manageSites) return view;
  const admin = isAgencyAdmin(doc, actor);
  const setup = { allowed: admin, org: process.env.SOURCE_GITHUB_ORG, visibility: process.env.SOURCE_REPO_VISIBILITY };
  return Object.assign({}, view, { setup, sites: view.sites.map(site => {
    const h = doc.hosting?.[view.key + "/" + site.slug];
    if (!h || !admin) return site;
    const hosting = {
      state: h.state === "working" && (h.expires ?? 0) <= Date.now() ? "failed" : h.state, step: h.step,
      repository: h.repoId ? "https://github.com/" + h.org + "/" + h.repo : undefined,
      visibility: h.visibility, stagingUrl: h.stagingUrl, productionUrl: h.productionUrl,
      productionBuild: h.productionBuild, stagingBuild: h.stagingBuild,
      ...(h.problem && h.state !== "ready" ? { problem: { provider: h.problem.provider, message: h.problem.message } } : {})
    };
    return { ...site, hosting };
  }) });
}

function reserved(doc: AgencyDocument, slug: string) {
  return Object.values(doc.hosting ?? {}).some(h => {
    const repo = h.repo.toLowerCase();
    return (Boolean(process.env.R2_SITE_DOMAIN) && managedBucketName(repo) === managedBucketName(slug)) || repo === slug || repo + "-staging" === slug || repo === slug + "-staging";
  });
}

export async function availability({ doc, person, params: { key }, body }: Request, suggest = true) {
  authorize(doc, person.id, key);
  const slug = requireSlug("slug", body.slug);
  const { org, visibility } = policy();
  await verifyTemplate();
  async function check(name: string) {
    let source = !reserved(doc, name);
    try {
      queryAgency(doc, createSite, person.id, { key, name, slug: name, projectKey: body.projectKey });
    } catch (e) {
      if (!isAgencyError(e) || e.status !== 409) throw e;
      source = false;
    }
    const checks = { source, ...await freeNames(name) };
    return { checks, available: Object.values(checks).every(Boolean) };
  }
  const result = await check(slug);
  let alternative: string | undefined;
  if (suggest && !result.available) {
    for (let number = 2; number <= 5; number++) {
      const candidate = slug.slice(0, 46).replace(/-$/, "") + "-" + number;
      if ((await check(candidate)).available) { alternative = candidate; break; }
    }
  }
  return { slug, org, visibility, ...result, alternative, ...(process.env.R2_SITE_DOMAIN && { bucket: managedBucketName(slug) }) };
}

/** An absent resource may still be on its way for this long after a lost reply. */
const SETTLE_MS = 60_000;

/**
 * Creates a site with its hosting, or resumes a stopped setup with `retry`.
 * `source` names a site in the same workspace to copy the settings of.
 */
export async function provision(request: Request, retry = false, source?: string) {
  const { params: { key, siteSlug }, person: { id }, body } = request;
  authorize(request.doc, id, key);
  const slug = requireSlug("slug", retry ? siteSlug : body.slug);
  const identity = key + "/" + slug;
  const { org, team, visibility } = policy();
  if (body.confirm !== true || (!retry && body.visibility !== visibility)) {
    throw invalid("visibility", "Confirm the " + visibility + " GitHub repository in " + org + " and both Vercel projects.");
  }
  if (!retry) {
    if (body.siteUrl) throw invalid("siteUrl", "The hosting address is assigned automatically.");
    if (!(await availability(request, false)).available) throw conflict("address_taken", "This address is already taken. Check for another address.", "slug");
  }
  const lease = randomUUID();
  const changed = () => conflict("setup_changed", "Hosting setup changed. Refresh this workspace.");
  const reserve: Command<void, SiteHosting> = (doc, context) => {
    const w = authorize(doc, id, key);
    const bindings = doc.hosting ??= {};
    if (!retry) {
      if (reserved(doc, slug)) throw conflict("address_taken", "This address is reserved.", "slug");
      if (source === undefined) createSite(doc, context, { key, slug, name: body.name, projectKey: body.projectKey });
      else duplicateSite(doc, context, { key, siteSlug: source, slug, name: body.name, inherited: () => inheritedSiteFeatures(key, source) });
      bindings[identity] = { org, team, visibility, repo: slug, state: "working", step: "repository" };
    }
    const host = bindings[identity];
    if (!host || host.team !== team || host.org !== org || !w.sites.some(s => s.slug === slug) ||
        (host.lease && (host.expires ?? 0) > Date.now()) || host.state === "ready" ||
        (!host.repoId && host.visibility !== visibility)) throw changed();
    delete host.problem;
    Object.assign(host, { state: "working", lease, expires: Date.now() + 120000 });
    return host;
  };
  const reservation = await mutateAgency(reserve, id, undefined);
  let host = reservation.result;
  // Before the first build, which reads the site's features.
  if (!retry && source !== undefined) await copyShopFeatures(reservation.doc, request.person, key, source, slug);
  const siteCreatedAt = reservation.doc.workspaces.find(w => w.key === key)!.sites.find(s => s.slug === slug)!.createdAt;
  const save: Command<Partial<SiteHosting>, SiteHosting> = (doc, _, patch) => {
    const site = authorize(doc, id, key).sites.find(s => s.slug === slug);
    const row = doc.hosting?.[identity];
    if (!site || row?.lease !== lease) throw changed();
    // One provider resource never serves two sites, archived ones included.
    const ids = [patch.repoId, patch.productionId, patch.stagingId].filter(value => value !== undefined);
    if (ids.length && Object.entries(doc.hosting ?? {}).some(([other, h]) => other !== identity &&
        ids.some(value => value === h.repoId || value === h.productionId || value === h.stagingId))) {
      throw new HostingError(patch.repoId === undefined ? "vercel" : "github", "This resource already belongs to another site in Source. Check both sites’ hosting before retrying.");
    }
    Object.assign(row, patch);
    if (row.state === "working") row.expires = Date.now() + 120000;
    else { delete row.lease; delete row.expires; }
    if (row.state === "ready") site.siteUrl = row.productionUrl;
    return row;
  };
  const progress = async (patch: Partial<SiteHosting>) => {
    const { doc, result } = await mutateAgency(save, id, patch);
    host = result;
    return doc;
  };
  type Attempt = NonNullable<SiteHosting["pending"]>;
  // Persist intent before provider writes. After a lost reply or database
  // failure, `recover` looks for the result before anything is created again.
  async function once(kind: Attempt["kind"], create: (token: string) => Promise<string | number>) {
    const pending = { kind, token: randomUUID(), startedAt: new Date().toISOString() };
    await progress({ pending });
    const value = await create(pending.token);
    await progress({ [kind]: value, pending: undefined });
  }
  /** Finds what a lost reply created. Throws when something is there that this attempt can't be shown to have made. */
  async function recover({ kind, token, startedAt }: Attempt) {
    const value = kind === "repoId" ? await recoverRepository(host, startedAt)
      : kind === "productionId" ? await recoverProject(host, slug, startedAt)
      : kind === "stagingId" ? await recoverProject(host, slug + "-staging", startedAt)
      : await recoverBuild(host, kind === "stagingBuild", token);
    if (value === undefined && startedAt && Date.now() - Date.parse(startedAt) < SETTLE_MS) {
      throw kind === "repoId"
        ? new HostingError("github", "GitHub may still be creating the repository. Wait a minute, then retry.")
        : new HostingError("vercel", "Vercel may still be working on the last request. Wait a minute, then retry.");
    }
    // Nothing was created, so the next step can safely ask again.
    await progress({ ...(value === undefined ? {} : { [kind]: value }), pending: undefined });
  }
  // An ID is recorded only from a successful creation or with proof that this
  // setup created it. A name collision never grants access to an existing resource.
  try {
    if (host.pending) await recover(host.pending);
    if (!host.repoId) {
      if (retry) await verifyTemplate();
      await requireNoRepository(host);
      await once("repoId", () => generate(host));
    }
    await repositoryReady(host);
    if (!host.productionUrl) {
      await progress({ step: "production" });
      if (!host.productionId) {
        await requireNoProject(slug);
        await once("productionId", () => createProject(host, slug));
      }
      await progress({ productionUrl: await configureProject(host, key, slug, false, siteCreatedAt) });
    }
    if (!host.stagingUrl) {
      await progress({ step: "staging" });
      if (!host.stagingId) {
        await requireNoProject(slug + "-staging");
        await once("stagingId", () => createProject(host, slug + "-staging"));
      }
      await progress({ stagingUrl: await configureProject(host, key, slug, true, siteCreatedAt) });
    }
    await writeInitialSiteSettings(key, slug, id);
    await progress({ step: "deploy" });
    if (!host.productionBuild) await once("productionBuild", token => deployGit(host, false, undefined, token));
    if (!host.stagingBuild) await once("stagingBuild", token => deployGit(host, true, undefined, token));
    return await progress({ step: "complete", state: "ready" });
  } catch (error) {
    if (!(error instanceof HostingError)) console.warn("[hosting] setup stopped", error instanceof Error ? error.name : "unknown");
    const problem = error instanceof HostingError ? { provider: error.provider, message: error.message } : undefined;
    if (error instanceof RejectedWrite) return progress({ state: "failed", pending: undefined, problem });
    const ambiguous = host.pending && !host.pending.kind.endsWith("Build");
    return progress({ state: ambiguous ? "reconcile" : "failed", problem });
  }
}
