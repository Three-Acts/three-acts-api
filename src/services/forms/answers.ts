import { validateSubmission, type FormFieldDefinition } from "../../contracts/forms/index.js";
import { CmsError } from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { isFormFieldKey, isObject, readLabel, requireFormDefinition } from "./definitions.js";

type SubmissionAnswer = {
  key: string;
  label: string;
  value: string | boolean;
  optionLabel?: string;
};
type AnswerSnapshot = { formLabel: string; fields: SubmissionAnswer[] };

const maxTotalAnswerLength = 8192;
const maxLongAnswerLength = 2000;
const maxTextAnswerLength = 200;
const submissionKeys = new Set(["form", "revision", "name", "email", "fields", "website"]);

function lengthOfAnswer(answer: SubmissionAnswer): number {
  return typeof answer.value === "string" ? answer.value.length : 0;
}

function containsControlCharacters(value: string, multiline = false): boolean {
  const text = multiline ? value.replace(/[\r\n\t]/g, "") : value;
  return /[\p{Cc}\u2028\u2029]/u.test(text);
}

function fieldAnswer(field: FormFieldDefinition, raw: unknown): SubmissionAnswer | undefined {
  const general = { key: field.key, label: field.label };
  if (raw === undefined || raw === "") {
    if (field.required) throw new Error(field.label + " is required.");
    return undefined;
  }
  if (field.type === "boolean") {
    if (typeof raw !== "boolean") throw new Error(field.label + " must be true or false.");
    if (field.required && !raw) throw new Error(field.label + " must be checked.");
    return { ...general, value: raw };
  }
  if (typeof raw !== "string") throw new Error(field.label + " must contain text.");
  const value = raw.trim();
  if (!value) {
    if (field.required) throw new Error(field.label + " is required.");
    return undefined;
  }
  if (field.type === "select") {
    const choice = field.options.find((option) => option.value === value);
    if (!choice) throw new Error(field.label + " must be one of the listed options.");
    return { ...general, value, optionLabel: choice.label };
  }
  if (field.type === "email" && !validateSubmission({ form: "newsletter", email: value }).ok) {
    throw new Error(field.label + " must be a valid email address.");
  }
  const maximum = field.type === "textarea" ? maxLongAnswerLength : field.type === "email" ? 254 : maxTextAnswerLength;
  if (value.length > maximum || containsControlCharacters(value, field.type === "textarea")) {
    throw new Error(field.label + " must use allowed characters and be at most " + maximum + " characters.");
  }
  return { ...general, value };
}

export function validateCustomSubmission(body: Record<string, unknown>) {
  const definition = requireFormDefinition(body.form);
  if (body.revision !== definition.revision) {
    throw new ApiError(409, "form_changed", "This form has changed. Open the latest page and try again.");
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
  if (typeof body.name === "string" && containsControlCharacters(body.name)) errors.name = "name must contain one line of text.";
  const answers: SubmissionAnswer[] = [];
  const submittedFields = body.fields;
  if (!isObject(submittedFields) || Object.keys(submittedFields).some((key) => !definition.fields.some((field) => field.key === key))) {
    errors.fields = "Provide only fields from this form's definition.";
  } else {
    for (const field of definition.fields) {
      try {
        const answer = fieldAnswer(field, Object.hasOwn(submittedFields, field.key) ? submittedFields[field.key] : undefined);
        if (answer) answers.push(answer);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        errors["fields." + field.key] = error.message;
      }
    }
    if (answers.reduce((length, answer) => length + lengthOfAnswer(answer), 0) > maxTotalAnswerLength) {
      errors.fields = "The combined responses are too long.";
    }
  }

  if (!contact.ok || Object.keys(errors).length > 0) {
    throw new ApiError(400, "validation_error", Object.values(errors)[0], errors);
  }
  const snapshot: AnswerSnapshot = { formLabel: definition.label, fields: answers };
  return { id: definition.id, email: contact.value.email, name: contact.value.name, snapshot: JSON.stringify(snapshot) };
}

/** Backups restore validated snapshots independently of the site's current form definition. */
export function normalizeAnswerSnapshot(input: unknown): string {
  const invalid = () => new CmsError("validation", "Configured answers must contain a valid form response snapshot.");
  if (typeof input !== "string" || input.length > 65_536) throw invalid();
  let raw: unknown;
  try {
    raw = JSON.parse(input);
  } catch {
    throw invalid();
  }
  if (!isObject(raw) || Object.keys(raw).some((key) => key !== "formLabel" && key !== "fields")) throw invalid();
  const formLabel = readLabel(raw.formLabel);
  if (!formLabel || !Array.isArray(raw.fields) || raw.fields.length > 16) throw invalid();
  const keys = new Set<string>();
  const fields: SubmissionAnswer[] = [];
  for (const answer of raw.fields) {
    if (!isObject(answer) || Object.keys(answer).some((key) => !["key", "label", "value", "optionLabel"].includes(key))) throw invalid();
    const { key, label, value, optionLabel } = answer;
    const normalizedLabel = readLabel(label);
    const normalizedOption = readLabel(optionLabel);
    if (!isFormFieldKey(key) || keys.has(key) || !normalizedLabel ||
      (typeof value !== "boolean" && (typeof value !== "string" || value.length > maxLongAnswerLength || containsControlCharacters(value, true))) ||
      (optionLabel !== undefined && (!normalizedOption || typeof value !== "string"))) throw invalid();
    keys.add(key);
    fields.push({ key, label: normalizedLabel, value, ...(normalizedOption ? { optionLabel: normalizedOption } : {}) });
  }
  if (fields.reduce((length, answer) => length + lengthOfAnswer(answer), 0) > maxTotalAnswerLength) throw invalid();
  const snapshot: AnswerSnapshot = { formLabel, fields };
  return JSON.stringify(snapshot);
}
