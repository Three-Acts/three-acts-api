import {
  collectionRegistry,
  columnsForCollection,
  defaultSystemColumns,
  toSnakeCase,
  type CmsCollection,
  type CmsField
} from "@three-acts/cms-schema";
import { ApiError } from "../http";
import { workspaceEnv } from "../workspaces";

const scalarTypes = ["text", "textarea", "number", "boolean", "datetime"] as const;
type ScalarType = (typeof scalarTypes)[number];

const collectionKeys = new Set(["id", "label", "fields"]);
const fieldKeys = new Set(["key", "label", "type", "required", "format"]);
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
  const { key, label, type, required, format } = descriptor(value, fieldKeys, path);

  if (typeof key !== "string" || !/^[a-z][A-Za-z0-9]{0,31}$/.test(key) ||
    systemKeys.has(key) || systemColumns.has(toSnakeCase(key)) ||
    Object.hasOwn(Object.prototype, key) || key === "prototype") {
    throw new Error(`${path}.key must be a lower camelCase name of up to 32 characters that is not reserved.`);
  }
  if (!scalarType(type)) {
    throw new Error(`${path}.type must be one of ${scalarTypes.join(", ")}.`);
  }
  if (required !== undefined && typeof required !== "boolean") {
    throw new Error(`${path}.required must be a boolean.`);
  }
  if (format !== undefined && (type !== "textarea" || format !== "rich-text")) {
    throw new Error(`${path}.format may only be "rich-text" on a textarea.`);
  }
  return {
    key,
    label: displayLabel(label, `${path}.label`),
    type,
    ...(required === undefined ? {} : { required }),
    ...(format === "rich-text" ? { format } : {})
  };
}

/** Operator-managed editorial collections. The same parser feeds runtime and SQL generation. */
export function parseEditorialCollections(input: string): CmsCollection[] {
  const configured: unknown = JSON.parse(input);
  if (!Array.isArray(configured) || configured.length > 16) {
    throw new Error("CMS_EDITORIAL_COLLECTIONS must be an array of at most 16 collection definitions.");
  }

  const ids = new Set(collectionRegistry.map(({ id }) => id));
  const tables = new Set(collectionRegistry.map(({ tableName }) => tableName));
  return configured.map((value, index) => {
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
}

let cached: { input: string; registry: CmsCollection[] } | undefined;

export function siteCollectionRegistry(): CmsCollection[] {
  const input = workspaceEnv("CMS_EDITORIAL_COLLECTIONS");
  if (input === undefined) return collectionRegistry;
  if (cached?.input === input) return cached.registry;
  try {
    const registry = [...collectionRegistry, ...parseEditorialCollections(input)];
    cached = { input, registry };
    return registry;
  } catch {
    throw new ApiError(503, "collections_unconfigured", "Check the website's editorial collection configuration.");
  }
}
