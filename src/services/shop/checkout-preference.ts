import type { CheckoutRequest } from "../../contracts/commerce/api-contract.js";
import type { AuthUser } from "../../domains/auth/index.js";

/** Older clients send a default boolean on every checkout. Only an explicit
 * edit can change the active shopper's own profile, including opting out. */
export function checkoutPreference(
  request: CheckoutRequest,
  user: AuthUser | null
): Pick<CheckoutRequest, "marketingOptIn"> {
  if (user?.scope === "shop" && user.customerId && request.marketingOptInChanged === true &&
      typeof request.marketingOptIn === "boolean") {
    return { marketingOptIn: request.marketingOptIn };
  }
  return {};
}
