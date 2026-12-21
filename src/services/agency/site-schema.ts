import {
  conflict, forbidden, invalid, notFound, workspaceCapabilities, type Command
} from "../../domains/agency/index.js";
import { parseEditorialCollections, selectedEditorialCollections } from "../cms/site-registry.js";

type Target = { key: string; siteSlug: string };
type Schema = { version: number; collections: unknown[] };

// A definition update may add collections and optional fields, or rename labels.
// Removing or reinterpreting existing data needs a separately reviewed migration.
function validateChange(previous: unknown[], next: unknown, explicit = false): asserts next is unknown[] {
  if (!Array.isArray(next) || Buffer.byteLength(JSON.stringify(next)) > 65536) {
    throw invalid("collections", "Supply up to 64 KiB of collection definitions.");
  }
  try {
    const parse = explicit ? selectedEditorialCollections : (items: unknown[]) => parseEditorialCollections(JSON.stringify(items));
    const definitions = parse(next);
    for (const existing of parse(previous)) {
      const collection = definitions.find(c => c.id === existing.id);
      if (!collection) throw new Error("Removing a collection requires a migration.");
      for (const field of existing.fields) {
        const match = collection.fields.find(f => f.key === field.key);
        if (!match || JSON.stringify({ ...match, label: "" }) !== JSON.stringify({ ...field, label: "" })) {
          throw new Error("Removing a field or changing its contract requires a migration.");
        }
      }
      if (collection.fields.some(f => f.required && !existing.fields.some(old => old.key === f.key))) {
        throw new Error("Adding a required field requires a backfill.");
      }
    }
  } catch (error) {
    throw invalid("collections", error instanceof Error ? error.message : "Invalid collection definitions.");
  }
}

export const siteSchema: Command<Target & { update?: { expectedVersion: unknown; collections: unknown } }, Schema> =
  (doc, context, { key, siteSlug, update }) => {
    const workspace = doc.workspaces.find(w => w.key === key);
    if (!workspace || !workspaceCapabilities(doc, context.actorId, workspace).manageSites) throw forbidden();
    const site = workspace.sites.find(s => s.slug === siteSlug);
    if (!site) throw notFound("Site not found.");
    const version = site.schemaVersion ?? 0;
    if (update) {
      if (update.expectedVersion !== version) throw conflict("schema_changed", "Reload the site schema before editing.");
      validateChange(site.collections ?? [], update.collections, site.explicitCollections);
      site.collections = update.collections;
      site.schemaVersion = version + 1;
    }
    return { version: site.schemaVersion ?? 0, collections: site.collections ?? [] };
  };
