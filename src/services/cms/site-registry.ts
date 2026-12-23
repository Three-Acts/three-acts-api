import {
  collectionRegistry,
  columnsForCollection,
  defaultSystemColumns,
  hasPublishWorkflow,
  toSnakeCase,
  type CmsCollection,
  type CmsField,
  type SelectOption
} from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { currentSite, sharedCms, workspaceEnv } from "../workspaces.js";
import { OTHER_FORMS_ID } from "../../contracts/forms/index.js";
import { siteFeatures } from "../features.js";
import { formOptionsForSource } from "../forms/definitions.js";

const scalarTypes = ["text", "textarea", "number", "boolean", "datetime"] as const;
type ScalarType = (typeof scalarTypes)[number];

// Uploads and links reuse the built-in field kinds, so editors, validation,
// asset use tracking and published values treat them the same everywhere.
const mediaFields = {
  image: { type: "image", bucket: "cms-assets", accept: "image/*" },
  video: { type: "video", bucket: "cms-assets", accept: "video/*" },
  file: { type: "file", bucket: "cms-assets" }
} as const;
type MediaType = keyof typeof mediaFields;
const fieldTypes = [...scalarTypes, ...Object.keys(mediaFields), "link", "select", "reference"];

const collectionKeys = new Set(["id", "label", "fields"]);
const fieldKeys = new Set(["key", "label", "helpText", "type", "required", "format", "collectionId", "cardinality", "options"]);
const optionKeys = new Set(["value", "label"]);
const systemKeys = new Set([...Object.keys(defaultSystemColumns), "title", "slug"]);
const systemColumns = new Set(["tableoid", "xmin", "cmin", "xmax", "cmax", "ctid"]);

function descriptor(value: unknown, keys: Set<string>, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.has(key))) {
    throw new Error(`${path} must be an object using only ${[...keys].join(", ")}.`);
  }
  return value as Record<string, unknown>;
}

const controlCharacter = /[\p{Cc}\u2028\u2029]/u;

function displayLabel(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 80 || controlCharacter.test(value)) {
    throw new Error(`${path} must be a single-line label from 1 to 80 characters.`);
  }
  return value.trim();
}

/** The line editors read under a field. An empty one counts as none. */
function helpLine(value: unknown, path: string): string {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.trim().length > 160 || controlCharacter.test(value)) {
    throw new Error(`${path} must be a single line of up to 160 characters.`);
  }
  return value.trim();
}

function scalarType(value: unknown): value is ScalarType {
  return scalarTypes.some((type) => type === value);
}

function mediaType(value: unknown): value is MediaType {
  return typeof value === "string" && Object.hasOwn(mediaFields, value);
}

/** Stored values are permanent identifiers, so they stay plain and separate from the label editors see. */
function selectOptions(value: unknown, path: string): SelectOption[] {
  if (!Array.isArray(value) || !value.length || value.length > 24) {
    throw new Error(`${path} must list from 1 to 24 options.`);
  }
  const values = new Set<string>();
  return value.map((item, index) => {
    const { value: stored, label } = descriptor(item, optionKeys, `${path}[${index}]`);
    if (typeof stored !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(stored)) {
      throw new Error(`${path}[${index}].value must use 1 to 40 lowercase letters, digits and hyphens.`);
    }
    if (values.has(stored)) throw new Error(`${path} repeats the value ${stored}.`);
    values.add(stored);
    return { label: displayLabel(label, `${path}[${index}].label`), value: stored };
  });
}

function extensionField(value: unknown, index: number, collectionId: string): CmsField {
  const path = `${collectionId}.fields[${index}]`;
  const { key, label, helpText, type, required, format, collectionId: targetId, cardinality, options } = descriptor(value, fieldKeys, path);

  if (typeof key !== "string" || !/^[a-z][A-Za-z0-9]{0,31}$/.test(key) ||
    systemKeys.has(key) || systemColumns.has(toSnakeCase(key)) ||
    Object.hasOwn(Object.prototype, key) || key === "prototype") {
    throw new Error(`${path}.key must be a lower camelCase name of up to 32 characters that is not reserved.`);
  }
  if (required !== undefined && typeof required !== "boolean") {
    throw new Error(`${path}.required must be a boolean.`);
  }
  if (format !== undefined && (type !== "textarea" || format !== "rich-text")) {
    throw new Error(`${path}.format may only be "rich-text" on a textarea.`);
  }
  if (options !== undefined && type !== "select") {
    throw new Error(`${path}.options may only be used on a select field.`);
  }
  const help = helpLine(helpText, `${path}.helpText`);
  const field = {
    key,
    label: displayLabel(label, `${path}.label`),
    ...(help && { helpText: help }),
    ...(required === undefined ? {} : { required })
  };
  if (type === "reference") {
    if (typeof targetId !== "string" || !targetId) {
      throw new Error(`${path}.collectionId must name an editorial collection.`);
    }
    if (cardinality !== undefined && cardinality !== "single" && cardinality !== "multiple") {
      throw new Error(`${path}.cardinality must be "single" or "multiple".`);
    }
    return {
      ...field,
      type,
      collectionId: targetId,
      ...(cardinality === undefined ? {} : { cardinality })
    };
  }
  if (targetId !== undefined || cardinality !== undefined) {
    throw new Error(`${path}.collectionId and cardinality may only be used on a reference field.`);
  }
  if (type === "select") return { ...field, type, options: selectOptions(options, `${path}.options`) };
  if (type === "link") return { ...field, type, fragments: false };
  if (mediaType(type)) return { ...field, ...mediaFields[type] };
  if (!scalarType(type)) {
    throw new Error(`${path}.type must be one of ${fieldTypes.join(", ")}.`);
  }
  return { ...field, type, ...(format === "rich-text" ? { format } : {}) };
}

/** Operator-managed editorial collections. The same parser feeds runtime and SQL generation. */
export function parseEditorialCollections(input: string): CmsCollection[] {
  return parseCollections(input, collectionRegistry);
}

/** Shared sites can reference only collections declared in their own schema. */
export function parseSharedCollections(input: string): CmsCollection[] {
  return parseCollections(input, []);
}

function parseCollections(input: string, referenceTargets: CmsCollection[]): CmsCollection[] {
  const configured: unknown = JSON.parse(input);
  if (!Array.isArray(configured) || configured.length > 16) {
    throw new Error("CMS_EDITORIAL_COLLECTIONS must be an array of at most 16 collection definitions.");
  }

  const ids = new Set(collectionRegistry.map(({ id }) => id));
  const tables = new Set(collectionRegistry.map(({ tableName }) => tableName));
  const collections = configured.map((value, index) => {
    const path = `collections[${index}]`;
    const { id, label, fields } = descriptor(value, collectionKeys, path);
    // Keep derived table, trigger and index names below PostgreSQL's identifier limit.
    if (typeof id !== "string" || id.length > 39 || !/^custom-[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) {
      throw new Error(`${path}.id must use a custom- prefix and contain at most 39 lowercase letters, digits and hyphens.`);
    }
    if (!Array.isArray(fields) || fields.length > 24) {
      throw new Error(`${id}.fields must be an array of at most 24 field definitions.`);
    }

    const tableName = `cms_extra_${id.slice("custom-".length).replaceAll("-", "_")}`;
    if (ids.has(id) || tables.has(tableName)) throw new Error(`Duplicate collection or table for ${id}.`);
    ids.add(id);
    tables.add(tableName);

    const collection: CmsCollection = {
      id,
      label: displayLabel(label, `${id}.label`),
      tableName,
      mode: "editorial",
      group: "Content",
      titleField: "title",
      fields: [
        { key: "title", label: "Title", type: "text", required: true },
        { key: "slug", label: "Slug", type: "slug", required: true },
        ...fields.map((field, fieldIndex) => extensionField(field, fieldIndex, id))
      ],
      listColumns: [
        { key: "title", label: "Name" },
        { key: "publishStatus", label: "Status", valueType: "status" },
        { key: "modifiedAt", label: "Modified", valueType: "datetime" }
      ]
    };

    columnsForCollection(collection);
    return collection;
  });

  const editorialIds = new Set([...referenceTargets, ...collections].filter(hasPublishWorkflow).map(({ id }) => id));
  for (const { id, fields } of collections) {
    for (const field of fields) {
      if (field.type === "reference" && !editorialIds.has(field.collectionId)) {
        throw new Error(`${id}.${field.key}.collectionId must name an editorial collection available on this site.`);
      }
    }
  }
  return collections;
}

/** Short text and paragraphs without formatting are stored the same way. */
const isPlainText = (field: CmsField) => field.type === "text" || (field.type === "textarea" && !field.format);

/**
 * What a saved field can never change, because its saved values depend on it.
 * Wording, and the order or labels of choices, can change. Whether it is
 * required, and short text or plain paragraphs, can too. The database checks
 * those against the saved values.
 */
export function fieldContract(field: CmsField): string {
  return JSON.stringify({
    ...field, label: undefined, helpText: undefined, required: undefined,
    ...(isPlainText(field) && { type: "text" }), ...(field.type === "select" && { options: [] })
  });
}

// Only the independent Pages, Assets and Settings screens use system definitions.
const systemCollections = collectionRegistry.filter(collection => collection.settingsView);
let cached: { input: string; shared: boolean; shop: boolean; registry: CmsCollection[] } | undefined;

function withFormOptions(registry: CmsCollection[]): CmsCollection[] {
  const options = formOptionsForSource();
  if (options.length === 0) return registry;
  return registry.map((collection) => collection.id === "form-submissions" ? {
    ...collection,
    fields: collection.fields.map((field) => field.key === "form" && field.type === "select"
      ? { ...field, options: [...field.options, ...options] }
      : field)
  } : collection);
}

// Shared websites keep submissions in a separate table that has no asset
// column and accepts a form without an email field. The features check hides
// this collection where forms are off.
const sharedSubmissions = collectionRegistry.filter(({ id }) => id === "form-submissions").map((collection): CmsCollection => ({
  ...collection,
  fields: collection.fields.filter(({ key }) => key !== "attachment").flatMap((field): CmsField[] => {
    if (field.key === "email") return [{ ...field, required: false }];
    if (field.key !== "form" || field.type !== "select") return [field];
    return [
      { ...field, options: [...field.options, { label: "Other forms", value: OTHER_FORMS_ID }] },
      { key: "originalForm", label: "Original form ID", type: "readonly" }
    ];
  })
}));

const shopIds = new Set(["products", "product-categories", "product-reviews", "orders", "customers", "discount-codes"]);
const shopCollections = collectionRegistry.filter(({ id }) => shopIds.has(id));

/** Kept in a shared site's own shop instead of its content. */
export const isShopCollection = (collection: Pick<CmsCollection, "id">) => shopIds.has(collection.id);

/** Without a shop there are no products to choose. The stored column keeps any earlier value. */
function withoutShopFields(registry: CmsCollection[]): CmsCollection[] {
  try {
    if (siteFeatures().includes("commerce")) return registry;
  } catch {
    // Collections that depend on a feature report its misconfiguration themselves.
    return registry;
  }
  return registry.map((collection) => collection.id === "testimonials"
    ? { ...collection, fields: collection.fields.filter(({ key }) => key !== "product") }
    : collection);
}

/** Built-in fields that depend on how this site is set up. */
function forSite(registry: CmsCollection[]): CmsCollection[] {
  return withoutShopFields(withFormOptions(registry));
}

const reported = new Set<string>();

export function siteCollectionRegistry(): CmsCollection[] {
  const shared = sharedCms();
  const shop = shared && Boolean(currentSite()?.shop);
  const input = shared ? JSON.stringify(currentSite()?.collections ?? []) : workspaceEnv("CMS_EDITORIAL_COLLECTIONS");
  if (input === undefined) return forSite(collectionRegistry);
  if (cached?.input === input && cached.shared === shared && cached.shop === shop) return forSite(cached.registry);
  try {
    const registry = shared
      ? [...systemCollections, ...(shop ? shopCollections : []), ...sharedSubmissions, ...parseSharedCollections(input)]
      : [...collectionRegistry, ...parseEditorialCollections(input)];
    cached = { input, shared, shop, registry };
    return forSite(registry);
  } catch (error) {
    // Once for each broken setting: every request meets it.
    if (!reported.has(input)) {
      reported.add(input);
      const setting = shared ? `the collections of site ${currentSite()?.slug}` : "CMS_EDITORIAL_COLLECTIONS";
      console.error(`[collections] ${setting}: ${error instanceof Error ? error.message : String(error)}`);
    }
    throw new ApiError(503, "collections_unconfigured", "Check the website's editorial collection configuration.");
  }
}
