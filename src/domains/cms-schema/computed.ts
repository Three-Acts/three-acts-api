import { bodyToPlainText } from "./rich-text.js";
import { articleHistory } from "./redirects.js";
import type { CmsCollection, CmsRecordValue } from "./types.js";

/** HTTP redirect codes that tell clients and search engines the move is permanent. */
const PERMANENT_REDIRECT_CODES = new Set(["301", "308"]);

/** Whether a redirect status code is a permanent one (301/308). */
export function isPermanentRedirectCode(code: unknown): boolean {
  return PERMANENT_REDIRECT_CODES.has(String(code ?? ""));
}

/** Average adult silent-reading speed used for the journal's "N min read". */
export const WORDS_PER_MINUTE = 225;

/**
 * Whole minutes to read a rich-text body (at least 1), or 0 when there is no
 * text. Counts the words a reader sees — `bodyToPlainText` drops Markdown
 * markers and link targets — and ignores tokens without a letter or digit.
 */
export function computeReadingTime(text: string): number {
  const words = bodyToPlainText(text).split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
  return words === 0 ? 0 : Math.max(1, Math.ceil(words / WORDS_PER_MINUTE));
}

/**
 * Fills every computed field of `values` from its source field. A value is
 * only recomputed when its source changed since `previous` (or there is no
 * previous record, or no stored value yet), so saving an untouched published
 * record can never change it — and so never flips the record to draft just
 * because the formula or an old hand-entered value differs. When the source
 * equals the `live` snapshot's, the live value is reused for the same reason.
 */
export function applyComputedFields(
  collection: CmsCollection,
  values: Record<string, CmsRecordValue>,
  previous?: Record<string, CmsRecordValue>,
  live?: Record<string, CmsRecordValue> | null
): Record<string, CmsRecordValue> {
  if (collection.id === "articles") values.previousSlugs = articleHistory(values, previous, live);
  for (const field of collection.fields) {
    if (!("computed" in field) || !field.computed) {
      continue;
    }

    const source = values[field.computed.from];

    // A pure restatement of its source: always derived, so it can never
    // contradict it (e.g. a 301 marked temporary).
    if (field.computed.kind === "permanent-redirect") {
      values[field.key] = isPermanentRedirectCode(source);
      continue;
    }

    // Back to the live source (e.g. revert to live): take the live value too,
    // so the record can match its snapshot and return to "published".
    if (live && live[field.computed.from] === source && live[field.key] !== undefined) {
      values[field.key] = live[field.key];
      continue;
    }

    const stored = previous?.[field.key];
    const sourceChanged = !previous || previous[field.computed.from] !== source;
    const hasStored = stored !== undefined && stored !== null && stored !== "";

    if (sourceChanged || !hasStored) {
      values[field.key] = computeReadingTime(typeof source === "string" ? source : "");
    } else {
      values[field.key] = stored;
    }
  }

  return values;
}
