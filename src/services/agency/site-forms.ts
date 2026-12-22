import { isCustomFormId, OTHER_FORMS_ID, formTypes } from "../../contracts/forms/index.js";
import {
  conflict, forbidden, invalid, isEmail, normalizeEmail, notFound, workspaceCapabilities,
  type AgencyDocument, type Command, type FormRecipients, type Person, type SiteForms
} from "../../domains/agency/index.js";
import { getDataStore } from "../cms/resolve-store.js";
import { getCollectionOrThrow } from "../cms/service.js";
import { siteFeatures } from "../features.js";
import { editableFormDefinitions, isObject, parseSiteForms, type StoredFormDefinition } from "../forms/definitions.js";
import { maxSharedSubmissions, seenSharedForms, sharedUsage, type SeenForm } from "../forms/shared-submissions.js";
import { ApiError } from "../http.js";
import { currentSite, requestScope, sharedCms, withWorkspace, workspaceEnv } from "../workspaces.js";
import { mutateAgency, queryAgency } from "./service.js";

type Target = { key: string; siteSlug: string };
type Update = { expectedVersion: unknown; definitions?: unknown; recipients?: unknown };

export type SiteFormSettings = {
  version: number;
  definitions: StoredFormDefinition[];
  recipients: FormRecipients;
  /** Set when nothing is stored and FORM_INBOX decides who is emailed. Saving recipients replaces it for every form. */
  environmentInbox?: true;
  /** Every form name with stored submissions, whether or not it has a definition. */
  seen: SeenForm[];
};

export type SiteUsage = {
  records: number; maxRecords: number; bytes: number; maxBytes: number; submissions: number; maxSubmissions: number;
};

const MAX_RECIPIENTS = 5;
const MAX_RECIPIENT_FORMS = 64;

function definitionsFrom(input: unknown): StoredFormDefinition[] {
  if (!Array.isArray(input)) throw invalid("definitions", "Supply a list of forms.");
  // The API derives the revision. A client may send back the one it read.
  const source = input.map((form: unknown) => isObject(form)
    ? Object.fromEntries(Object.entries(form).filter(([key]) => key !== "revision")) : form);
  try {
    return parseSiteForms(JSON.stringify(source)).map(({ enabled, definition: { id, label, fields } }) =>
      ({ id, label, fields, ...(enabled ? {} : { enabled }) }));
  } catch (error) {
    throw invalid("definitions", error instanceof Error ? error.message : "Check the form definitions.");
  }
}

function addresses(field: string, input: unknown): string[] {
  if (!Array.isArray(input)) throw invalid(field, "Supply a list of email addresses.");
  const emails = [...new Set(input.map((value) => {
    const email = typeof value === "string" ? normalizeEmail(value) : "";
    if (!isEmail(email) || /[,;<>"\p{Cc}]/u.test(email)) throw invalid(field, "Enter a full email address, like name@studio.com.");
    return email;
  }))];
  if (emails.length > MAX_RECIPIENTS) throw invalid(field, `Add up to ${MAX_RECIPIENTS} addresses.`);
  return emails;
}

function recipientsFrom(input: unknown): FormRecipients {
  if (!isObject(input) || !isObject(input.forms) || Object.keys(input).some((key) => key !== "default" && key !== "forms")) {
    throw invalid("recipients", "Supply default and forms.");
  }
  const entries = Object.entries(input.forms);
  if (entries.length > MAX_RECIPIENT_FORMS) throw invalid("recipients.forms", `Set addresses for up to ${MAX_RECIPIENT_FORMS} forms.`);
  return {
    default: addresses("recipients.default", input.default),
    forms: Object.fromEntries(entries.map(([id, value]) => {
      if (id === OTHER_FORMS_ID) throw invalid("recipients.forms", "Other forms use the default addresses.");
      if (!isCustomFormId(id) && !formTypes.some((type) => type === id)) throw invalid("recipients.forms", "Unknown form ID.");
      return [id, addresses("recipients.forms." + id, value)];
    }))
  };
}

/** Site administrators only. Both parts are optional so each screen can save its own. */
export const siteForms: Command<Target & { update?: Update }, SiteForms> = (doc, context, { key, siteSlug, update }) => {
  const workspace = doc.workspaces.find((candidate) => candidate.key === key);
  if (!workspace || !workspaceCapabilities(doc, context.actorId, workspace).manageSites) throw forbidden();
  const site = workspace.sites.find(({ slug }) => slug === siteSlug);
  if (!site) throw notFound("Site not found.");
  const current = site.forms ?? { version: 0 };
  if (!update) return current;
  if (update.expectedVersion !== current.version) throw conflict("forms_changed", "Reload the form settings before editing.");
  if (update.definitions === undefined && update.recipients === undefined) throw invalid("definitions", "Supply definitions or recipients.");
  site.forms = {
    ...current,
    version: current.version + 1,
    ...(update.definitions !== undefined && { definitions: definitionsFrom(update.definitions) }),
    ...(update.recipients !== undefined && { recipients: recipientsFrom(update.recipients) })
  };
  return site.forms;
};

/** Agency routes run outside a website. The database checks this person's access again. */
async function inSite<T>(person: Person, { key, siteSlug }: Target, run: () => T | Promise<T>): Promise<T> {
  return withWorkspace({ headers: { "x-workspace": key, "x-site": siteSlug } }, true, () => {
    requestScope().editor = { id: person.id, sessionVersion: person.sessionVersion };
    return run();
  });
}

async function seenForms(): Promise<SeenForm[]> {
  if (!siteFeatures().includes("forms")) return [];
  if (sharedCms()) return seenSharedForms();
  const forms = new Map<string, SeenForm>();
  const { records } = await getDataStore().listRecords(getCollectionOrThrow("form-submissions"), {});
  for (const { values, createdAt } of records) {
    const id = String(values.form ?? "");
    const entry = forms.get(id) ?? { id, count: 0, lastAt: createdAt };
    entry.count++;
    if (Date.parse(createdAt) > Date.parse(entry.lastAt)) entry.lastAt = createdAt;
    forms.set(id, entry);
  }
  return [...forms.values()].sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt));
}

function settings(seen: SeenForm[]): SiteFormSettings {
  const forms = currentSite()?.forms;
  return {
    version: forms?.version ?? 0,
    definitions: editableFormDefinitions(),
    recipients: forms?.recipients ?? { default: [], forms: {} },
    ...(!forms?.recipients && workspaceEnv("FORM_INBOX") && { environmentInbox: true as const }),
    seen
  };
}

export async function readSiteForms(doc: AgencyDocument, person: Person, target: Target): Promise<SiteFormSettings> {
  queryAgency(doc, siteForms, person.id, target);
  return inSite(person, target, async () => settings(await seenForms()));
}

export async function saveSiteForms(doc: AgencyDocument, person: Person, target: Target, body: Record<string, unknown>): Promise<SiteFormSettings> {
  queryAgency(doc, siteForms, person.id, target);
  // Fail before the write when the inbox can't be read, so an error never hides a saved change.
  const seen = await inSite(person, target, seenForms);
  const { expectedVersion, definitions, recipients } = body;
  await mutateAgency(siteForms, person.id, { ...target, update: { expectedVersion, definitions, recipients } });
  return inSite(person, target, () => settings(seen));
}

export async function readSiteUsage(doc: AgencyDocument, person: Person, target: Target): Promise<SiteUsage> {
  queryAgency(doc, siteForms, person.id, target);
  if (!sharedCms()) throw new ApiError(404, "feature_disabled", "This website has its own database and no shared limits.");
  const { records, bytes, submissions } = await inSite(person, target, sharedUsage);
  // The record and size limits are enforced by source_cms.
  return { records, maxRecords: 3000, bytes, maxBytes: 8 * 1024 * 1024, submissions, maxSubmissions: maxSharedSubmissions };
}
