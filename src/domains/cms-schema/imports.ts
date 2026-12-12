import type { CmsCollection, CmsRecord, CmsRecordValue, PublishStatus } from "./types.js";
import { isUniqueField, uniqueFieldValue } from "./columns.js";

/**
 * Rules the CSV imports outside the CMS's collections share between the
 * browser (preview) and the API (the import itself), so both agree on which
 * rows match, which are skipped and what a value becomes.
 */

/**
 * A page URL as a path, so `https://example.com/about/`, `about` and `/about`
 * all match the page at `/about`. The query and fragment are dropped.
 */
export function normalizePagePath(value: CmsRecordValue | undefined): string {
  let path = typeof value === "string" ? value.trim() : "";
  if (!path) return "";
  path = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").replace(/[?#].*$/, "");
  if (!path.startsWith("/")) path = `/${path}`;
  path = path.replace(/\/{2,}/g, "/");
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * The record each row updates, by the `matchField` value (normalized), or
 * null when no record has it. The first record wins if two share a value.
 */
export function matchImportRows(
  records: readonly CmsRecord[],
  matchField: string,
  rows: ReadonlyArray<Record<string, CmsRecordValue>>,
  normalize: (value: CmsRecordValue | undefined) => string = normalizePagePath
): Array<CmsRecord | null> {
  const byValue = new Map<string, CmsRecord>();
  for (const record of records) {
    const key = normalize(record.values[matchField]);
    if (key && !byValue.has(key)) byValue.set(key, record);
  }
  return rows.map((row) => byValue.get(normalize(row[matchField])) ?? null);
}

/**
 * The status an imported update asks for, as an editor's save would: a
 * published record's changes wait as a draft (it stays published if nothing
 * actually changed); unpublished, draft and queued records keep their status.
 */
export function importUpdateStatus(current: PublishStatus): PublishStatus {
  return current === "published" ? "draft" : current;
}

const REDIRECT_CODES = new Set(["301", "302", "307", "308"]);

/**
 * A redirect's status code from a CSV cell: 301, 302, 307 or 308, as a number
 * or with its name ("301 Permanent"); "temporary" means 302. Anything else is
 * permanent (301).
 */
export function redirectStatusCode(raw: string): string {
  const value = raw.trim().toLowerCase();
  const code = value.match(/\b(30[1278])\b/)?.[1];
  if (code && REDIRECT_CODES.has(code)) return code;
  if (/temp/.test(value)) return "302";
  return "301";
}

/**
 * A redirect's From path as redirects store it: no origin and no leading
 * slash ("https://old.example/docs/" → "docs/"). A trailing slash is kept,
 * since it's a different URL.
 */
export function redirectSourcePath(raw: string): string {
  return raw.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").replace(/^\/+/, "");
}

/** A plausible email address: something@domain.tld, no spaces. */
export function isEmailAddress(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

/** Why a person can't be imported, or null. */
export function personImportProblem(person: { name?: unknown; email?: unknown }): { field: "name" | "email"; message: string } | null {
  if (typeof person.email !== "string" || !person.email.trim()) return { field: "email", message: "Email is required." };
  if (!isEmailAddress(person.email)) return { field: "email", message: `“${person.email.trim()}” isn’t an email address.` };
  if (typeof person.name !== "string" || !person.name.trim()) return { field: "name", message: "Name is required." };
  return null;
}

/** A date an import keeps (when someone joined, when a form was sent): readable, since 1900 and not in the future. */
export function importedPastDate(value: unknown, now = Date.now()): { iso: string } | { problem: string } | null {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return null;
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) return { problem: "must be a date" };
  if (time > now) return { problem: "can’t be in the future" };
  if (time < Date.UTC(1900, 0, 1)) return { problem: "must be after 1900" };
  return { iso: new Date(time).toISOString() };
}

/** "Single origin" → "single-origin": the slug a category created by an import gets. */
export function slugify(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Splits import rows into those to create and those to skip because one of
 * their unique values (a redirect's source path) already belongs to a record.
 * Duplicates within the file aren't skipped: the unique check still refuses them.
 */
export function withoutExistingUniqueValues<T extends { values: Record<string, CmsRecordValue> }>(
  collection: CmsCollection,
  candidates: readonly T[],
  existing: readonly CmsRecord[]
): { kept: T[]; skipped: number } {
  const fields = collection.fields.filter(isUniqueField);
  if (fields.length === 0) return { kept: [...candidates], skipped: 0 };
  const taken = new Map(fields.map((field) => [field.key, new Set(existing.map((record) => uniqueFieldValue(field, record.values[field.key])).filter((value) => value !== "" && value !== null && value !== undefined))]));
  const kept = candidates.filter((candidate) => !fields.some((field) => taken.get(field.key)?.has(uniqueFieldValue(field, candidate.values[field.key]))));
  return { kept, skipped: candidates.length - kept.length };
}
