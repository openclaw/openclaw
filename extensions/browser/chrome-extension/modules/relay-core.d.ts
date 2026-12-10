// Types for the extension's pure-logic module (the runtime is plain ESM JS so
// it can load unbundled in Chrome). Kept in sync with relay-core.js.

export const OPENCLAW_TAB_GROUP_TITLE: string;
export const ACCESS_MODE_ALL: "all";
export const ACCESS_MODE_SELECTED: "selected";
export class RelayProtocolMinimumError extends Error {
  constructor();
}
export type BrowserRelayPairing = {
  relayUrl: string;
  token: string;
  gatewayUrl?: string;
  authVersion?: 2 | 3;
  listener?: import("./relay-listener.js").RelayListenerAudience;
  pairingSchemaVersion?: 1;
  owner?: string;
  browserProfile?: string;
  keyId?: string;
  localRelayPort?: number;
};
export function parsePairingString(
  raw: unknown,
): (BrowserRelayPairing & { authVersion: 2 | 3 }) | null;
export type RelayRollbackTarget = {
  snapshot: string;
  relayUrl: string;
  gatewayUrl: string;
  owner: string | null;
  browserProfile: string | null;
  keyId: string;
  listener: string | null;
  localRelayPort: number | null;
  authVersion: 2 | 3;
};
export type OlderRelayHostProof = {
  snapshot: string;
  authVersion: 2;
  supportsV3: false;
  instanceId: string;
};
export function createPairingConfigStore(options?: {
  inspectRelayHost?(pairing: BrowserRelayPairing, target: RelayRollbackTarget): Promise<unknown>;
}): {
  readonly invalidationRevision: number;
  read(): Promise<{
    relayUrl: string;
    token: string;
    gatewayUrl: string;
    listener?: import("./relay-listener.js").RelayListenerAudience;
    authVersion?: 2 | 3;
    rollbackAllowed?: boolean;
    rollbackTarget?: RelayRollbackTarget;
    rollbackExpiresAt?: number;
    accessMode: "all" | "selected";
    groupColor: string;
    pairingStatusHint: string;
  }>;
  save(
    pairing: BrowserRelayPairing,
    groupColor: string,
    accessMode?: "all" | "selected",
    migratedFrom?: Pick<BrowserRelayPairing, "relayUrl" | "token">,
  ): Promise<void>;
  confirmAuthenticated(pairing: {
    relayUrl: string;
    token: string;
    authVersion: 2 | 3;
    listener?: import("./relay-listener.js").RelayListenerAudience;
  }): Promise<boolean>;
  refresh(pairingString: string): Promise<void>;
  allowRollback(expectedSnapshot: string): Promise<void>;
  verifyRollback(expectedSnapshot: string): Promise<string | false>;
  revokeRollback(expectedSnapshot: string): Promise<void>;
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
