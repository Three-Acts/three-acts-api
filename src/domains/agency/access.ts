import type { AgencyDocument, AgencyRole, Person, Workspace, WorkspaceRole } from "./model.js";
import { normalizeEmail } from "./values.js";

export type AgencyCapabilities = {
  /** Create, rename from the directory, and delete client workspaces. */
  manageWorkspaces: boolean;
  /** See the Team tab. Everyone on the team can. */
  viewTeam: boolean;
  /** Invite teammates, change their roles and workspace access, remove them, see invitations. */
  manageTeam: boolean;
  /** See the agency Settings tab. Everyone on the team can. */
  viewSettings: boolean;
  editSettings: boolean;
  transferOwnership: boolean;
};

export type WorkspaceCapabilities = {
  /** Open the workspace and edit and publish its sites. */
  open: boolean;
  /** Add and remove sites. */
  manageSites: boolean;
  /** Read and change custom collection definitions. Agency owners and admins only. */
  manageCollections: boolean;
  /** See and change members' roles, remove members. */
  manageMembers: boolean;
  /** Supports restricting client editors at invitation and afterwards. */
  editorAccess?: true;
  /** Invite people, resend and revoke invitations, see pending invitations. */
  invite: boolean;
  /** Change the name, address and logo. */
  editSettings: boolean;
  /** Agency owners and admins only. */
  delete: boolean;
};

const NO_WORKSPACE_ACCESS: WorkspaceCapabilities = {
  open: false, manageSites: false, manageCollections: false, manageMembers: false, invite: false, editSettings: false, delete: false
};

export function findPerson(doc: AgencyDocument, personId: string): Person | undefined {
  return doc.people.find(({ id }) => id === personId);
}

export function findPersonByEmail(doc: AgencyDocument, email: string): Person | undefined {
  const normalized = normalizeEmail(email);
  return doc.people.find((person) => person.email === normalized);
}

/** A workspace by its immutable key or, failing that, by its current address. */
export function findWorkspace(doc: AgencyDocument, reference: string): Workspace | undefined {
  return doc.workspaces.find(({ key }) => key === reference) ?? doc.workspaces.find(({ slug }) => slug === reference);
}

export function teamRole(doc: AgencyDocument, personId: string): AgencyRole | undefined {
  return doc.team.find((member) => member.personId === personId)?.role;
}

export function isAgencyAdmin(doc: AgencyDocument, personId: string): boolean {
  const role = teamRole(doc, personId);
  return role === "owner" || role === "admin";
}

export function ownerOf(doc: AgencyDocument): Person | undefined {
  const owner = doc.team.find(({ role }) => role === "owner");
  return owner && findPerson(doc, owner.personId);
}

/** Agency owners and admins act as admins in every workspace; everyone else needs a membership. */
export function workspaceRole(doc: AgencyDocument, personId: string, workspace: Workspace): WorkspaceRole | undefined {
  if (isAgencyAdmin(doc, personId)) return "admin";
  return workspace.members.find((member) => member.personId === personId)?.role;
}

export function agencyCapabilities(doc: AgencyDocument, personId: string): AgencyCapabilities {
  const role = teamRole(doc, personId);
  const admin = role === "owner" || role === "admin";
  return {
    manageWorkspaces: admin,
    viewTeam: Boolean(role),
    manageTeam: admin,
    viewSettings: Boolean(role),
    editSettings: admin,
    transferOwnership: role === "owner"
  };
}

export function workspaceCapabilities(doc: AgencyDocument, personId: string, workspace: Workspace): WorkspaceCapabilities {
  const role = workspaceRole(doc, personId, workspace);
  if (!role) return NO_WORKSPACE_ACCESS;
  const admin = role === "admin";
  const onTeam = Boolean(teamRole(doc, personId));
  return {
    open: true,
    manageSites: admin,
    manageCollections: isAgencyAdmin(doc, personId),
    manageMembers: admin,
    ...(admin && { editorAccess: true as const }),
    invite: admin && (onTeam || doc.settings.clientsCanInvite),
    editSettings: admin,
    delete: isAgencyAdmin(doc, personId)
  };
}

export function visibleWorkspaces(doc: AgencyDocument, personId: string): Workspace[] {
  return doc.workspaces.filter((workspace) => workspaceRole(doc, personId, workspace));
}

export function canOpenSite(doc: AgencyDocument, personId: string, workspace: Workspace, slug: string): boolean {
  const site = workspace.sites.find((candidate) => candidate.slug === slug);
  if (!site) return false;
  if (isAgencyAdmin(doc, personId)) return true;
  const member = workspace.members.find((entry) => entry.personId === personId);
  if (!member) return false;
  const access = member.access;
  return access === undefined || access.sites.includes(slug) || access.projects.includes(site.projectKey ?? slug);
}

/** Someone can sign in while they're on the team or belong to at least one workspace. */
export function canSignIn(doc: AgencyDocument, personId: string): boolean {
  return Boolean(teamRole(doc, personId)) || doc.workspaces.some((workspace) => workspace.members.some((member) => member.personId === personId));
}

/** Members holding the admin role in a workspace (agency admins, who are admins implicitly, aren't counted). */
export function adminMembers(workspace: Workspace): string[] {
  return workspace.members.filter(({ role }) => role === "admin").map(({ personId }) => personId);
}
