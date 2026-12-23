import { z } from "zod";
import { cms, confirm, id, key, modified, page, shortened, site, values, SourceError } from "./client.mjs";

// The subset parsed by src/contracts/cms/rich-text.ts.
export const richText = "Rich-text fields (format rich-text in list_collections) take only this Markdown subset: " +
  "## and ### headings, lines starting \"- \" or \"1. \" for lists, \"> \" for quotes, **bold**, *italic*, `code` and " +
  "[text](https://… or /path) links, with a blank line between blocks. HTML, # headings, tables and images are not supported: " +
  "HTML shows as text.";

const collection = { ...site, collectionId: id };
const item = { ...collection, recordId: id };
const status = z.enum(["draft", "not_published", "queued_to_publish"]);
// Updates save one row at a time, so a larger batch could outlast the wait for its answer.
const maxMatchRows = 200;
const filters = {
  ...page, search: z.string().max(512).optional(), sortKey: key.optional(),
  sortDirection: z.enum(["asc","desc"]).optional(), publishStatus: z.enum([...status.options, "published"]).optional()
};
const edit = { ...site, recordId: id, expectedModifiedAt: modified, values };
const remove = { ...site, recordId: id, expectedModifiedAt: modified, ...confirm };
const strict = { strictFields: 1 };
const records = collectionId => cms + "/collections/" + collectionId + "/records";

export function save(request, a, collectionId, values) {
  return request(a, records(collectionId), "POST", { values }, strict);
}

export function update(request, a, collectionId, values) {
  // The API fills omitted fields from the same snapshot it checks on save.
  return request(a, records(collectionId) + "/" + a.recordId, "PUT", {
    record: { id: a.recordId, values, publishStatus: "draft" }, expectedModifiedAt: a.expectedModifiedAt
  }, strict);
}

// Record values are stored strings; a long one is an article body or markup.
const longValue = 500;

/** A record small enough to browse. Long values leave \`values\`, so a preview can't pass for stored content. */
export function brief(record) {
  const kept = {}, previews = {};
  for (const [name, value] of Object.entries(record.values)) {
    if (typeof value !== "string" || value.length <= longValue) kept[name] = value;
    else previews[name] = value.slice(0, 200) + "… " + shortened + ": " + value.length +
      " characters in full. Read get_item before changing it.]";
  }
  return { ...without(record, "liveValues"), values: kept, ...(Object.keys(previews).length && { shortenedValues: previews }) };
}

const without = (object, ...names) => Object.fromEntries(Object.entries(object).filter(([name]) => !names.includes(name)));

/** Drops the editor's table and database layout. */
function forAgent(collection) {
  const trim = field => ({ ...without(field, "column", "storageType", "editorSection", "size", "bucket"),
    ...(field.fields && { fields: field.fields.map(trim) }) });
  return { ...without(collection, "tableName", "listColumns", "systemColumns", "columnNaming", "createDefaults", "group"),
    fields: collection.fields.map(trim) };
}

/** Returns a way to report written records by identity rather than repeating their content. */
async function summarize(request, a) {
  const collections = await request(a, cms + "/collections");
  const titleField = collections.find(c => c.id === a.collectionId)?.titleField;
  return records => records.map(({ id, values, publishStatus, modifiedAt }) =>
    ({ id, title: String(values?.[titleField] ?? ""), publishStatus, modifiedAt }));
}

export function content({ read, create, change, request }) {
  const list = (a, collectionId, extra = {}) => request(a, records(collectionId), "GET", undefined, {
    limit: a.limit ?? 25, offset: a.offset, search: a.search, sortKey: a.sortKey, sortDirection: a.sortDirection,
    publishStatus: a.publishStatus, ...extra
  });
  const drop = (a, collectionId, referenceCheck) => request(a, records(collectionId) + "/" + a.recordId,
    "DELETE", undefined, { expectedModifiedAt: a.expectedModifiedAt, referenceCheck });
  read("list_collections", "List enabled CMS collections with fields, settings views, counts and queue sizes. Pass collectionId for one.",
    { ...site, collectionId: id.optional() }, async a => {
      const collections = (await request(a, cms + "/collections")).filter(c => !a.collectionId || c.id === a.collectionId);
      if (a.collectionId && !collections.length) throw new SourceError("not_found", "Unknown collection: " + a.collectionId);
      return collections.map(forAgent);
    });
  read("list_items", "Search or page through records, including drafts. Defaults to 10 per page. Values over " + longValue +
    " characters appear as previews under shortenedValues; read get_item or set includeValues for the stored text.",
    { ...collection, ...filters, includeValues: z.boolean().optional() }, async a => {
      const result = await list({ ...a, limit: a.limit ?? 10 }, a.collectionId);
      return a.includeValues ? result : { ...result, records: result.records.map(brief) };
    });
  read("get_item", "Read a record, including its current modifiedAt and field values.", item,
    a => request(a, records(a.collectionId) + "/" + a.recordId));
  create("create_item", "Create an item using field keys from list_collections. Editorial content starts unpublished. Data collections take effect immediately. " + richText,
    { ...collection, values }, a => save(request, a, a.collectionId, a.values));
  change("update_item", "Patch only the supplied fields. Preserves live content and removes editorial items from the queue. Data collections update immediately. " + richText,
    { ...edit, collectionId: id }, a => update(request, a, a.collectionId, a.values));
  change("delete_item", "Delete the selected item including its live copy. Refused while other records use it, naming them. " +
    "Change those first. Set deleteReferenced only when the user accepts that records naming it by slug will point at nothing. " +
    "Links made with reference fields are refused even with deleteReferenced.",
    { ...remove, collectionId: id, deleteReferenced: z.literal(true).optional() },
    a => drop(a, a.collectionId, a.deleteReferenced ? undefined : 1));
  read("export_items", "Export one page of JSON values and matching record identities. Continue until nextOffset is null. " +
    "Fields the site fills in itself are left out where you can import the rows again. Orders and customers keep every field.",
    { ...collection, ...filters }, async a => {
      const found = (await request(a, cms + "/collections")).find(c => c.id === a.collectionId);
      const { records, total } = await list(a, a.collectionId, { purpose: "export" });
      const fixed = !found || found.recordSource === "site" || found.mode === "readonly" ? []
        : found.fields.filter(f => f.readOnly || f.computed || f.type === "readonly").map(f => f.key);
      const next = (a.offset ?? 0) + records.length;
      return { rows: records.map(r => without(r.values, ...fixed)), items: records.map(({ id, modifiedAt, publishStatus }) => ({ id, modifiedAt, publishStatus })),
        total, nextOffset: records.length && next < total ? next : null };
    });
  change("import_items", "Import field maps. Omit match to insert. Match updates existing rows on a unique field only, one at a time, at most " +
    maxMatchRows + " rows in a call: send more in further calls, and wait for each answer. Review rows before calling. " +
    "When inserting, downloadImages copies each image field given as an https address into the media library. " +
    "Returns each written record's id, title, status and modifiedAt. " + richText,
    { ...collection, rows: z.array(values).min(1).max(1000), match: key.optional(), onExisting: z.literal("skip").optional(),
      downloadImages: z.boolean().optional(), ...confirm },
    async a => {
      if (a.match && a.onExisting) throw new SourceError("validation", "Choose match or onExisting.");
      if (a.match && a.downloadImages) throw new SourceError("validation", "Images are downloaded only when inserting. Omit match or downloadImages.");
      if (a.match && a.rows.length > maxMatchRows) {
        throw new SourceError("validation", "Update at most " + maxMatchRows + " rows in a call. Send the rest in further calls.");
      }
      const brief = await summarize(request, a);
      const result = await request(a, cms + "/collections/" + a.collectionId + "/import", "POST",
        { rows: a.rows, match: a.match, onExisting: a.onExisting, downloadImages: a.downloadImages }, strict);
      return a.match ? { ...result, records: brief(result.records) } : brief(result);
    });
  change("set_item_status", "Queue items for review, return them to draft or withdraw live content with not_published. Returns each record's id, title, status and modifiedAt.",
    { ...collection, recordIds: z.array(id).min(1).max(1000), publishStatus: status, ...confirm },
    async a => {
      const brief = await summarize(request, a);
      return brief(await request(a, cms + "/collections/" + a.collectionId + "/status", "POST",
        { recordIds: a.recordIds, publishStatus: a.publishStatus }));
    });

  read("list_pages", "Read page metadata and the website route manifest.", { ...site, ...filters },
    a => list(a, "page-settings", { pageRoutes: 1 }));
  create("create_page", "Add metadata for an existing website route. Supply pageName, pagePath and optional SEO fields.",
    { ...site, values }, a => save(request, a, "page-settings", a.values));
  change("update_page", "Patch pageName or SEO fields such as metaTitle, metaDescription, canonicalUrl, ogImage and schemaMarkup. Path is fixed.",
    edit, a => update(request, a, "page-settings", a.values));
  change("delete_page", "Delete this page’s CMS metadata. The code-defined route remains.", remove, a => drop(a, "page-settings"));
  read("get_site_settings", "Read the site settings singleton, including SEO and social defaults. Returns null if absent.", site,
    async a => (await list(a, "site-settings")).records[0] ?? null);
  create("create_site_settings", "Create unpublished site defaults including siteName when the singleton is absent.",
    { ...site, values }, a => save(request, a, "site-settings", a.values));
  change("update_site_settings", "Patch default SEO, social or analytics settings with the current settings id and modifiedAt.",
    edit, a => update(request, a, "site-settings", a.values));

  read("list_assets", "Browse media assets and their metadata.", { ...site, ...filters }, a => list(a, "media-library"));
  change("update_asset", "Edit asset metadata such as assetName, altText, license, width and height.",
    edit, a => update(request, a, "media-library", a.values));
  change("delete_asset", "Remove an unused media record and schedule its file for cleanup.", remove, a => drop(a, "media-library"));

  const history = cms + "/history";
  const revision = z.uuid();
  read("list_versions", "List published versions, newest first, each with its event: production, staging, scheduled, automatic or restored. Shared CMS administrators only.", { ...site, ...page },
    a => request(a, history, "GET", undefined, { limit: a.limit, offset: a.offset }));
  read("get_version", "Read the values and schema of one published version. Filter by collection and optional item.",
    { ...site, revision, collectionId: id.optional(), recordId: id.optional(), ...page },
    a => request(a, history, "GET", undefined, { revision: a.revision, collectionId: a.collectionId, recordId: a.recordId, limit: a.limit, offset: a.offset }));
  change("restore_item_version", "Restore one editorial item from a published version without publishing. Null expectedModifiedAt recreates a deleted item with a new ID.",
    { ...item, revision, expectedModifiedAt: modified.nullable(), ...confirm },
    a => request(a, history, "POST", { revision: a.revision, collectionId: a.collectionId, recordId: a.recordId,
      expectedModifiedAt: a.expectedModifiedAt, confirm: true }));
}
