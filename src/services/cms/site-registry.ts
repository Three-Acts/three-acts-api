import {
  collectionRegistry,
  columnsForCollection,
  defaultSystemColumns,
  hasPublishWorkflow,
  toSnakeCase,
  type CmsCollection,
  type CmsField
} from "../../domains/cms-schema/index.js";
import { ApiError } from "../http.js";
import { currentSite, sharedCms, workspaceEnv } from "../workspaces.js";
import { formOptionsForSource } from "../forms/definitions.js";

const scalarTypes = ["text", "textarea", "number", "boolean", "datetime"] as const;
type ScalarType = (typeof scalarTypes)[number];

const collectionKeys = new Set(["id", "label", "fields"]);
const fieldKeys = new Set(["key", "label", "type", "required", "format", "collectionId", "cardinality"]);
const systemKeys = new Set([...Object.keys(defaultSystemColumns), "title", "slug"]);
const systemColumns = new Set(["tableoid", "xmin", "cmin", "xmax", "cmax", "ctid"]);

function descriptor(value: unknown, keys: Set<string>, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.has(key))) {
    throw new Error(`${path} must be an object using only ${[...keys].join(", ")}.`);
  }
  return value as Record<string, unknown>;
}

function displayLabel(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 80 || /[\p{Cc}\u2028\u2029]/u.test(value)) {
    throw new Error(`${path} must be a single-line label from 1 to 80 characters.`);
  }
  return value.trim();
}

function scalarType(value: unknown): value is ScalarType {
  return scalarTypes.some((type) => type === value);
}

function extensionField(value: unknown, index: number, collectionId: string): CmsField {
  const path = `${collectionId}.fields[${index}]`;
  const { key, label, type, required, format, collectionId: targetId, cardinality } = descriptor(value, fieldKeys, path);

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
  const field = {
    key,
    label: displayLabel(label, `${path}.label`),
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
  if (!scalarType(type)) {
    throw new Error(`${path}.type must be one of ${[...scalarTypes, "reference"].join(", ")}.`);
  }
  if (targetId !== undefined || cardinality !== undefined) {
    throw new Error(`${path}.collectionId and cardinality may only be used on a reference field.`);
  }
  return { ...field, type, ...(format === "rich-text" ? { format } : {}) };
}

/** Operator-managed editorial collections. The same parser feeds runtime and SQL generation. */
export function parseEditorialCollections(input: string): CmsCollection[] {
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

  const editorialIds = new Set([...collectionRegistry, ...collections].filter(hasPublishWorkflow).map(({ id }) => id));
  for (const { id, fields } of collections) {
    for (const field of fields) {
      if (field.type === "reference" && !editorialIds.has(field.collectionId)) {
        throw new Error(`${id}.${field.key}.collectionId must name a built-in or declared editorial collection.`);
      }
    }
  }
  return collections;
}

// Only these editorial definitions can be enabled by ID. Operational and settings
// collections are managed separately and cannot be configured through a schema.
const optionalIds = new Set([
  "articles", "authors", "article-categories", "faqs", "testimonials",
  "clients", "services", "case-studies", "composer-examples"
]);

/** Resolve a site's complete selection without adding unrelated starter collections. */
export function selectedEditorialCollections(input: unknown[]): CmsCollection[] {
  const selected = new Set<string>();
  const custom: unknown[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object" || !("id" in item) ||
      typeof item.id !== "string" || !optionalIds.has(item.id)) {
      custom.push(item);
      continue;
    }
    const id = item.id;
    if (selected.has(id) || Object.keys(item).length !== 1) {
      throw new Error(`Select ${id} once using only its id.`);
    }
    selected.add(id);
  }
  const definitions = [
    ...collectionRegistry.filter(({ id }) => selected.has(id)),
    ...parseEditorialCollections(JSON.stringify(custom))
  ];
  for (const { id, fields } of definitions) {
    for (const field of fields) {
      const target = field.type === "reference" ? field.collectionId : "reference" in field ? field.reference?.collectionId : undefined;
      if (target && (optionalIds.has(target) || id.startsWith("custom-")) &&
        !definitions.some(definition => definition.id === target)) {
        throw new Error(`Include ${target} in the site schema to use ${id}.`);
      }
    }
  }
  return definitions;
}

// The web template reads these feeds even before a site enables the corresponding editor.
export function unselectedEditorialCollection(id: string): boolean {
  return optionalIds.has(id) && !siteCollectionRegistry().some(collection => collection.id === id);
}

let cached: { input: string; explicit: boolean; registry: CmsCollection[] } | undefined;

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

export function siteCollectionRegistry(): CmsCollection[] {
  const input = sharedCms() ? JSON.stringify(currentSite()?.collections ?? []) : workspaceEnv("CMS_EDITORIAL_COLLECTIONS");
  if (input === undefined) return withFormOptions(collectionRegistry);
  const explicit = sharedCms() && currentSite()?.explicitCollections === true;
  if (cached?.input === input && cached.explicit === explicit) return withFormOptions(cached.registry);
  try {
    const registry = explicit
      ? [...collectionRegistry.filter(collection => collection.settingsView), ...selectedEditorialCollections(JSON.parse(input))]
      : [...collectionRegistry, ...parseEditorialCollections(input)];
    cached = { input, explicit, registry };
    return withFormOptions(registry);
  } catch {
    throw new ApiError(503, "collections_unconfigured", "Check the website's editorial collection configuration.");
  }
}
