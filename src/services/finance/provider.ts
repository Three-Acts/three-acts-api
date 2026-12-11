export type HostedSessionRequest = {
  attemptId: string;
  siteKey: string;
  amountMinor: number;
  currency: string;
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

export interface HostedPaymentProvider {
  readonly credentialFingerprint: string;
  findSession(input: { attemptId: string; siteKey: string; createdAfter: number; createdBefore: number }): Promise<HostedSession | null>;
  start(input: HostedSessionRequest): Promise<HostedSession>;
  retrieve(reference: string): Promise<HostedSession>;
  verifyWebhook(raw: Buffer, signature: string): HostedSession | null;
}
