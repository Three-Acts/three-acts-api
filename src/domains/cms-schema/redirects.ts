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
