export const SITE_FEATURES = ["auth", "commerce", "forms", "order-history", "analytics"] as const;
export type SiteFeature = typeof SITE_FEATURES[number];

/** Existing websites retain accounts, commerce and forms unless configured. */
export const LEGACY_SITE_FEATURES = ["auth", "commerce", "forms", "order-history"] as const satisfies readonly SiteFeature[];

export type SiteFeaturesResponse = {
  features: SiteFeature[];
  /** Reader-only source of the published journal, including authors and categories. */
  journalSource?: string;
  operations?: boolean;
  managesShopAccounts?: boolean;
  managesAnalytics?: boolean;
};
/** `available` lists what this website can turn on. Older API versions leave it out. */
export type SiteFeatureSettings = { features: SiteFeature[]; override: SiteFeature[] | null; available?: SiteFeature[] };
export type UpdateSiteFeaturesRequest = { features: SiteFeature[] | null };

/** Administrator-only, intentionally excludes customer, request and provider session data. */
export type RecoveryAttempt = {
  id: string;
  provider: string;
  status: "reserved" | "pending";
  createdAt: string;
  overdue: boolean;
  checks: number;
  nextCheck: string | null;
  issue: "credentials" | "mismatch" | "unavailable" | null;
};
export type RecoveryQueueResponse = { available: false } | { available: true; attempts: RecoveryAttempt[]; more: boolean };

export const siteApiPaths = {
  recovery: () => "/finance/recovery" as const,
  features: () => "/site/features" as const,
  agencyFeatures: (workspaceKey: string, siteSlug: string) =>
    `/cms/agency/workspaces/${encodeURIComponent(workspaceKey)}/sites/${encodeURIComponent(siteSlug)}/features` as const
};

/** Accounts, commerce and order history keep customer and order records. */
export const SHOP_FEATURES: ReadonlySet<SiteFeature> = new Set(["auth", "commerce", "order-history"]);

/** Ensures storage, API consumers, and build tooling agree on the same dependency rules. */
export function parseSiteFeatures(input: unknown): SiteFeature[] {
  if (!Array.isArray(input) || input.some((feature) => !SITE_FEATURES.includes(feature))) {
    throw new Error(`Choose from the supported website capabilities: ${SITE_FEATURES.join(", ")}.`);
  }
  const selected = new Set<SiteFeature>(input);
  if (selected.size !== input.length) throw new Error("Website capabilities must be unique.");
  if (selected.has("order-history") && !selected.has("auth")) {
    throw new Error("Order history requires shopper authentication.");
  }
  // Signed-in checkout confirms the resulting order through the order-detail API.
  if (selected.has("auth") && selected.has("commerce")) selected.add("order-history");
  return SITE_FEATURES.filter((feature) => selected.has(feature));
}
