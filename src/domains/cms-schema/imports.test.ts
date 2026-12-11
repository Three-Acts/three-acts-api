import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectionRegistry } from "./registry.js";
import {
  importUpdateStatus,
  importedPastDate,
  isEmailAddress,
  matchImportRows,
  normalizePagePath,
  personImportProblem,
  redirectSourcePath,
  redirectStatusCode,
  slugify,
  withoutExistingUniqueValues
} from "./imports.js";
import type { CmsRecord, CmsRecordValue } from "./types.js";

const record = (id: string, values: Record<string, CmsRecordValue>, publishStatus: CmsRecord["publishStatus"] = "published"): CmsRecord => ({
  id,
  values,
  publishStatus,
  createdAt: "2026-12-01T09:00:00.000Z",
  modifiedAt: "2026-12-01T09:00:00.000Z"
});

describe("page settings import", () => {
  it("reads a page URL as its path, however the CSV writes it", () => {
    assert.equal(normalizePagePath("https://old.example/about/?ref=nav#team"), "/about");
    assert.equal(normalizePagePath("about"), "/about");
    assert.equal(normalizePagePath("//docs//getting-started/"), "/docs/getting-started");
    assert.equal(normalizePagePath("https://old.example"), "/");
    assert.equal(normalizePagePath("/"), "/");
    assert.equal(normalizePagePath("  "), "");
    assert.equal(normalizePagePath(undefined), "");
  });

  it("matches each row to the page with its URL, and leaves the rest unmatched", () => {
    const pages = [record("home", { pagePath: "/" }), record("about", { pagePath: "/about" }), record("copy", { pagePath: "/about/" })];
    const matches = matchImportRows(pages, "pagePath", [{ pagePath: "https://old.example/about/" }, { pagePath: "/" }, { pagePath: "/missing" }, {}]);
    assert.deepEqual(matches.map((match) => match?.id ?? null), ["about", "home", null, null]);
  });

  it("keeps a never-published page unpublished and makes other changes drafts", () => {
    assert.equal(importUpdateStatus("not_published"), "not_published");
    assert.equal(importUpdateStatus("published"), "draft");
    assert.equal(importUpdateStatus("queued_to_publish"), "queued_to_publish", "a queued page stays queued");
    assert.equal(importUpdateStatus("draft"), "draft");
  });
});

describe("redirect import", () => {
  it("reads a status code from a number, a label or a word", () => {
    assert.equal(redirectStatusCode("302"), "302");
    assert.equal(redirectStatusCode("308 Permanent"), "308");
    assert.equal(redirectStatusCode("Temporary"), "302");
    assert.equal(redirectStatusCode("permanent"), "301");
    assert.equal(redirectStatusCode("303"), "301");
  });

  it("stores a From path the way redirects already are: no origin, no leading slash", () => {
    assert.equal(redirectSourcePath("/documentation"), "documentation");
    assert.equal(redirectSourcePath("https://old.example/l/bundle/"), "l/bundle/");
    assert.equal(redirectSourcePath("pricing"), "pricing");
  });

  it("skips rows whose unique value is already used, but not repeats within the file", () => {
    const redirects = collectionRegistry.find(({ id }) => id === "redirect-rules")!;
    const existing = [record("r1", { sourcePath: "documentation" })];
    const rows = [{ values: { sourcePath: "documentation" } }, { values: { sourcePath: "partners" } }, { values: { sourcePath: "partners" } }];
    const { kept, skipped } = withoutExistingUniqueValues(redirects, rows, existing);
    assert.equal(skipped, 1);
    assert.deepEqual(kept.map(({ values }) => values.sourcePath), ["partners", "partners"]);
  });
});

describe("people and product imports", () => {
  it("needs a name and a real email for each person", () => {
    assert.equal(isEmailAddress("ada@studio.example"), true);
    assert.equal(isEmailAddress("ada@studio"), false);
    assert.deepEqual(personImportProblem({ name: "Ada", email: "" }), { field: "email", message: "Email is required." });
    assert.deepEqual(personImportProblem({ name: "Ada", email: "ada at studio" }), { field: "email", message: "“ada at studio” isn’t an email address." });
    assert.deepEqual(personImportProblem({ name: " ", email: "ada@studio.example" }), { field: "name", message: "Name is required." });
    assert.equal(personImportProblem({ name: "Ada", email: "ada@studio.example" }), null);
  });

  it("refuses an email or name that isn't text, rather than failing on it", () => {
    assert.equal(personImportProblem({ name: "Odd", email: 42 })?.field, "email");
    assert.equal(personImportProblem({ name: ["x"], email: "x@studio.example" })?.field, "name");
  });

  it("keeps a past date from 1900 on, and says why another isn't kept", () => {
    const now = Date.UTC(2026, 11, 9);
    assert.equal(importedPastDate("", now), null);
    assert.deepEqual(importedPastDate("2024-05-01", now), { iso: "2024-05-01T00:00:00.000Z" });
    assert.deepEqual(importedPastDate("soon", now), { problem: "must be a date" });
    assert.deepEqual(importedPastDate("2027-01-01", now), { problem: "can’t be in the future" });
    assert.deepEqual(importedPastDate("0000-01-01", now), { problem: "must be after 1900" });
  });

  it("slugs a new category's name", () => {
    assert.equal(slugify("Single Origin"), "single-origin");
    assert.equal(slugify("Café & Crème"), "cafe-creme");
    assert.equal(slugify("  --  "), "");
  });
});
