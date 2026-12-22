import type { ShopPricing } from "../ecommerce/config.js";

export type SitePayments = {
  provider: string;
  mode: "test" | "live";
  /** Offered in this order. */
  methods: string[];
  refunds?: boolean;
  /** Refuses new checkouts. Callbacks and reconciliation continue. */
  paused?: boolean;
  /** Set by the server when `paused` turns on. */
  pausedAt?: string;
};

export type SiteEmail = { from: string; replyTo?: string };

/** Ciphertext bound to one site and one name. Never returned by a route. */
export type SiteSecret = { cipher: string; updatedAt: string };

/** Settings saved in Source. A stored section replaces the site's environment settings for it. */
export type SiteConfig = {
  version: number;
  shop?: ShopPricing;
  payments?: SitePayments;
  email?: SiteEmail;
  secrets?: Record<string, SiteSecret>;
};

/**
 * For copying a site. Credentials are bound to one site, so a copy starts
 * without them. A sender that used the site's own email account is left out
 * too, because the copy would send it through the agency's account.
 */
export function configWithoutSecrets(config: SiteConfig): SiteConfig {
  const copy = structuredClone(config);
  if (copy.secrets?.RESEND_API_KEY) delete copy.email;
  delete copy.secrets;
  return copy;
}
