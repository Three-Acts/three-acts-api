import { displayLocale } from "../../contracts/content/index.js";
import { CmsError } from "./errors.js";
import type { CmsRecord, PrimitiveField } from "./types.js";

function invalid(field: string, message: string, row?: number): never {
  throw new CmsError("validation", message, { details: { field, ...(row && { row }) } });
}

export function validateLanguages(field: PrimitiveField, text: string): string {
  if (!text.trim()) return "";
  const tags = field.format === "locale-list" ? text.split(",") : [text];
  const languages = new Set<string>();
  for (const value of tags) {
    const tag = displayLocale(value);
    if (!tag || tag.length > 255) invalid(field.key, `Enter a supported language code for ${field.label}, such as en_ZA or zh-Hant-TW.`);
    if (languages.has(tag)) invalid(field.key, `Remove the repeated language ${tag}.`);
    languages.add(tag);
  }
  // Preserve existing site settings on unrelated saves. Translation keys are canonical.
  return field.key === "locale" ? text.trim() : [...languages].join(", ");
}

type Candidate = { id?: string; values: CmsRecord["values"] };

/** A live translation keeps its pair reserved until its new draft is promoted or withdrawn. */
export function validateFaqTranslations(candidates: Candidate[], existing: CmsRecord[]): void {
  const next = new Map(candidates.map(({ id, values }) => [id, values]));
  const rows = existing.flatMap(({ id, values, liveValues }) => [
    { id, values: next.get(id) ?? values },
    ...(liveValues ? [{ id, values: liveValues }] : [])
  ]);
  const seen = new Set<string>();
  candidates.forEach(({ id, values: { translationOf, language } }, index) => {
    if (!translationOf && !language) return;
    const row = index + 1;
    if (!translationOf) invalid("translationOf", "Choose the original question for this translation.", row);
    if (!language) invalid("language", "Enter the language of this translation.", row);
    if (translationOf === id || rows.some(item => item.id === translationOf && item.values.translationOf)) {
      invalid("translationOf", "Choose an original question. A translation cannot be linked to itself or to another translation.", row);
    }
    if (id && rows.some(item => item.values.translationOf === id)) {
      invalid("translationOf", "Other translations use this original. Create a separate translation instead.", row);
    }
    const pair = JSON.stringify([translationOf, language]);
    if (seen.has(pair) || rows.some(item => item.id !== id && item.values.translationOf === translationOf && item.values.language === language)) {
      invalid("language", `A ${language} translation already exists for this question. Edit that translation or choose another language.`, row);
    }
    seen.add(pair);
  });
}
