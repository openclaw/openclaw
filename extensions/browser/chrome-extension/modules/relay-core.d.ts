// Types for the extension's pure-logic module (the runtime is plain ESM JS so
// it can load unbundled in Chrome). Kept in sync with relay-core.js.

export const OPENCLAW_TAB_GROUP_TITLE: string;
export const ACCESS_MODE_ALL: "all";
export const ACCESS_MODE_SELECTED: "selected";
export type BrowserRelayPairing = {
  relayUrl: string;
  token: string;
  gatewayUrl?: string;
  listener?: import("./relay-auth-v2-crypto.js").RelayListenerAudience;
  localRelayPort?: number;
};
export function parsePairingString(raw: unknown): BrowserRelayPairing | null;
export function createPairingConfigStore(): {
  readonly invalidationRevision: number;
  read(): Promise<{
    relayUrl: string;
    token: string;
    gatewayUrl: string;
    authVersion?: 2 | 3;
    listener?: import("./relay-auth-v2-crypto.js").RelayListenerAudience;
    accessMode: "all" | "selected";
    groupColor: string;
    pairingStatusHint: string;
  }>;
  save(
    pairing: BrowserRelayPairing,
    groupColor: string,
    accessMode?: "all" | "selected",
  ): Promise<void>;
  setAccessMode(accessMode: unknown): Promise<"all" | "selected">;
  clear(): Promise<void>;
};

export function isLoopbackHost(hostname: string): boolean;
export function directLoopbackRelayPort(raw: unknown): number | null;

export function reconnectDelayMs(attempt: number): number;

export function toRelayTabInfo(tab: {
  id: number;
  url?: string;
  title?: string;
  active?: boolean;
}): { tabId: number; url: string; title: string; active: boolean };
