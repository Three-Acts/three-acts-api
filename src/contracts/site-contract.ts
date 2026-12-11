export const SITE_FEATURES = ["auth", "commerce", "forms", "order-history", "analytics"] as const;
export type SiteFeature = typeof SITE_FEATURES[number];

/** Existing websites retain accounts, commerce and forms unless configured. */
export const LEGACY_SITE_FEATURES = ["auth", "commerce", "forms", "order-history"] as const satisfies readonly SiteFeature[];

export type SiteFeaturesResponse = {
  features: SiteFeature[];
  managesShopAccounts?: boolean;
  managesAnalytics?: boolean;
};
export type SiteFeatureSettings = { features: SiteFeature[]; override: SiteFeature[] | null };
export type UpdateSiteFeaturesRequest = { features: SiteFeature[] | null };

export const siteApiPaths = {
  features: () => "/site/features" as const,
  agencyFeatures: (workspaceKey: string, siteSlug: string) =>
    `/cms/agency/workspaces/${encodeURIComponent(workspaceKey)}/sites/${encodeURIComponent(siteSlug)}/features` as const
};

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
