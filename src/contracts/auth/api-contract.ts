import type { AuthScope, AuthUser, Session, SignInCredentials, SignUpInput } from "./models.js";
import type { Customer } from "../commerce/models.js";

/**
 * The API's auth routes are relative to the SDK transport's base URL.
 * The same path builders describe the shared HTTP contract.
 */
export const authApiPaths = {
  resetPassword: (): `/${string}` => "/auth/password-reset",
  signUp: (): `/${string}` => "/auth/sign-up",
  signIn: (): `/${string}` => "/auth/sign-in",
  signOut: (): `/${string}` => "/auth/sign-out",
  session: (): `/${string}` => "/auth/session",
  account: (): `/${string}` => "/auth/account"
} as const;

export type SignInRequest = SignInCredentials & {
  /** Which realm to authenticate against; the API defaults this to "shop". */
  scope?: AuthScope;
};
export type SignInResponse = Session;

export type SignUpRequest = SignUpInput;
export type SignUpResponse = Session;

export type SessionResponse = { user: AuthUser | null };

export type UpdateAccountRequest = Partial<{
  name: string;
  phone: string;
  address: string;
  city: string;
  postalCode: string;
  country: string;
  marketingOptIn: boolean;
}>;

export type AccountResponse = { customer: Customer };
