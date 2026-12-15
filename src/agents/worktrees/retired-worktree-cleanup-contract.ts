export const RETIRED_CHECKOUT_PRESSURE = 75;
export const RETIRED_CHECKOUT_YIELD = 76;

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
