import type { SiteConfig } from "../domains/agency/site-config.js";
import { openSecret } from "./site-secrets.js";

/**
 * A setting saved in Source, by its environment name. `undefined` means the
 * section isn't stored, so the environment applies. A stored section answers
 * for all of its names, even with no value, so the two are never mixed.
 */
export function storedSetting(config: SiteConfig | undefined, site: string, name: string): { value: string | undefined } | undefined {
  if (!config) return;
  const { shop, payments, email, secrets } = config;
  switch (name) {
    case "SHOP_PRICING": return shop && { value: JSON.stringify(shop) };
    case "PAYMENT_PROVIDER": return payments && { value: payments.provider };
    case "PAYMENT_MODE": return payments && { value: payments.mode === "test" ? "demo" : "live" };
    case "PAYMENT_METHODS": return payments && { value: payments.methods.join(",") };
    case "PAYMENT_REFUNDS": return payments && { value: payments.refunds ? "true" : undefined };
    case "EMAIL_FROM": return email && { value: email.from };
    case "EMAIL_REPLY_TO": return email && { value: email.replyTo };
  }
  const secret = secrets && Object.hasOwn(secrets, name) ? secrets[name] : undefined;
  return secret && { value: openSecret(site, name, secret.cipher) };
}
