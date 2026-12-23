import { createHash } from "node:crypto";
import { isCustomFormId, OTHER_FORMS_ID, type CustomFormId, type FormDefinition, type FormFieldDefinition } from "../../contracts/forms/index.js";
import { ApiError } from "../http.js";
import { currentSite, workspaceEnv } from "../workspaces.js";

const formProperties = new Set(["id", "label", "fields", "enabled"]);
const fieldProperties = new Set(["key", "label", "type", "required", "options"]);
const optionProperties = new Set(["value", "label"]);
const reservedKeys = new Set(["email", "name", "website", "form", "fields", "revision", "prototype"]);

export type StoredFormDefinition = Omit<FormDefinition, "revision"> & { enabled?: boolean };
type ConfiguredForm = { enabled: boolean; definition: FormDefinition };

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strictObject(value: unknown, allowed: ReadonlySet<string>, context: string): Record<string, unknown> {
  if (!isObject(value) || Object.keys(value).some((key) => !allowed.has(key))) {
    throw new Error(context + " contains an unsupported property.");
  }
  return value;
}

export function readLabel(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 80 || /[\p{Cc}\u2028\u2029]/u.test(value)) return undefined;
  return value.trim() || undefined;
}

function requiredLabel(value: unknown): string {
  const normalized = readLabel(value);
  if (!normalized) throw new Error("Expected a single-line label of up to 80 characters.");
  return normalized;
}

export function isFormFieldKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][A-Za-z0-9]{0,31}$/.test(value) &&
    !Object.hasOwn(Object.prototype, value) && !reservedKeys.has(value);
}

function formFields(input: unknown): FormFieldDefinition[] {
  if (!Array.isArray(input) || input.length > 16) throw new Error("A form may contain up to 16 configured fields.");
  const keys = new Set<string>();
  return input.map((value) => {
    const { key, label, type, required, options } = strictObject(value, fieldProperties, "Form field");
    if (!isFormFieldKey(key) || keys.has(key)) throw new Error("Form fields must use unique, non-reserved camelCase keys.");
    keys.add(key);
    if (required !== undefined && typeof required !== "boolean") throw new Error("Field required must be true or false.");
    const field = { key, label: requiredLabel(label), ...(required ? { required } : {}) };

    if (type === "select") {
      if (!Array.isArray(options) || options.length === 0 || options.length > 24) {
        throw new Error("A select field must define between 1 and 24 options.");
      }
      const ids = new Set<string>();
      return {
        ...field, type,
        options: options.map((choice) => {
          const { label, value } = strictObject(choice, optionProperties, "Select option");
          if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(value) || ids.has(value)) {
            throw new Error("Select options must have unique lowercase values of up to 40 characters.");
          }
          ids.add(value);
          return { value, label: requiredLabel(label) };
        })
      };
    }

    if (options !== undefined || (type !== "text" && type !== "textarea" && type !== "email" && type !== "boolean")) {
      throw new Error("Expected a text, textarea, email, boolean or select form field.");
    }
    return { ...field, type };
  });
}

export function parseSiteForms(raw: string): ConfiguredForm[] {
  if (raw.length > 65_536) throw new Error("The form definitions are too large.");
  const input: unknown = JSON.parse(raw);
  if (!Array.isArray(input) || input.length > 16) throw new Error("Define up to 16 forms.");
  const ids = new Set<CustomFormId>();
  return input.map((value) => {
    const { id, label, fields, enabled } = strictObject(value, formProperties, "Form definition");
    if (!isCustomFormId(id) || ids.has(id)) throw new Error("Each form must use a unique custom- slug of up to 48 characters.");
    if (id === OTHER_FORMS_ID) throw new Error(id + " is reserved for forms without a definition.");
    ids.add(id);
    if (enabled !== undefined && typeof enabled !== "boolean") throw new Error("Form enabled must be true or false.");
    const definition = { id, label: requiredLabel(label), fields: formFields(fields) };
    const revision = createHash("sha256").update(JSON.stringify(definition)).digest("hex");
    return { enabled: enabled !== false, definition: { ...definition, revision } };
  });
}

let cached: { raw: string; forms: ConfiguredForm[] } | undefined;
function siteForms(): ConfiguredForm[] {
  const stored = currentSite()?.forms?.definitions;
  const raw = stored ? JSON.stringify(stored) : workspaceEnv("PLATFORM_FORMS");
  if (raw === undefined) return [];
  if (cached?.raw === raw) return cached.forms;
  try {
    const forms = parseSiteForms(raw);
    cached = { raw, forms };
    return forms;
  } catch {
    throw new ApiError(503, "forms_unconfigured", "The website's custom forms are unavailable.");
  }
}

/** Every form with a definition, including disabled ones. */
export function definedFormIds(): string[] {
  return siteForms().map(({ definition }) => definition.id);
}

/** The definitions in use, in the shape an administrator edits. */
export function editableFormDefinitions(): StoredFormDefinition[] {
  return siteForms().map(({ enabled, definition: { id, label, fields } }) => ({ id, label, fields, ...(enabled ? {} : { enabled }) }));
}

export function requireFormDefinition(id: unknown): FormDefinition {
  if (!isCustomFormId(id)) {
    throw new ApiError(400, "validation_error", "form must be a custom form ID.");
  }
  const configured = siteForms().find((form) => form.enabled && form.definition.id === id);
  if (!configured) throw new ApiError(404, "form_not_found", "This form is unavailable.");
  return configured.definition;
}

export function formOptionsForSource(): { label: string; value: string }[] {
  try {
    return siteForms().map(({ definition }) => ({ label: definition.label, value: definition.id }));
  } catch (error) {
    // An invalid optional descriptor must leave other CMS features and built-in forms available.
    if (error instanceof ApiError && error.code === "forms_unconfigured") return [];
    throw error;
  }
}
