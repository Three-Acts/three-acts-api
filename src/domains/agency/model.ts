import type { SiteFeature } from "../../contracts/site-contract.js";
import type { SiteConfig } from "./site-config.js";

/**
 * The agency document: who is on the agency team, which client workspaces
 * exist, who belongs to each, pending invitations and recent activity.
 *
 * The API keeps one document per agency (Supabase when hosted, a JSON file
 * locally) and the CMS mock keeps one in memory. Both apply the same commands
 * from `commands.ts`, so the rules below hold wherever the document lives.
 */

/** A role on the agency team. There is exactly one owner. */
export type AgencyRole = "owner" | "admin" | "editor";
/** A role that an invitation or a role change can grant. Ownership only moves by transfer. */
export type TeamRole = Exclude<AgencyRole, "owner">;
/** A role inside one client workspace. Agency owners and admins act as admins everywhere. */
export type WorkspaceRole = "admin" | "editor";

export type Person = {
  id: string;
  /** Lowercase. Unique across the document. */
  email: string;
  name: string;
  /** Set once the person has a password. Never leaves the server. */
  passwordHash?: string;
  /** Rotated when an editor replaces their password. Older sessions omit it. */
  sessionVersion?: string;
  createdAt: string;
  lastActiveAt?: string;
};

export type TeamMembership = {
  personId: string;
  role: AgencyRole;
  joinedAt: string;
};

/** Absent means the whole workspace. Empty lists grant no sites. */
export type SiteAccess = { projects: string[]; sites: string[] };

export type WorkspaceMembership = {
  access?: SiteAccess;
  personId: string;
  role: WorkspaceRole;
  addedAt: string;
  addedBy?: string;
};

export type Project = {
  /** Immutable within the organisation. Renaming a project changes only its label. */
  key: string;
  name: string;
  createdAt: string;
};

export type FormRecipients = {
  default: string[];
  /** A listed form uses only its own addresses, even when the list is empty. */
  forms: Record<string, string[]>;
};

/** Validated form definitions and notification addresses. Returned only by the site's own forms route. */
export type SiteForms = { version: number; definitions?: unknown[]; recipients?: FormRecipients };

export type Site = {
  /** Validated, operator-managed editorial definitions, never raw SQL. */
  collections?: unknown[];
  schemaVersion?: number;
  /** Immutable. Part of the site's environment prefix, storage paths and CMS links. */
  slug: string;
  name: string;
  /** Public HTTPS origin. Unset for a site that isn't live ("CMS only"). */
  siteUrl?: string;
  previewImageUrl?: string;
  /** Unassigned legacy sites keep the project key derived from their own slug. */
  projectKey?: string;
  /** An absent override inherits the operator configuration. */
  features?: SiteFeature[];
  /** Overrides the site's PLATFORM_FORMS and FORM_INBOX settings, each part on its own. */
  forms?: SiteForms;
  /** Commerce, payment and email settings with encrypted credentials. Only the config route returns it. */
  config?: SiteConfig;
  /** Its shop exists in the shared database. Set once and never removed, even while commerce is off. */
  shop?: true;
  /** When commerce was last turned off. Absent while it is on, and on a site that never sold anything. */
  shopOffAt?: string;
  createdAt: string;
};

/** A site taken out of the CMS that can be restored with its content, settings and access. */
export type ArchivedSite = { site: Site; archivedAt: string; archivedBy: string };

export type Workspace = {
  /**
   * Immutable identity: the environment prefix (`WORKSPACE_<KEY>_…`), storage
   * paths, the `X-Workspace` header and shop sessions all use it, so changing
   * the address never disconnects a site from its database or media.
   */
  key: string;
  /** The editable address used in CMS links (`/workspaces/<slug>`). */
  slug: string;
  name: string;
  logoUrl?: string;
  createdAt: string;
  sites: Site[];
  /** Absent in documents created before projects were registered. */
  projects?: Project[];
  members: WorkspaceMembership[];
  /**
   * Site slugs that were removed. They can't be reused, so a new site never
   * inherits old data. An archived site's slug stays here until it's restored.
   */
  retiredSiteSlugs: string[];
  /** Absent until the first site is archived. Older removals left only a retired slug. */
  archivedSites?: ArchivedSite[];
};

export type InvitationTarget =
  | { kind: "team"; role: TeamRole; workspaceKeys: string[] }
  | { kind: "workspace"; workspaceKey: string; role: WorkspaceRole; access?: SiteAccess };

export type Invitation = {
  id: string;
  /** Lowercase. */
  email: string;
  target: InvitationTarget;
  invitedBy: string;
  createdAt: string;
  sentAt: string;
  expiresAt: string;
  /**
   * Changes on every resend so older links stop working. The API signs
   * `id` and `nonce` into the link; the document never holds a usable link.
   */
  nonce: string;
};

export type ActivityKind = "invitation_accepted" | "site_published" | "workspace_access_granted" | "site_added";

export type Activity = {
  id: string;
  at: string;
  kind: ActivityKind;
  actorId: string;
  workspaceKey: string;
  siteSlug?: string;
  /** The person an action was about, such as who was given access. */
  subjectId?: string;
};

export type AgencySettings = {
  name: string;
  /** Invitations and notifications reply to this address. */
  replyTo?: string;
  /** Lowercase domains. Empty allows any address to join the team. */
  teamDomains: string[];
  /** Whether workspace admins who aren't on the agency team can invite people. */
  clientsCanInvite: boolean;
};

export type HostingProvider = "github" | "vercel" | "cloudflare";
/** Why setup stopped, in Source's own words. Never provider response text. */
export type HostingProblem = { provider: HostingProvider; message: string };

/** Internal only. No credentials are stored in the directory. */
export type SiteHosting = {
  org: string; team: string; repo: string; visibility: "public" | "private";
  repoId?: number; productionId?: string; stagingId?: string;
  productionUrl?: string; stagingUrl?: string;
  state: "working" | "failed" | "ready" | "reconcile";
  pending?: { kind: "repoId" | "productionId" | "stagingId" | "productionBuild" | "stagingBuild"; token: string;
    /** When the provider write was about to be sent. Rows without it can never prove what they created. */
    startedAt?: string };
  problem?: HostingProblem;
  step: "repository" | "production" | "staging" | "deploy" | "complete";
  lease?: string; expires?: number;
  productionBuild?: string; stagingBuild?: string;
};

export type AgencyDocument = {
  hosting?: Record<string, SiteHosting>;
  schema: 1;
  settings: AgencySettings;
  people: Person[];
  team: TeamMembership[];
  workspaces: Workspace[];
  invitations: Invitation[];
  /** Newest first, capped at `ACTIVITY_LIMIT`. */
  activity: Activity[];
  /** When each person last marked their notifications as read. */
  readMarkers: Record<string, string>;
  /** Keys of deleted workspaces. They can't be reused as a key or an address. */
  retiredWorkspaceKeys: string[];
};

export const ACTIVITY_LIMIT = 200;
export const INVITATION_DAYS = 14;
