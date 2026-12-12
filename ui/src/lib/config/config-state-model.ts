import {
  asNullableRecord as asConfigRecord,
  isRecord,
} from "@openclaw/normalization-core/record-coerce";
import type { Result } from "@openclaw/normalization-core/result";
import { createDeferredCore, type Deferred } from "../../../../src/shared/deferred.js";
import type { GatewayBrowserClient, GatewayHelloOk } from "../../api/gateway.ts";
import type { ConfigSnapshot, ConfigUiHints } from "../../api/types.ts";
import type { ApplicationGatewayPhase } from "../../app/gateway.ts";
import { normalizeAgentId } from "../sessions/session-key.ts";

export type ConfigAutoSaveStatus =
  | "idle"
  | "saving"
  | "saved"
  | "deferred"
  | "rejected"
  | "error"
  /** The field reported an unacknowledged write; only recovery controls remain. */
  | "unconfirmed"
  | "conflict"
  | "paused";

export type ConfigSaveFailureStatus = "error" | "rejected" | "recovery" | "deferred";

export function isConfigSaveFailureStatus(
  state: string | undefined,
): state is ConfigSaveFailureStatus {
  return state === "error" || state === "rejected" || state === "recovery" || state === "deferred";
}

type RuntimeConfigGatewaySnapshot = {
  client: GatewayBrowserClient | null;
  phase: ApplicationGatewayPhase;
  sessionKey: string;
  hello?: GatewayHelloOk | null;
  pluginCapabilities?: { generation?: number } | null;
};

const initialConfigValue = <T>(value: T): T => value;

export function createInitialConfigState(
  snapshot?: Partial<RuntimeConfigGatewaySnapshot>,
  getBootstrapConfig?: () => Record<string, unknown> | null,
) {
  return {
    get bootstrapConfig() {
      return getBootstrapConfig?.() ?? null;
    },
    client: snapshot?.client ?? null,
    connected: snapshot?.phase === "connected",
    applySessionKey: snapshot?.sessionKey ?? "main",
    configLoading: false,
    configReadFailed: false,
    configRaw: "{\n}\n",
    configRawOriginal: "",
    configRawOriginalParsed: initialConfigValue<Record<string, unknown> | null>(null),
    configRawOriginalParsePending: initialConfigValue<Promise<void> | null>(null),
    configValid: initialConfigValue<boolean | null>(null),
    configIssues: initialConfigValue<unknown[]>([]),
    configSaving: false,
    configApplying: false,
    configAutoSaveStatus: initialConfigValue<ConfigAutoSaveStatus>("idle"),
    /** A form autosave waits on its debounce or behind another write. */
    configAutoSaveScheduled: false,
    configRecoveryError: initialConfigValue<string | null>(null),
    configNeedsApply: false,
    configApplyPromptHeld: false,
    configApplyPromptAfter: 0,
    configSaveReceipts: 0,
    configSavedNotice: false,
    configSnapshot: initialConfigValue<ConfigSnapshot | null>(null),
    configDraftBaseHash: initialConfigValue<string | null>(null),
    configSchema: initialConfigValue<unknown>(null),
    configSchemaVersion: initialConfigValue<string | null>(null),
    configSchemaLoading: false,
    configUiHints: initialConfigValue<ConfigUiHints>({}),
    configForm: initialConfigValue<Record<string, unknown> | null>(null),
    configFormOriginal: initialConfigValue<Record<string, unknown> | null>(null),
    configFormDirty: false,
    configFormMode: initialConfigValue<"form" | "raw">("form"),
    lastError: initialConfigValue<string | null>(null),
  };
}

type ProducedRuntimeConfigState = ReturnType<typeof createInitialConfigState>;
export type RuntimeConfigState = Omit<
  ProducedRuntimeConfigState,
  "configDraftBaseHash" | "bootstrapConfig"
> &
  Partial<Pick<ProducedRuntimeConfigState, "configDraftBaseHash" | "bootstrapConfig">> & {
    chatError?: string | null;
  };

// The Gateway applies most writes itself within moments of accepting them.
const CONFIG_APPLY_PROMPT_GRACE_MS = 2_000;

/** A write is saved but not yet applied; only a later read can say it needs an Apply. */
export function markConfigAwaitingApply(state: RuntimeConfigState) {
  state.configNeedsApply = true;
  state.configApplyPromptAfter = Date.now() + CONFIG_APPLY_PROMPT_GRACE_MS;
  // A Gateway that doesn't report applied revisions never sends that read.
  state.configApplyPromptHeld = state.configSnapshot?.appliedConfigHash !== undefined;
}

const requestVersionsByState = new WeakMap<RuntimeConfigState, number>();
const connectionEpochsByState = new WeakMap<object, number>();
const staleConfigSnapshots = new WeakSet<object>();
export type ConfigReadResult = Result<void, string> & { denied?: boolean };

export type ConfigRead = {
  version: number;
  client: GatewayBrowserClient;
  connectionEpoch: number;
  completion: Deferred<ConfigReadResult>;
  invalidated: Deferred<ConfigReadResult>;
  settled: Promise<ConfigReadResult>;
};
const configReadsByState = new WeakMap<object, ConfigRead>();

function invalidateConfigRead(state: object): void {
  const read = configReadsByState.get(state);
  configReadsByState.delete(state);
  read?.invalidated.resolve({ ok: false, error: "The configuration refresh was superseded." });
}

export function currentConfigRead(state: RuntimeConfigState): ConfigRead | undefined {
  return configReadsByState.get(state);
}

export function beginConfigRead(
  state: RuntimeConfigState,
  client: GatewayBrowserClient,
): ConfigRead {
  const completion = createDeferredCore<ConfigReadResult>();
  const invalidated = createDeferredCore<ConfigReadResult>();
  const read: ConfigRead = {
    version: nextRequestVersion(state),
    client,
    connectionEpoch: currentConfigConnectionEpoch(state),
    completion,
    invalidated,
    // Share the race: per-view races retain disposed views on the losing promise.
    settled: Promise.race([completion.promise, invalidated.promise]),
  };
  // Register before request dispatch can synchronously start a successor read.
  configReadsByState.set(state, read);
  return read;
}

export type RuntimeConfigGateway = {
  readonly snapshot: RuntimeConfigGatewaySnapshot;
  subscribe: (listener: (snapshot: RuntimeConfigGatewaySnapshot) => void) => () => void;
};

export type LoadConfigOptions = {
  preservePendingChanges?: boolean;
  discardPendingChanges?: boolean;
};

export type ConfigGatewayClient = {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
};

export function nextRequestVersion(state: RuntimeConfigState): number {
  invalidateConfigRead(state);
  const next = (requestVersionsByState.get(state) ?? 0) + 1;
  requestVersionsByState.set(state, next);
  return next;
}

export function clearConfigRequestVersions(state: RuntimeConfigState): void {
  invalidateConfigRead(state);
  requestVersionsByState.delete(state);
}

export function currentConfigConnectionEpoch(state: object): number {
  return connectionEpochsByState.get(state) ?? 0;
}

export function setConfigSnapshot(state: RuntimeConfigState, snapshot: ConfigSnapshot): void {
  state.configSnapshot = snapshot;
  staleConfigSnapshots.delete(state);
}

export function invalidateConfigConnection(state: object): void {
  staleConfigSnapshots.add(state);
  invalidateConfigRead(state);
  connectionEpochsByState.set(state, currentConfigConnectionEpoch(state) + 1);
}

export function isCurrentConfigConnection(
  state: { client: ConfigGatewayClient | null; connected: boolean },
  client: ConfigGatewayClient,
  connectionEpoch: number,
): boolean {
  return (
    state.connected &&
    state.client === client &&
    currentConfigConnectionEpoch(state) === connectionEpoch
  );
}

export function isCurrentRequest(
  state: RuntimeConfigState,
  version: number,
  client: GatewayBrowserClient,
  connectionEpoch: number,
): boolean {
  return (
    isCurrentConfigConnection(state, client, connectionEpoch) &&
    requestVersionsByState.get(state) === version
  );
}

export function resolveEditableSnapshotConfig(
  snapshot: ConfigSnapshot | null | undefined,
): Record<string, unknown> | null {
  return (
    asConfigRecord(snapshot?.sourceConfig) ??
    asConfigRecord(snapshot?.resolved) ??
    asConfigRecord(snapshot?.config)
  );
}

export function currentConfigObject(
  state: Pick<RuntimeConfigState, "configForm" | "configSnapshot">,
): Record<string, unknown> | null {
  return !staleConfigSnapshots.has(state)
    ? (state.configForm ?? resolveEditableSnapshotConfig(state.configSnapshot))
    : null;
}

export function currentSavedConfig(state: RuntimeConfigState): Record<string, unknown> | null {
  return !staleConfigSnapshots.has(state) ? asConfigRecord(state.configSnapshot?.config) : null;
}

/** Read-only display facts cannot become an editor's base or write revision. */
export function currentDisplayConfig(state: RuntimeConfigState): Record<string, unknown> | null {
  return currentSavedConfig(state) ?? state.bootstrapConfig ?? null;
}

export function currentDisplayRuntimeConfig(
  state: RuntimeConfigState,
): Record<string, unknown> | null {
  return (
    (!staleConfigSnapshots.has(state) ? state.configSnapshot?.runtimeConfig : null) ??
    state.bootstrapConfig ??
    null
  );
}

/** Speech's full-read fallback also accepts config-only snapshots. */
export function currentDisplaySpeechConfig(
  state: RuntimeConfigState,
): Record<string, unknown> | null {
  const snapshot = !staleConfigSnapshots.has(state) ? state.configSnapshot : null;
  return snapshot?.runtimeConfig ?? snapshot?.config ?? state.bootstrapConfig ?? null;
}
export type AgentConfigEntryTarget = {
  path: ["agents", "entries", string];
  entry: Record<string, unknown>;
};

const AGENT_CONFIG_ENTRY_ID_PATTERN = /^[a-z0-9_][a-z0-9_-]{0,63}$/i;
const BLOCKED_AGENT_CONFIG_ENTRY_IDS = new Set(["__proto__", "prototype", "constructor"]);

function normalizeAgentConfigEntryId(agentId: string): string | null {
  const trimmedAgentId = agentId.trim();
  if (!AGENT_CONFIG_ENTRY_ID_PATTERN.test(trimmedAgentId)) {
    return null;
  }
  const normalizedAgentId = normalizeAgentId(trimmedAgentId);
  return BLOCKED_AGENT_CONFIG_ENTRY_IDS.has(normalizedAgentId) ? null : normalizedAgentId;
}

export function resolveAgentConfigEntryTarget(
  config: Record<string, unknown> | null,
  agentId: string,
): AgentConfigEntryTarget | null {
  const normalizedAgentId = normalizeAgentConfigEntryId(agentId);
  if (!normalizedAgentId) {
    return null;
  }
  const agents = asConfigRecord(config?.agents);
  const entries = asConfigRecord(agents?.entries);
  const authoredAgentId = Object.keys(entries ?? {}).find(
    (candidate) =>
      AGENT_CONFIG_ENTRY_ID_PATTERN.test(candidate) &&
      normalizeAgentId(candidate) === normalizedAgentId,
  );
  const entry = authoredAgentId ? entries?.[authoredAgentId] : undefined;
  if (!authoredAgentId || !isRecord(entry)) {
    return null;
  }
  return {
    path: ["agents", "entries", authoredAgentId],
    entry,
  };
}

export function agentConfigEntry(
  state: RuntimeConfigState,
  agentId: string,
  options: { ensure?: boolean } = {},
): AgentConfigEntryTarget | null {
  const normalizedAgentId = normalizeAgentConfigEntryId(agentId);
  if (!normalizedAgentId) {
    return null;
  }
  const source = state.configForm ?? resolveEditableSnapshotConfig(state.configSnapshot);
  const existing = resolveAgentConfigEntryTarget(source, normalizedAgentId);
  if (existing) {
    return existing;
  }
  if (!options.ensure) {
    return null;
  }
  return { path: ["agents", "entries", normalizedAgentId], entry: {} };
}
