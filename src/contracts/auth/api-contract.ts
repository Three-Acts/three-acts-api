import type { AuthScope, AuthUser, Session, SignInCredentials, SignUpInput } from "./models.js";
import type { Customer } from "../commerce/models.js";

/**
 * The API's auth routes are relative to the SDK transport's base URL.
 * The same path builders describe the shared HTTP contract.
 */
export const authApiPaths = {
  requestEditorReset: (): `/${string}` => "/auth/editor-recovery",
  resetEditorPassword: (): `/${string}` => "/auth/editor-password",
  resetPassword: (): `/${string}` => "/auth/password-reset",
  signUp: (): `/${string}` => "/auth/sign-up",
  signIn: (): `/${string}` => "/auth/sign-in",
  signOut: (): `/${string}` => "/auth/sign-out",
  session: (): `/${string}` => "/auth/session",
  account: (): `/${string}` => "/auth/account",
  training: (resource: TrainingResource) => `/auth/training/${encodeURIComponent(resource)}` as const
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

/** A single authorised, plain-text resource. Membership never becomes a session claim. */
export type TrainingResource = "lesson" | "guide";
export type TrainingResponse = { resource: TrainingResource; text: string };
