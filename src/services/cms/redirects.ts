import { isPermanentRedirectCode, validateArticleRoutes } from "../../domains/cms-schema/index.js";
import { currentSite } from "../workspaces.js";
import type { CmsRecord } from "../../domains/cms-schema/index.js";

type RedirectStatusCode = 301 | 302 | 307 | 308;

export function validateReleaseRedirects(articles: CmsRecord[], rules: CmsRecord[]) {
  validateArticleRoutes(articles, rules, currentSite()?.siteUrl);
}

type RedirectRule = {
  sourcePath: string;
  targetUrl: string;
  statusCode: RedirectStatusCode;
  permanent: boolean;
};

function statusCodeFrom(value: unknown): RedirectStatusCode {
  const parsed = Number(value);
  return parsed === 301 || parsed === 302 || parsed === 307 || parsed === 308 ? parsed : 301;
}

export function publicRedirects(records: CmsRecord[]): RedirectRule[] {
  return records.map((record) => {
    const statusCode = statusCodeFrom(record.values.statusCode);
    return {
      sourcePath: String(record.values.sourcePath ?? ""),
      targetUrl: String(record.values.targetUrl ?? ""),
      statusCode,
      // Derived from the code so a stored contradiction can never ship.
      permanent: isPermanentRedirectCode(statusCode)
    };
  });
}
