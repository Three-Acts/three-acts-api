import {
  conflict, forbidden, invalid, notFound, workspaceCapabilities, type AgencyDocument, type Command, type Person
} from "../../domains/agency/index.js";
import type { CmsField } from "../../domains/cms-schema/index.js";
import { fieldContract, parseSharedCollections } from "../cms/site-registry.js";
import { mutateAgency, queryAgency, requireSchemaGuard } from "./service.js";

function keepsChoices(field: CmsField, next: CmsField) {
  if (field.type !== "select" || next.type !== "select") return true;
  const values = new Set(next.options.map(({ value }) => value));
  return field.options.every(({ value }) => values.has(value));
}

type Target = { key: string; siteSlug: string };
type Schema = { version: number; collections: unknown[] };
type Update = { expectedVersion: unknown; collections: unknown };
type Definition = { id: string; fields: { key: string; type?: string; required?: boolean; helpText?: string }[] };

/** Stores checked help text as it will be shown, and leaves an empty line out. */
function withTidyHelp(collections: unknown[]): unknown[] {
  return (collections as Definition[]).map((collection) => ({
    ...collection,
    fields: collection.fields.map(({ helpText, ...field }) => ({ ...field, ...(helpText?.trim() && { helpText: helpText.trim() }) }))
  }));
}

// A definition update may add collections, fields and choices, change wording,
// change what is required, or switch between short text and plain paragraphs.
// Removal has its own guarded command. Other type changes require a migration.
function validateChange(previous: unknown[], next: unknown): asserts next is unknown[] {
  if (!Array.isArray(next) || Buffer.byteLength(JSON.stringify(next)) > 65536) {
    throw invalid("collections", "Supply up to 64 KiB of collection definitions.");
  }
  try {
    const definitions = parseSharedCollections(JSON.stringify(next));
    for (const existing of parseSharedCollections(JSON.stringify(previous))) {
      const collection = definitions.find(c => c.id === existing.id);
      if (!collection) throw new Error("Use the guarded removal command to remove a collection.");
      for (const field of existing.fields) {
        const match = collection.fields.find(f => f.key === field.key);
        if (!match || fieldContract(match) !== fieldContract(field)) {
          throw new Error("Use guarded removal for a field or a migration to change its contract.");
        }
        if (!keepsChoices(field, match)) {
          throw new Error(`Keep every existing option of ${field.label}. Saved items may use it, so options can be added or renamed only.`);
        }
      }
    }
  } catch (error) {
    throw invalid("collections", error instanceof Error ? error.message : "Invalid collection definitions.");
  }
}

export const siteSchema: Command<Target & { update?: Update }, Schema> =
  (doc, context, { key, siteSlug, update }) => {
    const workspace = doc.workspaces.find(w => w.key === key);
    if (!workspace || !workspaceCapabilities(doc, context.actorId, workspace).manageCollections) {
      throw forbidden("An agency administrator manages this site’s collections.");
    }
    const site = workspace.sites.find(s => s.slug === siteSlug);
    if (!site) throw notFound("Site not found.");
    const version = site.schemaVersion ?? 0;
    if (update) {
      if (update.expectedVersion !== version) throw conflict("schema_changed", "Reload the site schema before editing.");
      validateChange(site.collections ?? [], update.collections);
      site.collections = withTidyHelp(update.collections);
      site.schemaVersion = version + 1;
    }
    return { version: site.schemaVersion ?? 0, collections: site.collections ?? [] };
  };

/** Changes that only saved values can rule out: a field that becomes required, or paragraphs that become short text. */
function dependsOnValues(previous: Schema, next: Schema): boolean {
  const updated = next.collections as Definition[];
  return (previous.collections as Definition[]).some(({ id, fields }) =>
    updated.find((collection) => collection.id === id)?.fields.some((field) => {
      const saved = fields.find(({ key }) => key === field.key);
      return (field.required && !saved?.required) || (field.type === "text" && saved?.type === "textarea");
    }));
}

export async function saveSiteSchema(doc: AgencyDocument, person: Person, target: Target, update: Update): Promise<Schema> {
  const previous = queryAgency(doc, siteSchema, person.id, target);
  const next = queryAgency(doc, siteSchema, person.id, { ...target, update });
  // The database checks the values while it saves. Without that check, refuse instead of guessing.
  if (dependsOnValues(previous, next)) await requireSchemaGuard();
  return (await mutateAgency(siteSchema, person.id, { ...target, update })).result;
}

type Removal = Target & {
  expectedVersion: unknown; collectionId: unknown; fieldKey: unknown; kind: unknown; confirm: unknown;
};

/** Narrow, version-checked removal. The database guard checks live and draft
 * values while holding the site lock, in the same transaction as this write. */
export const removeSchemaEntry: Command<Removal, Schema> = (doc, context, input) => {
  const { version, collections } = siteSchema(doc, context, input);
  if (input.expectedVersion !== version) throw conflict("schema_changed", "Reload the site schema before editing.");
  if (input.confirm !== true) throw invalid("confirm", "Confirm this removal.");
  const target = (collections as Definition[]).find(c => c.id === input.collectionId);
  if (!target) throw notFound("Custom collection not found.");
  if (input.kind === "field") {
    const field = target.fields.find(f => f.key === input.fieldKey);
    if (!field) throw notFound("Custom field not found.");
    target.fields.splice(target.fields.indexOf(field), 1);
  } else if (input.kind === "collection" && input.fieldKey === undefined) {
    collections.splice(collections.indexOf(target), 1);
  } else {
    throw invalid("kind", "Choose a field or a collection.");
  }
  try {
    parseSharedCollections(JSON.stringify(collections));
  } catch {
    throw conflict("schema_reference", "Remove references to this collection first.");
  }
  const site = doc.workspaces.find(w => w.key === input.key)!.sites.find(s => s.slug === input.siteSlug)!;
  site.schemaVersion = version + 1;
  return { version: site.schemaVersion, collections };
};
