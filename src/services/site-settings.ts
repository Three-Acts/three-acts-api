import type { SiteConfig } from "../domains/agency/site-config.js";
import { credentialGroup } from "./finance/credentials.js";
import { openSecret } from "./site-secrets.js";

/**
 * Whether Source holds this credential. `missing` means Source holds another
 * credential of the same account, so the environment must not supply this one.
 */
export function storedCredential(config: SiteConfig | undefined, name: string): "stored" | "missing" | undefined {
  const has = (candidate: string) => config?.secrets !== undefined && Object.hasOwn(config.secrets, candidate);
  if (has(name)) return "stored";
  return credentialGroup(name).some(has) ? "missing" : undefined;
}

/**
 * A setting saved in Source, by its environment name. `undefined` means the
 * section isn't stored, so the environment applies. A stored section answers
 * for all of its names, even with no value, so the two are never mixed. The
 * credentials of one provider follow the same rule.
 */
export function storedSetting(config: SiteConfig | undefined, site: string, name: string): { value: string | undefined } | undefined {
  if (!config) return;
  const { shop, payments, email } = config;
  switch (name) {
    case "SHOP_PRICING": return shop && { value: JSON.stringify(shop) };
    case "PAYMENT_PROVIDER": return payments && { value: payments.provider };
    case "PAYMENT_MODE": return payments && { value: payments.mode === "test" ? "demo" : "live" };
    case "PAYMENT_METHODS": return payments && { value: payments.methods.join(",") };
    case "PAYMENT_REFUNDS": return payments && { value: payments.refunds ? "true" : undefined };
    case "EMAIL_FROM": return email && { value: email.from };
    case "EMAIL_REPLY_TO": return email && { value: email.replyTo };
  }
  const credential = storedCredential(config, name);
  if (credential === "missing") return { value: undefined };
  return credential && { value: openSecret(site, name, config.secrets![name].cipher) };
}
