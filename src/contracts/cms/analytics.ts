/**
 * The analytics providers a site can send page views to, and the ID each one
 * gives it. The CMS refuses an ID in the wrong shape before saving, and the
 * site only loads a provider whose ID passes the same check, so a typo turns
 * analytics off visibly rather than silently losing page views.
 */
export type AnalyticsProvider = "plausible" | "ga4" | "fathom";

const FORMATS: Record<AnalyticsProvider, { clean: (raw: string) => string; valid: RegExp; hint: string }> = {
  // GA4 measurement IDs are G- and letters or digits, upper case.
  ga4: { clean: (raw) => raw.toUpperCase(), valid: /^G-[A-Z0-9]{4,}$/, hint: "A Measurement ID looks like G-XXXXXXXXXX." },
  // Plausible names a site by its domain; a pasted address is cut down to the domain.
  plausible: {
    clean: (raw) => raw.toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, ""),
    valid: /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    hint: "Enter the domain only, like example.com."
  },
  // Fathom site IDs are letters (and sometimes digits), shown upper case.
  fathom: { clean: (raw) => raw.toUpperCase(), valid: /^[A-Z0-9]{4,}$/, hint: "A Fathom site ID is letters and digits only, like ABCDEFGH." }
};

export function isAnalyticsProvider(value: unknown): value is AnalyticsProvider {
  return typeof value === "string" && Object.hasOwn(FORMATS, value);
}

/**
 * The ID as the provider expects it, or why it can't be used. An empty ID is
 * `{ id: null, problem: null }`: missing, not malformed.
 */
export function checkAnalyticsId(provider: AnalyticsProvider, raw: string): { id: string | null; problem: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { id: null, problem: null };
  const format = FORMATS[provider];
  const id = format.clean(trimmed);
  return format.valid.test(id) ? { id, problem: null } : { id: null, problem: format.hint };
}
