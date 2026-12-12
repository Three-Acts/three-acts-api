import { CmsError } from "./errors.js";
import { isEmailAddress } from "./imports.js";
import { collectionRegistry } from "./registry.js";
import type { CmsCollection, CmsRecord, CmsRecordValue, CustomerDataReview, CustomerReviewQuery } from "./types.js";

const text = (value: CmsRecordValue) => typeof value === "string" ? value.trim() : "";
const emailOf = (record: CmsRecord) => text(record.values.email).toLowerCase();
const byId = (a: CmsRecord, b: CmsRecord) => a.id.localeCompare(b.id);

export function reviewEmail(query: CustomerReviewQuery) {
  const email = text(query?.email).toLowerCase();
  if (email.length > 320 || !isEmailAddress(email)) throw new CmsError("validation", "Enter the full customer email address.");
  return email;
}

/** Filter again after any store search. Never silently switch customers on a recheck. */
export function reviewCustomer(query: CustomerReviewQuery, customers: readonly CmsRecord[]) {
  const email = reviewEmail(query);
  const matches = customers.filter((record) => emailOf(record) === email);
  if (!matches.length) throw new CmsError("not_found", "No customer matches this email on this site.");
  if (matches.length !== 1 || (query.customerId !== undefined && matches[0].id !== query.customerId)) {
    throw new CmsError("conflict", "Check the customer in People before starting another review.");
  }
  return matches[0];
}

type Login = { id: string; email: string; customerId?: string; disabled: boolean };
const contactKeys = new Set(["name", "phone", "address", "city", "postalCode", "country", "marketingOptIn", "notes"]);
const contactFields = collectionRegistry.find(({ id }) => id === "customers")!.fields.filter(({ key }) => contactKeys.has(key));
const defaultForms = collectionRegistry.find(({ id }) => id === "form-submissions")!;

/** The caller supplies only authorised collections and orders linked by the shop's ownership rules. */
export function customerDataReview(
  customer: CmsRecord,
  logins: Login[],
  submissions: CmsRecord[] | null,
  orders: CmsRecord[] | null,
  forms: CmsCollection = defaultForms
): CustomerDataReview {
  const email = emailOf(customer);
  const accounts = logins.filter((login) => login.customerId === customer.id || login.email.trim().toLowerCase() === email);
  if (accounts.some((login) => !login.disabled)) {
    throw new CmsError("validation", "This customer still has a login. Check the account in People before reviewing retained data.");
  }
  if (accounts.length > 1 || accounts.some((login) => login.customerId !== customer.id || login.email.trim().toLowerCase() !== email)) {
    throw new CmsError("conflict", "Check the linked account before continuing.");
  }

  const form = forms.fields.find(({ key }) => key === "form");
  const labels = form?.type === "select" ? form.options : [];
  const submissionFields = forms.fields.filter(({ key }) => !["form", "submissionId", "submittedAt", "unread", "formRevision"].includes(key));

  return {
    customerId: customer.id,
    email,
    disabledAccountId: accounts[0]?.id ?? null,
    profile: {
      modifiedAt: customer.modifiedAt,
      fields: contactFields.flatMap(({ key, label }) => {
        const raw = customer.values[key];
        const value = typeof raw === "boolean" ? (raw ? "Yes" : "No") : text(raw);
        return value ? [{ label, value: key === "notes" ? "On file" : value }] : [];
      })
    },
    submissions: submissions?.filter((record) => emailOf(record) === email).sort(byId).map(({ id, modifiedAt, values, createdAt }) => ({
      id,
      modifiedAt,
      form: labels.find(({ value }) => value === values.form)?.label ?? (text(values.form) || "Form"),
      submittedAt: text(values.submittedAt) || createdAt,
      // Presence only. Do not include free text, files, links or configured answers.
      fields: submissionFields.filter(({ key }) => String(values[key] ?? "").trim() !== "").map(({ key, label }) => {
        if (key === "replyConsent") return "Reply consent choice";
        if (key === "marketingConsent") return "Marketing consent choice";
        return label;
      })
    })) ?? null,
    orders: orders?.slice().sort(byId).map(({ id, modifiedAt }) => ({ id, modifiedAt })) ?? null
  };
}
