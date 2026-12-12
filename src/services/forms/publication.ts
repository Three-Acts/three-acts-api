import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  choiceQuestionErrors, isCustomFormId,
  type ChoiceQuestion, type FormDefinition, type FormPublicationResult
} from "../../contracts/forms/index.js";
import { resolveSiteDataDir } from "../cms/resolve-store.js";
import { ApiError } from "../http.js";
import { isHosted, workspaceEnv } from "../workspaces.js";
import { isObject, parseSiteForms, requireFormDefinition } from "./definitions.js";

/** Local pilot only. A disabled or broken descriptor must not break the rest of the inbox. */
export function formBuilderId() {
  const id = workspaceEnv("PLATFORM_FORM_BUILDER");
  if (isHosted() || !isCustomFormId(id)) return undefined;
  try {
    return requireFormDefinition(id).id;
  } catch (error) {
    if (error instanceof ApiError) return undefined;
    throw error;
  }
}

function questionFrom(input: unknown): ChoiceQuestion {
  if (!isObject(input) || Object.keys(input).some((key) => !["label", "required", "choices"].includes(key)) ||
      typeof input.required !== "boolean" || typeof input.label !== "string" || !Array.isArray(input.choices)) {
    throw new ApiError(400, "validation_error", "Provide the question, choices and required setting.");
  }
  const question = { label: input.label, choices: input.choices, required: input.required };
  const errors = choiceQuestionErrors(question);
  if (errors.label || errors.choices) throw new ApiError(400, "validation_error", errors.label ?? errors.choices!, errors);
  return question;
}

function append(base: FormDefinition, question: ChoiceQuestion): FormDefinition {
  if (base.fields.length >= 16) throw new ApiError(400, "form_full", "This form already has 16 fields.");
  // Position-based IDs also work for non-Latin labels. Never reuse an operator-defined key.
  let position = base.fields.length + 1;
  while (base.fields.some((field) => field.key === "choice" + position)) position++;
  const field = {
    type: "select", key: "choice" + position, label: question.label, required: question.required,
    options: question.choices.map((label, index) => ({ value: "option-" + (index + 1), label }))
  };
  const next = { id: base.id, label: base.label, fields: [...base.fields, field] };
  return parseSiteForms(JSON.stringify([next]))[0].definition;
}

function file(base: FormDefinition) {
  return join(resolveSiteDataDir(), "form-revisions", base.revision + ".json");
}

/** At most 16 immutable successors, each linked to the hash of its reviewed predecessor. */
async function history(base: FormDefinition): Promise<FormDefinition[]> {
  const chain = [base];
  let current = base;
  while (current.fields.length < 16) {
    try {
      const raw = await readFile(file(current), "utf8");
      current = append(current, questionFrom(JSON.parse(raw)));
      chain.push(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw new ApiError(503, "form_unavailable", "The latest form could not be loaded. Try again.");
    }
  }
  return chain;
}

export async function resolveFormDefinition(id: unknown) {
  const base = requireFormDefinition(id);
  if (isHosted() || workspaceEnv("PLATFORM_FORM_BUILDER") !== base.id) return base;
  return (await history(base)).at(-1)!;
}

export async function publishChoice(input: unknown): Promise<FormPublicationResult> {
  const id = formBuilderId();
  if (!id) throw new ApiError(404, "form_not_found", "Form editing is unavailable.");
  if (!isObject(input) || input.id !== id || typeof input.baseRevision !== "string" ||
      Object.keys(input).some((key) => !["id", "baseRevision", "question"].includes(key))) {
    throw new ApiError(400, "validation_error", "Review the selected form before publishing.");
  }
  const question = questionFrom(input.question);
  const original = requireFormDefinition(id);
  const chain = await history(original);
  const index = chain.findIndex(({ revision }) => revision === input.baseRevision);
  const base = chain[index];
  const conflict = () => new ApiError(409, "form_changed", "This form changed. Review the latest version before publishing.");
  if (!base) throw conflict();
  const next = append(base, question);

  function replay(versions: FormDefinition[]): FormPublicationResult {
    if (versions[index + 1]?.revision !== next.revision) throw conflict();
    return { current: versions.at(-1)!, publishedRevision: next.revision, alreadyPublished: true };
  }
  if (chain[index + 1]) return replay(chain);

  const destination = file(base);
  const pending = destination + "." + randomUUID();
  try {
    await mkdir(join(resolveSiteDataDir(), "form-revisions"), { recursive: true });
    await writeFile(pending, JSON.stringify(question), { flag: "wx" });
    // link is atomic and never replaces another editor's winning publication.
    await link(pending, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return replay(await history(original));
    throw new ApiError(503, "publication_failed", "The form could not be published. Try again.");
  } finally {
    await rm(pending, { force: true }).catch(() => undefined);
  }
  return { current: next, publishedRevision: next.revision, alreadyPublished: false };
}
