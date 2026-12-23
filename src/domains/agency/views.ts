import {
  canOpenSite,
  agencyCapabilities,
  findPerson,
  isAgencyAdmin,
  ownerOf,
  teamRole,
  visibleWorkspaces,
  workspaceCapabilities,
  workspaceRole,
  type AgencyCapabilities,
  type WorkspaceCapabilities
} from "./access.js";
import { invitationAccount, invitationBlock, invitationDomainIssue, type InvitationAccount } from "./commands.js";
import { notFound } from "./errors.js";
import { projectKeyForSite, workspaceProjects, type ProjectView } from "./projects.js";
import type { ActivityKind, AgencyDocument, AgencyRole, ArchivedSite, Invitation, Person, Site, SiteAccess, SiteHosting, TeamRole, Workspace, WorkspaceRole } from "./model.js";

/**
 * Read models the CMS renders. They never include password hashes,
 * invitation nonces or anything the viewer isn't allowed to see.
 */

export type PersonSummary = { id: string; name: string; email: string };

export type MeView = {
  person: PersonSummary;
  agency: { name: string };
  /** Unset for people who only belong to client workspaces. */
  role?: AgencyRole;
  capabilities: AgencyCapabilities;
  unreadNotifications: number;
};

export type SiteView = Pick<Site, "slug" | "name" | "siteUrl" | "previewImageUrl"> & { projectKey: string };

export type WorkspaceView = {
  key: string;
  slug: string;
  name: string;
  logoUrl?: string;
  sites: SiteView[];
  projects: ProjectView[];
  /** Members of the workspace itself; agency admins who can open every workspace aren't counted. */
  memberCount: number;
  role: WorkspaceRole;
  capabilities: WorkspaceCapabilities;
  /** Only for people who can manage sites. Most recently archived first. */
  archivedSites?: ArchivedSiteView[];
};

/** `archivedBy` is the person's name, while they still have an account. */
export type ArchivedSiteView = { slug: string; name: string; siteUrl?: string; archivedAt: string; archivedBy?: string };

export type InvitationView = {
  access?: SiteAccess;
  id: string;
  email: string;
  role: TeamRole | WorkspaceRole;
  /** Team invitations for editors: the workspaces they'll open. */
  workspaceKeys?: string[];
  invitedBy?: PersonSummary;
  sentAt: string;
  expiresAt: string;
  expired: boolean;
  /** Existing links are safe to copy only when neither blocked nor expired. */
  blocked?: ReturnType<typeof invitationBlock>;
  /** A replacement would be sent by the viewer, who may differ from the original sender. */
  canResend?: boolean;
};

export type TeammateView = PersonSummary & {
  role: AgencyRole;
  /** "all" for owners and admins; editors list keys (or only a count for viewers who can't manage the team). */
  workspaces: "all" | { count: number; keys?: string[] };
  lastActiveAt?: string;
  isYou: boolean;
};

export type TeamView = {
  agencyName: string;
  people: TeammateView[];
  /** Only for people who can manage the team. */
  invitations?: InvitationView[];
};

export type MemberView = PersonSummary & {
  access?: SiteAccess;
  role: WorkspaceRole;
  /** On the agency team (tagged "Agency"). */
  agency: boolean;
  lastActiveAt?: string;
  isYou: boolean;
};

export type MembersView = {
  workspace: { key: string; slug: string; name: string; logoUrl?: string };
  members: MemberView[];
  /** Only for people who can invite. */
  invitations?: InvitationView[];
  /** Agency owners and admins, who can open the workspace without being members. */
  agencyAdmins: PersonSummary[];
  agencyName: string;
};

export type AgencySettingsView = {
  name: string;
  replyTo?: string;
  teamDomains: string[];
  clientsCanInvite: boolean;
  owner?: PersonSummary;
  /** Admins who could become the owner. Only for the owner. */
  transferCandidates?: PersonSummary[];
};

export type NotificationView = {
  id: string;
  at: string;
  kind: ActivityKind;
  actor: PersonSummary;
  workspace: { key: string; slug: string; name: string };
  site?: { slug: string; name: string };
  /** Set when the viewer is the person the activity was about. */
  aboutYou: boolean;
  unread: boolean;
};

const byName = new Intl.Collator("en", { sensitivity: "base", numeric: true });

function summary(person: Person): PersonSummary {
  return { id: person.id, name: person.name, email: person.email };
}

function summaryOf(doc: AgencyDocument, personId: string): PersonSummary | undefined {
  const person = findPerson(doc, personId);
  return person && summary(person);
}

function invitationView(doc: AgencyDocument, invitation: Invitation, now: string, viewer: string): InvitationView {
  return {
    id: invitation.id,
    blocked: invitationBlock(doc, invitation),
    canResend: !invitationDomainIssue(doc, invitation.target.kind, invitation.email, viewer),
    email: invitation.email,
    role: invitation.target.role,
    ...(invitation.target.kind === "workspace" && invitation.target.access ? { access: invitation.target.access } : {}),
    ...(invitation.target.kind === "team" && invitation.target.role === "editor" ? { workspaceKeys: invitation.target.workspaceKeys } : {}),
    invitedBy: summaryOf(doc, invitation.invitedBy),
    sentAt: invitation.sentAt,
    expiresAt: invitation.expiresAt,
    expired: Date.parse(invitation.expiresAt) <= Date.parse(now)
  };
}

// Only use a completed managed binding. A manually entered website URL
// is not evidence that a site produces a thumbnail.
function siteView(site: Site, hosting?: SiteHosting): SiteView {
  const { slug, name, siteUrl } = site;
  const origin = hosting?.state === "ready" ? hosting.productionUrl : undefined;
  const previewImageUrl = origin && /^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(origin)
    ? origin + "/three-acts-thumbnail.jpg" : site.previewImageUrl;
  return { slug, name, projectKey: projectKeyForSite(site), ...(siteUrl ? { siteUrl } : {}), ...(previewImageUrl ? { previewImageUrl } : {}) };
}

function archivedSiteView(doc: AgencyDocument, { site, archivedAt, archivedBy }: ArchivedSite): ArchivedSiteView {
  const person = findPerson(doc, archivedBy);
  return {
    slug: site.slug, name: site.name, ...(site.siteUrl ? { siteUrl: site.siteUrl } : {}),
    archivedAt, ...(person ? { archivedBy: person.name } : {})
  };
}

function workspaceView(doc: AgencyDocument, personId: string, workspace: Workspace): WorkspaceView {
  const sites = workspace.sites.filter((site) => canOpenSite(doc, personId, workspace, site.slug));
  const access = isAgencyAdmin(doc, personId) ? undefined : workspace.members.find((m) => m.personId === personId)?.access;
  const capabilities = workspaceCapabilities(doc, personId, workspace);
  return {
    key: workspace.key,
    slug: workspace.slug,
    name: workspace.name,
    ...(workspace.logoUrl ? { logoUrl: workspace.logoUrl } : {}),
    sites: sites.map(site => siteView(site, doc.hosting?.[workspace.key + "/" + site.slug])),
    projects: workspaceProjects(workspace).filter(({ key }) =>
      !access || access.projects.includes(key) || sites.some((site) => projectKeyForSite(site) === key)),
    memberCount: access ? 1 : workspace.members.length,
    role: workspaceRole(doc, personId, workspace) ?? "editor",
    capabilities,
    ...(capabilities.manageSites ? {
      archivedSites: (workspace.archivedSites ?? [])
        .map((entry) => archivedSiteView(doc, entry))
        .sort((left, right) => right.archivedAt.localeCompare(left.archivedAt))
    } : {})
  };
}

export function meView(doc: AgencyDocument, personId: string): MeView {
  const person = findPerson(doc, personId);
  if (!person) throw notFound("Your account no longer exists.");
  const role = teamRole(doc, personId);
  return {
    person: summary(person),
    agency: { name: doc.settings.name },
    ...(role ? { role } : {}),
    capabilities: agencyCapabilities(doc, personId),
    unreadNotifications: notificationsView(doc, personId).filter(({ unread }) => unread).length
  };
}

export function directoryView(doc: AgencyDocument, personId: string): WorkspaceView[] {
  return visibleWorkspaces(doc, personId)
    .map((workspace) => workspaceView(doc, personId, workspace))
    .sort((left, right) => byName.compare(left.name, right.name));
}

export function workspaceDetailView(doc: AgencyDocument, personId: string, key: string): WorkspaceView {
  const workspace = doc.workspaces.find((candidate) => candidate.key === key);
  if (!workspace || !workspaceRole(doc, personId, workspace)) throw notFound("This workspace no longer exists.");
  return workspaceView(doc, personId, workspace);
}

const roleOrder: Record<AgencyRole, number> = { owner: 0, admin: 1, editor: 2 };

export function teamView(doc: AgencyDocument, personId: string, now: string): TeamView {
  const capabilities = agencyCapabilities(doc, personId);
  if (!capabilities.viewTeam) throw notFound("Only the agency team can see the team.");
  const people = doc.team.flatMap((member): TeammateView[] => {
    const person = findPerson(doc, member.personId);
    if (!person) return [];
    const keys = doc.workspaces.filter((workspace) => workspace.members.some((row) => row.personId === person.id)).map(({ key }) => key);
    return [{
      ...summary(person),
      role: member.role,
      workspaces: member.role === "editor" ? { count: keys.length, ...(capabilities.manageTeam ? { keys } : {}) } : "all",
      ...(person.lastActiveAt ? { lastActiveAt: person.lastActiveAt } : {}),
      isYou: person.id === personId
    }];
  }).sort((left, right) =>
    Number(right.isYou) - Number(left.isYou) || roleOrder[left.role] - roleOrder[right.role] || byName.compare(left.name, right.name));
  return {
    agencyName: doc.settings.name,
    people,
    ...(capabilities.manageTeam ? {
      invitations: doc.invitations
        .filter(({ target }) => target.kind === "team")
        .map((invitation) => invitationView(doc, invitation, now, personId))
        .sort((left, right) => left.sentAt.localeCompare(right.sentAt))
    } : {})
  };
}

/**
 * Grants for archived sites are listed with the rest, so an admin sees and can
 * clear them. A slug from an older, permanent removal can't be granted or used.
 */
function accessView(workspace: Workspace, access: SiteAccess): SiteAccess {
  const known = new Set([...workspace.sites, ...(workspace.archivedSites ?? []).map(({ site }) => site)].map(({ slug }) => slug));
  return { projects: access.projects, sites: access.sites.filter((slug) => known.has(slug)) };
}

export function membersView(doc: AgencyDocument, personId: string, key: string, now: string): MembersView {
  const workspace = doc.workspaces.find((candidate) => candidate.key === key);
  if (!workspace || !workspaceRole(doc, personId, workspace)) throw notFound("This workspace no longer exists.");
  const capabilities = workspaceCapabilities(doc, personId, workspace);
  const restricted = !capabilities.manageMembers && workspace.members.some(m => m.personId === personId && m.access !== undefined);
  const visible = restricted ? workspace.members.filter(m => m.personId === personId) : workspace.members;
  const members = visible.flatMap((member): MemberView[] => {
    const person = findPerson(doc, member.personId);
    if (!person) return [];
    return [{
      ...summary(person),
      role: member.role,
      ...(capabilities.manageMembers && member.access ? { access: accessView(workspace, member.access) } : {}),
      agency: Boolean(teamRole(doc, person.id)),
      ...(person.lastActiveAt ? { lastActiveAt: person.lastActiveAt } : {}),
      isYou: person.id === personId
    }];
  }).sort((left, right) =>
    Number(left.agency) - Number(right.agency) || (left.role === right.role ? 0 : left.role === "admin" ? -1 : 1) || byName.compare(left.name, right.name));
  const agencyAdmins = restricted ? [] : doc.team
    .filter(({ personId: id }) => isAgencyAdmin(doc, id))
    .sort((left, right) => roleOrder[left.role] - roleOrder[right.role])
    .flatMap(({ personId: id }) => summaryOf(doc, id) ?? []);
  return {
    workspace: { key: workspace.key, slug: workspace.slug, name: workspace.name, ...(workspace.logoUrl ? { logoUrl: workspace.logoUrl } : {}) },
    members,
    ...(capabilities.invite ? {
      invitations: doc.invitations
        .filter(({ target }) => target.kind === "workspace" && target.workspaceKey === workspace.key)
        .map((invitation) => invitationView(doc, invitation, now, personId))
        .sort((left, right) => left.sentAt.localeCompare(right.sentAt))
    } : {}),
    agencyAdmins,
    agencyName: doc.settings.name
  };
}

export function agencySettingsView(doc: AgencyDocument, personId: string): AgencySettingsView {
  const capabilities = agencyCapabilities(doc, personId);
  if (!capabilities.viewSettings) throw notFound("Only the agency team can see agency settings.");
  const owner = ownerOf(doc);
  return {
    name: doc.settings.name,
    ...(doc.settings.replyTo ? { replyTo: doc.settings.replyTo } : {}),
    teamDomains: [...doc.settings.teamDomains],
    clientsCanInvite: doc.settings.clientsCanInvite,
    ...(owner ? { owner: summary(owner) } : {}),
    ...(capabilities.transferOwnership ? {
      transferCandidates: doc.team
        .filter(({ role }) => role === "admin")
        .flatMap(({ personId: id }) => summaryOf(doc, id) ?? [])
        .sort((left, right) => byName.compare(left.name, right.name))
    } : {})
  };
}

/** Recent activity in the workspaces the viewer can open now, excluding their own. */
export function notificationsView(doc: AgencyDocument, personId: string, limit = 30): NotificationView[] {
  const readAt = doc.readMarkers[personId];
  const views: NotificationView[] = [];
  for (const entry of doc.activity) {
    if (views.length >= limit) break;
    if (entry.actorId === personId) continue;
    const workspace = doc.workspaces.find(({ key }) => key === entry.workspaceKey);
    if (!workspace || !workspaceRole(doc, personId, workspace)) continue;
    if (entry.siteSlug && !canOpenSite(doc, personId, workspace, entry.siteSlug)) continue;
    // Access grants are only news to the person who was given access, and to nobody else.
    if (entry.kind === "workspace_access_granted" && entry.subjectId !== personId) continue;
    const actor = summaryOf(doc, entry.actorId);
    if (!actor) continue;
    const site = entry.siteSlug ? workspace.sites.find(({ slug }) => slug === entry.siteSlug) : undefined;
    views.push({
      id: entry.id,
      at: entry.at,
      kind: entry.kind,
      actor,
      workspace: { key: workspace.key, slug: workspace.slug, name: workspace.name },
      ...(site ? { site: { slug: site.slug, name: site.name } } : {}),
      aboutYou: entry.subjectId === personId,
      unread: !readAt || entry.at > readAt
    });
  }
  return views;
}

/** What an invitation sends back: `link` when no email provider is set up, so the inviter copies it. */
export type InvitationSent = { invitationId: string; delivery: "email" | "link"; link?: string };

/** What the accept screen shows before asking for a name or password. Only someone holding the link sees it. */
export type InvitationPreview = {
  email: string;
  agencyName: string;
  /** The workspace's name, or the agency's name for a team invitation. */
  joining: string;
  kind: "team" | "workspace";
  role: TeamRole | WorkspaceRole;
  invitedBy?: string;
  /** `existing`: the email already has a password, so the screen asks for it instead of a new one. */
  account: InvitationAccount;
  expiresAt: string;
};

export function invitationPreviewView(doc: AgencyDocument, invitation: Invitation): InvitationPreview {
  const target = invitation.target;
  const inviter = summaryOf(doc, invitation.invitedBy);
  const joining = target.kind === "team"
    ? doc.settings.name
    : doc.workspaces.find(({ key }) => key === target.workspaceKey)?.name ?? "a workspace";
  return {
    email: invitation.email,
    agencyName: doc.settings.name,
    joining,
    kind: target.kind,
    role: target.role,
    ...(inviter ? { invitedBy: inviter.name } : {}),
    account: invitationAccount(doc, invitation),
    expiresAt: invitation.expiresAt
  };
}
