import { randomUUID } from "node:crypto";
import type { OrderPaymentStatus, PaymentMethod } from "../../domains/ecommerce/index.js";
import { ApiError } from "../http.js";
import { isHosted, workspaceEnv } from "../workspaces.js";

export type ChargeInput = {
  amount: number;
  currency: string;
  method: PaymentMethod;
  orderNumber: string;
  customerEmail: string;
};

export type ChargeResult = {
  paymentStatus: OrderPaymentStatus;
  /** Provider-side reference for the charge, when one exists. */
  reference?: string;
};

/** In-process payment simulator used by legacy checkout and fixtures. */
export interface PaymentProvider {
  readonly name: string;
  charge(input: ChargeInput): Promise<ChargeResult>;
}

/**
 * Local dev / demo provider: never talks to a real processor. `card`,
 * `apple_pay`, `paypal` and `gift_card` settle immediately ("paid", with a
 * fake `mock_<random>` reference); `eft` comes back "awaiting" — instant EFT
 * confirmations arrive asynchronously in real life, mirrored by the seed data
 * (a chunk of pending EFT orders sit "awaiting").
 */
export class MockPaymentProvider implements PaymentProvider {
  readonly name = "mock";

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (input.method === "eft") {
      return { paymentStatus: "awaiting" };
    }
    return { paymentStatus: "paid", reference: `mock_${randomUUID().replace(/-/g, "").slice(0, 16)}` };
  }
}

/** Local checkout defaults to simulation; hosted demo sites opt in explicitly. */
export function getPaymentProvider(): PaymentProvider {
  const configured = workspaceEnv("PAYMENT_PROVIDER") ?? (isHosted() ? undefined : "mock");
  if (configured !== "mock" || (isHosted() && !(process.env.VERCEL_ENV === "preview" && workspaceEnv("PAYMENT_MODE") === "demo")) || workspaceEnv("PAYMENT_MODE") === "live") {
    throw new ApiError(503, "payment_unconfigured", "The legacy checkout payment provider is not configured for this site.");
  }
  return new MockPaymentProvider();
}
