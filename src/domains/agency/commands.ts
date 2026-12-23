import { LEGACY_SITE_FEATURES, SHOP_FEATURES, SITE_FEATURES, parseSiteFeatures, type SiteFeature, type SiteFeatureSettings } from "../../contracts/site-contract.js";
import {
  adminMembers,
  agencyCapabilities,
  canOpenSite,
  canSignIn,
  findPerson,
  findPersonByEmail,
  isAgencyAdmin,
  teamRole,
  workspaceCapabilities,
  workspaceRole
} from "./access.js";
import { AgencyError, conflict, forbidden, invalid, notFound } from "./errors.js";
import {
  ACTIVITY_LIMIT,
  INVITATION_DAYS,
  type Activity,
  type AgencyDocument,
  type Invitation,
  type Person,
  type Project,
  type Site,
  type SiteAccess,
  type TeamRole,
  type Workspace,
  type WorkspaceRole
} from "./model.js";
import {
  emailDomain,
  normalizeDomains,
  requireEmail,
  requireName,
  requireLogoUrl,
  requireSlug,
  requireWebsiteOrigin,
  RESERVED_WORKSPACE_KEYS,
  RESERVED_SITE_SLUGS
} from "./values.js";

/**
 * Every command runs against a private copy of the document (see
 * `applyCommand`) and either mutates it and returns a result, or throws an
 * `AgencyError` and leaves the stored document untouched.
 */
export type CommandContext = {
  /** The signed-in person running the command. */
  actorId: string;
  /** ISO timestamp used for every date the command writes. */
  now: string;
  newId: (prefix: string) => string;
  newNonce: () => string;
  /** Accept loopback `http://` website addresses (local development only). */
  allowLocalHttp?: boolean;
};

export type Command<TInput, TResult> = (doc: AgencyDocument, context: CommandContext, input: TInput) => TResult;

/** Runs a command on a copy and returns the changed copy with the command's result. */
export function applyCommand<TInput, TResult>(
  doc: AgencyDocument,
  command: Command<TInput, TResult>,
  context: CommandContext,
  input: TInput
): { doc: AgencyDocument; result: TResult } {
  const draft = structuredClone(doc);
  const result = command(draft, context, input);
  return { doc: draft, result };
}

// ---------------------------------------------------------------------------
// Guards

function actor(doc: AgencyDocument, context: CommandContext): Person {
  const person = findPerson(doc, context.actorId);
  if (!person) throw new AgencyError(401, "unauthorized", "Sign in again to continue.");
  return person;
}

function requireAgencyAdmin(doc: AgencyDocument, context: CommandContext): void {
  actor(doc, context);
  if (!agencyCapabilities(doc, context.actorId).manageTeam) throw forbidden();
}

function requireWorkspace(doc: AgencyDocument, key: unknown): Workspace {
  const workspace = typeof key === "string" ? doc.workspaces.find((candidate) => candidate.key === key) : undefined;
  if (!workspace) throw notFound("This workspace no longer exists.");
  return workspace;
}

/** Hides workspaces the actor can't open behind the same not-found answer as missing ones. */
function workspaceFor(doc: AgencyDocument, context: CommandContext, key: unknown): Workspace {
  actor(doc, context);
  const workspace = requireWorkspace(doc, key);
  if (!workspaceRole(doc, context.actorId, workspace)) throw notFound("This workspace no longer exists.");
  return workspace;
}

function requireTeamRole(value: unknown): TeamRole {
  if (value !== "admin" && value !== "editor") throw invalid("role", "Choose Admin or Editor.");
  return value;
}

function requireWorkspaceRole(value: unknown): WorkspaceRole {
  if (value !== "admin" && value !== "editor") throw invalid("role", "Choose Admin or Editor.");
  return value;
}

/** A workspace address or key must not collide with any live key or address, or a retired key. */
function assertWorkspaceAddressFree(doc: AgencyDocument, slug: string, except?: Workspace): void {
  // A workspace may always return to its own key as its address.
  const taken = RESERVED_WORKSPACE_KEYS.has(slug) || doc.retiredWorkspaceKeys.includes(slug) ||
    doc.workspaces.some((workspace) => workspace !== except && (workspace.key === slug || workspace.slug === slug));
  if (taken) throw conflict("address_taken", "Another workspace already uses this address.", "slug");
}

function recordActivity(doc: AgencyDocument, context: CommandContext, entry: Omit<Activity, "id" | "at" | "actorId">): void {
  doc.activity.unshift({ id: context.newId("act"), at: context.now, actorId: context.actorId, ...entry });
  doc.activity.length = Math.min(doc.activity.length, ACTIVITY_LIMIT);
}

function invitationExpiry(now: string): string {
  return new Date(Date.parse(now) + INVITATION_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

/** Refuses a change that would leave a workspace whose members include an admin without one. */
function assertKeepsAnAdmin(workspace: Workspace, personId: string, nextRole: WorkspaceRole | undefined): void {
  const admins = adminMembers(workspace);
  if (admins.length === 1 && admins[0] === personId && nextRole !== "admin") {
    throw conflict("last_admin", `${workspace.name} needs at least one admin. Make someone else an admin first.`);
  }
}

// ---------------------------------------------------------------------------
// Agency settings and ownership

export type UpdateSettingsInput = {
  name?: unknown;
  replyTo?: unknown;
  teamDomains?: unknown;
  clientsCanInvite?: unknown;
};

export const updateSettings: Command<UpdateSettingsInput, AgencyDocument["settings"]> = (doc, context, input) => {
  requireAgencyAdmin(doc, context);
  const settings = { ...doc.settings };
  if (input.name !== undefined) settings.name = requireName("name", input.name, "name for the agency");
  if (input.replyTo !== undefined) {
    const replyTo = typeof input.replyTo === "string" ? input.replyTo.trim() : "";
    settings.replyTo = replyTo ? requireEmail("replyTo", replyTo) : undefined;
  }
  if (input.teamDomains !== undefined) settings.teamDomains = normalizeDomains("teamDomains", input.teamDomains);
  if (input.clientsCanInvite !== undefined) {
    if (typeof input.clientsCanInvite !== "boolean") throw invalid("clientsCanInvite", "Choose on or off.");
    settings.clientsCanInvite = input.clientsCanInvite;
  }
  doc.settings = settings;
  return settings;
};

export const transferOwnership: Command<{ personId: unknown }, void> = (doc, context, { personId }) => {
  actor(doc, context);
  if (teamRole(doc, context.actorId) !== "owner") throw forbidden("Only the owner can transfer ownership.");
  const next = doc.team.find((member) => member.personId === personId);
  if (!next || next.role !== "admin") throw invalid("personId", "Choose an admin to become the owner.");
  const current = doc.team.find((member) => member.personId === context.actorId);
  if (!current) throw forbidden();
  current.role = "admin";
  next.role = "owner";
};

// ---------------------------------------------------------------------------
// Team

export type InviteTeammateInput = { email: unknown; role: unknown; workspaceKeys?: unknown };

export const inviteTeammate: Command<InviteTeammateInput, Invitation> = (doc, context, input) => {
  requireAgencyAdmin(doc, context);
  const email = requireEmail("email", input.email);
  const role = requireTeamRole(input.role);
  if (invitationDomainIssue(doc, "team", email, context.actorId)) {
    throw invalid("email", `Only addresses at ${doc.settings.teamDomains.join(", ")} can join the team.`, "domain_not_allowed");
  }
  const existing = findPersonByEmail(doc, email);
  if (existing && teamRole(doc, existing.id)) throw conflict("already_on_team", "This person is already on the team.", "email");
  if (doc.invitations.some((invitation) => invitation.email === email && invitation.target.kind === "team")) {
    throw conflict("already_invited", "This person already has an invitation. Resend it from the table.", "email");
  }
  assertRoomForInvitation(doc.invitations.filter(({ target }) => target.kind === "team").length);
  const workspaceKeys = role === "editor" ? uniqueWorkspaceKeys(doc, input.workspaceKeys) : [];
  const invitation: Invitation = {
    id: context.newId("inv"),
    email,
    target: { kind: "team", role, workspaceKeys },
    invitedBy: context.actorId,
    createdAt: context.now,
    sentAt: context.now,
    expiresAt: invitationExpiry(context.now),
    nonce: context.newNonce()
  };
  doc.invitations.push(invitation);
  return invitation;
};

function uniqueWorkspaceKeys(doc: AgencyDocument, value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid("workspaceKeys", "Choose workspaces from the list.");
  const keys = [...new Set(value)];
  for (const key of keys) {
    if (typeof key !== "string" || !doc.workspaces.some((workspace) => workspace.key === key)) {
      throw invalid("workspaceKeys", "One of these workspaces no longer exists.");
    }
  }
  return keys as string[];
}

function teammate(doc: AgencyDocument, context: CommandContext, personId: unknown) {
  requireAgencyAdmin(doc, context);
  const member = doc.team.find((candidate) => candidate.personId === personId);
  if (!member) throw notFound("This person is no longer on the team.");
  if (member.role === "owner") throw forbidden("The owner’s role can only change by transferring ownership.");
  if (member.personId === context.actorId) throw forbidden("Ask another admin to change your own role or access.");
  return member;
}

export const changeTeamRole: Command<{ personId: unknown; role: unknown }, void> = (doc, context, input) => {
  const member = teammate(doc, context, input.personId);
  member.role = requireTeamRole(input.role);
};

/** Editors open the ticked workspaces as editors; admins open everything, so this only applies to editors. */
export const setWorkspaceAccess: Command<{ personId: unknown; workspaceKeys: unknown }, void> = (doc, context, input) => {
  const member = teammate(doc, context, input.personId);
  if (member.role !== "editor") throw invalid("workspaceKeys", "Admins open every workspace.");
  const keys = new Set(uniqueWorkspaceKeys(doc, input.workspaceKeys));
  for (const workspace of doc.workspaces) {
    const index = workspace.members.findIndex(({ personId }) => personId === member.personId);
    if (keys.has(workspace.key) && index === -1) {
      workspace.members.push({ personId: member.personId, role: "editor", addedAt: context.now, addedBy: context.actorId });
      recordActivity(doc, context, { kind: "workspace_access_granted", workspaceKey: workspace.key, subjectId: member.personId });
    } else if (!keys.has(workspace.key) && index !== -1) {
      assertKeepsAnAdmin(workspace, member.personId, undefined);
      workspace.members.splice(index, 1);
    }
  }
};

export type UpdateTeammateInput = { personId: unknown; role?: unknown; workspaceKeys?: unknown };

/** Role and workspace access as one change, so a refusal leaves neither applied. */
export const updateTeammate: Command<UpdateTeammateInput, void> = (doc, context, input) => {
  if (input.role !== undefined) changeTeamRole(doc, context, { personId: input.personId, role: input.role });
  if (input.workspaceKeys !== undefined) setWorkspaceAccess(doc, context, { personId: input.personId, workspaceKeys: input.workspaceKeys });
};

export const removeTeammate: Command<{ personId: unknown }, void> = (doc, context, input) => {
  const member = teammate(doc, context, input.personId);
  for (const workspace of doc.workspaces) {
    if (workspace.members.some(({ personId }) => personId === member.personId)) assertKeepsAnAdmin(workspace, member.personId, undefined);
  }
  doc.team = doc.team.filter(({ personId }) => personId !== member.personId);
  for (const workspace of doc.workspaces) {
    workspace.members = workspace.members.filter(({ personId }) => personId !== member.personId);
  }
};

// ---------------------------------------------------------------------------
// Invitations (team and workspace)

/** Pending invitations per team or per workspace. Every request reads the agency document, so it stays small. */
export const MAX_PENDING_INVITATIONS = 100;

function assertRoomForInvitation(pending: number): void {
  if (pending >= MAX_PENDING_INVITATIONS) {
    throw invalid("email", `There are already ${MAX_PENDING_INVITATIONS} invitations waiting. Revoke some before sending more.`, "too_many_invitations");
  }
}

/** A resend is a new invitation from the current actor. The existing link still belongs to its original sender. */
export function invitationDomainIssue(doc: AgencyDocument, kind: Invitation["target"]["kind"], email: string, sender: string) {
  const domains = doc.settings.teamDomains;
  if (!domains.length) return;
  const agencyAddress = domains.includes(emailDomain(email));
  if (kind === "team" && !agencyAddress) return "domain_not_allowed";
  if (kind === "workspace" && agencyAddress && !teamRole(doc, sender)) return "domain_reserved";
}

/** Whether the person who sent an invitation may still invite people to where it leads. */
function inviterStillAllowed(doc: AgencyDocument, invitation: Invitation): boolean {
  const target = invitation.target;
  if (target.kind === "team") return agencyCapabilities(doc, invitation.invitedBy).manageTeam;
  const workspace = doc.workspaces.find(({ key }) => key === target.workspaceKey);
  return Boolean(workspace && workspaceCapabilities(doc, invitation.invitedBy, workspace).invite);
}

export function invitationBlock(doc: AgencyDocument, invitation: Invitation) {
  return invitationDomainIssue(doc, invitation.target.kind, invitation.email, invitation.invitedBy)
    ?? (inviterStillAllowed(doc, invitation) ? undefined : "sender_unavailable");
}

const addressBlocked = "This address no longer qualifies for the agency team. Ask your agency to invite an eligible address.";
const reservedAddress = "This address belongs to the agency. Ask the agency team to invite you.";

/**
 * Whether an invitation can still be opened and accepted: not expired, and
 * still backed by someone allowed to send it. Someone who was removed or lost
 * the right to invite can't use a link they kept to let anyone in.
 */
export function assertInvitationUsable(doc: AgencyDocument, invitation: Invitation, now: string): void {
  if (Date.parse(invitation.expiresAt) <= Date.parse(now)) {
    throw new AgencyError(410, "invitation_expired", "This invitation has expired. Ask for a new one.");
  }
  const block = invitationBlock(doc, invitation);
  if (block === "domain_not_allowed") throw forbidden(addressBlocked);
  if (block === "domain_reserved") throw new AgencyError(410, "invitation_withdrawn", reservedAddress);
  if (block === "sender_unavailable") {
    throw new AgencyError(410, "invitation_withdrawn", "The person who sent this invitation can no longer invite people. Ask for a new one.");
  }
}

function invitationFor(doc: AgencyDocument, context: CommandContext, invitationId: unknown): Invitation {
  actor(doc, context);
  const invitation = doc.invitations.find(({ id }) => id === invitationId);
  if (!invitation) throw notFound("This invitation no longer exists.");
  if (invitation.target.kind === "team") {
    if (!agencyCapabilities(doc, context.actorId).manageTeam) throw notFound("This invitation no longer exists.");
  } else {
    const workspace = requireWorkspace(doc, invitation.target.workspaceKey);
    if (!workspaceCapabilities(doc, context.actorId, workspace).invite) throw notFound("This invitation no longer exists.");
  }
  return invitation;
}

/** A new link (older ones stop working) and a fresh expiry. */
export const resendInvitation: Command<{ invitationId: unknown }, Invitation> = (doc, context, input) => {
  const invitation = invitationFor(doc, context, input.invitationId);
  const block = invitationDomainIssue(doc, invitation.target.kind, invitation.email, context.actorId);
  if (block === "domain_not_allowed") throw forbidden(addressBlocked);
  if (block === "domain_reserved") throw forbidden("Only the agency team can resend invitations to this address.");
  invitation.nonce = context.newNonce();
  // Whoever resends it now stands behind it (see `assertInvitationUsable`).
  invitation.invitedBy = context.actorId;
  invitation.sentAt = context.now;
  invitation.expiresAt = invitationExpiry(context.now);
  return invitation;
};

/** Copying shares the existing link without replacing its sender or expiry. */
export const readInvitation: Command<{ invitationId: unknown }, Invitation> = (doc, context, input) => {
  const invitation = invitationFor(doc, context, input.invitationId);
  assertInvitationUsable(doc, invitation, context.now);
  return invitation;
};

export const revokeInvitation: Command<{ invitationId: unknown }, void> = (doc, context, input) => {
  const invitation = invitationFor(doc, context, input.invitationId);
  doc.invitations = doc.invitations.filter(({ id }) => id !== invitation.id);
};

export type AcceptInvitationInput = {
  invitationId: string;
  /** The new account's name. Required unless the person already has a password. */
  name?: unknown;
  /** Already hashed by the caller, for a new account. */
  passwordHash?: string;
  /** The caller checked the password of the person who already owns this email. */
  passwordVerified?: boolean;
};

/** What the accept screen needs to know before asking for a password. */
export type InvitationAccount = "new" | "existing";

export function invitationAccount(doc: AgencyDocument, invitation: Invitation): InvitationAccount {
  return findPersonByEmail(doc, invitation.email)?.passwordHash ? "existing" : "new";
}

/**
 * Accepts an invitation whose link the caller has already verified. Runs
 * without a signed-in actor: the accepting person becomes the actor. Someone
 * who already has a password must enter it (`passwordVerified`), because the
 * person who sent the invitation can also open its link. Returns the person.
 */
export const acceptInvitation: Command<AcceptInvitationInput, Person> = (doc, context, input) => {
  const invitation = doc.invitations.find(({ id }) => id === input.invitationId);
  if (!invitation) throw notFound("This invitation was revoked or already used.");
  assertInvitationUsable(doc, invitation, context.now);
  let person = findPersonByEmail(doc, invitation.email);
  if (person?.passwordHash) {
    if (!input.passwordVerified) throw new AgencyError(401, "password_required", "Enter the password for this email.", "password");
  } else {
    if (person && canSignIn(doc, person.id)) {
      throw conflict("account_needs_password", "This email already has access without a password. Ask your agency to set one up.");
    }
    if (!input.passwordHash) throw invalid("password", "Choose a password.", "required");
    const name = requireName("name", input.name, "name");
    if (!person) {
      person = { id: context.newId("person"), email: invitation.email, name, createdAt: context.now };
      doc.people.push(person);
    }
    person.name = name;
    person.passwordHash = input.passwordHash;
  }
  person.lastActiveAt = context.now;
  const acceptingContext = { ...context, actorId: person.id };
  const target = invitation.target;

  if (target.kind === "team") {
    const existing = doc.team.find(({ personId }) => personId === person.id);
    if (!existing) doc.team.push({ personId: person.id, role: target.role, joinedAt: context.now });
    if (target.role === "editor") {
      for (const key of target.workspaceKeys) {
        const workspace = doc.workspaces.find((candidate) => candidate.key === key);
        if (workspace && !workspace.members.some(({ personId }) => personId === person.id)) {
          workspace.members.push({ personId: person.id, role: "editor", addedAt: context.now, addedBy: invitation.invitedBy });
        }
      }
    }
    const firstWorkspace = target.workspaceKeys.find((key) => doc.workspaces.some((workspace) => workspace.key === key));
    if (firstWorkspace) recordActivity(doc, acceptingContext, { kind: "invitation_accepted", workspaceKey: firstWorkspace, subjectId: invitation.invitedBy });
  } else {
    const workspace = doc.workspaces.find((candidate) => candidate.key === target.workspaceKey);
    if (!workspace) throw notFound("This workspace no longer exists.");
    const membership = workspace.members.find(({ personId }) => personId === person.id);
    if (membership) {
      if (target.role === "admin") { membership.role = "admin"; delete membership.access; }
    } else if (!isAgencyAdmin(doc, person.id)) {
      workspace.members.push({ personId: person.id, role: target.role, ...(target.access && { access: target.access }), addedAt: context.now, addedBy: invitation.invitedBy });
    }
    recordActivity(doc, acceptingContext, { kind: "invitation_accepted", workspaceKey: workspace.key, subjectId: invitation.invitedBy });
  }
  doc.invitations = doc.invitations.filter(({ id }) => id !== invitation.id);
  return person;
};

// ---------------------------------------------------------------------------
// Workspaces and sites

export const createWorkspace: Command<{ name: unknown; slug: unknown }, Workspace> = (doc, context, input) => {
  actor(doc, context);
  if (!agencyCapabilities(doc, context.actorId).manageWorkspaces) throw forbidden();
  const name = requireName("name", input.name, "name for the workspace");
  const slug = requireSlug("slug", input.slug);
  assertWorkspaceAddressFree(doc, slug);
  const workspace: Workspace = { key: slug, slug, name, createdAt: context.now, sites: [], members: [], retiredSiteSlugs: [] };
  doc.workspaces.push(workspace);
  return workspace;
};

export type UpdateWorkspaceInput = { key: unknown; name?: unknown; slug?: unknown; logoUrl?: unknown };

/** Rename from the directory menu, or save the workspace Settings tab. */
export const updateWorkspace: Command<UpdateWorkspaceInput, Workspace> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  const capabilities = workspaceCapabilities(doc, context.actorId, workspace);
  if (!capabilities.editSettings) throw forbidden();
  if (input.name !== undefined) workspace.name = requireName("name", input.name, "name for the workspace");
  if (input.slug !== undefined) {
    const slug = requireSlug("slug", input.slug);
    if (slug !== workspace.slug) {
      assertWorkspaceAddressFree(doc, slug, workspace);
      if (workspace.slug !== workspace.key) doc.retiredWorkspaceKeys.push(workspace.slug);
      workspace.slug = slug;
    }
  }
  if (input.logoUrl !== undefined) {
    if (input.logoUrl === null || input.logoUrl === "") delete workspace.logoUrl;
    else workspace.logoUrl = requireLogoUrl(input.logoUrl);
  }
  return workspace;
};

/** Removes the workspace and everyone's access to it. Its sites' databases and media stay where they are. */
export const deleteWorkspace: Command<{ key: unknown; validateRemoval?: (workspace: Workspace) => void }, Workspace> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!workspaceCapabilities(doc, context.actorId, workspace).delete) throw forbidden();
  input.validateRemoval?.(workspace);
  doc.workspaces = doc.workspaces.filter((candidate) => candidate !== workspace);
  doc.retiredWorkspaceKeys.push(workspace.key);
  if (workspace.slug !== workspace.key) doc.retiredWorkspaceKeys.push(workspace.slug);
  doc.invitations = doc.invitations.flatMap((invitation) => {
    if (invitation.target.kind === "workspace") return invitation.target.workspaceKey === workspace.key ? [] : [invitation];
    const workspaceKeys = invitation.target.workspaceKeys.filter((key) => key !== workspace.key);
    return [{ ...invitation, target: { ...invitation.target, workspaceKeys } }];
  });
  return workspace;
};

export const createProject: Command<{ key: unknown; name: unknown; slug: unknown }, Project> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!workspaceCapabilities(doc, context.actorId, workspace).manageSites) throw forbidden();
  const key = requireSlug("slug", input.slug);
  const name = requireName("name", input.name, "name for the project");
  if (workspace.projects?.some((project) => project.key === key) ||
      workspace.sites.some((site) => site.slug === key) || workspace.retiredSiteSlugs.includes(key)) {
    throw conflict("address_taken", "Another project or site in this workspace uses this address.", "slug");
  }
  const project = { key, name, createdAt: context.now };
  (workspace.projects ??= []).push(project);
  return project;
};

export const renameProject: Command<{ key: unknown; projectKey: unknown; name: unknown }, Project> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!workspaceCapabilities(doc, context.actorId, workspace).manageSites) throw forbidden();
  const project = workspace.projects?.find(({ key }) => key === input.projectKey);
  const name = requireName("name", input.name, "name for the project");
  if (project) {
    project.name = name;
    return project;
  }
  const legacySite = workspace.sites.find((site) => site.projectKey === undefined && site.slug === input.projectKey);
  if (!legacySite) throw notFound("This project no longer exists.");
  const registered = { key: legacySite.slug, name, createdAt: legacySite.createdAt };
  (workspace.projects ??= []).push(registered);
  legacySite.projectKey = registered.key;
  return registered;
};

/** A site outside a project takes its own slug as its implicit project key. */
function checkSiteKey(site: Site, projects: Project[] = []) {
  if (projects.some(({ key }) => key === site.slug)) {
    throw conflict("address_taken", `Move ${site.name} to another project first. Its site key is already used by a project.`, "projectKey");
  }
}

export const deleteProject: Command<{
  key: unknown;
  projectKey: unknown;
  validateMove?: (workspace: Workspace, site: Site) => void;
}, Project> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!workspaceCapabilities(doc, context.actorId, workspace).manageSites) throw forbidden();
  const projects = workspace.projects ?? [];
  const project = projects.find(({ key }) => key === input.projectKey);
  if (!project) throw notFound("This project no longer exists.");
  const remaining = projects.filter(item => item !== project);
  const members = workspace.sites.filter(site => site.projectKey === project.key);
  const archived = (workspace.archivedSites ?? []).map(({ site }) => site).filter(site => site.projectKey === project.key);
  // Check all bindings against the original membership before detaching any site.
  for (const site of members) {
    checkSiteKey(site, remaining);
    input.validateMove?.(workspace, site);
  }
  // An archived site can't be moved, so say how to get out of the same conflict.
  for (const site of archived) {
    if (remaining.some(({ key }) => key === site.slug)) {
      throw conflict("address_taken", `Restore ${site.name} and move it to another project first. Its site key is already used by a project.`, "projectKey");
    }
    input.validateMove?.(workspace, site);
  }
  for (const site of [...members, ...archived]) delete site.projectKey;
  workspace.projects = remaining;
  // A detached site or a future project may use the same key. Keep even an
  // empty access scope because removing it would grant the whole workspace.
  const revoke = (access?: SiteAccess) => {
    if (access) access.projects = access.projects.filter(key => key !== project.key);
  };
  for (const member of workspace.members) revoke(member.access);
  for (const { target } of doc.invitations) {
    if (target.kind === "workspace" && target.workspaceKey === workspace.key) revoke(target.access);
  }
  return project;
};

export type CreateSiteInput = { key: unknown; name: unknown; slug: unknown; siteUrl?: unknown; projectKey?: unknown };

export const createSite: Command<CreateSiteInput, Site> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!workspaceCapabilities(doc, context.actorId, workspace).manageSites) throw forbidden();
  const name = requireName("name", input.name, "name for the site");
  const slug = requireSlug("slug", input.slug);
  if (RESERVED_SITE_SLUGS.has(slug)) {
    throw conflict("address_reserved", `${slug} is the address of the workspace’s ${slug === "members" ? "Members" : "Settings"} page. Choose another.`, "slug");
  }
  if (workspace.sites.some((site) => site.slug === slug) || workspace.retiredSiteSlugs.includes(slug)) {
    throw conflict("address_taken", "Another site in this workspace already uses this address.", "slug");
  }
  const project = workspace.projects?.find(({ key }) => key === input.projectKey);
  if (input.projectKey !== undefined && !project) {
    throw invalid("projectKey", "Choose a registered project in this workspace.");
  }
  if (!project && workspace.projects?.some(({ key }) => key === slug)) {
    throw conflict("address_taken", "A project already uses this address. Choose the project or another address.", "slug");
  }
  const siteUrl = requireWebsiteOrigin("siteUrl", input.siteUrl, Boolean(context.allowLocalHttp));
  const site: Site = { slug, name, features: [], ...(siteUrl ? { siteUrl } : {}), ...(project ? { projectKey: project.key } : {}), createdAt: context.now };
  workspace.sites.push(site);
  recordActivity(doc, context, { kind: "site_added", workspaceKey: workspace.key, siteSlug: slug });
  return site;
};

export type UpdateSiteInput = { key: unknown; siteSlug: unknown; name?: unknown; siteUrl?: unknown };

/** The slug never changes: storage, content and hosting all depend on it. */
export const updateSite: Command<UpdateSiteInput, Site> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!workspaceCapabilities(doc, context.actorId, workspace).manageSites) throw forbidden();
  const site = requireSite(workspace, input.siteSlug);
  if (input.name !== undefined) site.name = requireName("name", input.name, "name for the site");
  if (input.siteUrl !== undefined) {
    if (doc.hosting?.[`${workspace.key}/${site.slug}`]) {
      throw invalid("siteUrl", "Source manages this address. Connect a domain in the site’s publishing settings instead.", "address_managed");
    }
    const siteUrl = requireWebsiteOrigin("siteUrl", input.siteUrl, Boolean(context.allowLocalHttp));
    if (siteUrl) site.siteUrl = siteUrl;
    else delete site.siteUrl;
  }
  return site;
};

export type DuplicateSiteInput = {
  key: unknown;
  /** The site to copy. */
  siteSlug: unknown;
  name: unknown;
  slug: unknown;
  /** Features the source gets from the server's configuration when it has no override. */
  inherited?: () => SiteFeature[];
};

/** A new, empty site with the source's setup. Content, media and addresses stay with the source. */
export const duplicateSite: Command<DuplicateSiteInput, Site> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!isAgencyAdmin(doc, context.actorId)) throw forbidden("An agency administrator must duplicate a site.");
  const source: Site = requireSite(workspace, input.siteSlug);
  const { features } = configuredSiteFeatureSettings(source, input.inherited);
  const copy: Site = createSite(doc, context, {
    key: workspace.key, name: input.name, slug: input.slug, projectKey: source.projectKey
  });
  // The copy starts without a shop. Its own is installed after it exists, and these features are turned on then.
  copy.features = source.shop ? features.filter((feature) => !SHOP_FEATURES.has(feature)) : [...features];
  if (source.collections) copy.collections = structuredClone(source.collections);
  if (source.schemaVersion !== undefined) copy.schemaVersion = source.schemaVersion;
  if (source.forms !== undefined) copy.forms = structuredClone(source.forms);
  if (source.config) copy.config = structuredClone(source.config);
  return copy;
};

/** A move changes membership only. Keep the site's permanent data and deployment identity. */
export const moveSite: Command<{
  key: unknown;
  siteSlug: unknown;
  projectKey: unknown;
  validateMove?: (workspace: Workspace, site: Site) => void;
}, Site> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!workspaceCapabilities(doc, context.actorId, workspace).manageSites) throw forbidden();
  const site = requireSite(workspace, input.siteSlug);
  const project = workspace.projects?.find(({ key }) => key === input.projectKey);
  if (input.projectKey !== null && !project) {
    throw invalid("projectKey", "Choose a project in this workspace or select Standalone sites.");
  }
  if (site.projectKey === project?.key) return site;
  if (!project) checkSiteKey(site, workspace.projects);
  input.validateMove?.(workspace, site);
  if (project) site.projectKey = project.key;
  else delete site.projectKey;
  return site;
};

type SiteFeatureTarget = {
  key: unknown;
  siteSlug: unknown;
  inherited?: () => SiteFeature[];
};

function requireSite(workspace: Workspace, siteSlug: unknown): Site {
  const site = workspace.sites.find((candidate) => candidate.slug === siteSlug);
  if (!site) throw notFound("This site no longer exists.");
  return site;
}

function configuredSiteFeatureSettings(site: Site, inherited?: () => SiteFeature[]): SiteFeatureSettings {
  if (site.features === undefined) return { features: inherited?.() ?? [...LEGACY_SITE_FEATURES], override: null };
  let override: SiteFeature[];
  try {
    override = parseSiteFeatures(site.features);
  } catch {
    throw new AgencyError(503, "features_unconfigured", "Check the website's platform feature configuration.");
  }
  return { features: override, override };
}

export const siteFeatureSettings: Command<SiteFeatureTarget, SiteFeatureSettings> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  const site = requireSite(workspace, input.siteSlug);
  if (!canOpenSite(doc, context.actorId, workspace, site.slug)) throw notFound("Site not found.");
  return configuredSiteFeatureSettings(site, input.inherited);
};

type UpdateSiteFeatureTarget = SiteFeatureTarget & {
  features: unknown;
  /** The site's shop has just been installed, or already was. */
  shopInstalled?: boolean;
  /** `removed` lists what this save switches off. */
  validate?: (workspace: Workspace, site: Site, features: readonly SiteFeature[], removed: readonly SiteFeature[]) => void;
};

/** Settings that can't be read count as everything, so saving over them skips no check and still closes the shop. */
function savedFeatures(site: Site, inherited?: () => SiteFeature[]): readonly SiteFeature[] {
  try {
    return configuredSiteFeatureSettings(site, inherited).features;
  } catch {
    return SITE_FEATURES;
  }
}

export const setSiteFeatures: Command<UpdateSiteFeatureTarget, SiteFeatureSettings> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!workspaceCapabilities(doc, context.actorId, workspace).manageSites) throw forbidden();
  const site = requireSite(workspace, input.siteSlug);
  const previous = savedFeatures(site, input.inherited);
  if (input.features === null) {
    delete site.features;
  } else {
    try {
      site.features = parseSiteFeatures(input.features);
    } catch (error) {
      throw invalid("features", error instanceof Error ? error.message : "Choose supported website capabilities.");
    }
  }
  if (input.shopInstalled) site.shop = true;
  const settings = configuredSiteFeatureSettings(site, input.inherited);
  const removed = previous.filter((feature) => !settings.features.includes(feature));
  input.validate?.(workspace, site, settings.features, removed);
  if (settings.features.includes("commerce")) delete site.shopOffAt;
  else if (removed.includes("commerce")) site.shopOffAt = context.now;
  return settings;
};

type SiteTarget = { key: unknown; siteSlug: unknown };

/**
 * Takes the site out of the CMS for everyone. Its settings, content, access
 * and hosting binding are kept for `restoreSite`, and its slug stays reserved.
 */
export const archiveSite: Command<SiteTarget & { validateRemoval?: (workspace: Workspace, site: Site) => void }, Site> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!workspaceCapabilities(doc, context.actorId, workspace).manageSites) throw forbidden();
  const site = requireSite(workspace, input.siteSlug);
  input.validateRemoval?.(workspace, site);
  workspace.sites = workspace.sites.filter((candidate) => candidate !== site);
  workspace.retiredSiteSlugs.push(site.slug);
  (workspace.archivedSites ??= []).push({ site, archivedAt: context.now, archivedBy: context.actorId });
  return site;
};

/** Brings an archived site back. Its project may have changed or gone in the meantime. */
export const restoreSite: Command<SiteTarget, Site> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!workspaceCapabilities(doc, context.actorId, workspace).manageSites) throw forbidden();
  const site = workspace.archivedSites?.find((entry) => entry.site.slug === input.siteSlug)?.site;
  if (!site) throw notFound("This site isn’t archived in this workspace.");
  if (workspace.sites.some(({ slug }) => slug === site.slug)) {
    throw conflict("address_taken", "Another site in this workspace already uses this address.", "slug");
  }
  if (site.projectKey !== undefined && !workspace.projects?.some(({ key }) => key === site.projectKey)) delete site.projectKey;
  if (site.projectKey === undefined && workspace.projects?.some(({ key }) => key === site.slug)) {
    throw conflict("address_taken", `A project already uses ${site.slug}, so ${site.name} can’t be restored outside a project. Delete that project first.`, "projectKey");
  }
  workspace.archivedSites = workspace.archivedSites?.filter((entry) => entry.site !== site);
  workspace.retiredSiteSlugs = workspace.retiredSiteSlugs.filter((slug) => slug !== site.slug);
  workspace.sites.push(site);
  return site;
};

// ---------------------------------------------------------------------------
// Workspace members

/**
 * The selection replaces the previous one. Someone who already holds access to
 * an archived site may keep it for when the site returns, only while the
 * selection still lists it. Nobody can be newly granted an archived site.
 */
function siteAccess(workspace: Workspace, role: WorkspaceRole, value: unknown, held?: SiteAccess): SiteAccess | undefined {
  if (value === undefined || value === null) return undefined;
  if (role !== "editor" || !value || typeof value !== "object" ||
      Object.keys(value).some((key) => key !== "projects" && key !== "sites")) {
    throw invalid("access", "Only editors can have restricted site access.");
  }
  const { sites, projects } = value as SiteAccess;
  if (!Array.isArray(sites) || !Array.isArray(projects) ||
      !sites.every((slug) => workspace.sites.some((site) => site.slug === slug) ||
        (held?.sites.includes(slug) && workspace.archivedSites?.some(({ site }) => site.slug === slug))) ||
      !projects.every((key) => workspace.projects?.some((project) => project.key === key))) {
    throw invalid("access", "Choose projects and sites within this workspace.");
  }
  return { sites: [...new Set(sites)], projects: [...new Set(projects)] };
}

export const assignSiteAccess: Command<{ key: unknown; personId: unknown; access: unknown }, SiteAccess | null> = (doc, context, input) => {
  const { workspace, membership } = memberOf(doc, context, input.key, input.personId);
  if (input.access === undefined || membership.role !== "editor" || isAgencyAdmin(doc, membership.personId)) {
    throw invalid("access", "Choose an editor and supply a scope or explicitly grant the whole workspace.");
  }
  const access = siteAccess(workspace, membership.role, input.access, membership.access);
  if (access) membership.access = access;
  else delete membership.access;
  return access ?? null;
};

export const inviteMember: Command<{ key: unknown; email: unknown; role: unknown; access?: unknown }, Invitation> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!workspaceCapabilities(doc, context.actorId, workspace).invite) throw forbidden();
  const email = requireEmail("email", input.email);
  const role = requireWorkspaceRole(input.role);
  const access = siteAccess(workspace, role, input.access);
  const existing = findPersonByEmail(doc, email);
  if (existing && workspaceRole(doc, existing.id, workspace)) {
    throw conflict("already_member", `This person is already in ${workspace.name}.`, "email");
  }
  // Agency addresses join through the team, so a client can't open an account in the agency's name.
  if (invitationDomainIssue(doc, "workspace", email, context.actorId)) {
    throw invalid("email", `Addresses at ${emailDomain(email)} join through the agency team. Ask your agency to add them.`, "domain_reserved");
  }
  const pending = doc.invitations.some((invitation) =>
    invitation.email === email && invitation.target.kind === "workspace" && invitation.target.workspaceKey === workspace.key);
  if (pending) throw conflict("already_invited", "This person already has an invitation. Resend it from the Members tab.", "email");
  assertRoomForInvitation(doc.invitations.filter(({ target }) => target.kind === "workspace" && target.workspaceKey === workspace.key).length);
  const invitation: Invitation = {
    id: context.newId("inv"),
    email,
    target: { kind: "workspace", workspaceKey: workspace.key, role, ...(access && { access }) },
    invitedBy: context.actorId,
    createdAt: context.now,
    sentAt: context.now,
    expiresAt: invitationExpiry(context.now),
    nonce: context.newNonce()
  };
  doc.invitations.push(invitation);
  return invitation;
};

function memberOf(doc: AgencyDocument, context: CommandContext, key: unknown, personId: unknown) {
  const workspace = workspaceFor(doc, context, key);
  if (!workspaceCapabilities(doc, context.actorId, workspace).manageMembers) throw forbidden();
  const membership = workspace.members.find((member) => member.personId === personId);
  if (!membership) throw notFound("This person is no longer a member.");
  return { workspace, membership };
}

export const changeMemberRole: Command<{ key: unknown; personId: unknown; role: unknown }, void> = (doc, context, input) => {
  const { workspace, membership } = memberOf(doc, context, input.key, input.personId);
  const role = requireWorkspaceRole(input.role);
  assertKeepsAnAdmin(workspace, membership.personId, role);
  if (role === "admin") delete membership.access;
  membership.role = role;
};

export const removeMember: Command<{ key: unknown; personId: unknown }, void> = (doc, context, input) => {
  const { workspace, membership } = memberOf(doc, context, input.key, input.personId);
  assertKeepsAnAdmin(workspace, membership.personId, undefined);
  workspace.members = workspace.members.filter((member) => member !== membership);
};

// ---------------------------------------------------------------------------
// Activity

export const markNotificationsRead: Command<void, void> = (doc, context) => {
  actor(doc, context);
  doc.readMarkers[context.actorId] = context.now;
};

/** Records a publish from a site that the actor can open. */
export const recordPublish: Command<{ key: string; siteSlug: string }, void> = (doc, context, input) => {
  const workspace = workspaceFor(doc, context, input.key);
  if (!workspace.sites.some(({ slug }) => slug === input.siteSlug)) return;
  recordActivity(doc, context, { kind: "site_published", workspaceKey: workspace.key, siteSlug: input.siteSlug });
};

/** Notes that the actor used the CMS. Returns false when the stored time is recent enough to skip the write. */
export const touchLastActive: Command<{ minimumGapMs: number }, boolean> = (doc, context, { minimumGapMs }) => {
  const person = actor(doc, context);
  if (person.lastActiveAt && Date.parse(context.now) - Date.parse(person.lastActiveAt) < minimumGapMs) return false;
  person.lastActiveAt = context.now;
  return true;
};
