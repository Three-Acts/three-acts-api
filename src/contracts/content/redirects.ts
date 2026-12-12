import type { Article, RedirectRule } from "./models.js";

type ArticleRoute = Pick<Article, "slug" | "title" | "previousSlugs"> & { queued?: boolean };
type Move = { sourcePath: string; targetUrl: string };

export class RedirectConflict extends Error {}

export function previousArticleSlugs(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === "") return [];
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) return parsed;
    } catch { /* Report the same error for malformed JSON and malformed history. */ }
  }
  throw new RedirectConflict("Check this article’s previous addresses before publishing.");
}

function articleLabel(article: ArticleRoute) {
  return (article.queued ? "queued article" : "article") + " “" + article.title + "”";
}

function pathOf(url: URL) {
  // Ignore the fragment and query for route matching. Preserve case and escaped separators.
  return url.pathname.replace(/%[a-f0-9]{2}/gi, (code) => {
    const char = String.fromCharCode(parseInt(code.slice(1), 16));
    return /[\w.~-]/.test(char) ? char : code.toUpperCase();
  }).replace(/\/+$/, "") || "/";
}

/** One outgoing edge per path. Follow each at most once, even for long imported chains. */
function checkCycles(edges: Map<string, string>, owners: Map<string, ArticleRoute>) {
  const checked = new Set<string>();
  for (const start of edges.keys()) {
    const chain = new Map<string, number>();
    let path: string | undefined = start;
    while (path && !checked.has(path)) {
      const from = chain.get(path);
      if (from !== undefined) {
        const cycle = [...chain.keys()].slice(from).concat(path);
        const article = cycle.map((key) => owners.get(key)).find(Boolean);
        const context = article ? " involving " + articleLabel(article) : "";
        throw new RedirectConflict("Redirect loop" + context + ". " + cycle.join(" → ") + ". Change a destination or remove a rule.");
      }
      chain.set(path, chain.size);
      path = edges.get(path);
    }
    for (const key of chain.keys()) checked.add(key);
  }
}

/** The effective Astro paths and the generated article redirects that must be checked together. */
export function planRedirects(
  rules: readonly RedirectRule[],
  articles: readonly ArticleRoute[] = [],
  site = "https://site.invalid"
): { rules: RedirectRule[]; moves: Move[] } {
  const origin = new URL(site);
  const pages = new Map<string, ArticleRoute>();
  const owners = new Map<string, ArticleRoute>();
  const bySource = new Map<string, RedirectRule>();
  const edges = new Map<string, string>();
  const moves: Move[] = [];

  for (const article of articles) {
    const targetUrl = "/blog/" + article.slug;
    const page = pathOf(new URL(targetUrl, origin));
    if (pages.has(page)) throw new RedirectConflict("Two articles use " + page + ". Choose a different slug for " + articleLabel(article) + ".");
    pages.set(page, article);
    for (const slug of article.previousSlugs ?? []) {
      if (![slug, article.slug].every((part) => /^[\p{L}\p{N}_~-][\p{L}\p{N}._~-]*$/u.test(part))) {
        throw new RedirectConflict("Use a single slug for each address of " + articleLabel(article) + ".");
      }
      const sourcePath = "/blog/" + slug;
      const key = pathOf(new URL(sourcePath, origin));
      if (owners.has(key)) throw new RedirectConflict(sourcePath + " is already reserved by " + articleLabel(owners.get(key)!) + ".");
      owners.set(key, article);
      moves.push({ sourcePath, targetUrl });
    }
  }

  const aliases = moves.map((move): RedirectRule => ({ ...move, statusCode: 301, permanent: true }));
  for (const rule of [...aliases, ...rules]) {
    const source = rule.sourcePath.trim();
    const destination = rule.targetUrl.trim();
    // The registry can include archived query-only sources and incomplete new rows.
    if (!source || source.includes("?") || !destination) continue;
    const from = new URL("/" + source.replace(/^\/+/, ""), origin);
    const key = pathOf(from);
    // Static hosts may append a slash before serving a directory index. Resolve
    // relative targets against Astro's canonical source once, at build time.
    from.pathname = key;
    const to = URL.canParse(destination, from) ? new URL(destination, from) : undefined;
    if (from.origin !== origin.origin || from.hash || !to || !["https:", "http:"].includes(to.protocol)) {
      throw new RedirectConflict("Check the path and destination for " + source + ".");
    }
    const targetUrl = to.origin === origin.origin && !URL.canParse(destination)
      ? to.pathname + to.search + to.hash : destination;
    const prior = bySource.get(key);
    if (prior) {
      const owner = owners.get(key);
      if (owner) throw new RedirectConflict(key + " already redirects to " + prior.targetUrl + " for " + articleLabel(owner) + ". Remove the duplicate rule.");
      if (prior.targetUrl !== targetUrl || prior.statusCode !== rule.statusCode) {
        throw new RedirectConflict("Conflicting redirects from " + key + ". Keep only one destination and status.");
      }
      continue;
    }
    bySource.set(key, { ...rule, sourcePath: key, targetUrl });
    if (to.origin === origin.origin) edges.set(key, pathOf(to));
  }
  checkCycles(edges, owners);
  for (const [path, article] of pages) {
    if (bySource.has(path)) {
      throw new RedirectConflict(path + " would hide " + articleLabel(article) + ". Choose a different slug or remove the redirect.");
    }
  }
  return { rules: [...bySource.values()], moves };
}
