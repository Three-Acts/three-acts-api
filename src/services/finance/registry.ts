import type { PaymentMethod } from "../../contracts/commerce/models.js";
import { ApiError } from "../http.js";
import { currentSite, isHosted, workspaceEnv } from "../workspaces.js";
import type { HostedPaymentProvider, HostedProviderRegistration } from "./provider.js";
import { stripeRegistration } from "./stripe.js";

/** Static allowlist. The deployment controls the code, each site selects a registration. */
export function createProviderRegistry(entries: readonly HostedProviderRegistration[]) {
  const registrations = new Map<string, HostedProviderRegistration>();
  for (const entry of entries) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(entry.id) || entry.id === "mock" || registrations.has(entry.id)) {
      throw new Error("Use a unique hosted payment provider identifier.");
    }
    registrations.set(entry.id, entry);
  }

  /** Hosted production runs test payments only when an agency admin saved that choice in Source. */
  function demoAllowed(read: (key: string) => string | undefined): boolean {
    return !isHosted() || process.env.VERCEL_ENV === "preview" ||
      (read === workspaceEnv && currentSite()?.config?.payments?.mode === "test");
  }

  return {
    ids: [...registrations.keys()],
    get: (id: string) => registrations.get(id),
    catalog: entries.flatMap(({ id, status, catalog }) => catalog ? [{ id, ...(status ? { status } : {}), ...catalog }] : []),
    credentialKeys: entries.flatMap((entry) => entry.credentialKeys),
    resolve(name: string | undefined, read = workspaceEnv): HostedPaymentProvider {
      const entry = name && registrations.get(name);
      if (!entry) throw new ApiError(503, "payment_unconfigured", "The configured payment provider is unavailable.");
      const mode = read("PAYMENT_MODE") ?? (isHosted() ? "live" : "demo");
      const provider = entry.create(read);
      if (entry.status === "sandbox-only" && (mode === "live" || provider.mode === "live")) {
        throw new ApiError(503, "payment_mode_invalid", "This payment provider is available in test mode only.");
      }
      if (provider.id !== name || provider.mode !== mode ||
          (provider.mode !== "live" && (mode !== "demo" || !demoAllowed(read)))) {
        throw new ApiError(503, "payment_mode_invalid", "Check the provider key and site payment mode.");
      }
      return provider;
    }
  };
}

export const hostedProviders = createProviderRegistry([stripeRegistration]);

/** Operators may narrow and reorder the adapter's supported methods for this site. */
export function sitePaymentMethods(provider: HostedPaymentProvider, configured = workspaceEnv("PAYMENT_METHODS")) {
  const methods = configured === undefined ? [...provider.methods] : configured.split(",").map((value) => value.trim());
  if (!methods.length || new Set(methods).size !== methods.length ||
      !methods.every((method): method is PaymentMethod => provider.methods.some((candidate) => candidate === method))) {
    throw new ApiError(503, "payment_methods_invalid", "Check the payment methods configured for this site.");
  }
  return methods;
}
