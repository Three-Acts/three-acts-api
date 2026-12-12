/**
 * The three public forms the site collects (contact page, footer newsletter
 * signup, wholesale/inquiry page). Must match the `form-submissions`
 * collection's `form` select options in `@three-acts/cms-schema/registry` —
 * enforced at test time by `./registry-check`.
 */
export type FormType = "contact" | "newsletter" | "inquiry";

/** Canonical order — also the order shown in the registry's `form` select. */
export const formTypes: readonly FormType[] = ["contact", "newsletter", "inquiry"];

/** Optional, private PDF carried in one enquiry request. */
export const INQUIRY_BRIEF_MAX_BYTES = 512 * 1024;
export type InquiryBrief = { name: string; type: "application/pdf"; size: number; data: string };
export type InquiryBriefDownload = Pick<InquiryBrief, "name" | "data">;

export const formLabels: Record<FormType, string> = {
  contact: "Contact",
  newsletter: "Newsletter",
  inquiry: "Inquiry"
};

/**
 * A validated form payload, shared by the client hook and the
 * `POST /api/forms/submit` request body. `website` is a honeypot: real
 * visitors never fill it in (see `isHoneypotTripped`).
 */
export type FormSubmission = {
  form: FormType;
  name?: string;
  email: string;
  message?: string;
  company?: string;
  phone?: string;
  brief?: InquiryBrief;
  consent?: boolean;
  /** Identifies the checkbox wording shown. Omitted by legacy integrations. */
  formRevision?: string;
  website?: string;
};

export type CustomFormId = `custom-${string}`;

export const customFormIdPattern = "^custom-[a-z][a-z0-9]*(-[a-z0-9]+)*$";
export const customFormIdMaxLength = 48;
const customFormIdExpression = new RegExp(customFormIdPattern);

export function isCustomFormId(value: unknown): value is CustomFormId {
  return typeof value === "string" && value.length <= customFormIdMaxLength && customFormIdExpression.test(value);
}

type FormField = {
  key: string;
  label: string;
  required?: boolean;
};

export type FormFieldDefinition = FormField & (
  | { type: "text" | "textarea" | "email" | "boolean" }
  | { type: "select"; options: { value: string; label: string }[] }
);

/** Public form fields. The submitter always supplies an email separately. */
export type FormDefinition = {
  id: CustomFormId;
  label: string;
  revision: string;
  fields: FormFieldDefinition[];
};

export type FormFieldValue = string | boolean;

/** Configured fields are validated against the selected site's schema by the API. */
export type CustomFormSubmission = {
  form: CustomFormId;
  revision: string;
  email: string;
  name?: string;
  fields: Record<string, FormFieldValue>;
  website?: string;
};

export type SubmitFormResponse = {
  received: true;
  submissionId: string;
};
