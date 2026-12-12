import type {
  AcpElicitationHandler,
  AcpRuntime,
  AcpRuntimeCapabilities,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimePromptMode,
  AcpRuntimeSessionMode,
  AcpRuntimeStatus,
  AcpRuntimeTurnAttachment,
} from "@openclaw/acp-core/runtime/types";
import type {
  SessionAcpIdentity,
  AcpSessionRuntimeOptions,
  SessionAcpMeta,
  SessionEntry,
} from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { AcpRuntimeError } from "../runtime/errors.js";
import {
  getAcpRuntimeBackend,
  requireAcpRuntimeBackend,
  resolveAcpRuntimeBackendOwner,
} from "../runtime/registry.js";
import type {
  AcpSessionControlBinding,
  AcpSessionControlConstraint,
  AcpSessionRuntimeLocator,
} from "../runtime/session-meta-control.types.js";
import {
  listAcpSessionEntries,
  readAcpSessionEntry,
  readAcpSessionEntryAsync,
  prepareAcpSessionControlRead,
  upsertAcpSessionMeta,
  upsertAcpSessionMetaForControl,
} from "../runtime/session-meta.js";
import type { AcpTurnApprovalBinder } from "../turn-approvals.js";
import type { AcpTurnToolLoopbackBinder } from "../turn-tool-loopback.js";

export type AcpSessionTarget = { agentId: string; sessionKey: string };

/** Result of resolving persisted ACP metadata for a session key. */
export type AcpSessionResolution =
  | {
      kind: "none";
      sessionKey: string;
      agentId?: string;
    }
  | {
      kind: "stale";
      sessionKey: string;
      agentId: string;
      error: AcpRuntimeError;
    }
  | {
      kind: "ready";
      sessionKey: string;
      agentId: string;
      meta: SessionAcpMeta;
      entry?: SessionEntry;
    };

/** Input required to create or resume an ACP runtime session. */
export type AcpInitializeSessionInput = {
  /** Ephemeral source authority; rechecked after queued work and before publication. */
  assertActive?: () => void;
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
  agent: string;
  mode: AcpRuntimeSessionMode;
  resumeSessionId?: string;
  /** Re-read caller-owned resume authority after preparation and return its synchronous initialization guard. */
  revalidateResume?: () => Promise<() => void>;
  runtimeOptions?: Partial<AcpSessionRuntimeOptions>;
  modelExplicit?: boolean;
  thinkingExplicit?: boolean;
  cwd?: string;
  backendId?: string;
};

export type AcpTurnAttachment = AcpRuntimeTurnAttachment;

/** Input for one ACP prompt turn routed through the manager. */
export type AcpRunTurnInput = {
  /** Private admitted execution context supplied by the owning host ingress. */
  admittedRunContext: import("../../agents/admitted-run-context.js").AdmittedRunContext;
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
  provenance: "human" | "agent" | "system";
  text: string;
  attachments?: AcpTurnAttachment[];
  mode: AcpRuntimePromptMode;
  requestId: string;
  signal?: AbortSignal;
  onElicitation?: AcpElicitationHandler;
  approvals?: AcpTurnApprovalBinder;
  toolLoopback?: AcpTurnToolLoopbackBinder;
  /** Throwable host admission fence immediately before runtime prompt submission. */
  onBeforePrompt?: () => Promise<void> | void;
  onLifecycle?: (event: AcpTurnLifecycleEvent) => Promise<void> | void;
  onEvent?: (event: AcpRuntimeEvent) => Promise<void> | void;
};

type AcpTurnLifecycleEvent = {
  type: "prompt_submitted";
  at: number;
};

/** Input for cancelling captured ACP invocations or an idle persistent runtime. */
export type AcpCancelSessionInput = {
  assertActive?: () => void;
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
  reason?: string;
  expectedRunId?: string;
  expectedInstanceId?: string;
  expectedOwnerKey?: string;
};

/** Input for closing, resetting, or cleaning up an ACP session. */
export type AcpCloseSessionInput = {
  expectedControlBinding?: AcpSessionControlBinding;
  /** Source authority for new backend effects, independent of accepted-write settlement. */
  assertActive?: () => void;
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
  reason: string;
  discardPersistentState?: boolean;
  clearMeta?: boolean;
  allowBackendUnavailable?: boolean;
  requireAcpSession?: boolean;
};

export type AcpCloseSessionResult = {
  runtimeClosed: boolean;
  runtimeNotice?: string;
  metaCleared: boolean;
};

/** User-facing session status assembled from persisted metadata and runtime status. */
export type AcpSessionStatus = {
  sessionKey: string;
  agentId?: string;
  backend: string;
  agent: string;
  identity?: SessionAcpIdentity;
  state: SessionAcpMeta["state"];
  mode: AcpRuntimeSessionMode;
  runtimeOptions: AcpSessionRuntimeOptions;
  capabilities: AcpRuntimeCapabilities;
  runtimeStatus?: AcpRuntimeStatus;
  lastActivityAt: number;
  lastError?: string;
};

/** Process-local ACP manager counters exposed for diagnostics. */
export type AcpManagerObservabilitySnapshot = {
  runtimeCache: {
    activeSessions: number;
    idleTtlMs: number;
    evictedTotal: number;
    lastEvictedAt?: number;
  };
  turns: {
    active: number;
    queueDepth: number;
    completed: number;
    failed: number;
    averageLatencyMs: number;
    maxLatencyMs: number;
  };
  errorsByCode: Record<string, number>;
};

export type AcpStartupIdentityReconcileResult = {
  checked: number;
  resolved: number;
  failed: number;
};

export type ActiveTurnState = {
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  abortController: AbortController;
  cancelPromise?: Promise<void>;
};

export type TurnLatencyStats = {
  completed: number;
  failed: number;
  totalMs: number;
  maxMs: number;
};

export type AcpSessionManagerDeps = {
  listAcpSessions: typeof listAcpSessionEntries;
  loadSessionEntry: typeof readAcpSessionEntry;
  loadSessionEntryAsync: (
    params: Parameters<typeof readAcpSessionEntryAsync>[0],
  ) => ReturnType<typeof readAcpSessionEntryAsync>;
  prepareSessionControlRead: typeof prepareAcpSessionControlRead;
  upsertSessionMeta: (
    params: Parameters<typeof upsertAcpSessionMeta>[0],
  ) => ReturnType<typeof upsertAcpSessionMeta>;
  upsertSessionMetaForControl: typeof upsertAcpSessionMetaForControl;
  getRuntimeBackend: typeof getAcpRuntimeBackend;
  requireRuntimeBackend: typeof requireAcpRuntimeBackend;
  resolveRuntimeBackendOwner: typeof resolveAcpRuntimeBackendOwner;
};

export type WriteManagerSessionMeta = (params: {
  acpControl?: AcpSessionControlConstraint;
  expectedControlBinding?: AcpSessionControlBinding;
  assertCommitAllowed?: () => void;
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  mutate: (
    current: SessionAcpMeta | undefined,
    entry: SessionEntry | undefined,
  ) => SessionAcpMeta | null | undefined;
  isCurrentActor?: () => boolean;
  failOnError?: boolean;
  skipMaintenance?: boolean;
  takeCacheOwnership?: boolean;
}) => Promise<SessionEntry | null>;

export type ResolveManagerSessionAsync = (params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  assertCurrent?: () => void;
}) => Promise<AcpSessionResolution>;

export type EnsureManagerRuntimeHandle = (params: {
  assertMetadataCommitAllowed?: (expectedLocator: AcpSessionRuntimeLocator) => void;
  readAcpControl?: () => AcpSessionControlConstraint | undefined;
  assertActive?: () => void;
  expectedControlBinding?: AcpSessionControlBinding;
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  meta: SessionAcpMeta;
  selectedBackend?: string;
  resolveCurrentRecord?: boolean;
  isCurrentActor?: () => boolean;
}) => Promise<{
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  meta: SessionAcpMeta;
  ownerPluginId?: string;
  agent?: string;
}>;

export type RevalidateManagerSessionControl = (
  phase?: "publication",
) => void | AcpSessionControlConstraint | Promise<void | AcpSessionControlConstraint>;

export type ReconcileManagerRuntimeSessionIdentifiers = (params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  runtime: AcpRuntime;
  handle: AcpRuntimeHandle;
  meta: SessionAcpMeta;
  runtimeStatus?: AcpRuntimeStatus;
  failOnStatusError: boolean;
  isCurrentActor?: () => boolean;
  assertCurrent?: () => void;
  revalidateControl?: RevalidateManagerSessionControl;
}) => Promise<{
  handle: AcpRuntimeHandle;
  meta: SessionAcpMeta;
  runtimeStatus?: AcpRuntimeStatus;
}>;

export type SetManagerSessionState = (params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  state: SessionAcpMeta["state"];
  lastError?: string;
  clearLastError?: boolean;
  isCurrentActor?: () => boolean;
  assertCurrent?: () => void;
  acpControl?: AcpSessionControlConstraint;
}) => Promise<void>;

export type WithManagerSessionActor = <T>(
  target: AcpSessionTarget,
  op: (isCurrentActor: () => boolean) => Promise<T>,
  signal?: AbortSignal,
) => Promise<T>;

export const DEFAULT_DEPS: AcpSessionManagerDeps = {
  listAcpSessions: listAcpSessionEntries,
  loadSessionEntry: readAcpSessionEntry,
  loadSessionEntryAsync: readAcpSessionEntryAsync,
  prepareSessionControlRead: prepareAcpSessionControlRead,
  upsertSessionMeta: upsertAcpSessionMeta,
  upsertSessionMetaForControl: upsertAcpSessionMetaForControl,
  getRuntimeBackend: getAcpRuntimeBackend,
  requireRuntimeBackend: requireAcpRuntimeBackend,
  resolveRuntimeBackendOwner: resolveAcpRuntimeBackendOwner,
};

export type { AcpSessionRuntimeOptions, SessionAcpMeta, SessionEntry };
