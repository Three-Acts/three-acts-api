import {
  lengthOfAnswer, openFormLimits, validateConfiguredSubmission, type SubmissionAnswer
} from "../../contracts/forms/index.js";
import { CmsError } from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { sharedCms } from "../workspaces.js";
import { definedFormIds, isObject, readLabel } from "./definitions.js";
import { isAnswerKey, isAnswerValue, openSubmission, type AnswerSnapshot } from "./open-forms.js";
import { resolveFormDefinition } from "./publication.js";

type CustomSubmission = {
  id: string; revision: string; email?: string; name?: string; snapshot: string;
  /** No definition exists for this form, so tighter limits apply. */
  open?: true;
};

export async function validateCustomSubmission(body: Record<string, unknown>): Promise<CustomSubmission> {
  // A website in the shared database can post a form of its own. It sends no
  // revision, so a definition added later applies without a rebuild.
  const unversioned = sharedCms() && body.revision === undefined;
  if (unversioned && !definedFormIds().includes(String(body.form))) return openSubmission(body);
  const definition = await resolveFormDefinition(body.form);
  if (unversioned) body = { ...body, revision: definition.revision };
  if (body.revision !== definition.revision) {
    throw new ApiError(409, "form_changed", "This form has changed. Review the latest version before sending.");
  }
  const result = validateConfiguredSubmission(definition, body);
  if (!result.ok) {
    throw new ApiError(400, "validation_error", Object.values(result.errors)[0], result.errors);
  }
  const { email, name, answers } = result.value;
  const snapshot: AnswerSnapshot = { formLabel: definition.label, fields: answers };
  return { id: definition.id, revision: definition.revision, email, name, snapshot: JSON.stringify(snapshot) };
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
  if (!formLabel || !Array.isArray(raw.fields) || raw.fields.length > openFormLimits.fields) throw invalid();
  const keys = new Set<string>();
  const fields: SubmissionAnswer[] = [];
  for (const answer of raw.fields) {
    if (!isObject(answer) || Object.keys(answer).some((key) => !["key", "label", "value", "optionLabel"].includes(key))) throw invalid();
    const { key, label, value, optionLabel } = answer;
    const normalizedLabel = readLabel(label);
    const normalizedOption = readLabel(optionLabel);
    if (!isAnswerKey(key) || keys.has(key) || !normalizedLabel || !isAnswerValue(value) ||
      (optionLabel !== undefined && (!normalizedOption || typeof value !== "string"))) throw invalid();
    keys.add(key);
    const field = { key, label: normalizedLabel, value, ...(normalizedOption ? { optionLabel: normalizedOption } : {}) };
    if (lengthOfAnswer(field) > openFormLimits.answerLength) throw invalid();
    fields.push(field);
  }
  if (fields.reduce((length, answer) => length + lengthOfAnswer(answer), 0) > openFormLimits.bytes) throw invalid();
  const snapshot: AnswerSnapshot = { formLabel, fields };
  return JSON.stringify(snapshot);
}
