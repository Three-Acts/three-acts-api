import { planRedirects, previousArticleSlugs, RedirectConflict, toRedirectRule } from "../../contracts/content/index.js";
import { CmsError } from "./errors.js";
import type { CmsRecord } from "./types.js";

function invalidRoute(error: unknown, field: string): never {
  if (!(error instanceof RedirectConflict)) throw error;
  throw new CmsError("validation", error.message, { details: { field } });
}

/** A rename may claim only the last published address. New records cannot inherit a copy's aliases. */
export function articleHistory(values: CmsRecord["values"], previous?: CmsRecord["values"], live?: CmsRecord["values"] | null) {
  if (!previous) return "";
  try {
    const allowed = previousArticleSlugs((live ?? previous).previousSlugs);
    const requested = previousArticleSlugs(values.previousSlugs);
    const current = String(live?.slug ?? "").trim();
    const next = String(values.slug ?? "").trim();
    if (current && current !== next && requested.includes(current)) allowed.push(current);
    if (requested.some((slug) => slug !== current && !allowed.includes(slug))) {
      throw new RedirectConflict("Only the article’s previous live addresses can redirect here.");
    }
    const history = allowed.filter((slug) => slug !== next);
    return history.length ? JSON.stringify(history) : "";
  } catch (error) {
    return invalidRoute(error, "slug");
  }
}

/** The website's own addresses, which a redirect can't take over. */
const RESERVED_PATHS = /^\/(?:api|_astro|_vercel|index\.html$|\.well-known|robots\.txt|llms\.txt|sitemap\.xml|three-acts-(?:(?:publication|staging|pages)\.json|thumbnail\.jpg))(?:\/|$)/i;

/** A target that can't point somewhere unexpected: no control characters, backslashes or leading "//". */
export function isSafeRedirectTarget(target: string): boolean {
  return !/\p{Cc}|\\|^\/\//u.test(target.trim());
}

const SITE = "https://site.invalid";

/**
 * The address a website would answer for `sourcePath`, or null when it would
 * never serve the rule. This follows the SDK's `planRedirects`, which trims and
 * normalises the path, and then the website's own test of what is left.
 */
function servedPath(sourcePath: string): string | null {
  const source = sourcePath.trim();
  if (/[?#]/.test(source)) return null;
  const url = new URL("/" + source.replace(/^\/+/, ""), SITE);
  const path = url.pathname
    .replace(/%[a-f0-9]{2}/gi, (code) => {
      const char = String.fromCharCode(parseInt(code.slice(1), 16));
      return /[\w.~-]/.test(char) ? char : code.toUpperCase();
    })
    .replace(/\/+$/, "") || "/";
  return path !== "/" && /^(?:\/[\w.~-]+)+$/.test(path) && !RESERVED_PATHS.test(path) ? path : null;
}

/** Relative targets are resolved against the source, as the SDK does before a website reads them. */
function canRedirectTo(target: string, from: string): boolean {
  const destination = target.trim();
  if (!isSafeRedirectTarget(destination) || !URL.canParse(destination, SITE)) return false;
  const url = new URL(destination, new URL(from, SITE));
  const written = url.origin === SITE && !URL.canParse(destination) ? url.pathname + url.search + url.hash : destination;
  return !url.username && !url.password && /^(?:\/(?!\/)|https?:\/\/[^/])/i.test(written) && !/[\s$]|%0[ad]/i.test(written);
}

/**
 * Checks the paths an editor has just written. Blank is allowed, because a rule
 * is added first and filled in afterwards, and unchanged values are left alone.
 */
export function validateRedirectPaths(values: CmsRecord["values"], previous?: CmsRecord["values"]): void {
  const changed = (key: string) => values[key] === previous?.[key] ? "" : String(values[key] ?? "");
  const sourcePath = changed("sourcePath");
  if (sourcePath.trim() && !servedPath(sourcePath)) {
    throw new CmsError("validation", "Source path must be a page address on this website, such as /old-page, using letters without accents, numbers and . _ ~ - /. The home page and the website’s own files can’t be redirected.", { details: { field: "sourcePath" } });
  }
  const target = changed("targetUrl");
  // A relative target is read from the source path.
  if (target.trim() && !canRedirectTo(target, servedPath(String(values.sourcePath ?? "")) ?? "/")) {
    throw new CmsError("validation", "Target URL must be a path such as /new-page or an https:// address, without backslashes, $ or line breaks, and can’t start with //.", { details: { field: "targetUrl" } });
  }
}

type Row = Pick<CmsRecord, "values" | "publishStatus"> & Partial<Pick<CmsRecord, "id" | "liveValues">>;

/** Rows here are the effective snapshots for a single release, including only its reviewed changes. */
export function validateArticleRoutes(articles: readonly Row[], redirects: readonly Row[], site?: string, field = "slug") {
  try {
    const routes = articles.map(({ values, publishStatus }) => ({
      title: String(values.title ?? ""),
      slug: String(values.slug ?? "").trim(),
      previousSlugs: previousArticleSlugs(values.previousSlugs),
      queued: publishStatus === "queued_to_publish"
    })).filter(({ slug }) => slug);
    // A generated rule is dormant while its source is still an article
    // (or has been reclaimed). Manual rules must never hide that page.
    const pages = new Set(routes.map(({ slug }) => "blog/" + slug));
    const rules = redirects.flatMap((record) => {
      const rule = toRedirectRule(record);
      if (!rule) return [];
      if (String(record.values.ruleId).startsWith("slug:articles:") && pages.has(rule.sourcePath)) return [];
      return [rule];
    });
    planRedirects(rules, routes, site);
  } catch (error) {
    invalidRoute(error, field);
  }
}

/** Data rules take effect immediately. They must also leave the reviewed queue publishable. */
export function validateRouteChanges(
  collectionId: string, candidates: readonly Row[], articles: readonly CmsRecord[], redirects: readonly CmsRecord[], site?: string
) {
  const rulesChanged = collectionId === "redirect-rules";
  if (!rulesChanged && (collectionId !== "articles" || !candidates.some(({ publishStatus }) => publishStatus === "queued_to_publish"))) return;
  const replacing = new Set(candidates.map((row) => row.id));
  const rules = rulesChanged
    ? [...redirects.filter((row) => !replacing.has(row.id)), ...candidates]
    : redirects;
  const proposed = rulesChanged ? articles : [...articles.filter((row) => !replacing.has(row.id)), ...candidates];
  const live = (article: Row) => article.liveValues ? [{ values: article.liveValues, publishStatus: "published" as const }] : [];
  const effective = proposed.flatMap((article) => article.publishStatus === "queued_to_publish" ? [article] : live(article));
  validateArticleRoutes(effective, rules, site, rulesChanged ? "targetUrl" : "slug");
  if (rulesChanged && articles.some((row) => row.publishStatus === "queued_to_publish")) {
    validateArticleRoutes(articles.flatMap(live), rules, site, "targetUrl");
  }
}
