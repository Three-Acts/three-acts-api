import type { ShopPricing } from "../ecommerce/config.js";

/** Email from the site is sent under this name through the agency's email account. */
export type SiteEmail = { from: string; replyTo?: string };

/** Settings saved in Source. A stored section replaces the site's environment settings for it. */
export type SiteConfig = {
  version: number;
  shop?: ShopPricing;
  email?: SiteEmail;
};
