/**
 * Schema markup (JSON-LD) stored as plain text on a Collection Field flagged
 * `format: "json-ld"`. Editors paste one JSON-LD object or an array of them;
 * the public site merges the parsed objects into the page's structured data.
 *
 * Empty text is valid (no markup). Anything else must parse as a JSON object
 * or a non-nested array of objects, each with an `@type` (or an `@graph`) —
 * primitives, `null`, arrays holding non-objects and untyped objects are
 * rejected so a typo never ships broken structured data.
 */

export type SchemaMarkupResult = { ok: true; value: Record<string, unknown>[] } | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every top-level item is a schema.org thing: a non-empty `@type` string or list of strings. A `@graph` container carries its types inside. */
function hasSchemaType(value: Record<string, unknown>): boolean {
  const type = value["@type"];
  if (typeof type === "string") return type.trim().length > 0;
  if (Array.isArray(type)) return type.length > 0 && type.every((item) => typeof item === "string" && item.trim().length > 0);
  return Array.isArray(value["@graph"]);
}

export function parseSchemaMarkup(value: string | null | undefined): SchemaMarkupResult {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    return { ok: true, value: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
    return { ok: false, error: `Schema markup is not valid JSON${detail}. Check for missing quotes, commas, or brackets.` };
  }

  if (isPlainObject(parsed)) {
    return hasSchemaType(parsed)
      ? { ok: true, value: [parsed] }
      : { ok: false, error: 'Schema markup needs an "@type", e.g. { "@context": "https://schema.org", "@type": "Organization" }.' };
  }

  if (Array.isArray(parsed)) {
    const invalidIndex = parsed.findIndex((item) => !isPlainObject(item));
    if (invalidIndex !== -1) {
      return { ok: false, error: `Schema markup item ${invalidIndex + 1} must be a JSON object, e.g. { "@type": "Organization" }.` };
    }
    const untypedIndex = parsed.findIndex((item) => !hasSchemaType(item as Record<string, unknown>));
    if (untypedIndex !== -1) {
      return { ok: false, error: `Schema markup item ${untypedIndex + 1} needs an "@type", e.g. { "@type": "Organization" }.` };
    }
    return { ok: true, value: parsed as Record<string, unknown>[] };
  }

  return { ok: false, error: 'Schema markup must be a JSON object or an array of objects, e.g. { "@context": "https://schema.org", "@type": "Organization" }.' };
}
