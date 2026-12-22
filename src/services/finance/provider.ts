import type { PaymentMethod } from "../../contracts/commerce/models.js";

export type HostedSessionRequest = {
  attemptId: string;
  siteKey: string;
  amountMinor: number;
  currency: string;
  paymentMethod: PaymentMethod;
  email: string;
  successUrl: string;
  cancelUrl: string;
  expiresAt: number;
};

export type HostedSession = {
  attemptId: string;
  siteKey: string;
  reference: string;
  amountMinor: number;
  currency: string;
  status: "pending" | "paid" | "failed" | "expired";
  redirectUrl?: string;
};

/** Refund facts accompany a verified original payment, never a new checkout. */
export type VerifiedRefund = {
  reference: string;
  amountMinor: number;
  status: "succeeded" | "failed" | "canceled";
};

export type VerifiedEvent = HostedSession & { refund?: VerifiedRefund };

/** A site-bound adapter. No credentials or raw provider responses cross the API. */
export interface HostedPaymentProvider {
  readonly id: string;
  readonly mode: "live" | "demo";
  readonly methods: readonly PaymentMethod[];
  readonly credentialFingerprint: string;
  acceptsAmount(currency: string, amountMinor: number): boolean;
  /** Optional display hint for a rejected total. Eligibility stays with acceptsAmount. */
  minimumAmountMinor?(currency: string): number | undefined;
  validReference(reference: string): boolean;
  /** Return null only for definitive absence. Throw on incomplete or inconclusive evidence. */
  findSession(input: { attemptId: string; siteKey: string; createdAfter: number; createdBefore: number }): Promise<HostedSession | null>;
  start(input: HostedSessionRequest): Promise<HostedSession>;
  retrieve(reference: string): Promise<HostedSession>;
  verifyWebhook(raw: Buffer, signature: string): VerifiedEvent | null | Promise<VerifiedEvent | null>;
}

/** What an administrator needs to configure the provider in Source. */
export type HostedProviderCatalog = {
  label: string;
  credentials: readonly { name: string; label: string }[];
  methods: readonly { id: PaymentMethod; label: string }[];
  /** Uppercase ISO codes. */
  currencies: readonly string[];
};

export type HostedProviderRegistration = {
  id: string;
  /** Without completed sandbox acceptance, the registry refuses live mode. */
  status?: "sandbox-only";
  /** Omit to keep the provider out of Source. */
  catalog?: HostedProviderCatalog;
  credentialKeys: readonly string[];
  create(read: (key: string) => string | undefined): HostedPaymentProvider;
};
