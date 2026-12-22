import {
  applyPersonAction,
  CmsError,
  importedPastDate,
  personImportProblem,
  type CmsRecord,
  type ImportPeopleResult,
  type InvitePeopleResult,
  type SitePerson,
  type SitePersonAction,
  type SitePersonActionResult
} from "../../domains/cms-schema/index.js";
import { hashPassword } from "../../domains/auth/server/index.js";
import { createSystemRecords, findRecords, getRecord } from "../cms/service.js";
import { getAuthSecret } from "../auth/config.js";
import { getIdentityStore, type Identity } from "../auth/identity-store.js";
import { linkMatchesPassword, readAccountLink, signAccountLink, type AccountLinkPurpose } from "../auth/account-links.js";
import { escapeHtml, sendSiteEmail, siteEmailConfigured } from "../email.js";
import { ApiError } from "../http.js";
import { currentSite, currentWorkspace, isHosted, requireWorkspace, siteKey, workspacesEnabled } from "../workspaces.js";

/**
 * A site's people are its shop accounts (`shop_identities`), shown with the
 * name and phone from the customer record each one signs in as. Editors can
 * disable, enable and delete accounts and send a reset or invite email; they
 * never see or set a password, and the link in those emails is never
 * returned to them.
 */

const text = (value: unknown) => (typeof value === "string" ? value : "");

export function toSitePerson(identity: Identity, customer: CmsRecord | null): SitePerson {
  const status = identity.disabledAt ? "disabled" : !identity.passwordHash && !identity.lastSignedInAt ? "invited" : "active";
  const phone = text(customer?.values.phone);
  return {
    id: identity.id,
    name: text(customer?.values.name) || identity.email,
    email: identity.email,
    ...(phone ? { phone } : {}),
    status,
    // Only passwords exist today; Google and magic links would add their own methods.
    signInMethod: identity.passwordHash ? "password" : null,
    // Email addresses aren't verified yet.
    emailVerified: null,
    lastSignedInAt: identity.lastSignedInAt ?? null,
    source: identity.source ?? "signed_up",
    createdAt: identity.createdAt,
    customerId: identity.customerId
  };
}

async function customerFor(identity: Identity): Promise<CmsRecord | null> {
  try {
    return await getRecord("customers", identity.customerId);
  } catch (error) {
    if (error instanceof CmsError && error.code === "not_found") return null;
    throw error;
  }
}

async function requireIdentity(personId: string, includeAccessHistory = false): Promise<Identity> {
  const identity = await getIdentityStore().findById(personId, includeAccessHistory);
  if (!identity) throw new CmsError("not_found", "This person no longer has an account.");
  return identity;
}

export async function listPeople(): Promise<SitePerson[]> {
  const [identities, customers] = await Promise.all([getIdentityStore().list(), findRecords("customers", () => true)]);
  const byId = new Map(customers.map((customer) => [customer.id, customer]));
  return identities.map((identity) => toSitePerson(identity, byId.get(identity.customerId) ?? null));
}

export async function getPerson(personId: string): Promise<SitePerson> {
  const identity = await requireIdentity(personId, true);
  const changes = identity.accessHistory ?? (identity.disabledAt ? [{ changedAt: identity.disabledAt, disabled: true }] : []);
  return {
    ...toSitePerson(identity, await customerFor(identity)),
    accessHistory: changes.map(({ changedAt, disabled }) => ({ changedAt, disabled }))
  };
}

/** Removes the account. The customer record, its orders and any submissions stay. */
export async function deletePerson(personId: string): Promise<void> {
  await getIdentityStore().delete(personId);
}

export async function personAction(personId: string, action: SitePersonAction): Promise<SitePersonActionResult> {
  const identity = await requireIdentity(personId);
  const person = toSitePerson(identity, await customerFor(identity));
  // Refuses actions that don't fit the account (e.g. resetting a disabled one).
  applyPersonAction(person, action);

  switch (action) {
    case "disable":
    case "enable": {
      const updated = await getIdentityStore().update(personId, { disabledAt: action === "disable" ? new Date().toISOString() : null });
      return { person: toSitePerson(updated, await customerFor(updated)) };
    }
    case "password-reset":
    case "invite": {
      const delivery = await sendAccountEmail(identity, person.name, action);
      return { person, delivery };
    }
  }
}

const MAX_IMPORT_PEOPLE = 1000;
const MAX_INVITES = 1000;

/**
 * Pre-creates accounts from a CSV: each new email gets a customer record
 * (name, phone) and an Invited account with no password, dated from the old
 * system when the row says when they joined. Emails that already have an
 * account, or a customer record, are skipped; nothing is emailed. Every row is
 * checked before anything is written.
 */
export async function importPeople(rows: unknown): Promise<ImportPeopleResult> {
  if (!Array.isArray(rows)) throw new CmsError("validation", "people must be an array.");
  if (rows.length > MAX_IMPORT_PEOPLE) throw new CmsError("validation", `Import is limited to ${MAX_IMPORT_PEOPLE} people per request.`);

  const people = rows.map((row: unknown, index) => {
    const source = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
    const problem = personImportProblem(source);
    if (problem) throw new CmsError("validation", `Import row ${index + 1}: ${problem.message}`, { details: { field: problem.field, row: index + 1 } });
    const joined = importedPastDate(source.joinedAt);
    if (joined && "problem" in joined) {
      throw new CmsError("validation", `Import row ${index + 1}: Joined ${joined.problem}.`, { details: { field: "joinedAt", row: index + 1 } });
    }
    return {
      name: String(source.name).trim(),
      email: String(source.email).trim().toLowerCase(),
      phone: typeof source.phone === "string" ? source.phone.trim() : "",
      createdAt: joined?.iso
    };
  });

  const store = getIdentityStore();
  const [identities, customers] = await Promise.all([store.list(), findRecords("customers", () => true)]);
  const withAccount = new Set(identities.map((identity) => identity.email.toLowerCase()));
  // A customer with no account yet (a guest checkout, or an import that stopped part-way) gets one
  // instead of being skipped, so running the same file again finishes the job.
  const customerByEmail = new Map(customers.map((customer) => [text(customer.values.email).toLowerCase(), customer]));
  const seen = new Set<string>();
  const toLink: Array<{ person: (typeof people)[number]; customer: CmsRecord }> = [];
  const toCreate: Array<(typeof people)[number]> = [];
  let skipped = 0;
  for (const person of people) {
    // Also skips a repeat of an email earlier in the same file.
    if (withAccount.has(person.email) || seen.has(person.email)) {
      skipped += 1;
      continue;
    }
    seen.add(person.email);
    const customer = customerByEmail.get(person.email);
    if (customer) toLink.push({ person, customer });
    else toCreate.push(person);
  }

  const created = await createSystemRecords("customers", toCreate.map((person) => ({ name: person.name, email: person.email, ...(person.phone ? { phone: person.phone } : {}) })));
  const createdByEmail = new Map(created.map((customer) => [text(customer.values.email).toLowerCase(), customer]));
  const pairs = [...toLink, ...toCreate.map((person) => ({ person, customer: createdByEmail.get(person.email)! }))];
  const imported: SitePerson[] = [];
  for (const { person, customer } of pairs) {
    const identity = await store.create({ email: person.email, passwordHash: null, customerId: customer.id, source: "imported", ...(person.createdAt ? { createdAt: person.createdAt } : {}) });
    imported.push(toSitePerson(identity, customer));
  }
  return { people: imported, skipped };
}

/** Emails a claim link to each invited person. People who aren't invited any more are left out. */
export async function invitePeople(ids: unknown): Promise<InvitePeopleResult> {
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) throw new CmsError("validation", "ids must be an array of person ids.");
  if (ids.length > MAX_INVITES) throw new CmsError("validation", `Invites are limited to ${MAX_INVITES} people at a time.`);
  let sent = 0;
  let delivery: InvitePeopleResult["delivery"] = "email";
  for (const id of new Set(ids)) {
    const identity = await getIdentityStore().findById(id);
    if (!identity) continue;
    const person = toSitePerson(identity, await customerFor(identity));
    if (person.status !== "invited") continue;
    delivery = await sendAccountEmail(identity, person.name, "invite");
    if (delivery === "none") break;
    sent += 1;
  }
  return { sent, delivery };
}

function siteName(): string {
  return currentSite()?.name ?? currentWorkspace()?.name ?? "the site";
}

export function accountEmailMessage(purpose: AccountLinkPurpose, site: string, url: string): { subject: string; text: string; html: string } {
  const reset = purpose === "password-reset";
  const subject = reset ? `Reset your ${site} password` : `Set up your ${site} account`;
  const lead = reset ? `Someone asked to reset the password for your ${site} account.` : `You have an account on ${site}. Choose a password to sign in.`;
  const action = reset ? "Choose a new password" : "Choose a password";
  const expiry = reset
    ? "The link works once and expires in an hour. If you didn't ask for this, you can ignore this email."
    : "The link works once and expires in 7 days. If you weren't expecting it, you can ignore this email.";
  return {
    subject,
    text: [lead, "", `${action}: ${url}`, "", expiry].join("\n"),
    html: [`<p>${escapeHtml(lead)}</p>`, `<p><a href="${escapeHtml(url)}">${action}</a></p>`, `<p>${escapeHtml(expiry)}</p>`].join("\n")
  };
}

/** The site page that takes the token and asks for a password. */
const ACCOUNT_PASSWORD_PATH = "/account/password";

async function sendAccountEmail(identity: Identity, name: string, purpose: AccountLinkPurpose): Promise<"email" | "none"> {
  const { token } = signAccountLink(identity, purpose, siteKey(), getAuthSecret());
  const origin = currentSite()?.siteUrl;
  const path = `${ACCOUNT_PASSWORD_PATH}#token=${encodeURIComponent(token)}`;

  if (!siteEmailConfigured()) {
    // Nothing is sent; the link is never handed to the editor.
    if (!isHosted()) console.info(`[people] ${purpose} link for ${identity.email}: ${origin ?? ""}${path}`);
    return "none";
  }
  if (!origin) {
    throw new ApiError(409, "site_url_missing", `Add ${siteName()}'s address before emailing ${name}, so the link can open the site.`);
  }
  await sendSiteEmail({ to: identity.email, ...accountEmailMessage(purpose, siteName(), `${origin}${path}`) });
  return "email";
}

/**
 * Sets a password from a reset or invite link. The link stops working once
 * used, once it expires, or when the account is disabled or deleted.
 */
export async function setPasswordFromLink(token: unknown, password: unknown): Promise<void> {
  if (workspacesEnabled()) requireWorkspace();
  const invalid = () => new ApiError(400, "invalid_link", "This link has expired or was already used. Ask for a new one.");
  if (typeof token !== "string" || !token) throw invalid();
  if (typeof password !== "string" || password.length < 8) throw new CmsError("validation", "password must be at least 8 characters.");

  const link = readAccountLink(token, siteKey(), getAuthSecret());
  if (!link) throw invalid();
  const identity = await getIdentityStore().findById(link.identityId);
  if (!identity || identity.disabledAt || !linkMatchesPassword(link.fingerprint, identity.passwordHash, identity.sessionVersion)) throw invalid();

  if (!await getIdentityStore().replacePassword(identity, await hashPassword(password))) throw invalid();
}
