export const RETIRED_CHECKOUT_PRESSURE = 75;
export const RETIRED_CHECKOUT_YIELD = 76;
export const RETIRED_CHECKOUT_IN_USE = 77;
export const RETIRED_CHECKOUT_COMPLETE_WITH_PRESSURE = 78;
export const RETIRED_CHECKOUT_NESTED = 79;

export function checkoutIdentity(stat: { dev: bigint; ino: bigint }): string {
  return `${stat.dev}:${stat.ino}`;
}

export type RetiredCheckoutBacklog = {
  directories: number;
  directoriesComplete: boolean;
  bytes: number;
  bytesComplete: boolean;
};

const RETIRED_NAME =
  /^\.openclaw-(?:removing-(?:[a-zA-Z0-9_-]{1,128}\.)?|retired-)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export function isRetiredCheckoutName(name: string): boolean {
  return RETIRED_NAME.test(name);
}
