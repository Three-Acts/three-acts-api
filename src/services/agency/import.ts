import { randomUUID } from "node:crypto";
import { hashPassword } from "../../domains/auth/server/index.js";
import { emptyAgency, normalizeEmail, type AgencyDocument, type Person, type Workspace as AgencyWorkspace } from "../../domains/agency/index.js";
import { getCmsEditors } from "../auth/config.js";
import { ApiError } from "../http.js";
import { configuredWorkspaces, isHosted } from "../workspaces.js";

/** "sofia.marin@studio.example" -> "Sofia Marin". People can change it later. */
function nameFromEmail(email: string): string {
  const local = email.split("@")[0] ?? email;
  const words = local.split(/[._-]+/).filter(Boolean);
  return words.length ? words.map((word) => word[0].toUpperCase() + word.slice(1)).join(" ") : email;
}

/**
 * Builds the first agency document from the environment the CMS ran on
 * before the agency store: `CMS_WORKSPACES` (or, when unset, the single
 * legacy site as workspace `default`), `CMS_EDITORS` (passwords hashed) and
 * `CMS_OWNER_EMAIL`. Runs once; afterwards the store wins.
 *
 * Imported members become workspace editors. Imported workspaces have no
 * admin members: agency owners and admins act as their admins.
 */
export async function importAgencyFromEnvironment(now: string, options: { requireOwnerEmail?: boolean } = {}): Promise<AgencyDocument> {
  const hosted = isHosted();
  const editors = getCmsEditors();
  const workspaces = configuredWorkspaces();
  const legacy = !process.env.CMS_WORKSPACES;
  // Locally the first editor stands in, but never for a hosted or shared store, where it could be a client.
  const guessOwner = !hosted && !options.requireOwnerEmail;
  const ownerEmail = normalizeEmail(process.env.CMS_OWNER_EMAIL ?? "") || (guessOwner ? editors[0]?.email ?? workspaces[0]?.members[0] ?? "" : "");

  if (!ownerEmail) {
    throw new ApiError(503, "agency_unconfigured", "Set CMS_OWNER_EMAIL to the agency owner's email before the first sign-in.");
  }
  if (hosted && !editors.some(({ email }) => email === ownerEmail)) {
    throw new ApiError(503, "agency_unconfigured", "Add the owner's email and password to CMS_EDITORS before the first sign-in.");
  }

  const doc = emptyAgency({ name: process.env.CMS_AGENCY_NAME?.trim() || "Agency" });
  const people = new Map<string, Person>();
  const personFor = (email: string): Person => {
    const normalized = normalizeEmail(email);
    let person = people.get(normalized);
    if (!person) {
      person = { id: `person-${randomUUID()}`, email: normalized, name: nameFromEmail(normalized), createdAt: now };
      people.set(normalized, person);
    }
    return person;
  };

  const owner = personFor(ownerEmail);
  doc.team.push({ personId: owner.id, role: "owner", joinedAt: now });

  for (const workspace of workspaces) {
    const memberEmails = legacy ? editors.map(({ email }) => email) : workspace.members;
    const imported: AgencyWorkspace = {
      key: workspace.key,
      slug: workspace.slug,
      name: legacy ? doc.settings.name : workspace.name,
      createdAt: now,
      sites: workspace.sites.map((site) => ({
        slug: site.slug,
        name: site.name,
        ...(site.siteUrl ? { siteUrl: site.siteUrl } : {}),
        ...(site.previewImageUrl ? { previewImageUrl: site.previewImageUrl } : {}),
        createdAt: now
      })),
      members: [],
      retiredSiteSlugs: []
    };
    for (const email of new Set(memberEmails.map(normalizeEmail))) {
      const person = personFor(email);
      if (person.id === owner.id) continue;
      imported.members.push({ personId: person.id, role: "editor", addedAt: now });
    }
    doc.workspaces.push(imported);
  }

  for (const editor of editors) {
    const person = people.get(editor.email);
    if (person) person.passwordHash = await hashPassword(editor.password);
  }
  doc.people = [...people.values()];
  return doc;
}
