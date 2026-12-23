import { isInventoryCount, isSellingPrice, MAX_SELLING_PRICE } from "../../contracts/commerce/index.js";
import { isUniqueField, uniqueFieldValue } from "./columns.js";
import { discountCodeKey } from "./discounts.js";
import { CmsError, isCmsError } from "./errors.js";
import type { CmsCollection, CmsField, CmsRecord, CmsRecordValue, ImageGalleryField, LinkField, SelectField } from "./types.js";
import { parseFileValue, parseVideoValue, serializeFileValue, serializeVideoValue } from "./files.js";
import { parseImageGallery, parseImageValue, serializeImageGallery, serializeImageValue } from "./images.js";
import { parseLinkValue, resolveLinkValue, serializeLinkValue, validateLinkValue } from "./links.js";
import { parseSchemaMarkup } from "./schema-markup.js";
import { validateFaqTranslations, validateLanguages } from "./languages.js";
import { parseMultipleValue, parseObjectValue, readable } from "./structured.js";

function validationError(field: CmsField, message: string): CmsError {
  return new CmsError("validation", message, { details: { field: field.key } });
}

/** The longest slug a website can build: each page is a folder, and a folder name ends at 255 bytes. */
const MAX_SLUG_BYTES = 255;
const slugBytes = (slug: string) => new TextEncoder().encode(slug).length;

/**
 * A slug is one part of a page's address. Anything else publishes a page nobody
 * can open, or stops the whole website from building. Checked when an item is
 * about to go live, so drafts stay lenient.
 */
export function validateSlugSegment(collection: CmsCollection, values: CmsRecord["values"], liveValues?: CmsRecord["values"] | null): void {
  const field = collection.fields.find((item) => item.key === "slug" && item.type === "slug");
  const slug = field ? String(values.slug ?? "") : "";
  if (!slug) return;
  // "." and ".." name folders, a slash makes more of them, and a long name can't be one.
  const breaksBuild = slug === "." || slug === ".." || /[^/]\/+[^/]/.test(slug) || slugBytes(slug) > MAX_SLUG_BYTES;
  // An address that is already live and builds stays saveable until it changes.
  if (!breaksBuild && liveValues?.slug === slug) return;
  const problem = slugBytes(slug) > MAX_SLUG_BYTES ? `${field!.label} is too long for a web address. Make it shorter.`
    : breaksBuild || /[/\\?#%\p{Cc}]/u.test(slug) ? `${field!.label} can’t be “.” or “..”, or contain / \\ ? # % or line breaks. Use letters, numbers and hyphens.`
    : "";
  if (problem) throw new CmsError("validation", problem, { details: { field: field!.key } });
}

/**
 * Checks only what is being written: a longer value stored earlier, where nothing
 * indexes it, must not stop the rest of its record from being saved.
 */
export function validateIndexedLength(collection: CmsCollection, values: CmsRecord["values"], previous?: CmsRecord["values"]): void {
  for (const field of collection.fields) {
    const value = values[field.key];
    if (isUniqueField(field) && typeof value === "string" && value !== previous?.[field.key] && slugBytes(value) > MAX_INDEXED_BYTES) {
      throw validationError(field, `${field.label} is too long. Make it shorter.`);
    }
  }
}

/** A zero count is a valid draft. Only an explicit preorder can sell without units. */
export function validateStockAvailability(collection: CmsCollection, values: CmsRecord["values"]): void {
  if (collection.id === "products" && values.inventory === 0 && (values.availability === "in_stock" || values.availability === "low_stock")) {
    throw new CmsError("validation", "Enter available units or choose Out of stock or Pre-order.", { details: { field: "inventory" } });
  }
}

/** One field's refusal, as listed in a combined validation error's `details.fields`. */
export type FieldValidationIssue = { field?: string; message: string };

/**
 * Runs per-field validation without stopping at the first failure, so a
 * refused queue or publish names every field that needs attention at once.
 * A single failure is rethrown unchanged; several become one `validation`
 * error whose `details` keep `field` (the first) and list all `fields`.
 */
export function createValidationCollector() {
  const errors: CmsError[] = [];

  return {
    attempt<T>(run: () => T, fallback: T): T {
      try {
        return run();
      } catch (error) {
        if (isCmsError(error) && error.code === "validation") {
          errors.push(error);
          return fallback;
        }
        throw error;
      }
    },
    throwIfAny(): void {
      if (errors.length === 0) return;
      if (errors.length === 1) throw errors[0];
      const fields: FieldValidationIssue[] = errors.map((error) => ({ field: (error.details as { field?: string } | undefined)?.field, message: error.message }));
      const summary = errors.map((error) => error.message.replace(/\.$/, "")).join("; ");
      throw new CmsError("validation", `${errors.length} fields need attention: ${summary}.`, { details: { field: fields[0].field, fields } });
    }
  };
}

/** A record refused by a bulk status change, as listed in `details.records`. */
export type RecordRefusal = { id: string; title: string; message: string; fields?: FieldValidationIssue[] };

/**
 * Validates every record of a bulk status change before any is changed, so a
 * refusal names each failing item instead of stopping at the first. Throws one
 * `validation` error listing them (`details.records`); nothing is mutated.
 */
export function assertRecordsValid(collection: CmsCollection, records: CmsRecord[], validate: (record: CmsRecord) => void, action = "queued"): void {
  const refusals: RecordRefusal[] = [];
  for (const record of records) {
    try {
      validate(record);
    } catch (error) {
      if (!isCmsError(error) || error.code !== "validation") throw error;
      const title = String((collection.titleField ? record.values[collection.titleField] : "") || "Untitled");
      const details = error.details as { field?: unknown; fields?: unknown } | undefined;
      const fields = Array.isArray(details?.fields)
        ? details.fields.flatMap((item) => {
            if (!item || typeof item !== "object") return [];
            const issue = item as { field?: unknown; message?: unknown };
            return typeof issue.field === "string" && typeof issue.message === "string" ? [{ field: issue.field, message: issue.message }] : [];
          })
        : typeof details?.field === "string"
          ? [{ field: details.field, message: error.message }]
          : undefined;
      refusals.push({ id: record.id, title, message: error.message, ...(fields?.length ? { fields } : {}) });
    }
  }
  if (refusals.length === 0) return;
  const summary = refusals.map((refusal) => `${refusal.title}: ${refusal.message.replace(/\.$/, "")}`).join("; ");
  throw new CmsError("validation", `${refusals.length} ${refusals.length === 1 ? "item" : "items"} can't be ${action}. ${summary}.`, { details: { records: refusals } });
}

/** An uploaded file's address is rendered as a source or a download link, so it can never be a script. */
function requireSafeSource(field: CmsField, src: string | undefined) {
  if (src && URL.canParse(src) && ["javascript:", "vbscript:"].includes(new URL(src).protocol)) {
    throw validationError(field, `${field.label} needs an uploaded file or a web address.`);
  }
}

/** Every image address a field's value holds. */
function imageSources(field: CmsField, raw: CmsRecordValue): string[] {
  if (field.cardinality === "multiple") return parseMultipleValue(raw).flatMap((item) => imageSources({ ...field, cardinality: "single" } as CmsField, item));
  if (field.type === "object") {
    const item = parseObjectValue(raw);
    return item ? field.fields.flatMap((child) => imageSources(child, item.values[child.key])) : [];
  }
  if (field.type === "image-gallery") return parseImageGallery(raw).map(({ src }) => src);
  const image = field.type === "image" ? parseImageValue(raw) : null;
  return image ? [image.src] : [];
}

/**
 * An image address must be a web address or a path that starts at its root.
 * The website template shows only https addresses on its own media origin, so
 * relative and data: addresses never appear there. Other websites built on the
 * API can also serve their own root paths. Checked when an item is queued or published, never on a draft. An address
 * the live item already uses stays allowed, so old content can't get stuck.
 */
export function requireLoadableImages(field: CmsField, value: CmsRecordValue, liveValue: CmsRecordValue) {
  const live = new Set(readable(() => imageSources(field, liveValue)));
  if (imageSources(field, value).some((src) => !live.has(src) && !/^(?:https?:\/\/[^/\s]|\/)/i.test(src))) {
    throw validationError(field, `${field.label} needs an uploaded image or an address starting with https:// or /.`);
  }
}

/**
 * The same rule as Source's page settings. The website drops a page from its
 * sitemap when its canonical address is anything else. A value already stored
 * stays saveable until it changes.
 */
export function validateCanonicalUrl(collection: CmsCollection, values: CmsRecord["values"], existingValues?: CmsRecord["values"]) {
  const field = collection.id === "page-settings" ? collection.fields.find((item) => item.key === "canonicalUrl") : undefined;
  const url = field ? String(values.canonicalUrl ?? "") : "";
  if (!field || !url || url === existingValues?.canonicalUrl) return;
  if (url.startsWith("/")) {
    if (/\s/.test(url)) throw validationError(field, `${field.label} can’t contain spaces.`);
  } else if (!/^https?:\/\/[^\s]+$/i.test(url)) {
    throw validationError(field, `${field.label} needs a full address (https://…) or a path starting with “/”.`);
  }
}

export function defaultValueForField(field: CmsField): CmsRecordValue {
  if (field.cardinality === "multiple") return "[]";
  if (field.type === "boolean") return false;
  if (field.type === "number") return 0;
  if (field.type === "image-gallery") return "[]";
  return "";
}

/** Postgres refuses a NUL and half of an emoji pair, which would look like an outage. */
const UNSTORABLE_TEXT = /\0|\p{Surrogate}/u;
/** Unique values are indexed, and the database refuses an index entry over about 2,700 bytes. */
const MAX_INDEXED_BYTES = 2000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The calendar day written in a date, when it's in a form we can read: year, month and day. */
function writtenDay(text: string): [number, number, number] | null {
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text);
  if (iso) return [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  const slashed = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(text);
  if (slashed) return [Number(slashed[3]), Number(slashed[1]), Number(slashed[2])];
  const year = /\b\d{4}\b/.exec(text)?.[0];
  const named = /\b(\d{1,2})\s+([a-z]{3,})/i.exec(text);
  const day = named ?? /\b([a-z]{3,})\.?\s+(\d{1,2})\b(?!:)/i.exec(text);
  const month = day ? MONTHS.indexOf(day[named ? 2 : 1].slice(0, 3).toLowerCase()) : -1;
  return year && month >= 0 ? [Number(year), month + 1, Number(day![named ? 1 : 2])] : null;
}

/**
 * A date as ISO UTC, or null when it isn't a real one. `Date.parse` alone rolls
 * 30 February into March and reads "1" as a day in 2001.
 */
function parseDateTime(text: string): string | null {
  const parsed = Date.parse(text);
  // Either a full year, or day, month and year written out.
  if (Number.isNaN(parsed) || !/\d{4}|\d+\D+\d+\D+\d+/.test(text)) return null;
  const day = writtenDay(text);
  if (day && day[2] > new Date(Date.UTC(day[0], day[1], 0)).getUTCDate()) return null;
  const iso = new Date(parsed).toISOString();
  // Years outside 0001 to 9999 aren't stored by the database.
  return /^(?!0000)\d{4}-/.test(iso) ? iso : null;
}

/** Nothing was given, so there is nothing to lose. */
function isNoMedia(value: unknown): boolean {
  if (value === null || value === undefined || (typeof value === "string" && !value.trim())) return true;
  if (Array.isArray(value)) return value.every(isNoMedia);
  return typeof value === "object" && Object.values(value as object).every((item) => item === null || item === "");
}

/**
 * Whether an image, gallery, video or file value can't be read, or would lose
 * items when read. The parsers answer both with less than was given.
 */
function isUnreadableMedia(type: "image" | "image-gallery" | "video" | "file", raw: unknown): boolean {
  let value = raw;
  if (typeof raw === "string") {
    const text = raw.trim();
    try {
      value = JSON.parse(text);
    } catch {
      // A bare URL, except in a gallery or where JSON was evidently meant.
      return text !== "" && (type === "image-gallery" || /^[[{]/.test(text));
    }
    // A JSON string holding a URL.
    if (typeof value === "string") return false;
  }
  const items = (Array.isArray(value) ? value : [value]).filter((item) => !isNoMedia(item));
  // A single value is read from the first place, so anything after an empty one is lost.
  if (type !== "image-gallery" && (items.length > 1 || (items.length && Array.isArray(value) && isNoMedia(value[0])))) return true;
  const parse = type === "video" ? parseVideoValue : type === "file" ? parseFileValue : parseImageValue;
  return items.some((item) => Array.isArray(item) || (typeof item !== "string" && (typeof item !== "object" || !parse(item))));
}

/** What `read` finds in a list or group, or a refusal that names the field. */
function named<T>(field: CmsField, read: () => T, message?: string): T {
  try {
    return read();
  } catch (error) {
    if (!isCmsError(error)) throw error;
    throw validationError(field, message ?? `${field.label}: ${error.message}`);
  }
}

/**
 * Validates and normalizes a single field's incoming value: select values
 * must be one of the configured options, numbers/booleans must coerce
 * cleanly, and datetimes are "" or a parseable value normalized to ISO UTC.
 *
 * `required` is a publish-time rule, not a draft-time one: editors create an
 * empty record and fill it in, so emptiness is only rejected when
 * `enforceRequired` is set (saving as published / queued to publish).
 */
export function validateFieldValue(
  field: CmsField, raw: CmsRecordValue, enforceRequired: boolean,
  /** The value is the one already stored, so it mustn't stop the other fields being saved. */
  unchanged = false
): CmsRecordValue {
  if (typeof raw === "string") {
    if (UNSTORABLE_TEXT.test(raw)) throw validationError(field, `${field.label} contains characters that can’t be saved. Delete them or type the text again.`);
  }
  if (["text", "textarea", "slug", "asset", "select", "datetime"].includes(field.type) && field.cardinality !== "multiple" && raw !== null && typeof raw === "object") {
    throw validationError(field, `${field.label} must be text.`);
  }
  if (field.cardinality === "multiple") {
    const items = named(field, () => parseMultipleValue(raw), `${field.label} must be a list, such as ["${field.type === "reference" ? "an item’s ID" : "one"}"].`);
    if (enforceRequired && ((field.required && !items.length) || (field.minItems !== undefined && items.length < field.minItems) || (field.maxItems !== undefined && items.length > field.maxItems))) throw validationError(field, `${field.label} has an invalid item count.`);
    const ids = field.type === "object" ? named(field, () => items.map(item => parseObjectValue(item)?.id)) : [];
    if (ids.some(id => !id) || new Set(ids).size !== ids.length) throw validationError(field, `${field.label} has duplicate item identities.`);
    const single = { ...field, cardinality: "single" as const, required: field.itemRequired } as CmsField;
    const normalized = items.map((item, index) => {
      try {
        const value = validateFieldValue(single, item, enforceRequired, unchanged);
        if (["image", "video", "file"].includes(field.type) && item && (!value || (typeof item === "string" && !item.trim().startsWith("{") && !/^(https?:\/\/|\/|blob:)/.test(item)))) throw validationError(field, `${field.label} contains invalid media.`);
        return value;
      }
      catch (error) { throw validationError(field, `${field.label}, item ${index + 1}: ${error instanceof Error ? error.message : String(error)}`); }
    });
    if (field.type === "reference" && new Set(normalized).size !== normalized.length) throw validationError(field, `${field.label} cannot contain duplicate references.`);
    return JSON.stringify(normalized);
  }
  if (field.type === "object") {
    const item = named(field, () => parseObjectValue(raw));
    if (!item) { if (enforceRequired && field.required) throw validationError(field, `${field.label} is required.`); return ""; }
    const values: Record<string, CmsRecordValue> = {};
    for (const child of field.fields) {
      try { values[child.key] = validateFieldValue(child, item.values[child.key], enforceRequired, unchanged); }
      catch (error) {
        if (isCmsError(error) && error.code === "validation") throw new CmsError("validation", error.message, { details: { field: field.key } });
        throw error;
      }
    }
    return JSON.stringify({ id: item.id, values });
  }
  if (field.type === "reference") {
    if (raw === "" || raw === null || raw === undefined) { if (enforceRequired && field.required) throw validationError(field, `${field.label} is required.`); return ""; }
    if (typeof raw !== "string" || !raw.trim()) throw validationError(field, `${field.label} must contain a record ID.`);
    return raw;
  }
  if ((field.type === "image" || field.type === "image-gallery" || field.type === "video" || field.type === "file") &&
      isUnreadableMedia(field.type, raw)) {
    // Stored by something else: keep it as it is rather than empty it.
    if (unchanged && !(enforceRequired && field.required)) return raw;
    throw validationError(field, field.type === "image-gallery"
      ? `${field.label} has an image that can’t be read. Give each one as a URL or {"src":"…"}, in a list.`
      : `${field.label} can’t be read. Give one URL or {"src":"…"}.`);
  }
  switch (field.type) {
    case "text":
    case "textarea":
    case "slug":
    case "asset": {
      const text = field.type === "text" && field.commerce === "discount-code" ? discountCodeKey(raw) : String(raw ?? "");
      if (enforceRequired && field.required && !text.trim()) {
        throw validationError(field, `${field.label} is required.`);
      }
      if (field.type === "text" && (field.format === "locale" || field.format === "locale-list")) {
        return validateLanguages(field, text);
      }
      // Schema markup fields must hold valid JSON-LD on every save, drafts
      // included: a malformed value is a format error, not a missing one.
      if ((field.type === "text" || field.type === "textarea") && field.format === "json-ld") {
        const markup = parseSchemaMarkup(text);
        if (!markup.ok) {
          throw validationError(field, markup.error);
        }
      }
      // `format: "json"` fields (e.g. an order's line items) hold any JSON
      // value, not just an object/array-of-objects like json-ld: "" is valid
      // (nothing yet), anything else must parse.
      if ((field.type === "text" || field.type === "textarea") && field.format === "json" && text.trim()) {
        try {
          JSON.parse(text);
        } catch (parseError) {
          const detail = parseError instanceof Error && parseError.message ? ` (${parseError.message})` : "";
          throw validationError(field, `${field.label} is not valid JSON${detail}.`);
        }
      }
      return text;
    }
    case "image": {
      // Single typed image: stored as an ImageValue JSON string, read back
      // leniently so legacy plain-URL rows keep validating.
      const parsed = parseImageValue(raw);
      if (enforceRequired && field.required && !parsed) {
        throw validationError(field, `${field.label} is required.`);
      }
      requireSafeSource(field, parsed?.src);
      return serializeImageValue(parsed);
    }
    case "video": {
      // Single typed video: stored as a VideoValue JSON string, read back
      // leniently so legacy plain-URL rows keep validating. Uploads only —
      // there is no external-URL input, so a value without a src is empty.
      const parsed = parseVideoValue(raw);
      if (enforceRequired && field.required && !parsed) {
        throw validationError(field, `${field.label} is required.`);
      }
      requireSafeSource(field, parsed?.src);
      return serializeVideoValue(parsed);
    }
    case "file": {
      // Single typed file: stored as a FileValue JSON string, read back
      // leniently so legacy plain-URL rows keep validating.
      const parsed = parseFileValue(raw);
      if (enforceRequired && field.required && !parsed) {
        throw validationError(field, `${field.label} is required.`);
      }
      requireSafeSource(field, parsed?.src);
      return serializeFileValue(parsed);
    }
    case "link": {
      const linkField = field as LinkField;
      const error = validateLinkValue(raw, { field: linkField, required: enforceRequired && field.required });
      if (error) throw validationError(field, error);
      const parsed = parseLinkValue(raw);
      return serializeLinkValue(parsed ? resolveLinkValue(parsed, linkField) : null);
    }
    case "image-gallery": {
      // Ordered gallery: stored as an ImageValue[] JSON string. Like
      // `required`, `minItems`/`maxItems` gate publishing, not drafting.
      const items = parseImageGallery(raw);
      if (enforceRequired) {
        const galleryField = field as ImageGalleryField;
        if (field.required && items.length === 0) {
          throw validationError(field, `${field.label} is required.`);
        }
        if (galleryField.minItems !== undefined && items.length > 0 && items.length < galleryField.minItems) {
          throw validationError(field, `${field.label} needs at least ${galleryField.minItems} image(s).`);
        }
        if (galleryField.maxItems !== undefined && items.length > galleryField.maxItems) {
          throw validationError(field, `${field.label} accepts at most ${galleryField.maxItems} image(s).`);
        }
      }
      return serializeImageGallery(items);
    }
    case "number": {
      if (raw === "" || raw === null || raw === undefined || (field.commerce && typeof raw === "string" && !raw.trim())) {
        if (enforceRequired && field.required) {
          throw validationError(field, `${field.label} is required.`);
        }
        return 0;
      }
      const num = typeof raw === "number" ? raw : Number(raw);
      // Number() would also read "0x10" as 16.
      if (typeof raw === "boolean" || typeof raw === "object" || !Number.isFinite(num) || (typeof raw === "string" && /^\s*[+-]?0[xob]/i.test(raw))) {
        throw validationError(field, `${field.label} must be a number.`);
      }
      // Inspect CSV text as well. Number() can silently drop a fractional tail.
      const text = typeof raw === "string" ? raw.trim() : undefined;
      if (field.commerce === "inventory") {
        if (num < 0) throw validationError(field, "Enter zero or more items.");
        if (!isInventoryCount(num) || (text && !/^[+-]?(?:\d+(?:\.0*)?|\.0+)$/.test(text))) {
          throw validationError(field, "Enter a whole number of items.");
        }
      }
      if (field.commerce === "selling-price") {
        if (num < 0 || num > MAX_SELLING_PRICE) throw validationError(field, `Enter a selling price from 0 to ${MAX_SELLING_PRICE}.`);
        if (!isSellingPrice(num) || (text && !/^[+-]?(?:\d+(?:\.\d{0,2}0*)?|\.\d{1,2}0*)$/.test(text))) {
          throw validationError(field, "Enter the selling price to two decimal places.");
        }
      }
      return num;
    }
    case "boolean": {
      if (typeof raw === "boolean") {
        return raw;
      }
      if (raw === null || raw === undefined) {
        return false;
      }
      throw validationError(field, `${field.label} must be true or false.`);
    }
    case "select": {
      const text = raw === null || raw === undefined ? "" : String(raw);
      if (!text) {
        if (enforceRequired && field.required) {
          throw validationError(field, `${field.label} is required.`);
        }
        return "";
      }
      const selectField = field as SelectField;
      if (!selectField.options.some((option) => option.value === text)) {
        throw validationError(field, `${field.label} must be one of the configured options.`);
      }
      return text;
    }
    case "datetime": {
      const text = raw === null || raw === undefined ? "" : String(raw).trim();
      if (!text) {
        if (enforceRequired && field.required) {
          throw validationError(field, `${field.label} is required.`);
        }
        return "";
      }
      const parsed = parseDateTime(text);
      if (parsed === null) {
        throw validationError(field, `${field.label} must be a valid date/time.`);
      }
      return parsed;
    }
    default:
      return raw ?? "";
  }
}


/** Validates a whole proposed write against the collection and itself before mutation. */
export function validateUniqueFieldValues(
  collection: CmsCollection,
  candidates: Array<{ id?: string; values: Record<string, CmsRecordValue> }>,
  existing: CmsRecord[]
): void {
  const replacingIds = new Set(candidates.flatMap((record) => record.id ? [record.id] : []));
  if (collection.id === "faqs") validateFaqTranslations(candidates, existing);
  for (const field of collection.fields.filter(isUniqueField)) {
    const values = new Map<CmsRecordValue, CmsRecord | undefined>();
    for (const record of existing) {
      const value = uniqueFieldValue(field, record.values[field.key]);
      if (!replacingIds.has(record.id) && value !== "" && value !== null && value !== undefined) values.set(value, record);
    }
    candidates.forEach((record, index) => {
      const value = uniqueFieldValue(field, record.values[field.key]);
      if (value === "" || value === null || value === undefined) return;
      if (values.has(value)) {
        const conflict = values.get(value);
        if (conflict && field.type === "text" && field.commerce === "discount-code") {
          throw new CmsError("validation", `Discount code “${String(conflict.values.code).trim()}” already exists. Edit that promotion or choose another code.`, {
            details: { field: field.key, row: index + 1, existingId: conflict.id }
          });
        }
        throw new CmsError("validation", `${field.label} must be unique. “${String(value)}” is already in use.`, {
          details: { field: field.key, row: index + 1 }
        });
      }
      values.set(value, undefined);
    });
  }
}
