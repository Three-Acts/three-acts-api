import { z } from "zod";
import { cms, confirm, id, key, modified, page, site, values, SourceError } from "./client.mjs";

const collection = { ...site, collectionId: id };
const item = { ...collection, recordId: id };
const status = z.enum(["draft", "not_published", "queued_to_publish"]);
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

export function content({ read, create, change, request }) {
  const list = (a, collectionId, extra = {}) => request(a, records(collectionId), "GET", undefined, {
    limit: a.limit ?? 25, offset: a.offset, search: a.search, sortKey: a.sortKey, sortDirection: a.sortDirection,
    publishStatus: a.publishStatus, ...extra
  });
  const drop = (a, collectionId) => request(a, records(collectionId) + "/" + a.recordId,
    "DELETE", undefined, { expectedModifiedAt: a.expectedModifiedAt });
  read("list_collections", "List enabled CMS collections with fields, settings views, counts and queue sizes.", site,
    a => request(a, cms + "/collections"));
  read("list_items", "Search or page through records, including drafts. Defaults to 25 per page.",
    { ...collection, ...filters }, a => list(a, a.collectionId));
  read("get_item", "Read a record, including its current modifiedAt and field values.", item,
    a => request(a, records(a.collectionId) + "/" + a.recordId));
  create("create_item", "Create an item using field keys from list_collections. Editorial content starts unpublished. Data collections take effect immediately.",
    { ...collection, values }, a => save(request, a, a.collectionId, a.values));
  change("update_item", "Patch only the supplied fields. Preserves live content and removes editorial items from the queue. Data collections update immediately.",
    { ...edit, collectionId: id }, a => update(request, a, a.collectionId, a.values));
  change("delete_item", "Delete the selected item including its live copy. Check references first.",
    { ...remove, collectionId: id }, a => drop(a, a.collectionId));
  read("export_items", "Export one page of JSON values and matching record identities. Continue until nextOffset is null.",
    { ...collection, ...filters }, async a => {
      const { records, total } = await list(a, a.collectionId, { purpose: "export" });
      const next = (a.offset ?? 0) + records.length;
      return { rows: records.map(r => r.values), items: records.map(({ id, modifiedAt, publishStatus }) => ({ id, modifiedAt, publishStatus })),
        total, nextOffset: records.length && next < total ? next : null };
    });
  change("import_items", "Import field maps. Omit match to insert. Match updates existing rows on a unique field only, one at a time. Review rows before calling.",
    { ...collection, rows: z.array(values).min(1).max(1000), match: key.optional(), onExisting: z.literal("skip").optional(), ...confirm },
    a => {
      if (a.match && a.onExisting) throw new SourceError("validation", "Choose match or onExisting.");
      return request(a, cms + "/collections/" + a.collectionId + "/import", "POST",
        { rows: a.rows, match: a.match, onExisting: a.onExisting }, strict);
    });
  change("set_item_status", "Queue items for review, return them to draft or withdraw live content with not_published.",
    { ...collection, recordIds: z.array(id).min(1).max(3000), publishStatus: status, ...confirm },
    a => request(a, cms + "/collections/" + a.collectionId + "/status", "POST", { recordIds: a.recordIds, publishStatus: a.publishStatus }));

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
