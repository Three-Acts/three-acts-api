import type { CmsRecord, CmsRecordValue, PublishStatus } from "../../contracts/cms/index.js";
export type { CmsRecord, CmsRecordValue, PublishStatus } from "../../contracts/cms/index.js";

/**
 * How editors work with a collection's records (mirrors Webflow's split
 * between CMS items and form submissions):
 * - "editorial": site content with a publish workflow — status + publish controls.
 * - "data": editable operational records with no publish workflow (flags, redirects).
 * - "readonly": system-generated records (form submissions) — view, export, delete only.
 */
export type CollectionMode = "editorial" | "data" | "readonly";

/**
 * Where a collection's records come from:
 * - "editors" (default): created in the CMS (New / Import).
 * - "site": created by the public site's own flows (checkout, sign-up, form
 *   submissions). The CMS can view, edit the editable fields and delete, but
 *   never create or import — inventing an order or a customer would fabricate
 *   operational data. `readonly` mode always implies "site".
 */
export type RecordSource = "editors" | "site";

export type FieldType =
  | "object"
  | "reference"
  | "text"
  | "slug"
  | "textarea"
  | "number"
  | "boolean"
  | "select"
  | "datetime"
  | "asset"
  | "image"
  | "image-gallery"
  | "video"
  | "file"
  | "link"
  | "readonly";

export type SelectOption = {
  label: string;
  value: string;
};

type FieldBase<TType extends FieldType> = {
  key: string;
  label: string;
  type: TType;
  cardinality?: "single" | "multiple";
  minItems?: number;
  maxItems?: number;
  itemRequired?: boolean;
  required?: boolean;
  helpText?: string;
  /**
   * Enforce uniqueness of this field's value across the collection (ignoring
   * empty values). `slug` fields default to unique; set `unique: false` to opt
   * out. Realised as a partial unique index by the schema tooling.
   */
  unique?: boolean;
  /**
   * Backing column name when it differs from `key`. Adapters fall back to the
   * collection's `columnNaming` strategy (default: snake_case of `key`).
   */
  column?: string;
  /** Optional typed storage for a string value. */
  storageType?: "uuid";
  /**
   * The editor shows the value but never an input, and the API keeps the
   * stored value on editor saves. Only the site's system write path (checkout,
   * sign-up, forms) sets it. Use it for money, identity and audit fields that
   * editors must not be able to falsify.
   */
  readOnly?: boolean;
  /**
   * The editor section heading this field sits under. Collections that name
   * sections get exactly those, in order of first appearance; fields without
   * one are grouped by task as usual.
   */
  editorSection?: string;
};

export type PrimitiveField = FieldBase<Exclude<FieldType, "object" | "reference" | "select" | "slug" | "asset" | "image" | "image-gallery" | "video" | "file" | "link">> & {
  /** Rules shared by the catalogue, editor and CSV importer. */
  commerce?: "selling-price" | "inventory" | "discount-code";
  /**
   * Optional editor metadata for a text value that identifies a record in
   * another collection. The stored value remains the target field's string
   * (usually a slug), so existing API, CSV and public content contracts stay
   * unchanged. This is a choice source, not a database foreign key.
   */
  reference?: { collectionId: string; valueField: string };
  /**
   * Structured-text format for `text`/`textarea` fields. `"json-ld"` marks a
   * schema markup field: the value must be empty or a JSON object / array of
   * objects (see `parseSchemaMarkup` in `./schema-markup`). `"json"` marks a
   * field holding any JSON value (e.g. an order's line items). The API rejects
   * invalid values on every save (draft included); editors render a
   * code-style input for both.
   *
   * `"rich-text"` marks long-form copy stored in the safe Markdown subset
   * that `@three-acts/content` parses (`parseArticleBody`): editors get a
   * formatting editor and the site renders it through `Prose`. Only mark
   * fields the site renders that way. `"tags"` marks a comma-separated list
   * that editors manage as tokens; the stored value stays plain text.
   */
  format?: "json-ld" | "json" | "rich-text" | "tags" | "locale" | "locale-list";
  /**
   * A value derived on every save (API and mock adapter alike) from another
   * field, never typed by editors — so it is always read-only in the editor
   * and excluded from CSV import. `reading-time` stores whole minutes for
   * the field named by `from`; `permanent-redirect` is true when the status
   * code named by `from` is a permanent one (301/308). See
   * `applyComputedFields` in `./computed`.
   */
  computed?: { kind: "reading-time" | "permanent-redirect"; from: string };
  /**
   * Editor height hint for `textarea` fields (plain or rich text): `"long"`
   * for primary long-form copy such as an article body. Defaults to compact.
   */
  size?: "compact" | "long";
};

export type SelectField = FieldBase<"select"> & {
  type: "select";
  options: SelectOption[];
};

export type SlugField = FieldBase<"slug"> & {
  type: "slug";
  urlPrefix?: string;
};

export type AssetField = FieldBase<"asset"> & {
  type: "asset";
  bucket: string;
  accept?: string;
};

/**
 * Single typed image: uploads to the Blob Store like an Asset Field but the
 * record stores an `ImageValue` JSON string (see `./images`) instead of a
 * bare URL, so filename, dimensions, and alt text survive the round trip.
 */
export type ImageField = FieldBase<"image"> & {
  type: "image";
  bucket: string;
  accept?: string;
  /** Whether the editor should collect alt text for this image. Defaults to true. */
  altText?: boolean;
};

/**
 * Ordered gallery of typed images, stored as an `ImageValue[]` JSON string.
 * `minItems`/`maxItems` are publish-time rules (like `required`), not
 * draft-time ones — see the API service's `validateFieldValue`.
 */
export type ImageGalleryField = FieldBase<"image-gallery"> & {
  type: "image-gallery";
  bucket: string;
  accept?: string;
  minItems?: number;
  maxItems?: number;
};

/**
 * Single typed video: uploads to the Blob Store like an Asset Field but the
 * record stores a `VideoValue` JSON string (see `./files`) instead of a
 * bare URL, so filename, size, and content type survive the round trip.
 * Uploads only — there is no external-URL input.
 */
export type VideoField = FieldBase<"video"> & {
  type: "video";
  bucket: string;
  accept?: string;
};

/**
 * Single typed file: uploads to the Blob Store like an Asset Field but the
 * record stores a `FileValue` JSON string (see `./files`) instead of a
 * bare URL, so filename, size, and content type survive the round trip.
 */
export type FileField = FieldBase<"file"> & {
  type: "file";
  bucket: string;
  accept?: string;
};

export type LinkType = "url" | "page" | "collection" | "section" | "email" | "phone" | "file";

/** Stored as JSON text. Internal destination IDs resolve through the field's catalogs; href is the resolved snapshot. */
export type LinkValue = {
  type: LinkType;
  href: string;
  target?: "_self" | "_blank";
  destinationId?: string;
  collectionId?: string;
  recordId?: string;
  fileName?: string;
  size?: number;
  contentType?: string;
};

export type LinkDestinationOption = { id: string; label: string; href: string };
export type LinkCollectionOption = { id: string; label: string; items: LinkDestinationOption[] };

/** The site supplies eligible destinations explicitly; route patterns and section IDs are never inferred. */
export type LinkField = FieldBase<"link"> & {
  type: "link";
  pages?: LinkDestinationOption[];
  collections?: LinkCollectionOption[];
  sections?: LinkDestinationOption[];
  /** False refuses a bare `#fragment`, which means nothing without a known page. Defaults to true. */
  fragments?: boolean;
  /** Opts this field into file uploads. Without a bucket, File links accept a URL instead. */
  bucket?: string;
  accept?: string;
};

export type ObjectField = FieldBase<"object"> & { fields: CmsField[] };
export type ReferenceField = FieldBase<"reference"> & { collectionId: string };
export type CmsField = ObjectField | ReferenceField | PrimitiveField | SelectField | SlugField | AssetField | ImageField | ImageGalleryField | VideoField | FileField | LinkField;

/**
 * How a table column renders its value. Omitted means text; a `select`
 * field's value always shows its option label, and a reference field's value
 * shows the target record's title.
 * - "status": the record's publish status.
 * - "number": grouped digits, right-aligned.
 * - "currency": money, right-aligned, formatted with the currency named by
 *   `currencyField` on the same record (e.g. an order's `currency`). Without
 *   one it shows two decimals and no symbol, rather than guess a currency.
 * - "badge": a select field's state (an order's fulfilment or payment
 *   status) drawn like the publish status: option label plus a tone from `tones`.
 * - "path": a site path shown with its leading "/" (a redirect source stored
 *   as `old-page` reads `/old-page`, like the targets). Display only.
 */
export type ListColumnValueType =
  | "text"
  | "status"
  | "datetime"
  | "boolean"
  | "number"
  | "currency"
  | "badge"
  | "path"
  | "asset"
  | "image"
  | "video"
  | "file"
  /** A discount code's state now (Active, Scheduled, Ended, Paused, Used up), derived from its fields. */
  | "discount-status"
  /** A count against an optional limit: "20 / 20", or just "141" when `limitField` is 0 or blank. */
  | "usage"
  /** A discount's value as shoppers read it: "10%", "$30", or "—" for free shipping. */
  | "discount-amount";

/** What a state means at a glance; values not listed in `tones` are neutral. */
export type ListColumnTone = "success" | "pending" | "attention" | "danger" | "neutral";

export type ListColumn = {
  key: string;
  label: string;
  width?: string;
  valueType?: ListColumnValueType;
  /** `currency` columns: the field holding the record's ISO 4217 code. */
  currencyField?: string;
  /** `badge` columns: the tone for each stored option value. */
  tones?: Record<string, ListColumnTone>;
  /** `usage` columns: the field holding the limit (0 or blank means no limit). */
  limitField?: string;
  /** What an empty cell says, e.g. "No end date"; blank when omitted. */
  emptyLabel?: string;
  /** `datetime` columns: show the day only ("Jan 15, 2027"). */
  dateOnly?: boolean;
};

export type CmsCollection = {
  id: string;
  label: string;
  tableName: string;
  /** Defaults to "editorial" when omitted. */
  mode?: CollectionMode;
  /** Defaults to "editors"; `readonly` mode always behaves as "site". See `RecordSource`. */
  recordSource?: RecordSource;
  /**
   * Editors may import records even though the site creates them (form
   * submissions restored from a backup). New and edit stay closed.
   */
  importable?: boolean;
  /**
   * Site-sourced collections: one sentence on where records come from, for
   * the CMS empty state and toolbar. Omitted: a generic sentence from the label.
   */
  sourceDescription?: string;
  /** Values seeded when an editor creates a record in the CMS; keys that are not fields are ignored. */
  createDefaults?: Record<string, CmsRecordValue>;
  group?: string;
  titleField?: string;
  description?: string;
  fields: CmsField[];
  listColumns: ListColumn[];
  /**
   * How record-level system fields map onto the backing table. Every value is
   * optional; adapters default to `id`, `publish_status`, `created_at`, `updated_at`.
   */
  systemColumns?: Partial<Record<"id" | "publishStatus" | "createdAt" | "modifiedAt" | "liveValues", string>>;
  /** Column naming used when a field has no explicit `column`. Defaults to "snake_case". */
  columnNaming?: "snake_case" | "as_is";
  /** Collection holds at most one record (e.g. site settings). The API rejects a second create. */
  singleton?: boolean;
  /** Rendered by a dedicated settings screen instead of the generic collection table; hidden from the Collections sidebar list. */
  settingsView?: "site" | "pages" | "redirects" | "media";
};

export type CmsCollectionSummary = CmsCollection & {
  /** False when the current storage backend does not retain edits for this collection. */
  versionHistory?: boolean;
  /** Only present on an authorised inbox. Managers can export, import and delete. */
  submissionAccess?: "read" | "manage";
  /** Shared queue, present only for a site with an enabled inbox pilot. */
  unreadSubmissions?: number;
  /** Why this collection can't be read yet, when the rest of the website still can. Its counts are then 0. */
  unavailable?: string;
  /** The one configured form this site's manager can revise, when the pilot is enabled. */
  formBuilder?: string;
  count: number;
  /** Records currently `queued_to_publish`; drives whether "Publish site" is offered. */
  queuedCount: number;
};

export type AssetUploadResult = {
  path: string;
  url: string;
  fileName: string;
  size: number;
};

/** Query options for `listRecords`. Adapters may ignore `search` and filter client-side. */
export type ListRecordsOptions = {
  /** Read the site's deployed route defaults alongside page-settings. */
  pageRoutes?: boolean;
  /** Explicitly request the export permission check on submission downloads. */
  purpose?: "export";
  /** Opt into the local Articles pilot's editorial search and ordering. */
  articlePage?: boolean;
  search?: string;
  /** Only records with this publish status (used by the public content API). */
  publishStatus?: PublishStatus;
  sort?: { key: string; direction: "asc" | "desc" };
  /** Page size. Omit to return every record (mock/dev only). */
  limit?: number;
  offset?: number;
};

export type PageRouteManifest = {
  builtAt: string;
  /** Validated HTML and sharing origin. The serving website address may differ. */
  canonicalOrigin?: string;
  titleTemplate: string;
  routes: Array<{ path: string; title: string; description: string }>;
};

export type ListRecordsResult = {
  /** Only available on an explicit page-settings request. Null means no configured deployment. */
  pageRoutes?: PageRouteManifest | null;
  /** All articles before search and status filtering, only for articlePage. */
  articleCount?: number;
  records: CmsRecord[];
  /** Total matching records ignoring `limit`/`offset`. */
  total: number;
};

/** A committed write may still need a rebuild on another site. A missing slug means the binding needs repair. */
export type JournalRebuildFailure = { name: string; slug?: string };
export type ReportJournalFailures = (readers: JournalRebuildFailure[]) => void;
export type JournalWriteResult<T> = T | { committed: T; journalRebuildFailures: JournalRebuildFailure[] };

export type SaveRecordOptions = {
  /**
   * Optimistic concurrency: when set, the adapter rejects the save with a
   * `conflict` error if the stored record's `modifiedAt` no longer matches.
   */
  expectedModifiedAt?: string;
  onJournalRebuildFailure?: ReportJournalFailures;
};

/**
 * `onExisting: "skip"`: rows whose unique values are already used are left
 * out instead of refusing the import. `downloadImages`: a plain http(s) URL in
 * an image field is downloaded into the media library (Assets) and the record
 * points at the stored copy.
 */
export type ImportRecordsOptions = {
  onExisting?: "skip";
  downloadImages?: boolean;
  /** Submission restores only. Check with empty rows and the original count, without writing. */
  restore?: { id: string; count: number; checkOnly?: boolean };
};
/** What an update import changed: the records updated, and how many rows matched none. */
export type ImportUpdateResult = { records: CmsRecord[]; unmatched: number };

/**
 * Record access. Datetime values are ISO 8601 UTC strings ("...Z") or "".
 * Implementations throw `CmsError` (see ./errors) for expected failures so the
 * UI can distinguish not-found, validation, conflict and permission problems.
 */
export type CmsDataAdapter = {
  markSubmissionRead?: (recordId: string) => Promise<CmsRecord>;
  listCollections: () => Promise<CmsCollectionSummary[]>;
  listRecords: (collectionId: string, options?: ListRecordsOptions) => Promise<ListRecordsResult>;
  getRecord: (collectionId: string, recordId: string) => Promise<CmsRecord>;
  /** The server owns ids and timestamps; optional initial values seed the row. */
  createRecord: (collectionId: string, values?: Partial<Record<string, CmsRecordValue>>) => Promise<CmsRecord>;
  saveRecord: (collectionId: string, record: CmsRecord, options?: SaveRecordOptions) => Promise<CmsRecord>;
  deleteRecord: (collectionId: string, recordId: string, report?: ReportJournalFailures) => Promise<void>;
  importRecords: (collectionId: string, rows: Array<Record<string, CmsRecordValue>>, options?: ImportRecordsOptions) => Promise<CmsRecord[]>;
  /** Updates the records the rows match by `matchField` (page settings by URL); rows matching none are skipped. */
  importUpdates: (collectionId: string, matchField: string, rows: Array<Record<string, CmsRecordValue>>) => Promise<ImportUpdateResult>;
  /**
   * Publish step 1: flip every `queued_to_publish` record (optionally in one
   * collection) to `published`. The deploy/rebuild is step 2 and lives outside
   * the data adapter.
   */
  publishQueued: (collectionId?: string, reviewed?: ReviewedRecord[], target?: PublishTarget, version?: string, scope?: "selected") => Promise<{ published: number; revision?: string; journalRebuildFailures?: JournalRebuildFailure[] }>;
  /**
   * Bulk status override for the selection toolbar ("Update items"). Only
   * `queued_to_publish` and `not_published` are valid targets: `published` is
   * reached solely through `publishQueued` + a site deploy.
   */
  setPublishStatus: (collectionId: string, recordIds: string[], status: Exclude<PublishStatus, "published">, report?: ReportJournalFailures) => Promise<CmsRecord[]>;
};

/** File storage. Independent from data so Postgres data can pair with R2/Supabase Storage. */
export type CmsStorageAdapter = {
  uploadAsset: (collectionId: string, fieldKey: string, file: File) => Promise<AssetUploadResult>;
};

/**
 * Someone with an account on the site (a shopper, a member). Never carries a
 * password or a hash: editors can send a reset, but never see or set one.
 */
export type SitePerson = {
  id: string;
  /** Detail only. Newest first, limited to the last 50 editor access changes. */
  accessHistory?: Array<{ changedAt: string; disabled: boolean }>;
  name: string;
  email: string;
  phone?: string;
  /** `invited`: has an account but has never set a password or signed in. `disabled`: can't sign in. */
  status: SitePersonStatus;
  /** How they sign in; null until they first do. */
  signInMethod: SitePersonSignInMethod | null;
  /** Null when the site doesn't verify email addresses. */
  emailVerified: boolean | null;
  lastSignedInAt: string | null;
  source: SitePersonSource;
  createdAt: string;
  /** The `customers` record behind the account, when there is one. */
  customerId?: string;
};

export type SitePersonStatus = "active" | "invited" | "disabled";
export type SitePersonSignInMethod = "password" | "google" | "magic_link";
export type SitePersonSource = "signed_up" | "checkout" | "imported" | "invited";
export type SitePersonAction = "disable" | "enable" | "password-reset" | "invite";

/**
 * What an action sent: `email` when the site's mail provider accepted it;
 * `none` when no provider is set up, so nothing reached the person (the link
 * is never handed to the editor instead, since it would let them set the password).
 */
export type SitePersonDelivery = "email" | "none";

export type SitePersonActionResult = { person: SitePerson; delivery?: SitePersonDelivery };

/** One person to import: no password, ever. `joinedAt` keeps the date from the old system. */
export type SitePersonImport = { name: string; email: string; phone?: string; joinedAt?: string };
/** `skipped`: rows whose email already has an account on the site. */
export type ImportPeopleResult = { people: SitePerson[]; skipped: number };
export type InvitePeopleResult = { sent: number; delivery: SitePersonDelivery };

/** Exact match on this site, optionally pinned to a previously reviewed customer. */
export type CustomerReviewQuery = { email: string; customerId?: string };

/** Null means inaccessible or disabled. Revisions guard against confirming a stale review. */
export type CustomerDataReview = {
  customerId: string;
  email: string;
  disabledAccountId: string | null;
  profile: { modifiedAt: string; fields: { label: string; value: string }[] };
  submissions: { id: string; modifiedAt: string; form: string; submittedAt: string; fields: string[] }[] | null;
  orders: Pick<CmsRecord, "id" | "modifiedAt">[] | null;
};

/** The site's people (accounts), outside the collection registry. */
export type CmsPeopleAdapter = {
  listPeople: () => Promise<SitePerson[]>;
  getPerson: (personId: string) => Promise<SitePerson>;
  /** Removes the account; the customer record and its orders stay. */
  deletePerson: (personId: string) => Promise<void>;
  /** A read-only scope check, available even after removing the login. */
  reviewCustomerData?: (query: CustomerReviewQuery) => Promise<CustomerDataReview>;
  /** `disable`/`enable` change who can sign in; `password-reset` (active people) and `invite` (invited people) send an email. */
  personAction: (personId: string, action: SitePersonAction) => Promise<SitePersonActionResult>;
  /** Pre-creates Invited accounts; nothing is emailed. Emails already on the site are skipped. */
  importPeople: (people: SitePersonImport[]) => Promise<ImportPeopleResult>;
  /** Emails each invited person a link to claim their account. */
  invitePeople: (ids: string[]) => Promise<InvitePeopleResult>;
};

/** A Vercel deployment's state, as the deploy routes report it. */
export type SiteDeployState = "QUEUED" | "INITIALIZING" | "BUILDING" | "READY" | "ERROR" | "CANCELED" | "pending" | "unconfigured" | "unknown";

/** `POST /api/deploy`: the rebuild that was requested, and what to poll for. */
export type PublishTarget = "staging" | "production";
export type ReviewedRecord = { collectionId: string; id: string; modifiedAt: string };

/** Local memory CMS only. A scheduled revision is independent of article dates. */
export type LocalReleaseZone = "Africa/Johannesburg" | "UTC";
export type LocalReleaseAction =
  | { action: "stage"; reviewed: ReviewedRecord[] }
  | { action: "schedule"; revision: string; localTime: string; zone: LocalReleaseZone }
  | { action: "cancel" | "rebuild" | "download"; revision: string };
export type LocalRelease = {
  revision: string;
  status: "staged" | "scheduled" | "cancelled" | "stale" | "denied" | "superseded" | "built" | "build_failed";
  titles: string[];
  changed?: string[];
  scheduledAt?: string;
  zone?: LocalReleaseZone;
  publishedAt?: string;
};
export type LocalReleaseStatus = { instance: string; release?: LocalRelease; artifact?: string };

export type SiteDeployTrigger = {
  revision?: string;
  triggered: boolean;
  state: SiteDeployState;
  deploymentId?: string;
  jobId?: string;
  /** The production deployment live before the hook fired. */
  baselineDeploymentId?: string;
  triggeredAt: string;
  message?: string;
};

export type SiteDeployStatus = { state: SiteDeployState; id?: string; url?: string; readyAt?: string; createdAt?: string; message?: string };

/** Poll one deployment by `id`, or the first one `after` a baseline and `since` a time. */
export type SiteDeployStatusQuery = { target?: PublishTarget; revision?: string; id?: string; after?: string; since?: string };

/** `valid`: serving the site. `pending`: added recently, DNS may still be updating. `invalid`: DNS still doesn't point to Vercel. */
export type SiteDomainStatus = "valid" | "pending" | "invalid";

/** A record to add at the domain provider. `name` is relative to the domain's apex (`@` for the apex itself). */
export type SiteDnsRecord = { type: "A" | "CNAME" | "TXT"; name: string; value: string };

export type SiteDomain = {
  name: string;
  /** The address the site goes by: every publish names it, and redirects point at it. */
  primary: boolean;
  /** Visitors are sent on to this domain instead of being served here. */
  redirectTo: string | null;
  status: SiteDomainStatus;
  /** What to add at the domain provider; empty once the domain is valid. */
  records: SiteDnsRecord[];
  addedAt: string;
};

/** The project’s latest production build. */
export type SiteStagingStatus = "live" | "building" | "failed" | "none";

export type PublishingEnvironment = {
  managed?: true;
  /** Vercel project domains, including its managed vercel.app address. */
  domains: SiteDomain[];
  repository: string | null;
  branch: string | null;
  /** Opaque guard against changing the reviewed project, branch or address. */
  version: string;
  issue?: string;
};

/** The top-level domain list remains production-only for older clients. */
export type SitePublishing = {
  /** Operator-only origins for reviewing a domain change. Never include raw configuration. */
  domainSettings?: {
    siteUrl: string | null;
    directory: "agency" | "environment";
    verificationOrigin?: string | null;
    paymentReturnOrigin?: string | null;
    canonicalOverride?: string | null;
    syncFailed?: boolean;
  };
  /** The current live revision still advertises a different canonical. */
  rebuildCanonical?: string;
  /** Verified deployment is still showing the launch copy bundled with the website. */
  homepageSource?: "launch";
  prepareDeployment?: boolean;
  localSchedule?: true;
  scheduling?: true;
  environments?: Partial<Record<PublishTarget, PublishingEnvironment>>;
  /** Only confirmed, independently deployable destinations. Never accept an address from the client. */
  destinations?: Record<PublishTarget, string | null>;
  managesDomains?: boolean;
  /** False until a Vercel project is connected (token and project id). Domains need it. */
  connected: boolean;
  /** False when no build trigger is available: publishing saves content but can't rebuild the site. */
  rebuild: boolean;
  /** The currently usable address of the separate staging project. */
  stagingUrl: string | null;
  status: SiteStagingStatus;
  /** When the live build finished, and how many records and pages are published. */
  lastPublish: { at: string; records: number; pages: number } | null;
  domains: SiteDomain[];
};

export type SiteDomainAction = "primary" | "verify";

/** The site's publishing setup, outside the collection registry. */
export type CmsPublishingAdapter = {
  /** Read-only server time and expected build revision for a recoverable trigger. */
  prepareDeploy?: (target: PublishTarget, revision?: string, version?: string) => Promise<Pick<SiteDeployTrigger, "triggeredAt" | "revision">>;
  localRelease?: (command?: LocalReleaseAction) => Promise<LocalReleaseStatus>;
  get: () => Promise<SitePublishing>;
  /** Adds a custom domain to the project; it starts out pending until its DNS points to Vercel. */
  addDomain: (name: string, target?: PublishTarget) => Promise<SitePublishing>;
  /** `primary` makes it the site's address (other domains redirect to it); `verify` checks its DNS again. */
  domainAction: (name: string, action: SiteDomainAction, target?: PublishTarget) => Promise<SitePublishing>;
  removeDomain: (name: string, target?: PublishTarget) => Promise<SitePublishing>;
  /** Reconcile a retired address after hosting succeeded and the directory write failed. */
  reconcileAddress?: (name: string) => Promise<SitePublishing>;
  branches: (target: PublishTarget) => Promise<string[]>;
  setBranch: (target: PublishTarget, branch: string, version: string) => Promise<SitePublishing>;
  /** Starts a rebuild of the site with the content already published. */
  deploy: (revision?: string, target?: PublishTarget, version?: string) => Promise<SiteDeployTrigger>;
  deployStatus: (query: SiteDeployStatusQuery) => Promise<SiteDeployStatus>;
};

/** Everything the CMS needs from a backend, injected via `CmsBackendProvider`. */
export type CmsBackend = {
  name: string;
  data: CmsDataAdapter;
  storage: CmsStorageAdapter;
  /** Absent on backends without accounts; the People area is hidden then. */
  people?: CmsPeopleAdapter;
  /** Absent on backends that can't publish; publishing then only promotes the queue. */
  publishing?: CmsPublishingAdapter;
};
