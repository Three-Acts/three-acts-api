# Composable CMS fields

The schema registry drives the editor, validation and persistence. Omitted
`cardinality` means `single`, preserving existing records. Set `cardinality:
"multiple"` on a primitive or object for an ordered list; `minItems`, `maxItems`
and `itemRequired` gate publishing. Drafts may be incomplete; malformed types,
unsafe links, duplicate references and invalid structured JSON are rejected on
save. Error messages identify the failing list item.

## Wire and storage contract

All backing columns remain scalar CMS values. A multiple field uses JSON array
**text** whose elements are the same scalar values accepted by its single editor.
For example multiple numbers store `[12,18]`, booleans `[true,false]`, and references
`["service-strategy","service-film"]`. Typed images/videos/files remain their
existing JSON strings inside the array; metadata is not flattened into URLs.

An object uses JSON text `{ "id": "stable-item-id", "values": { "name": "Nandi",
"featured": true } }`. Repeated objects are an array of these JSON strings. IDs
are created once when adding an item and survive edits, reorder, save, reload and
publication. Duplicate object identities are rejected. The object `fields` array
contains ordinary field definitions; validation and rendering recurse through
the same functions as top-level fields. Protected children are preserved by
identity, including after reordering. Upload paths such as
`testimonial.portrait` resolve against the child schema and use its bucket,
accepted types and upload limits.

Existing `image-gallery` fields retain their existing `ImageValue[]` wire shape;
new multiple image fields use the generic shell. No implicit migration rewrites
legacy gallery data. Multiple number/boolean/select columns use text. Schema
diffs record cardinality and warn when it changes: convert existing scalar/array
values explicitly rather than assuming a SQL cast changes their meaning.

Convert the live copies in `published_data` too. A site shows them until each item is
published again, and the database reads them before it lets a linked item be deleted.
For a custom Lessons collection whose `related` field changes from one link to a list,
apply the regenerated extension SQL first, then:

```sql
begin;
update public.cms_extra_lessons set
  related = case when related <> '' and related not like '[%'
    then jsonb_build_array(related)::text else related end,
  published_data = case when published_data ->> 'related' <> '' and published_data ->> 'related' not like '[%'
    then jsonb_set(published_data, '{related}', to_jsonb(jsonb_build_array(published_data ->> 'related')::text))
    else published_data end;
commit;
```

Publishing an unconverted item again also converts its live copy.

## References

`{ type: "reference", collectionId: "clients", ... }` stores the target record ID.
The single control lists and searches target records by their title; multiple
references reuse the ordered shell, hide already-selected options and reject
duplicates server-side. The API checks that targets exist on save/import and
before publishing, including nested references. Deleted targets retain their ID
in the editor and show an explicit missing-item message; editors clear or replace
them. Resolution preserves order and returns null for missing targets. Deleting
a target does not cascade into source records. Concurrent deletes can still
create dangling IDs between validation and a write because the provider-neutral
store contract has no cross-collection transaction; the missing-target state is
intentional. Database-specific foreign-key policy can strengthen this later.

## Realistic fixture

The Studio group adds Clients, Services, Case studies and a dedicated Composer
examples collection. Cedar House Guest Lodge
and Open Table Community Kitchen demonstrate client/service relationships,
rich-text project stories, typed cover media, ordered films and press downloads,
launch dates, duration, featured switches, sectors, links, a composed testimonial
and repeated measurable results. This fictional portfolio is loaded by both the
mock backend and local API stores. External footage is MDN's CC0 flower sample;
placeholder images and project links are demo assets, not client deliverables.

Automated coverage uses this same seed through memory and fresh file-store
instances, along with mock persistence, nested validation, rich-text conversion,
relationship errors, list operations and schema migration checks.

### Try the examples in the CMS

Run `npm run dev:cms`, sign in to the local workspace, and open **Studio →
Composer examples**. **Cedar House launch** has one example of every field the
editor offers, grouped into Content, Details, Relationships, Media and
Structured content, without an external service. For persistent testing,
use the local REST/file backend described in the root README; existing saved
records are not overwritten when the seed changes.

1. Edit **Summary** and **Featured** as ordinary fields.
2. **Testimonial** is one object: its name, role, quote, rating, feature
   switch and profile link are child fields of a single item.
3. Under **Results**, add a result and edit its label, number, context and
   verification switch. Add another result and move it to see that object
   identity and order are retained.
4. Save, leave the record and reopen it to inspect the nested values and order.

This collection is a discoverable generic-editor example. It does not claim to
provide a heterogeneous block builder or add a public page route.

The larger fictional portfolio remains under **Studio → Case studies**. It
demonstrates client/service relationships, rich-text project stories, typed cover
media, ordered films and press downloads, launch dates, duration, featured
switches, sectors, links, a composed testimonial and repeated measurable
results. Both records are included in the local seed.

### Case-study workflow

1. Open **A calmer booking journey for Cedar House**. Edit **Project story**
   in the rich-text editor. **Client** points to Cedar House Guest
   Lodge; **Services delivered** contains three ordered relationships.
2. Remove a service, then use **Add service** to pick it again from the
   menu of services not yet linked. Drag a row by its handle, or focus the
   handle and use the arrow keys, to change the order.
3. Under **Client testimonial**, edit Nandi's name, role and quote,
   or upload a **Portrait**. These are child fields of one composed object.
4. Under **Project results**, add a result, enter its label and percentage,
   and move it above an existing result. Save, leave the record and reopen it
   to inspect the saved values and order.
5. Open **Press downloads** to view the working fictional press-kit text
   file. It is served by the CMS at `/demo/cedar-house-press-kit.txt`, from
   `apps/cms/public/demo/cedar-house-press-kit.txt`; its seeded filename, MIME
   type and byte size describe that actual file.
6. Open **Helping neighbours find Open Table** to try adding its initially
   empty testimonial, results, films or downloads through the same controls.

These are CMS examples. This change does not add public portfolio or case-study
routes to the website. Cover photographs, MDN film footage, placeholder project
links and illustrative results remain demonstration content; the text download
labels them accordingly. Project stories use the same rich-text editor as
articles, stored as its safe Markdown subset.

## Schema boundaries

`unique` is enforced for top-level collection fields only. Nested object children do not get individual database indexes or cross-record uniqueness checks; do not declare nested `unique` fields. Typed references validate existence but are not database foreign keys. The existing named article references continue storing slugs, whereas Studio reference fields store record IDs.
