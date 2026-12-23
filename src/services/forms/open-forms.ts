import type { VercelRequest } from "@vercel/node";
import {
  containsControlCharacters, lengthOfAnswer, MAX_NAME_LENGTH, openFormLimits, validateSubmission,
  type SubmissionAnswer, type SubmissionAnswerValue
} from "../../contracts/forms/index.js";
import { ApiError } from "../http.js";
import { consumeSiteBudget, requestAddress } from "../request-limit.js";
import { typedTextProblem } from "../typed-text.js";
import { isObject } from "./definitions.js";

export type AnswerSnapshot = { formLabel: string; fields: SubmissionAnswer[] };

const bodyKeys = new Set(["form", "email", "name", "fields", "website"]);

/** Keys sent by a form with no definition. Objects built from them must stay plain data. */
export function isAnswerKey(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= 64 &&
    !containsControlCharacters(value) && !/\p{Cs}/u.test(value) &&
    !Object.hasOwn(Object.prototype, value) && value !== "prototype";
}

/** Text PostgreSQL can store, numbers JSON can represent, booleans and lists of those. */
export function isAnswerValue(value: unknown): value is SubmissionAnswerValue {
  const scalar = (item: unknown) => typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item)) ||
    (typeof item === "string" && !typedTextProblem(item));
  return Array.isArray(value) ? value.every(scalar) : scalar(value);
}

const hasUnusableText = (value: unknown) => [value].flat().some((item) => typeof item === "string" && typedTextProblem(item));
const unusableText = (label: string) => `${label} has characters that can't be used. Type it again.`;

/** "companySize" and "company_size" both read "Company size". */
export function answerLabel(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[-_\s]+/g, " ").trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : key;
}

const isContactEmail = (email: string) => !containsControlCharacters(email) && validateSubmission({ form: "newsletter", email }).ok;
const isContactName = (name: string) => name.length <= MAX_NAME_LENGTH && !/[\r\n\t\u2028\u2029]/.test(name) && !typedTextProblem(name);

/** Many forms send the person's email and name among the answers. They stay there too, and an unusable one is only an answer. */
function contactAnswer(fields: SubmissionAnswer[], key: "email" | "name", usable: (value: string) => boolean): string {
  const value = fields.find((field) => field.key.toLowerCase() === key)?.value;
  const text = typeof value === "string" ? value.trim() : "";
  return usable(text) ? text : "";
}

/** Keep the answers as sent. Only their size, number and JSON types are restricted. */
export function openSubmission(body: Record<string, unknown>) {
  if (Buffer.byteLength(JSON.stringify(body)) > openFormLimits.bytes) {
    throw new ApiError(413, "submission_too_large", "The answers are too long to send. Shorten them and try again.");
  }
  const errors: Record<string, string> = {};
  if (Object.keys(body).some((key) => !bodyKeys.has(key))) errors.form = "Send the answers in fields.";
  const contact = (key: "email" | "name") => {
    const value = body[key] ?? "";
    if (typeof value === "string") return value.trim();
    errors[key] = key + " must contain text.";
    return "";
  };
  const email = contact("email");
  const name = contact("name");
  if (email && !isContactEmail(email)) {
    errors.email = "email must be a valid email address.";
  }
  if (!isContactName(name)) {
    errors.name = hasUnusableText(name) ? unusableText("The name") : `name must be one line of up to ${MAX_NAME_LENGTH} characters.`;
  }

  const fields: SubmissionAnswer[] = [];
  const entries = isObject(body.fields) ? Object.entries(body.fields) : undefined;
  if (!entries || entries.length > openFormLimits.fields) {
    errors.fields = `Provide an object with up to ${openFormLimits.fields} fields.`;
  } else {
    if (!entries.length && !email && !name) errors.fields = "Fill in the form before sending it.";
    for (const [key, raw] of entries) {
      if (!isAnswerKey(key)) {
        errors.fields = "Use field names of up to 64 characters.";
        continue;
      }
      const value = Array.isArray(raw) ? raw.map((item) => item ?? "") : raw ?? "";
      if (!isAnswerValue(value)) {
        errors["fields." + key] = hasUnusableText(value) ? unusableText(answerLabel(key))
          : answerLabel(key) + " must be text, a number, true or false, or a list of those.";
        continue;
      }
      const answer = { key, label: answerLabel(key), value };
      if (lengthOfAnswer(answer) > openFormLimits.answerLength) {
        errors["fields." + key] = `${answer.label} must be ${openFormLimits.answerLength} characters or fewer.`;
      }
      fields.push(answer);
    }
  }
  const [message] = Object.values(errors);
  if (message) throw new ApiError(400, "validation_error", message, errors);

  const id = String(body.form);
  const snapshot: AnswerSnapshot = { formLabel: answerLabel(id.slice("custom-".length)), fields };
  return {
    id, revision: "", snapshot: JSON.stringify(snapshot), open: true as const,
    email: email || contactAnswer(fields, "email", isContactEmail),
    name: name || contactAnswer(fields, "name", isContactName)
  };
}

/** Nothing describes these forms, so they get a smaller allowance than defined ones. */
export async function limitOpenForms(request: VercelRequest): Promise<void> {
  const address = requestAddress(request);
  if ((address && !(await consumeSiteBudget("open-forms", "address", address, 10))) ||
      !(await consumeSiteBudget("open-forms", "site", "*", 100))) {
    throw new ApiError(429, "rate_limited", "Too many submissions. Try again in a few minutes.");
  }
}
