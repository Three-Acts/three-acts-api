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
/**
 * What a switched-on feature holds: forms with a definition or messages,
 * products, customers, and 1 when an analytics provider is set. Zero is left
 * out. A feature in use can't be switched off.
 */
export type FeatureUse = { forms?: number; commerce?: number; auth?: number; analytics?: number };
/**
 * `available` lists what this website can turn on, and `defaults` which of
 * those it gets without a choice of its own. `defaults` is left out when the
 * server's configuration can't be read. Older API versions leave out both, and `inUse` too.
 */
export type SiteFeatureSettings = {
  features: SiteFeature[]; override: SiteFeature[] | null; available?: SiteFeature[]; defaults?: SiteFeature[]; inUse?: FeatureUse;
};
export type UpdateSiteFeaturesRequest = { features: SiteFeature[] | null };

/** For administrators only: it names the customer and the order. Leaves out provider session data. */
export type RecoveryAttempt = {
  id: string;
  provider: string;
  /** The payment's reference at the provider, once it is known. */
  reference: string | null;
  /** An attempt that ended (`failed` or `expired`) is listed only while a person must look at it. */
  status: "reserved" | "pending" | "failed" | "expired";
  createdAt: string;
  overdue: boolean;
  checks: number;
  nextCheck: string | null;
  /**
   * `late_payment`: paid after the checkout ended. On an ended attempt, `mismatch`
   * and `credentials` also mean that money was reported. None of them has an order.
   */
  issue: "credentials" | "mismatch" | "unavailable" | "late_payment" | null;
  orderNumber: string;
  /** What the order costs, in major units like an order's total. */
  amount: number;
  /** Upper case. */
  currency: string;
  customerName: string;
  customerEmail: string;
  items: { name: string; quantity: number }[];
  /** With `mismatch`: what the provider reported, when that is another amount or currency. */
  paid: { amount: number; currency: string } | null;
  /** The website took this payment in test mode. */
  test?: true;
};
export type RecoveryQueueResponse = { available: false } | { available: true; attempts: RecoveryAttempt[]; more: boolean };

/**
 * `close_unpaid` ends an open attempt and releases its stock. When the website
 * reports a payment that is in order, it is refused and the order is created.
 * A paid payment that can't be accepted stays listed on the ended attempt.
 * `late_payment_handled` takes any ended attempt off the list. Both record who
 * did it, and only a signed-in administrator can use them.
 */
export type ResolvePaymentRequest = { attemptId: string; action: "close_unpaid" | "late_payment_handled" };
export type ResolvePaymentResponse = { attemptId: string; status: "failed" | "expired" };

export const siteApiPaths = {
  recovery: () => "/finance/recovery" as const,
  resolvePayment: () => "/finance/resolve" as const,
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
