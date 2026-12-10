type NativeBootstrapResult = {
  status:
    | "disabled"
    | "enabled"
    | "existing"
    | "manual_required"
    | "paired"
    | "retrying"
    | "superseded";
  code?: string;
};

export function createNativeBootstrapController(params: {
  getPairing(): Promise<{
    relayUrl?: string;
    gatewayUrl?: string;
    token?: string;
    authVersion?: 2 | 3;
    rollbackAllowed?: boolean;
    accessMode?: "all" | "selected";
  } | null>;
  applyPairing(params: {
    pairing: import("./relay-core.js").BrowserRelayPairing;
    accessMode: "all" | "selected";
    source: "native" | "native-migration";
    expectedPairing?: { relayUrl: string; token: string };
    isCurrent(): boolean;
  }): Promise<{ ok?: boolean; existing?: boolean } | undefined>;
}): {
  attempt(options?: { refreshExisting?: boolean }): Promise<NativeBootstrapResult>;
  disableSynchronously(): Promise<void>;
  enable(options?: { attemptNow?: boolean }): Promise<NativeBootstrapResult>;
  status(): Promise<{ disabled: boolean; state: string; failureCode?: string }>;
};

export function inspectRelayHost(
  pairing: import("./relay-core.js").BrowserRelayPairing,
  target: import("./relay-core.js").RelayRollbackTarget,
): Promise<import("./relay-core.js").OlderRelayHostProof>;

export function requestRelayEnsure(relayPort: number): Promise<void>;

export function prepareRetiredCopilotState(): Promise<{ blocked: boolean }>;

export function discardRetiredCopilotState(): Promise<void>;
