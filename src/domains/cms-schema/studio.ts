import type { CmsCollection } from "./types.js";

/** A small client portfolio that exercises the same generic editor as production content. */
export const studioCollections: CmsCollection[] = [
  { id: "clients", label: "Clients", tableName: "clients", group: "Studio", titleField: "name", fields: [
    { key: "name", label: "Client name", type: "text", required: true },
    { key: "website", label: "Website", type: "link", helpText: "Public website for the client credit." }
  ], listColumns: [{ key: "name", label: "Client" }] },
  { id: "services", label: "Services", tableName: "services", group: "Studio", titleField: "name", fields: [
    { key: "name", label: "Service name", type: "text", required: true },
    { key: "description", label: "What we deliver", type: "textarea" }
  ], listColumns: [{ key: "name", label: "Service" }] },
  { id: "case-studies", label: "Case studies", tableName: "case_studies", group: "Studio", titleField: "title", fields: [
    { key: "title", label: "Project title", type: "text", required: true },
    { key: "slug", label: "URL slug", type: "slug", required: true },
    { key: "story", label: "Project story", type: "textarea", format: "rich-text", size: "long", required: true, helpText: "Explain the challenge, approach, and outcome." },
    { key: "client", label: "Client", type: "reference", collectionId: "clients", required: true },
    { key: "services", label: "Services delivered", type: "reference", collectionId: "services", cardinality: "multiple", required: true, minItems: 1 },
    { key: "cover", label: "Project cover", type: "image", bucket: "cms-assets", accept: "image/*" },
    { key: "films", label: "Project films", type: "video", bucket: "cms-assets", accept: "video/*", cardinality: "multiple", itemRequired: true, maxItems: 4, helpText: "Upload the launch film and behind-the-scenes clips in playback order." },
    { key: "downloads", label: "Press downloads", type: "file", bucket: "cms-assets", cardinality: "multiple", itemRequired: true },
    { key: "launchedAt", label: "Launch date", type: "datetime" },
    { key: "duration", label: "Project duration (weeks)", type: "number" },
    { key: "featured", label: "Feature on homepage", type: "boolean" },
    { key: "sector", label: "Sector", type: "select", options: [{ label: "Hospitality", value: "hospitality" }, { label: "Community", value: "community" }] },
    { key: "website", label: "Visit project", type: "link" },
    { key: "testimonial", label: "Client testimonial", type: "object", fields: [
      { key: "name", label: "Name", type: "text", required: true },
      { key: "role", label: "Role", type: "text" },
      { key: "portrait", label: "Portrait", type: "image", bucket: "cms-assets", accept: "image/*" },
      { key: "quote", label: "Quote", type: "textarea", required: true },
      { key: "company", label: "Company website", type: "link" },
      { key: "featured", label: "Featured quote", type: "boolean" }
    ] },
    { key: "results", label: "Project results", type: "object", cardinality: "multiple", maxItems: 6, fields: [
      { key: "label", label: "Result", type: "text", required: true },
      { key: "value", label: "Measured improvement (%)", type: "number", required: true },
      { key: "detail", label: "Context", type: "textarea" }
    ] }
  ], listColumns: [{ key: "title", label: "Project" }, { key: "publishStatus", label: "Status", valueType: "status" }, { key: "launchedAt", label: "Launched", valueType: "datetime" }] },
  {
    id: "composer-examples",
    label: "Composer examples",
    tableName: "composer_examples",
    group: "Studio",
    titleField: "title",
    description: "One example of every field the editor offers, grouped into the sections an editor meets them in. This is a CMS demo, not a published page or block builder.",
    fields: [
      { key: "title", label: "Title", type: "text", required: true, editorSection: "Content" },
      { key: "slug", label: "Slug", type: "slug", required: true, urlPrefix: "threeacts.dev/examples/", editorSection: "Content" },
      { key: "summary", label: "Summary", type: "textarea", helpText: "Shown on cards and in search results.", editorSection: "Content" },
      { key: "body", label: "Body", type: "textarea", format: "rich-text", editorSection: "Content" },
      { key: "tags", label: "Tags", type: "text", format: "tags", helpText: "Press Enter or comma to add a tag.", editorSection: "Content" },
      {
        key: "format",
        label: "Format",
        type: "select",
        helpText: "Sets the label on the examples index.",
        options: [{ label: "Case study", value: "case-study" }, { label: "Launch note", value: "launch-note" }, { label: "Process", value: "process" }],
        editorSection: "Details"
      },
      { key: "duration", label: "Duration (weeks)", type: "number", helpText: "Whole weeks from kickoff to launch.", editorSection: "Details" },
      { key: "publishedAt", label: "Published at", type: "datetime", required: true, helpText: "Shown as the example date; drives ordering.", editorSection: "Details" },
      { key: "readingTime", label: "Reading time (min)", type: "number", computed: { kind: "reading-time", from: "body" }, helpText: "Calculated from the body when the item is saved.", editorSection: "Details" },
      { key: "featured", label: "Featured", type: "boolean", helpText: "Pin to the top of the examples index.", editorSection: "Details" },
      { key: "importedFrom", label: "Imported from", type: "text", readOnly: true, helpText: "Set by the importer.", editorSection: "Details" },
      { key: "client", label: "Client", type: "reference", collectionId: "clients", required: true, helpText: "Choose the client this example is for.", editorSection: "Relationships" },
      { key: "services", label: "Services", type: "reference", collectionId: "services", cardinality: "multiple", maxItems: 4, helpText: "Up to 4 services.", editorSection: "Relationships" },
      { key: "website", label: "Website", type: "link", editorSection: "Relationships" },
      {
        key: "callToAction",
        label: "Call to action",
        type: "link",
        helpText: "The page the button links to.",
        pages: [{ id: "home", label: "Home", href: "/" }, { id: "work", label: "Work", href: "/work" }, { id: "contact", label: "Contact", href: "/contact" }],
        editorSection: "Relationships"
      },
      { key: "coverImage", label: "Cover image", type: "image", bucket: "cms-assets", accept: "image/*", required: true, helpText: "Shown at the top of the example and on cards.", editorSection: "Media" },
      { key: "gallery", label: "Gallery", type: "image-gallery", bucket: "cms-assets", accept: "image/*", maxItems: 8, helpText: "Up to 8 images.", editorSection: "Media" },
      { key: "launchFilm", label: "Launch film", type: "video", bucket: "cms-assets", accept: "video/*", required: true, editorSection: "Media" },
      { key: "pressKit", label: "Press kit", type: "file", bucket: "cms-documents", editorSection: "Media" },
      { key: "logo", label: "Logo", type: "asset", bucket: "cms-assets", helpText: "An asset from the media library.", editorSection: "Media" },
      {
        key: "testimonial",
        label: "Testimonial",
        type: "object",
        helpText: "The quote shown on the example page.",
        editorSection: "Structured content",
        fields: [
          { key: "name", label: "Name", type: "text", required: true },
          { key: "role", label: "Role", type: "text" },
          { key: "quote", label: "Quote", type: "textarea", required: true },
          { key: "rating", label: "Rating", type: "number" },
          { key: "featured", label: "Featured", type: "boolean" },
          { key: "profile", label: "Profile link", type: "link" }
        ]
      },
      {
        key: "results",
        label: "Results",
        type: "object",
        cardinality: "multiple",
        maxItems: 5,
        helpText: "Up to 5 results.",
        editorSection: "Structured content",
        fields: [
          { key: "label", label: "Result label", type: "text", required: true },
          { key: "value", label: "Change (%)", type: "number", required: true },
          { key: "context", label: "Context", type: "textarea" },
          { key: "verified", label: "Verified", type: "boolean" }
        ]
      },
      { key: "schemaMarkup", label: "Schema markup", type: "textarea", format: "json-ld", helpText: "JSON-LD added to the page head.", editorSection: "Structured content" }
    ],
    listColumns: [{ key: "title", label: "Name" }]
  }
];
