import { availability, hostingView, provision } from "./provisioning.js";
import { managedSites } from "./providers.js";
import { readSiteConfig, updateSiteConfig } from "./site-config.js";
import { removeSchemaEntry, siteSchema } from "./site-schema.js";
import { readSiteForms, readSiteUsage, saveSiteForms } from "./site-forms.js";
import { randomBytes } from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
  agencySettingsView,
  assignSiteAccess,
  changeMemberRole,
  checkLogo,
  createProject,
  createSite,
  createWorkspace,
  deleteProject,
  deleteWorkspace,
  duplicateSite,
  directoryView,
  inviteMember,
  inviteTeammate,
  invalid,
  isAgencyError,
  markNotificationsRead,
  meView,
  membersView,
  notificationsView,
  readInvitation,
  moveSite,
  removeMember,
  archiveSite,
  removeTeammate,
  renameProject,
  resendInvitation,
  restoreSite,
  revokeInvitation,
  setSiteFeatures,
  siteFeatureSettings,
  teamView,
  transferOwnership,
  updateSettings,
  updateSite,
  updateTeammate,
  updateWorkspace,
  workspaceCapabilities,
  workspaceDetailView as agencyWorkspace,
  type WorkspaceView,
  type AgencyDocument,
  type Command,
  type Invitation,
  type InvitationSent,
  type Person,
  type Site,
  type Workspace
} from "../../domains/agency/index.js";
import { ApiError, ok, readJsonBody } from "../http.js";
import { writeInitialSiteSettings } from "../cms/initial-settings.js";
import { getBlobStore } from "../cms/resolve-store.js";
import { projectSharing, projectSharingConfigured, requireUnboundContentSite } from "../cms/project-content.js";
import { availableSiteFeatures, inheritedSiteFeatures, sharedSiteFeatures } from "../features.js";
import { requireFinanceUnconfiguredForRetirement, settledFinanceSites } from "../finance/lifecycle.js";
import { shopBindingForSite, shopFeatureConflict } from "../shop/project-binding.js";
import { requireUnboundShopSite } from "../shop/project-binding.js";
import { agencyEnabled, sharedCms } from "../workspaces.js";
import { EmailDeliveryError, sendInvitationEmail } from "./mailer.js";
import { cmsOrigin, invitationUrl, mutateAgency, queryAgency, requireAgencyPerson, requireSchemaGuard, touchPerson } from "./service.js";

type Body = Record<string, unknown>;
type Context = { doc: AgencyDocument; person: Person; params: Record<string, string>; body: Body; now: string };
type Handler = (context: Context) => Promise<unknown>;
type Route = { method: string; pattern: string[]; handler: Handler };


/** Runs a command as the signed-in person and returns the stored document. */
async function run<TInput, TResult>(context: Context, command: Command<TInput, TResult>, input: TInput) {
  return mutateAgency(command, context.person.id, input);
}

/** A view that the actor may no longer be allowed to see after their own change (leaving a workspace). */
function viewOrNull<T>(view: () => T): T | null {
  try {
    return view();
  } catch (error) {
    if (isAgencyError(error) && error.status === 404) return null;
    throw error;
  }
}

function joiningLabel(doc: AgencyDocument, invitation: Invitation): string {
  if (invitation.target.kind === "team") return `the ${doc.settings.name} team`;
  const key = invitation.target.workspaceKey;
  return doc.workspaces.find((workspace) => workspace.key === key)?.name ?? "a workspace";
}

/** Emails the invitation when a provider is configured; otherwise hands back the link to copy. */
async function deliver(doc: AgencyDocument, inviter: Person, invitation: Invitation): Promise<InvitationSent> {
  const url = invitationUrl(invitation);
  const delivery = await sendInvitationEmail({
    to: invitation.email,
    agencyName: doc.settings.name,
    inviterName: inviter.name,
    joining: joiningLabel(doc, invitation),
    url,
    expiresAt: invitation.expiresAt,
    replyTo: doc.settings.replyTo
  });
  return delivery === "link" ? { invitationId: invitation.id, delivery, link: url } : { invitationId: invitation.id, delivery };
}

/**
 * A new invitation that couldn't be sent, for any reason (the email failed, or
 * email or the CMS address isn't set up), is withdrawn, so nobody holds one
 * that never arrived and trying again isn't refused as "already invited".
 */
async function sendNewInvitation(context: Context, doc: AgencyDocument, invitation: Invitation): Promise<InvitationSent> {
  try {
    return await deliver(doc, context.person, invitation);
  } catch (error) {
    console.error("[agency] invitation couldn't be sent", error);
    await run(context, revokeInvitation, { invitationId: invitation.id }).catch(() => undefined);
    if (error instanceof EmailDeliveryError) throw new ApiError(502, "email_failed", "The invitation email couldn't be sent. Try again.");
    throw error;
  }
}

const routes: Route[] = [];
const route = (method: string, path: string, handler: Handler) => routes.push({ method, pattern: path.split("/").filter(Boolean), handler });

function validateSiteMove(workspace: Workspace, site: Site): void {
  requireUnboundShopSite(workspace, site);
  requireUnboundContentSite(workspace, site);
}

function validateSiteRetirement(workspace: Workspace, site: Site, settled: ReadonlySet<string>): void {
  validateSiteMove(workspace, site);
  requireFinanceUnconfiguredForRetirement(workspace.key, site, settled);
}

/** Checks open payments for sites the actor may retire. The command repeats the permission check. */
async function settledBeforeRetirement({ doc, person }: Context, key: string, siteSlug?: string): Promise<ReadonlySet<string>> {
  const workspace = doc.workspaces.find((candidate) => candidate.key === key);
  const capabilities = workspace && workspaceCapabilities(doc, person.id, workspace);
  if (!workspace || !(siteSlug === undefined ? capabilities?.delete : capabilities?.manageSites)) return new Set();
  return settledFinanceSites(key, workspace.sites.filter(({ slug }) => siteSlug === undefined || slug === siteSlug));
}


// Signed-in person ----------------------------------------------------------
route("GET", "me", async ({ doc, person }) => {
  await touchPerson(doc, person.id);
  return meView(doc, person.id);
});

// Agency settings -----------------------------------------------------------
route("GET", "settings", async ({ doc, person }) => agencySettingsView(doc, person.id));
route("PATCH", "settings", async (context) => {
  const { doc } = await run(context, updateSettings, context.body);
  return agencySettingsView(doc, context.person.id);
});
route("POST", "settings/transfer", async (context) => {
  const { doc } = await run(context, transferOwnership, { personId: context.body.personId });
  return agencySettingsView(doc, context.person.id);
});

// Team ----------------------------------------------------------------------
route("GET", "team", async ({ doc, person, now }) => teamView(doc, person.id, now));
route("POST", "team/invitations", async (context) => {
  cmsOrigin(); // Refuse before storing anything when links can't be made.
  const { doc, result } = await run(context, inviteTeammate, {
    email: context.body.email,
    role: context.body.role,
    workspaceKeys: context.body.workspaceKeys
  });
  return sendNewInvitation(context, doc, result);
});
route("PATCH", "team/people/:personId", async (context) => {
  const { doc } = await run(context, updateTeammate, {
    personId: context.params.personId,
    role: context.body.role,
    workspaceKeys: context.body.workspaceKeys
  });
  return teamView(doc, context.person.id, context.now);
});
route("DELETE", "team/people/:personId", async (context) => {
  const { doc } = await run(context, removeTeammate, { personId: context.params.personId });
  return teamView(doc, context.person.id, context.now);
});

// Invitations ---------------------------------------------------------------
route("POST", "invitations/:invitationId/resend", async (context) => {
  const { doc, result } = await run(context, resendInvitation, { invitationId: context.params.invitationId });
  try {
    return await deliver(doc, context.person, result);
  } catch (error) {
    if (!(error instanceof EmailDeliveryError)) throw error;
    console.error("[agency] invitation email failed", error);
    throw new ApiError(502, "email_failed", "The invitation email couldn't be sent. Try again, or copy the link instead.");
  }
});
route("GET", "invitations/:invitationId/link", async (context) => {
  const invitation = queryAgency(context.doc, readInvitation, context.person.id, { invitationId: context.params.invitationId });
  return { link: invitationUrl(invitation) };
});
route("DELETE", "invitations/:invitationId", async (context) => {
  await run(context, revokeInvitation, { invitationId: context.params.invitationId });
  return { revoked: context.params.invitationId };
});

// Workspaces and sites ------------------------------------------------------
function withSharing(view: WorkspaceView): WorkspaceView {
  if (!view.capabilities.manageSites) return view;
  return { ...view, projects: view.projects.map((project) =>
    !project.legacy && projectSharingConfigured(view.key, project.key) ? { ...project, sharing: true } : project
  ) };
}

function workspaceDetailView(doc: AgencyDocument, personId: string, key: string) {
  return hostingView(doc, personId, withSharing(agencyWorkspace(doc, personId, key)));
}

route("GET", "workspaces", async ({ doc, person }) => directoryView(doc, person.id).map(view => hostingView(doc, person.id, withSharing(view))));
route("POST", "workspaces", async (context) => {
  const { doc, result } = await run(context, createWorkspace, { name: context.body.name, slug: context.body.slug });
  return workspaceDetailView(doc, context.person.id, result.key);
});
route("GET", "workspaces/:key", async ({ doc, person, params }) => workspaceDetailView(doc, person.id, params.key));
route("PATCH", "workspaces/:key", async (context) => {
  const { doc } = await run(context, updateWorkspace, {
    key: context.params.key,
    ...("name" in context.body ? { name: context.body.name } : {}),
    ...("slug" in context.body ? { slug: context.body.slug } : {}),
    ...("logoUrl" in context.body ? { logoUrl: context.body.logoUrl } : {})
  });
  return workspaceDetailView(doc, context.person.id, context.params.key);
});
/**
 * A new workspace logo, as base64 JSON (`{ contentType, data }`). The file is
 * checked before it's stored under `_agency/logos/`, and only then does the
 * workspace point at it. An old logo file stays where it was: a link to it
 * someone kept never breaks.
 */
route("POST", "workspaces/:key/logo", async (context) => {
  // The same permission check as saving settings, before anything is stored.
  const workspace = queryAgency(context.doc, updateWorkspace, context.person.id, { key: context.params.key });
  const { contentType, data } = context.body;
  if (typeof contentType !== "string" || typeof data !== "string") {
    throw new ApiError(400, "invalid_json", "Send the logo as { contentType, data } with base64 data.");
  }
  const type = checkLogo(contentType, Buffer.from(data, "base64"));
  const store = getBlobStore();
  if (store.name === "supabase") throw new ApiError(503, "logo_storage_unavailable", "Logo uploads need R2 or local file storage.");
  const extension = type === "image/png" ? "png" : "svg";
  const { url } = await store.upload({
    bucket: "_agency",
    path: `logos/${workspace.key}-${randomBytes(6).toString("hex")}.${extension}`,
    contentType: type,
    data: Buffer.from(data, "base64"),
    scope: "agency"
  });
  const { doc } = await run(context, updateWorkspace, { key: workspace.key, logoUrl: url });
  return workspaceDetailView(doc, context.person.id, workspace.key);
});
route("DELETE", "workspaces/:key", async (context) => {
  const settled = await settledBeforeRetirement(context, context.params.key);
  const { result } = await run(context, deleteWorkspace, {
    key: context.params.key,
    validateRemoval: (workspace) => {
      for (const site of workspace.sites) validateSiteRetirement(workspace, site, settled);
      // Archiving already required these to settle. Environment settings may have been added back since.
      for (const { site } of workspace.archivedSites ?? []) {
        requireFinanceUnconfiguredForRetirement(workspace.key, site, new Set([site.slug]));
      }
    }
  });
  return { deleted: result.key, name: result.name };
});
route("POST", "workspaces/:key/projects", async (context) => {
  const { doc } = await run(context, createProject, {
    key: context.params.key,
    name: context.body.name,
    slug: context.body.slug
  });
  return workspaceDetailView(doc, context.person.id, context.params.key);
});
route("PATCH", "workspaces/:key/projects/:projectKey", async (context) => {
  const { doc } = await run(context, renameProject, {
    key: context.params.key,
    projectKey: context.params.projectKey,
    name: context.body.name
  });
  return workspaceDetailView(doc, context.person.id, context.params.key);
});
route("GET", "workspaces/:key/projects/:projectKey/sharing", async ({ doc, person, params }) =>
  projectSharing(doc, person.id, params.key, params.projectKey));
route("POST", "workspaces/:key/sites/availability", context => availability(context));
route("POST", "workspaces/:key/sites/:siteSlug/provision", async context =>
  workspaceDetailView(await provision(context, true), context.person.id, context.params.key));
route("DELETE", "workspaces/:key/projects/:projectKey", async (context) => {
  const { doc } = await run(context, deleteProject, {
    key: context.params.key,
    projectKey: context.params.projectKey,
    validateMove: validateSiteMove
  });
  return workspaceDetailView(doc, context.person.id, context.params.key);
});
route("POST", "workspaces/:key/sites", async (context) => {
  if (managedSites()) return workspaceDetailView(await provision(context), context.person.id, context.params.key);
  const { doc, result } = await run(context, createSite, {
    key: context.params.key,
    name: context.body.name,
    slug: context.body.slug,
    siteUrl: context.body.siteUrl,
    projectKey: context.body.projectKey
  });
  await writeInitialSiteSettings(context.params.key, result.slug, context.person.id);
  return workspaceDetailView(doc, context.person.id, context.params.key);
});
route("GET", "workspaces/:key/sites/:siteSlug/schema", async ({ doc, person, params }) => {
  if (!sharedCms()) throw new ApiError(404, "feature_disabled", "Shared CMS is disabled.");
  return queryAgency(doc, siteSchema, person.id, { key: params.key, siteSlug: params.siteSlug });
});
route("PATCH", "workspaces/:key/sites/:siteSlug/schema", async (context) => {
  if (!sharedCms()) throw new ApiError(404, "feature_disabled", "Shared CMS is disabled.");
  const { key, siteSlug } = context.params;
  const { expectedVersion, collections } = context.body;
  return (await run(context, siteSchema, { key, siteSlug, update: { expectedVersion, collections } })).result;
});
route("POST", "workspaces/:key/sites/:siteSlug/schema/remove", async (context) => {
  if (!sharedCms()) throw new ApiError(404, "feature_disabled", "Shared CMS is disabled.");
  const { key, siteSlug } = context.params;
  const { expectedVersion, collectionId, fieldKey, kind, confirm } = context.body;
  queryAgency(context.doc, siteSchema, context.person.id, { key, siteSlug });
  await requireSchemaGuard();
  return (await run(context, removeSchemaEntry, { key, siteSlug, expectedVersion, collectionId, fieldKey, kind, confirm })).result;
});
route("GET", "workspaces/:key/sites/:siteSlug/config", async ({ doc, person, params }) =>
  queryAgency(doc, readSiteConfig, person.id, { key: params.key, siteSlug: params.siteSlug }));
route("PATCH", "workspaces/:key/sites/:siteSlug/config", async ({ doc, person, params, body }) =>
  updateSiteConfig(doc, person.id, { key: params.key, siteSlug: params.siteSlug }, body));
route("PATCH", "workspaces/:key/sites/:siteSlug/project", async (context) => {
  const { doc } = await run(context, moveSite, {
    key: context.params.key,
    siteSlug: context.params.siteSlug,
    projectKey: context.body.projectKey,
    validateMove: validateSiteMove
  });
  return workspaceDetailView(doc, context.person.id, context.params.key);
});
route("GET", "workspaces/:key/sites/:siteSlug/features", async ({ doc, person, params }) => {
  const { key, siteSlug } = params;
  const settings = queryAgency(doc, siteFeatureSettings, person.id, { key, siteSlug, inherited: () => inheritedSiteFeatures(key, siteSlug) });
  return { ...settings, available: availableSiteFeatures() };
});
route("PATCH", "workspaces/:key/sites/:siteSlug/features", async (context) => {
  const { key, siteSlug } = context.params;
  const { result } = await run(context, setSiteFeatures, {
    key,
    siteSlug,
    features: context.body.features,
    inherited: () => inheritedSiteFeatures(key, siteSlug),
    validate: (workspace, site, features) => {
      if (sharedCms() && features.some((feature) => !sharedSiteFeatures.has(feature))) {
        throw invalid("features", "Shared sites currently support editorial content, forms and analytics only.");
      }
      const conflict = shopFeatureConflict(shopBindingForSite(workspace, site), site.slug, features);
      if (conflict) throw invalid("features", conflict);
    }
  });
  return result;
});
route("PATCH", "workspaces/:key/sites/:siteSlug", async (context) => {
  const { doc } = await run(context, updateSite, {
    key: context.params.key,
    siteSlug: context.params.siteSlug,
    ...("name" in context.body ? { name: context.body.name } : {}),
    ...("siteUrl" in context.body ? { siteUrl: context.body.siteUrl } : {})
  });
  return workspaceDetailView(doc, context.person.id, context.params.key);
});
route("POST", "workspaces/:key/sites/:siteSlug/duplicate", async (context) => {
  const { key, siteSlug } = context.params;
  const { name, slug, confirm, visibility } = context.body;
  const copy = { key, siteSlug, name, slug, inherited: () => inheritedSiteFeatures(key, siteSlug) };
  if (managedSites()) {
    // Refuse a bad request before asking any provider, and check names against the source's project.
    const { projectKey } = queryAgency(context.doc, duplicateSite, context.person.id, copy);
    const body = { name, slug, confirm, visibility, projectKey };
    return workspaceDetailView(await provision({ ...context, body }, false, siteSlug), context.person.id, key);
  }
  const { doc, result } = await run(context, duplicateSite, copy);
  await writeInitialSiteSettings(key, result.slug, context.person.id);
  return workspaceDetailView(doc, context.person.id, key);
});
route("POST", "workspaces/:key/sites/:siteSlug/restore", async (context) => {
  const { doc } = await run(context, restoreSite, { key: context.params.key, siteSlug: context.params.siteSlug });
  return workspaceDetailView(doc, context.person.id, context.params.key);
});
route("GET", "workspaces/:key/sites/:siteSlug/forms", async ({ doc, person, params }) =>
  readSiteForms(doc, person, { key: params.key, siteSlug: params.siteSlug }));
route("PATCH", "workspaces/:key/sites/:siteSlug/forms", async ({ doc, person, params, body }) =>
  saveSiteForms(doc, person, { key: params.key, siteSlug: params.siteSlug }, body));
route("GET", "workspaces/:key/sites/:siteSlug/usage", async ({ doc, person, params }) =>
  readSiteUsage(doc, person, { key: params.key, siteSlug: params.siteSlug }));
// Archives the site. Its content, access and hosting are kept for restoring.
route("DELETE", "workspaces/:key/sites/:siteSlug", async (context) => {
  const settled = await settledBeforeRetirement(context, context.params.key, context.params.siteSlug);
  const { doc } = await run(context, archiveSite, {
    key: context.params.key,
    siteSlug: context.params.siteSlug,
    validateRemoval: (workspace, site) => validateSiteRetirement(workspace, site, settled)
  });
  return workspaceDetailView(doc, context.person.id, context.params.key);
});

// Workspace members ---------------------------------------------------------
route("GET", "workspaces/:key/members", async ({ doc, person, params, now }) => membersView(doc, person.id, params.key, now));
async function inviteWorkspaceMember(context: Context) {
  cmsOrigin();
  const { doc, result } = await run(context, inviteMember, { key: context.params.key, email: context.body.email, role: context.body.role, access: context.body.access });
  return sendNewInvitation(context, doc, result);
}
route("POST", "workspaces/:key/invitations", inviteWorkspaceMember);
// A pre-upgrade deployment must never silently downgrade a scoped invitation to workspace-wide.
route("POST", "workspaces/:key/invitations/scoped", async (context) => {
  if (context.body.access == null) throw invalid("access", "Select the editor’s projects or sites.");
  return inviteWorkspaceMember(context);
});
route("PATCH", "workspaces/:key/members/:personId/access", async (context) => {
  const { key, personId } = context.params;
  const { result } = await run(context, assignSiteAccess, { key, personId, access: context.body.access });
  return { access: result };
});
route("PATCH", "workspaces/:key/members/:personId", async (context) => {
  const { key, personId } = context.params;
  const { doc } = await run(context, changeMemberRole, { key, personId, role: context.body.role });
  return viewOrNull(() => membersView(doc, context.person.id, key, context.now));
});
route("DELETE", "workspaces/:key/members/:personId", async (context) => {
  const { key, personId } = context.params;
  const { doc } = await run(context, removeMember, { key, personId });
  return viewOrNull(() => membersView(doc, context.person.id, key, context.now));
});

// Notifications -------------------------------------------------------------
route("GET", "notifications", async ({ doc, person }) => notificationsView(doc, person.id));
route("POST", "notifications/read", async (context) => {
  await run(context, markNotificationsRead, undefined);
  return { read: true };
});

function match(method: string, segments: string[]): { route: Route; params: Record<string, string> } | "method" | undefined {
  let pathMatched = false;
  for (const candidate of routes) {
    if (candidate.pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    const matches = candidate.pattern.every((part, index) => {
      if (part.startsWith(":")) {
        params[part.slice(1)] = segments[index];
        return true;
      }
      return part === segments[index];
    });
    if (!matches) continue;
    pathMatched = true;
    if (candidate.method === method) return { route: candidate, params };
  }
  return pathMatched ? "method" : undefined;
}

export const AGENCY_METHODS = ["GET", "POST", "PATCH", "DELETE"];

/**
 * `/api/cms/agency/*`: people, roles, workspaces and settings. Every route
 * acts on the key in its path and ignores `X-Workspace`. The commands check
 * the caller's role on the stored document, so the client's view of its own
 * permissions is only ever a hint.
 */
export async function handleAgencyRequest(request: VercelRequest, response: VercelResponse, segments: string[]): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  if (!agencyEnabled()) throw new ApiError(404, "agency_unavailable", "Turn on the agency store to manage people and workspaces.");
  const found = match(request.method ?? "GET", segments);
  if (found === undefined) throw new ApiError(404, "not_found", "Not found.");
  if (found === "method") throw new ApiError(405, "method_not_allowed", "Method not allowed.");
  const { doc, person } = await requireAgencyPerson(request);
  const body = request.method === "GET" || request.method === "DELETE" ? {} : readJsonBody<Body>(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "invalid_json", "Send a JSON object.");
  const data = await found.route.handler({ doc, person, params: found.params, body, now: new Date().toISOString() });
  ok(response, data);
}
