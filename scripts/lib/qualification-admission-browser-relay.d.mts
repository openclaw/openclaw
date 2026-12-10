import type { BrowserRelayAuthRecord } from "../release-plan-contract.mjs";
export type BrowserRelayAvailability = {
  observedAt: string;
  extension: BrowserRelayAuthRecord["extension"] & { id: string; manifestSha256: string };
  mcporter: BrowserRelayAuthRecord["mcporter"] & { name: "mcporter" };
};
export const BROWSER_RELAY_STORE_ID: string;
export function validateBrowserRelayAvailability(
  record: BrowserRelayAuthRecord,
  observation: unknown,
): BrowserRelayAvailability;
export function observeBrowserRelayAvailability(
  record: BrowserRelayAuthRecord,
  options?: { fetchImpl?: typeof fetch },
): Promise<Omit<BrowserRelayAvailability, "observedAt">>;
