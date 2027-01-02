import type { Server } from "node:http";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginHookToolRequesterContext } from "../../plugins/hook-types.js";
import type {
  BeforeToolCallFailureDisposition,
  DeferredPluginToolApproval,
  HookContext,
} from "../agent-tools.before-tool-call.js";
import type { CodexMcpServersConfig } from "../codex-mcp-config.types.js";
import type { AgentHarnessHostCapabilities } from "./host-capability-types.js";
import type {
  NativeChildApprovalHost,
  retainBeforeToolCallForNativeHookRelay,
} from "./host-private-capabilities.js";
import type {
  NativeHookRelayDeferredApprovalOutcome,
  NativeHookRelayEvent,
  NativeHookRelayInvocation,
  NativeHookRelayPermissionApprovalResult,
  NativeHookRelayProvider,
  NativeHookRelayTransportFailureCause,
} from "./native-hook-relay-types.js";

type NativeHookRelayApprovalContext = Pick<
  HookContext,
  | "approvalReviewerDeviceId"
  | "trigger"
  | "turnSourceAccountId"
  | "turnSourceChannel"
  | "turnSourceThreadId"
  | "turnSourceTo"
>;

export type NativeHookRelayRegistration = {
  relayId: string;
  provider: NativeHookRelayProvider;
  generationMismatchGraceExpiresAtMs?: number;
  generationMismatchGraceAcceptedGeneration?: string;
  agentId?: string;
  sessionId: string;
  sessionKey?: string;
  config?: OpenClawConfig;
  deferMcpToolApprovals?: boolean;
  runId: string;
  channelId?: string;
  requester?: PluginHookToolRequesterContext;
  approvalContext?: NativeHookRelayApprovalContext;
  allowedEvents: readonly NativeHookRelayEvent[];
  requirePreToolUse?: boolean;
  expiresAtMs: number;
  signal?: AbortSignal;
  runBeforeToolCall?: AgentHarnessHostCapabilities["runBeforeToolCall"];
  approvalHost?: Pick<AgentHarnessHostCapabilities, "requestApproval" | "waitForApproval">;
  assertActive?: AgentHarnessHostCapabilities["assertActive"];
  assertActiveAsync?: () => Promise<void>;
  onPreToolUseFailure?: (failure: {
    toolName: string;
    toolCallId: string;
    disposition: Exclude<BeforeToolCallFailureDisposition, "blocked">;
    durationMs: number;
  }) => void | Promise<void>;
};

export type NativeHookRelayRegistrationHandle = NativeHookRelayRegistration & {
  generation?: string;
  shouldRelayEvent: (event: NativeHookRelayEvent) => boolean;
  toolMatcherForEvent: (event: NativeHookRelayEvent) => readonly string[] | undefined;
  commandForEvent: (
    event: NativeHookRelayEvent,
    options?: NativeHookRelayCommandForEventOptions,
  ) => string;
  renew: (ttlMs?: number) => void;
  unregister: () => void;
};

export type RegisterNativeHookRelayParams = {
  provider: NativeHookRelayProvider;
  relayId?: string;
  generation?: string;
  generationMismatchGraceMs?: number;
  agentId?: string;
  sessionId: string;
  sessionKey?: string;
  config?: OpenClawConfig;
  autoApproveMcpTools?: boolean;
  projectedMcpServers?: CodexMcpServersConfig;
  runId: string;
  channelId?: string;
  requester?: PluginHookToolRequesterContext;
  approvalContext?: NativeHookRelayApprovalContext;
  allowedEvents?: readonly NativeHookRelayEvent[];
  requirePreToolUse?: boolean;
  ttlMs?: number;
  command?: NativeHookRelayCommandOptions;
  signal?: AbortSignal;
  runBeforeToolCall?: NativeHookRelayRegistration["runBeforeToolCall"];
  assertActive?: NativeHookRelayRegistration["assertActive"];
  assertActiveAsync?: NativeHookRelayRegistration["assertActiveAsync"];
  onPreToolUseFailure?: NativeHookRelayRegistration["onPreToolUseFailure"];
};

type NativeHookRelayCommandOptions = {
  executable?: string;
  nice?: number | false;
  nodeExecutable?: string;
  timeoutMs?: number;
};

type NativeHookRelayCommandForEventOptions = {
  timeoutMs?: number;
  remoteCredentialPath?: string;
};

export type ActiveNativeHookRelayRegistration = NativeHookRelayRegistration & {
  generation: string;
  preToolUseFailureProjections: Map<string, { promise: Promise<void>; settled: boolean }>;
  /** Relay-level command budget the child was admitted with; bounds the bridge deadline. */
  commandTimeoutMs?: number;
  /** Consecutive relay-transport failures, latched terminal once the threshold trips. */
  relayTransportFailures?: {
    consecutive: number;
    terminal?: {
      cause: NativeHookRelayTransportFailureCause;
      consecutive: number;
      atMs: number;
    };
  };
};

export type ActiveNativeHookRelayRegistrationHandle = NativeHookRelayRegistrationHandle & {
  generation: string;
};

export type OwnedNativeHookRelayRegistrationHandle = ActiveNativeHookRelayRegistrationHandle & {
  withChildApproval: <T>(
    childId: string,
    signal: AbortSignal,
    run: (host: NativeChildApprovalHost) => Promise<T>,
  ) => Promise<T | undefined>;
  bindForegroundTurn: (threadId: string, turnId: string) => void;
  enableRemoteCallback: () => { token: string };
  ready: Promise<void>;
  prepareInvocation: () => Promise<void>;
  drain: () => Promise<void>;
};

export type NativeHookRelayPendingPermissionApproval = {
  relayId: string;
  promise: Promise<NativeHookRelayPermissionApprovalResult>;
  controller: AbortController;
  waiters: number;
  cancelWhenUnobserved: boolean;
};

export type NativeHookRelayPreToolUseApproval = {
  relayId: string;
  deferredApproval: DeferredPluginToolApproval;
  originalParamsFingerprint: string;
  resolutionPromise?: Promise<NativeHookRelayDeferredApprovalOutcome>;
};

export type NativeHookRelayBridgeRegistration = {
  relayId: string;
  stateDbPath: string;
  token: string;
  server: Server;
  ready: Promise<void>;
  pending: Promise<void>;
  cancelStartup: () => void;
  closing?: Promise<void>;
  remoteEnabled?: boolean;
  remoteToolUses: Set<string>;
};

export type NativeHookRelaySharedState = {
  relays: Map<string, ActiveNativeHookRelayRegistration>;
  relayBridges: Map<string, NativeHookRelayBridgeRegistration>;
  pendingOperations: Set<Promise<unknown>>;
  invocations: NativeHookRelayInvocation[];
  pendingPermissionApprovals: Map<string, NativeHookRelayPendingPermissionApproval>;
  pendingPreToolUseApprovals: Map<string, NativeHookRelayPreToolUseApproval>;
  permissionApprovalWindows: Map<string, number[]>;
  permissionAllowAlwaysApprovals: Map<string, { relayId: string; expiresAtMs?: number }>;
};

type NativeHookRelayRetention = Readonly<{
  readClaim: (rawPayload: unknown) => string | undefined;
  shouldRetainAfterForegroundClose: () => boolean;
  allowPreToolUse: (claim: string) => boolean;
  awaitForegroundAdmission?: (
    claim: string,
    signal?: AbortSignal,
  ) => Promise<(() => boolean) | undefined>;
  onDispose: () => void;
}>;

export type NativeHookRelayExecutionAdmission = Readonly<{
  toolNames: readonly string[];
  admit: (
    invocation: NativeHookRelayInvocation,
    assertCurrent: () => void,
    preparation: Readonly<{ signal?: AbortSignal; assertCurrent: () => void }>,
  ) => void | (() => string | void) | Promise<void | (() => string | void)>;
}>;

export type NativeHookRelayOwnerOptions = {
  requireForegroundTurn?: boolean;
  retention?: NativeHookRelayRetention;
  approvalHost?: NativeHookRelayRegistration["approvalHost"];
  executionAdmission?: NativeHookRelayExecutionAdmission;
  postToolUse?: Readonly<{
    toolNames: readonly string[];
    observe: (
      invocation: Readonly<NativeHookRelayInvocation>,
      assertCurrent: () => void,
    ) => void | Promise<void>;
  }>;
  nativeToolNames?: ReadonlyMap<string, string>;
};

export type OwnedNativeHookRelayParams = RegisterNativeHookRelayParams &
  NativeHookRelayOwnerOptions;

export type RelayLifetime = {
  foregroundOpen: boolean;
  foregroundTurn?: { threadId: string; turnId: string } | null;
  policyReady: Promise<void>;
  expiresAtMonotonicMs?: number;
  retained?: ReturnType<typeof retainBeforeToolCallForNativeHookRelay>;
  retention?: NativeHookRelayRetention;
  executionAdmission?: NativeHookRelayExecutionAdmission;
  postToolUse?: NativeHookRelayOwnerOptions["postToolUse"];
  nativeToolNames?: NativeHookRelayOwnerOptions["nativeToolNames"];
  postToolUseWork: Set<Promise<void>>;
  removeAbortListener?: () => void;
  expiryTimer?: ReturnType<typeof setTimeout>;
};
