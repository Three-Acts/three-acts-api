/**
 * The credentials of each hosted provider, by its registered ID. They belong
 * to one account, so a site takes all of them from Source or all of them from
 * the environment. Kept free of imports because settings are read everywhere.
 */
export const paymentCredentials = {
  stripe: ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]
} as const satisfies Record<string, readonly string[]>;

const groups: readonly (readonly string[])[] = Object.values(paymentCredentials);

export function credentialGroup(name: string): readonly string[] {
  return groups.find((group) => group.includes(name)) ?? [name];
}
