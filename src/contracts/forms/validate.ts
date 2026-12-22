import {
  formTypes, INQUIRY_BRIEF_MAX_BYTES, type FormDefinition, type FormFieldDefinition,
  type FormSubmission, type FormType, type InquiryBrief
} from "./models.js";

// Applies the built-in form contract's basic email-address syntax.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const MAX_EMAIL_LENGTH = 254;
export const MAX_NAME_LENGTH = 200;
export const MIN_MESSAGE_LENGTH = 1;
export const MAX_MESSAGE_LENGTH = 5000;
export const MAX_COMPANY_LENGTH = 200;
export const MAX_PHONE_LENGTH = 40;

const FORM_TYPE_SET: ReadonlySet<string> = new Set(formTypes);

function isFormType(value: string): value is FormType {
  return FORM_TYPE_SET.has(value);
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

function asRecord(input: unknown): Record<string, unknown> {
  return isRecord(input) ? input : {};
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Only a format check. Download untrusted files without rendering them. */
export function validateInquiryBrief(input: unknown): { ok: true; value: InquiryBrief } | { ok: false; message: string } {
  const { name, type, size, data } = asRecord(input);
  if (typeof name !== "string" || type !== "application/pdf" || !/^.+\.pdf$/i.test(name)) {
    return { ok: false, message: "Choose a PDF or remove the file to continue." };
  }
  if (name !== name.trim() || /[/\\\p{Cc}\p{Cf}\p{Cs}]/u.test(name) || new TextEncoder().encode(name).length > 180) {
    return { ok: false, message: "Use a shorter file name without path separators or hidden characters." };
  }
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > INQUIRY_BRIEF_MAX_BYTES) {
    return { ok: false, message: "Choose a non-empty PDF up to 512 KiB." };
  }
  const invalid = { ok: false as const, message: "This PDF looks incomplete. Choose another file or remove it to continue." };
  if (typeof data !== "string" || data.length !== Math.ceil(size / 3) * 4) return invalid;
  try {
    const bytes = atob(data);
    if (bytes.length !== size || btoa(bytes) !== data || !/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(bytes) ||
      !bytes.trimEnd().endsWith("%%EOF")) return invalid;
  } catch {
    return invalid;
  }
  return { ok: true, value: { name, type, size, data } };
}

/**
 * Accepts the common truthy shapes a checkbox/JSON body sends for consent
 * (`true`, `"true"`, `"on"`, `1`, `"1"`); everything else coerces to `false`.
 */
function coerceConsent(value: unknown): boolean {
  return value === true || value === "true" || value === "on" || value === 1 || value === "1";
}

/**
 * `website` is a honeypot field: real visitors never see or fill it in, so a
 * bot that fills every input tips itself off. Passed through untouched
 * (no trimming) so the caller can inspect exactly what a bot sent.
 */
export function isHoneypotTripped(submission: Pick<FormSubmission, "website">): boolean {
  return typeof submission.website === "string" && submission.website.trim().length > 0;
}

/**
 * Validates and normalizes an unknown payload (a parsed JSON body, form
 * data, whatever) into a `FormSubmission`. Every string field is trimmed
 * except `website`, which is passed through exactly as received. Collects
 * every field error in one pass rather than failing fast, so a caller can
 * show them all at once.
 */
export function validateSubmission(input: unknown): { ok: true; value: FormSubmission } | { ok: false; errors: Record<string, string> } {
  const raw = asRecord(input);
  const errors: Record<string, string> = {};

  const formRaw = trimmed(raw.form);
  if (!isFormType(formRaw)) {
    errors.form = `form must be one of ${formTypes.join(", ")}.`;
  }
  // Even when `form` itself is invalid, keep validating the rest of the
  // payload under the stricter ("not newsletter") assumption so every
  // problem surfaces in one response instead of one field at a time.
  const form: FormType | "" = isFormType(formRaw) ? formRaw : "";

  const email = trimmed(raw.email);
  if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
    errors.email = "email must be a valid email address.";
  }

  const name = trimmed(raw.name);
  const nameRequired = form !== "newsletter";
  if (nameRequired && !name) {
    errors.name = "name is required.";
  } else if (name.length > MAX_NAME_LENGTH) {
    errors.name = `name must be ${MAX_NAME_LENGTH} characters or fewer.`;
  }

  const message = trimmed(raw.message);
  const messageRequired = form === "contact" || form === "inquiry";
  if (messageRequired && !message) {
    errors.message = "message is required.";
  } else if (message && (message.length < MIN_MESSAGE_LENGTH || message.length > MAX_MESSAGE_LENGTH)) {
    errors.message = `message must be between ${MIN_MESSAGE_LENGTH} and ${MAX_MESSAGE_LENGTH} characters.`;
  }

  const company = trimmed(raw.company);
  if (company.length > MAX_COMPANY_LENGTH) {
    errors.company = `company must be ${MAX_COMPANY_LENGTH} characters or fewer.`;
  }

  const phone = trimmed(raw.phone);
  if (phone.length > MAX_PHONE_LENGTH) {
    errors.phone = `phone must be ${MAX_PHONE_LENGTH} characters or fewer.`;
  }

  const brief = raw.brief === undefined ? undefined : validateInquiryBrief(raw.brief);
  if (brief && form !== "inquiry") errors.brief = "This form does not accept a project brief.";
  else if (brief && !brief.ok) errors.brief = brief.message;

  const consent = coerceConsent(raw.consent);
  // A revision binds the built-in form to its documented permission. Older
  // integrations may still send a raw flag without declaring a purpose.
  if (raw.formRevision !== undefined && raw.formRevision !== `${form}-v1`) {
    errors.form = "This form has changed. Reload it and review your answers.";
  } else if (raw.formRevision && typeof raw.consent !== "boolean") {
    errors.form = "Review the optional checkbox and submit the form again.";
  }
  const website = typeof raw.website === "string" ? raw.website : undefined;

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  const value: FormSubmission = {
    form: form as FormType,
    email,
    consent,
    ...(typeof raw.formRevision === "string" ? { formRevision: raw.formRevision } : {}),
    ...(name ? { name } : {}),
    ...(message ? { message } : {}),
    ...(company ? { company } : {}),
    ...(phone ? { phone } : {}),
    ...(brief?.ok ? { brief: brief.value } : {}),
    ...(website !== undefined ? { website } : {})
  };

  return { ok: true, value };
}

type AnswerScalar = string | number | boolean;
/** Numbers and lists only come from forms with no stored definition. */
export type SubmissionAnswerValue = AnswerScalar | AnswerScalar[];

export type SubmissionAnswer = {
  key: string;
  label: string;
  value: SubmissionAnswerValue;
  optionLabel?: string;
};

export const maxTotalAnswerLength = 8192;
export const maxLongAnswerLength = 2000;
const maxTextAnswerLength = 200;
const submissionKeys = new Set(["form", "revision", "name", "email", "fields", "website"]);

export function lengthOfAnswer(answer: SubmissionAnswer): number {
  const values = Array.isArray(answer.value) ? answer.value : [answer.value];
  return values.reduce<number>((length, value) => length + (typeof value === "string" ? value.length : 0), 0);
}

export function containsControlCharacters(value: string, multiline = false): boolean {
  const text = multiline ? value.replace(/[\r\n\t]/g, "") : value;
  return /[\p{Cc}\u2028\u2029]/u.test(text);
}

/** Return a normalized answer, an inline error or nothing for an empty optional field. */
function fieldAnswer(field: FormFieldDefinition, raw: unknown): SubmissionAnswer | string | undefined {
  const general = { key: field.key, label: field.label };
  if (raw === undefined || raw === "") {
    if (field.required) return field.label + " is required.";
    return undefined;
  }
  if (field.type === "boolean") {
    if (typeof raw !== "boolean") return field.label + " must be true or false.";
    if (field.required && !raw) return field.label + " must be checked.";
    return { ...general, value: raw };
  }
  if (typeof raw !== "string") return field.label + " must contain text.";
  const value = raw.trim();
  if (!value) {
    if (field.required) return field.label + " is required.";
    return undefined;
  }
  if (field.type === "select") {
    const choice = field.options.find((option) => option.value === value);
    if (!choice) return field.label + " must be one of the listed options.";
    return { ...general, value, optionLabel: choice.label };
  }
  if (field.type === "email" && !validateSubmission({ form: "newsletter", email: value }).ok) {
    return field.label + " must be a valid email address.";
  }
  const maximum = field.type === "textarea" ? maxLongAnswerLength : field.type === "email" ? MAX_EMAIL_LENGTH : maxTextAnswerLength;
  if (value.length > maximum || containsControlCharacters(value, field.type === "textarea")) {
    return field.label + " must use allowed characters and be at most " + maximum + " characters.";
  }
  return { ...general, value };
}

/** Pure checks for the exact definition rendered. The server chooses its own current definition. */
export function validateConfiguredSubmission(definition: FormDefinition, input: unknown):
  | { ok: true; value: { email: string; name?: string; answers: SubmissionAnswer[] } }
  | { ok: false; errors: Record<string, string> } {
  const body = asRecord(input);
  if (body.form !== definition.id || body.revision !== definition.revision) {
    return { ok: false, errors: { form: "Review the latest version of this form before sending." } };
  }
  const errors: Record<string, string> = {};
  if (Object.keys(body).some((key) => !submissionKeys.has(key)) ||
    (body.name !== undefined && typeof body.name !== "string") ||
    (body.website !== undefined && typeof body.website !== "string")) {
    errors.form = "The submission contains unsupported fields.";
  }

  // Use the same email and optional-name validation as existing forms.
  const contact = validateSubmission({ form: "newsletter", email: body.email, name: body.name });
  if (!contact.ok) Object.assign(errors, contact.errors);
  if (contact.ok && containsControlCharacters(contact.value.email)) errors.email = "email must be a valid email address.";
  if (typeof body.name === "string" && containsControlCharacters(body.name)) errors.name = "name must contain one line of text.";
  const answers: SubmissionAnswer[] = [];
  const submittedFields = body.fields;
  if (!isRecord(submittedFields) || Object.keys(submittedFields).some((key) => !definition.fields.some((field) => field.key === key))) {
    errors.fields = "Provide only fields from this form's definition.";
  } else {
    for (const field of definition.fields) {
      const answer = fieldAnswer(field, Object.hasOwn(submittedFields, field.key) ? submittedFields[field.key] : undefined);
      if (typeof answer === "string") errors["fields." + field.key] = answer;
      else if (answer) answers.push(answer);
    }
    if (answers.reduce((length, answer) => length + lengthOfAnswer(answer), 0) > maxTotalAnswerLength) {
      errors.fields = "The combined responses are too long.";
    }
  }

  if (!contact.ok || Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { email: contact.value.email, name: contact.value.name, answers } };
}
