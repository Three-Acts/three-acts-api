import type { CmsRecordValue, ListColumnTone } from "./types.js";

/** The stored redemption key. Keep the database check in sellable_products.sql in sync. */
export function discountCodeKey(code: CmsRecordValue): string {
  return String(code ?? "").trim().toUpperCase();
}

/**
 * Where a discount code stands right now, from the fields checkout reads:
 * turned off, out of redemptions, not started, past its end, or live.
 * The order matches checkout's own refusals (inactive first, then the usage
 * limit, then the window), so the table never calls a code Active that
 * checkout would refuse.
 */
export type DiscountStatus = "paused" | "used_up" | "scheduled" | "ended" | "active";

export const discountStatusLabels: Record<DiscountStatus, string> = {
  active: "Active",
  scheduled: "Scheduled",
  ended: "Ended",
  paused: "Paused",
  used_up: "Used up"
};

export const discountStatusTones: Record<DiscountStatus, ListColumnTone> = {
  active: "success",
  scheduled: "pending",
  ended: "neutral",
  paused: "neutral",
  used_up: "attention"
};

/**
 * "10%" for percentage codes, "$30" for fixed codes in the shop's currency,
 * "—" for free shipping (it has no amount).
 */
export function formatDiscountAmount(values: Record<string, CmsRecordValue | undefined>, currency?: string): string {
  if (values.discountType === "free_shipping") return "—";
  const amount = Number(values.amount ?? 0);
  if (!Number.isFinite(amount)) return String(values.amount ?? "");
  if (values.discountType === "percentage") return `${new Intl.NumberFormat("en", { maximumFractionDigits: 2 }).format(amount)}%`;
  const fractionDigits = Number.isInteger(amount) ? 0 : 2;
  try {
    if (currency) return new Intl.NumberFormat("en", { style: "currency", currency, minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits }).format(amount);
  } catch {
    // Not a currency Intl knows: fall through to the plain amount.
  }
  return new Intl.NumberFormat("en", { minimumFractionDigits: fractionDigits, maximumFractionDigits: 2 }).format(amount);
}

function parseDate(value: CmsRecordValue | undefined): number | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export function discountStatus(values: Record<string, CmsRecordValue | undefined>, now: number = Date.now()): DiscountStatus {
  if (values.active !== true) return "paused";
  const usageLimit = Number(values.usageLimit ?? 0);
  const timesUsed = Number(values.timesUsed ?? 0);
  if (usageLimit > 0 && timesUsed >= usageLimit) return "used_up";
  const startsAt = parseDate(values.startsAt);
  if (startsAt !== undefined && now < startsAt) return "scheduled";
  const endsAt = parseDate(values.endsAt);
  if (endsAt !== undefined && now > endsAt) return "ended";
  return "active";
}
