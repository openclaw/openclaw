export type BrowserRelayClientReceipt = {
  repository: string;
  tag: string;
  releaseId: number;
  assetId: number;
  assetName: string;
  digest: string;
  availableAt: string;
};
export type BrowserRelayAuthRecord = {
  schema: "openclaw.browser-relay-auth-release.v1";
  phase: "grace" | "strict";
  clients: { extension: BrowserRelayClientReceipt; mcporter: BrowserRelayClientReceipt };
  clientsAvailableAt: string;
  v2ExpiresAt: string;
};
export type BrowserRelayAuthSelection = {
  phase: "grace" | "strict";
  extensionTag: string;
  mcporterTag: string;
  v2ExpiresAt: string;
};
export const BROWSER_RELAY_AUTH_RECORD_SCHEMA: BrowserRelayAuthRecord["schema"];
export const BROWSER_RELAY_AUTH_ROLLOUT_PATH: string;
export function validateBrowserRelayAuthRecord(value: unknown): BrowserRelayAuthRecord;
export function browserRelayAuthRecordJson(value: unknown): string;
export function validateBrowserRelayAuthSelection(value: unknown): BrowserRelayAuthSelection;
export function browserRelayPublicReceiptRequests(
  selection: BrowserRelayAuthSelection,
): Array<{ kind: "extension" | "mcporter"; args: string[] }>;
export function produceBrowserRelayAuthRecord(
  selection: BrowserRelayAuthSelection,
  runGh: (args: string[]) => string,
  now?: number,
): BrowserRelayAuthRecord;
