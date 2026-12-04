import { createHash } from "node:crypto";
import type {
  BeforeToolCallFailureDisposition,
  EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
  NativeHookRelayEvent,
  registerNativeHookRelay,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { emitTrustedDiagnosticEvent } from "openclaw/plugin-sdk/diagnostic-runtime";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { registerNativeHookRelayForBundledRuntime } from "openclaw/plugin-sdk/native-hook-relay-runtime";
import type { NativeHookRelayCommandPlan } from "openclaw/plugin-sdk/native-hook-relay-runtime";
import {
  addTimerTimeoutGraceMs,
  finiteSecondsToTimerSafeMilliseconds,
} from "openclaw/plugin-sdk/number-runtime";
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import type { PluginHookToolContext } from "openclaw/plugin-sdk/types";
import type { CodexAppServerClient } from "./client.js";
import { fingerprintCodexPolicy } from "./config-policy-json.js";
import type { CodexAppServerRuntimeOptions } from "./config.js";
import type { CodexInferenceThreadQualification } from "./inference-qualification.js";
import { createCodexNativeHookRemoteCredential } from "./native-hook-relay-remote.js";
import { nativeHookRelayUnregisterQueue } from "./native-hook-relay-state.js";
import type { CodexNativeModelInputTools } from "./native-model-input-tools.js";
import type { CodexNativeProcessAuthority } from "./native-process-authority.js";
import { NativeModelInputReceiverLineageError } from "./native-subagent-model-input.js";
import { codexNativeSubagentMonitorRuntime } from "./native-subagent-monitor.js";
import {
  CODEX_NATIVE_SUBAGENT_SUBMISSION_HOOK_TOOL,
  readCodexNativeSubagentSubmissionAcknowledgement,
  type CodexNativeSubagentSubmissionAcknowledgement,
} from "./native-subagent-submission.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import { resolveCodexToolAbortTerminalReason } from "./tool-abort-terminal-reason.js";

const CODEX_NATIVE_HOOK_RELAY_EVENTS: readonly NativeHookRelayEvent[] = [
  "pre_tool_use",
  "post_tool_use",
  "permission_request",
  "before_agent_finalize",
] as const;

const CODEX_NATIVE_HOOK_RELAY_EVENTS_WITH_APP_SERVER_APPROVALS =
  CODEX_NATIVE_HOOK_RELAY_EVENTS.filter((event) => event !== "permission_request");
const CODEX_NATIVE_HOOK_RELAY_MIN_TTL_MS = 30 * 60_000;
/** Extra relay lifetime after the expected turn budget, preventing late hook drops. */
export const CODEX_NATIVE_HOOK_RELAY_TTL_GRACE_MS = 5 * 60_000;
const CODEX_NATIVE_HOOK_RELAY_COMMAND_MIN_PARENT_MARGIN_MS = 250;
const CODEX_NATIVE_HOOK_RELAY_COMMAND_MAX_PARENT_MARGIN_MS = 1_000;
const CODEX_NATIVE_HOOK_RELAY_DEFAULT_TIMEOUT_SEC = 10;
const CODEX_NATIVE_HOOK_RELAY_UNREGISTER_GRACE_MS = 10_000;
const CODEX_NATIVE_HOOK_RELAY_UNREGISTER_EXTRA_GRACE_MS = 5_000;
const MAX_PENDING_DIRECT_CHILD_ADMISSIONS = 32;
const CODEX_NATIVE_SPAWN_HOOK_NAMES: readonly string[] = ["spawn_agent", "Agent"];

const CODEX_HOOK_MATCHER_NAMES_BY_TOOL_ID: Readonly<Record<string, readonly string[]>> = {
  exec: ["Bash", "exec", "exec_command"],
  process: ["process", "write_stdin"],
  read: ["read", "Read", "read_file"],
  write: ["write", "Write"],
  edit: ["edit", "Edit"],
  ls: ["ls", "list_dir"],
  grep: ["grep", "Grep", "grep_files"],
  find: ["find", "Glob"],
  view_image: ["view_image"],
  apply_patch: ["apply_patch", "Write", "Edit"],
  spawn_agent: CODEX_NATIVE_SPAWN_HOOK_NAMES,
};

// Codex reports a V2 tool as `<namespace><name>`; the namespace is configurable.
const CODEX_NAMESPACED_HOOK_MATCHERS_BY_TOOL_ID: Readonly<Record<string, string>> = {
  spawn_agent: "[a-z0-9_-]+spawn_agent",
};

type CodexHookEventName = "PreToolUse" | "PostToolUse" | "PermissionRequest" | "Stop";

export type CodexNativePreToolUseFailure = {
  toolName: string;
  toolCallId: string;
  disposition: Exclude<BeforeToolCallFailureDisposition, "blocked">;
  durationMs: number;
};

export type CodexNativeHookRelay = ReturnType<typeof registerNativeHookRelayForBundledRuntime> & {
  authorizeRetentionAfterSuccessfulYield: () => void;
  hasClaimedDirectChild: () => boolean;
  claimDirectChild: (threadId: string) => () => void;
  rejectPendingDirectChild: (threadId: string, reason: string) => void;
};

export class CodexManagedHooksOnlyError extends Error {
  constructor() {
    super(
      "Codex managed-only hooks disable the OpenClaw native hook relay; refusing unenforced execution",
    );
    this.name = "CodexManagedHooksOnlyError";
  }
}

/** Enterprise managed-only policy silently drops the session-layer hooks that enforce OpenClaw. */
export async function assertCodexNativeHookRelayAllowed(
  client: Pick<CodexAppServerClient, "request">,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<void> {
  const response = await client.request("configRequirements/read", undefined, {
    signal,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  if (!isJsonObject(response) || !Object.hasOwn(response, "requirements")) {
    throw new Error("Codex configRequirements/read returned an invalid hook policy response");
  }
  const requirements = response.requirements;
  if (requirements === null) {
    return;
  }
  if (!isJsonObject(requirements)) {
    throw new Error("Codex configRequirements/read returned invalid hook policy requirements");
  }
  const managedOnly = requirements.allowManagedHooksOnly;
  if (managedOnly !== undefined && managedOnly !== null && typeof managedOnly !== "boolean") {
    throw new Error("Codex configRequirements/read returned invalid managed-only hook policy");
  }
  if (managedOnly === true) {
    throw new CodexManagedHooksOnlyError();
  }
}

/** Defers relay unregister so late native hook subprocesses can still resolve. */
export function scheduleCodexNativeHookRelayUnregister(params: {
  relay: ReturnType<typeof registerNativeHookRelayForBundledRuntime>;
  hookTimeoutSec?: number;
}): void {
  const hookTimeoutMs =
    finiteSecondsToTimerSafeMilliseconds(normalizeHookTimeoutSec(params.hookTimeoutSec)) ?? 0;
  nativeHookRelayUnregisterQueue.schedule(
    params.relay,
    Math.max(
      CODEX_NATIVE_HOOK_RELAY_UNREGISTER_GRACE_MS,
      addTimerTimeoutGraceMs(hookTimeoutMs, CODEX_NATIVE_HOOK_RELAY_UNREGISTER_EXTRA_GRACE_MS) ?? 0,
    ),
  );
}

/** Records a native pre-tool failure that Codex does not project as a tool item. */
export function emitCodexNativePreToolUseFailureDiagnostic(params: {
  agentId: string | undefined;
  sessionId: string;
  sessionKey: string | undefined;
  runId: string;
  signal?: AbortSignal;
  failure: CodexNativePreToolUseFailure;
  terminalReason?: CodexNativePreToolUseFailure["disposition"];
  sourceTimestampMs?: number;
}): void {
  emitTrustedDiagnosticEvent({
    type: "tool.execution.error",
    ...(params.agentId ? { agentId: params.agentId } : {}),
    sessionId: params.sessionId,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    runId: params.runId,
    toolName: params.failure.toolName,
    toolCallId: params.failure.toolCallId,
    durationMs: params.failure.durationMs,
    errorCategory: "before_tool_call",
    terminalReason:
      params.terminalReason ??
      (params.signal?.aborted
        ? resolveCodexToolAbortTerminalReason(params.signal)
        : params.failure.disposition),
    ...(params.sourceTimestampMs !== undefined
      ? { sourceTimestampMs: params.sourceTimestampMs }
      : {}),
  });
}

export function createCodexNativeHookRelay(params: {
  options:
    | {
        enabled?: boolean;
        ttlMs?: number;
        gatewayTimeoutMs?: number;
      }
    | undefined;
  generation?: string;
  generationMismatchGraceMs?: number;
  events: readonly NativeHookRelayEvent[];
  agentId: string | undefined;
  sessionId: string;
  sessionKey: string | undefined;
  config: EmbeddedRunAttemptParams["config"];
  autoApproveMcpTools?: boolean;
  projectedMcpServers?: Parameters<typeof registerNativeHookRelay>[0]["projectedMcpServers"];
  runId: string;
  channelId?: string;
  requester?: NonNullable<PluginHookToolContext["requester"]>;
  approvalContext?: Parameters<typeof registerNativeHookRelay>[0]["approvalContext"];
  attemptTimeoutMs: number;
  startupTimeoutMs: number;
  turnStartTimeoutMs: number;
  signal: AbortSignal;
  hostCapabilities: EmbeddedRunAttemptParams["hostCapabilities"];
  nativeProcessAuthority?: {
    owner: CodexNativeProcessAuthority;
    client: () => CodexAppServerClient;
  };
  nativeModelAdmission?: {
    client: () => CodexAppServerClient;
    threadId: () => string | undefined;
    tools?: CodexNativeModelInputTools;
    readQualification: (threadId: string) => CodexInferenceThreadQualification | undefined;
  };
  remoteCallback?: {
    config: NonNullable<CodexAppServerRuntimeOptions["nativeHookRelay"]>;
    client: CodexAppServerClient;
    timeoutMs: number;
    onCleanupFailure(error: Error): void;
  };
  assertCurrent?: () => void;
  assertCurrentAsync?: () => Promise<void>;
  retainExecutionPolicy?: () => () => void;
  onPreToolUseFailure: (failure: CodexNativePreToolUseFailure) => void | Promise<void>;
  onNativeSubagentSubmission?: (
    receipt: CodexNativeSubagentSubmissionAcknowledgement,
    assertCurrent: () => void,
  ) => Promise<void>;
}): CodexNativeHookRelay | undefined {
  if (params.options?.enabled === false) {
    return undefined;
  }
  const onNativeSubagentSubmission = params.onNativeSubagentSubmission;
  const modelInputTools: CodexNativeModelInputTools = params.nativeModelAdmission?.tools ?? [
    "multi_agent_v1send_input",
  ];
  const directChildClaims = new Map<string, symbol>();
  const pendingDirectChildAdmissions = new Map<
    string,
    ReturnType<typeof createDeferred<symbol>> & { waiters: number }
  >();
  let foregroundClosed = false;
  let successfulYieldRetentionAuthorized = false;
  const assertClaim = (threadId: string, claim: symbol) => () =>
    directChildClaims.get(threadId) === claim;
  const rejectPendingAdmissions = (reason: string) => {
    for (const pending of pendingDirectChildAdmissions.values()) {
      pending.reject(new Error(reason));
    }
    pendingDirectChildAdmissions.clear();
  };
  let releaseProcessAdmission: (() => void) | undefined;
  let releaseExecutionPolicy: (() => void) | undefined;
  let processAdmissionDisposed = false;
  let remoteCredential: ReturnType<typeof createCodexNativeHookRemoteCredential> | undefined;
  let remoteCleanup: Promise<void> | undefined;
  const relay = registerNativeHookRelayForBundledRuntime({
    provider: "codex",
    requireForegroundTurn: true,
    relayId: buildCodexNativeHookRelayId({
      agentId: params.agentId,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
    }),
    ...(params.generation ? { generation: params.generation } : {}),
    ...(params.generationMismatchGraceMs
      ? { generationMismatchGraceMs: params.generationMismatchGraceMs }
      : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    sessionId: params.sessionId,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...(params.config ? { config: params.config } : {}),
    autoApproveMcpTools: params.autoApproveMcpTools,
    projectedMcpServers: params.projectedMcpServers,
    runId: params.runId,
    ...(params.channelId ? { channelId: params.channelId } : {}),
    ...(params.requester ? { requester: params.requester } : {}),
    ...(params.approvalContext ? { approvalContext: params.approvalContext } : {}),
    allowedEvents: params.events,
    ttlMs: resolveCodexNativeHookRelayTtlMs({
      explicitTtlMs: params.options?.ttlMs,
      attemptTimeoutMs: params.attemptTimeoutMs,
      startupTimeoutMs: params.startupTimeoutMs,
      turnStartTimeoutMs: params.turnStartTimeoutMs,
    }),
    signal: params.signal,
    runBeforeToolCall: params.hostCapabilities.runBeforeToolCall,
    postToolUse: onNativeSubagentSubmission
      ? {
          toolNames: [CODEX_NATIVE_SUBAGENT_SUBMISSION_HOOK_TOOL],
          observe: (invocation, assertCurrent) =>
            onNativeSubagentSubmission(
              readCodexNativeSubagentSubmissionAcknowledgement(invocation.rawPayload),
              assertCurrent,
            ),
        }
      : undefined,
    executionAdmission:
      params.nativeProcessAuthority ||
      params.nativeModelAdmission ||
      params.hostCapabilities.workspaceReadiness
        ? {
            toolNames: [
              ...(params.nativeProcessAuthority ? ["exec"] : []),
              ...(params.nativeModelAdmission ? modelInputTools : []),
              ...(params.hostCapabilities.workspaceReadiness?.toolNames ?? []),
            ],
            admit: async (invocation, assertAdmissionCurrent, preparation) => {
              const payload = invocation.rawPayload;
              const toolName = CODEX_NATIVE_SPAWN_HOOK_NAMES.includes(invocation.toolName ?? "")
                ? "spawn_agent"
                : invocation.toolName;
              if (params.nativeModelAdmission && toolName && modelInputTools.includes(toolName)) {
                const admission = params.nativeModelAdmission;
                if (toolName.endsWith("spawn_agent")) {
                  return () => {
                    assertAdmissionCurrent();
                    // An admitted child's inherited relay has its own source custody.
                    if (!readCodexNativeChildThreadId(payload)) {
                      try {
                        params.hostCapabilities.assertNativeSubagentSpawnAllowed?.();
                      } catch (error) {
                        return toErrorObject(
                          error,
                          "Native subagent spawn was denied. Start a new turn to retry.",
                        ).message;
                      }
                    }
                    return undefined;
                  };
                }
                const input = isJsonObject(payload) ? payload.tool_input : undefined;
                const targetThreadId =
                  isJsonObject(input) && typeof input.target === "string"
                    ? input.target.trim()
                    : undefined;
                const threadId = readCodexNativeChildThreadId(payload) ?? admission.threadId();
                if (!threadId || !targetThreadId || !invocation.turnId || !invocation.toolUseId) {
                  throw new Error(
                    "Codex native input requires exact sender, receiver, turn, and tool identities",
                  );
                }
                assertAdmissionCurrent();
                const denyInput = await codexNativeSubagentMonitorRuntime
                  .prepareModelInput({
                    client: admission.client(),
                    threadId,
                    turnId: invocation.turnId,
                    itemId: invocation.toolUseId,
                    target: targetThreadId,
                    readQualification: admission.readQualification,
                    signal: preparation.signal,
                    assertCurrent: preparation.assertCurrent,
                  })
                  .catch((error: unknown) => {
                    if (!(error instanceof NativeModelInputReceiverLineageError)) {
                      throw error;
                    }
                    return () => {
                      assertAdmissionCurrent();
                      return "Cannot verify this worker belongs to the current parent. Check the original task before assigning new work.";
                    };
                  });
                assertAdmissionCurrent();
                return denyInput;
              }
              if (
                !params.nativeProcessAuthority ||
                !["Bash", "exec", "exec_command"].includes(invocation.toolName ?? "")
              ) {
                return undefined;
              }
              const rootThreadId =
                isJsonObject(payload) && typeof payload.session_id === "string"
                  ? payload.session_id.trim()
                  : undefined;
              const childThreadId = readCodexNativeChildThreadId(payload);
              const threadId = childThreadId ?? rootThreadId;
              if (!threadId || !invocation.turnId || !invocation.toolUseId) {
                throw new Error(
                  "Codex native process admission requires exact thread, turn, and tool identities",
                );
              }
              params.nativeProcessAuthority.owner.admit(
                params.nativeProcessAuthority.client(),
                { threadId, turnId: invocation.turnId, itemId: invocation.toolUseId },
                assertAdmissionCurrent,
                childThreadId ? rootThreadId : undefined,
              );
              return undefined;
            },
          }
        : undefined,
    approvalHost: params.hostCapabilities,
    assertActive: () => {
      params.hostCapabilities.assertActive();
      params.assertCurrent?.();
    },
    assertActiveAsync: params.assertCurrentAsync,
    retention: {
      readClaim: readCodexNativeChildThreadId,
      // A child claim identifies the subject; successful parent finalization
      // separately authorizes its lifetime beyond foreground closure.
      shouldRetainAfterForegroundClose: () =>
        successfulYieldRetentionAuthorized && directChildClaims.size > 0,
      allowPreToolUse: (childThreadId) => directChildClaims.has(childThreadId),
      awaitForegroundAdmission: (childThreadId, signal) => {
        const existingClaim = directChildClaims.get(childThreadId);
        if (existingClaim) {
          return Promise.resolve(assertClaim(childThreadId, existingClaim));
        }
        if (foregroundClosed) {
          return Promise.reject(new Error("native hook relay foreground admission unavailable"));
        }
        let pending = pendingDirectChildAdmissions.get(childThreadId);
        if (!pending) {
          if (pendingDirectChildAdmissions.size >= MAX_PENDING_DIRECT_CHILD_ADMISSIONS) {
            return Promise.reject(
              new Error("native hook relay foreground admission capacity reached"),
            );
          }
          pending = { ...createDeferred<symbol>(), waiters: 0 };
          pendingDirectChildAdmissions.set(childThreadId, pending);
        }
        const admission = pending;
        admission.waiters++;
        return racePromiseWithAbortSignal(admission.promise, signal, (aborted) =>
          toErrorObject(aborted.reason, "native hook relay admission aborted"),
        )
          .then((claim) => assertClaim(childThreadId, claim))
          .finally(() => {
            // Duplicate callbacks share admission, but each owns its wait. A
            // disconnected last waiter releases capacity without revoking a child.
            admission.waiters--;
            if (
              admission.waiters === 0 &&
              pendingDirectChildAdmissions.get(childThreadId) === admission
            ) {
              pendingDirectChildAdmissions.delete(childThreadId);
            }
          });
      },
      onDispose: () => {
        foregroundClosed = true;
        rejectPendingAdmissions("native hook relay registration closed");
        processAdmissionDisposed = true;
        releaseProcessAdmission?.();
        releaseExecutionPolicy?.();
        if (remoteCredential) {
          remoteCleanup = remoteCredential
            .dispose()
            .catch((error: unknown) =>
              params.remoteCallback?.onCleanupFailure(
                toErrorObject(error, "Native hook relay credential cleanup failed"),
              ),
            );
          nativeHookRelayUnregisterQueue.track(remoteCleanup);
        }
      },
    },
    onPreToolUseFailure: params.onPreToolUseFailure,
    command: {
      timeoutMs: params.hostCapabilities.workspaceReadiness
        ? Math.max(params.options?.gatewayTimeoutMs ?? 0, params.attemptTimeoutMs)
        : params.options?.gatewayTimeoutMs,
    },
  });
  if (!processAdmissionDisposed) {
    try {
      releaseExecutionPolicy = params.retainExecutionPolicy?.();
      releaseProcessAdmission = params.nativeProcessAuthority?.owner.retainAdmission();
    } catch (error) {
      relay.unregister();
      throw error;
    }
  }
  if (params.remoteCallback) {
    remoteCredential = createCodexNativeHookRemoteCredential({
      ...params.remoteCallback,
      relay,
      signal: params.signal,
      assertCurrent: () => {
        params.hostCapabilities.assertActive();
        params.assertCurrent?.();
      },
      assertCurrentAsync: params.assertCurrentAsync,
    });
    if (processAdmissionDisposed) {
      void remoteCredential.dispose();
    }
  }
  return {
    ...relay,
    unregister: () => {
      foregroundClosed = true;
      rejectPendingAdmissions("native hook relay foreground closed");
      relay.unregister();
    },
    prepareInvocation: async () => {
      await relay.prepareInvocation();
      await remoteCredential?.prepare();
    },
    drain: async () => {
      await relay.drain();
      await remoteCleanup;
    },
    commandForEvent: (event, commandOptions) =>
      relay.commandForEvent(event, {
        ...commandOptions,
        ...(remoteCredential ? { remoteCredentialPath: remoteCredential.path } : {}),
      }),
    authorizeRetentionAfterSuccessfulYield: () => {
      successfulYieldRetentionAuthorized = true;
    },
    hasClaimedDirectChild: () => directChildClaims.size > 0,
    rejectPendingDirectChild: (threadIdInput, reason) => {
      const threadId = threadIdInput.trim();
      const pending = threadId ? pendingDirectChildAdmissions.get(threadId) : undefined;
      if (!pending) {
        return;
      }
      pendingDirectChildAdmissions.delete(threadId);
      pending.reject(new Error(reason));
    },
    claimDirectChild: (threadIdInput) => {
      const threadId = threadIdInput.trim();
      if (!threadId || directChildClaims.has(threadId)) {
        return () => undefined;
      }
      const claim = Symbol(threadId);
      directChildClaims.set(threadId, claim);
      const pending = pendingDirectChildAdmissions.get(threadId);
      pendingDirectChildAdmissions.delete(threadId);
      pending?.resolve(claim);
      return () => {
        if (directChildClaims.get(threadId) !== claim) {
          return;
        }
        directChildClaims.delete(threadId);
        if (foregroundClosed && directChildClaims.size === 0) {
          relay.unregister();
          nativeHookRelayUnregisterQueue.track(relay.drain());
        }
      };
    },
  };
}

function readCodexNativeChildThreadId(rawPayload: unknown): string | undefined {
  if (!isJsonObject(rawPayload) || typeof rawPayload.agent_id !== "string") {
    return undefined;
  }
  const threadId = rawPayload.agent_id.trim();
  return threadId || undefined;
}

export function resolveCodexNativeHookRelayEvents(params: {
  configuredEvents?: readonly NativeHookRelayEvent[];
  appServer: Pick<CodexAppServerRuntimeOptions, "approvalPolicy">;
}): readonly NativeHookRelayEvent[] {
  if (params.configuredEvents?.length) {
    return params.configuredEvents;
  }
  // Codex emits PermissionRequest before the app-server approval reviewer has
  // resolved the command. In native approval modes, let Codex's app-server
  // approval bridge own the real escalation instead of surfacing a stale
  // pre-guardian OpenClaw plugin approval prompt.
  return params.appServer.approvalPolicy === "never"
    ? CODEX_NATIVE_HOOK_RELAY_EVENTS
    : CODEX_NATIVE_HOOK_RELAY_EVENTS_WITH_APP_SERVER_APPROVALS;
}

export function resolveCodexNativeHookRelayTtlMs(params: {
  explicitTtlMs: number | undefined;
  attemptTimeoutMs: number;
  startupTimeoutMs: number;
  turnStartTimeoutMs: number;
}): number {
  if (params.explicitTtlMs !== undefined) {
    return params.explicitTtlMs;
  }
  const relayBudgetMs =
    params.attemptTimeoutMs +
    params.startupTimeoutMs +
    params.turnStartTimeoutMs +
    CODEX_NATIVE_HOOK_RELAY_TTL_GRACE_MS;
  return Math.max(CODEX_NATIVE_HOOK_RELAY_MIN_TTL_MS, Math.floor(relayBudgetMs));
}

export function buildCodexNativeHookRelayId(params: {
  agentId: string | undefined;
  sessionId: string;
  sessionKey: string | undefined;
}): string {
  const hash = createHash("sha256");
  hash.update("openclaw:codex:native-hook-relay:v1");
  hash.update("\0");
  hash.update(params.agentId?.trim() || "");
  hash.update("\0");
  hash.update(params.sessionKey?.trim() || params.sessionId);
  return `codex-${hash.digest("hex").slice(0, 40)}`;
}

const CODEX_HOOK_EVENTS: Record<
  NativeHookRelayEvent,
  { name: CodexHookEventName; keyLabel: string }
> = {
  pre_tool_use: { name: "PreToolUse", keyLabel: "pre_tool_use" },
  post_tool_use: { name: "PostToolUse", keyLabel: "post_tool_use" },
  permission_request: { name: "PermissionRequest", keyLabel: "permission_request" },
  before_agent_finalize: { name: "Stop", keyLabel: "stop" },
};

const CODEX_SESSION_FLAGS_HOOK_SOURCE_PATHS = [
  "/<session-flags>/config.toml",
  "<session-flags>/config.toml",
] as const;

export function buildCodexNativeHookRelayConfig(params: {
  relay: NativeHookRelayCommandPlan;
  events?: readonly NativeHookRelayEvent[];
  hookTimeoutSec?: number;
  clearOmittedEvents?: boolean;
  remoteCredentialPath?: string;
}): JsonObject {
  const events = params.events?.length ? params.events : CODEX_NATIVE_HOOK_RELAY_EVENTS;
  const selectedEvents = new Set<NativeHookRelayEvent>(events);
  const config: JsonObject = {
    "features.hooks": true,
  };
  const hookState: JsonObject = {};
  for (const event of CODEX_NATIVE_HOOK_RELAY_EVENTS) {
    const { name, keyLabel } = CODEX_HOOK_EVENTS[event];
    const selected = selectedEvents.has(event);
    const shouldRelay = params.relay.shouldRelayEvent(event);
    if (!selected || !shouldRelay) {
      if (selected || params.clearOmittedEvents) {
        config[`hooks.${name}`] = [] satisfies JsonValue;
      }
      if (params.clearOmittedEvents) {
        for (const sourcePath of CODEX_SESSION_FLAGS_HOOK_SOURCE_PATHS) {
          hookState[`${sourcePath}:${keyLabel}:0:0`] = {
            enabled: false,
          } satisfies JsonValue;
        }
      }
      continue;
    }
    const timeout = normalizeHookTimeoutSec(params.hookTimeoutSec);
    const command = params.relay.commandForEvent(event, {
      timeoutMs: resolveCodexNativeHookRelayCommandTimeoutMs(timeout),
      ...(params.remoteCredentialPath ? { remoteCredentialPath: params.remoteCredentialPath } : {}),
    });
    const matcher = buildCodexNativeToolMatcher(params.relay.toolMatcherForEvent(event));
    // Codex hashes the installed matcher group; retain the omitted match-all
    // matcher because null becomes an empty TOML string before native hashing.
    const group = {
      ...(matcher ? { matcher } : {}),
      hooks: [
        {
          type: "command",
          command,
          timeout,
          async: false,
          statusMessage: "OpenClaw native hook relay",
        },
      ],
    };
    config[`hooks.${name}`] = [group];
    const state = {
      enabled: true,
      trusted_hash: `sha256:${fingerprintCodexPolicy({
        event_name: keyLabel,
        ...group,
      })}`,
    };
    for (const sourcePath of CODEX_SESSION_FLAGS_HOOK_SOURCE_PATHS) {
      hookState[`${sourcePath}:${keyLabel}:0:0`] = state satisfies JsonValue;
    }
  }
  config["hooks.state"] = hookState;
  return config;
}

export function buildCodexNativeHookRelayDisabledConfig(): JsonObject {
  return {
    "features.hooks": false,
    "hooks.PreToolUse": [],
    "hooks.PostToolUse": [],
    "hooks.PermissionRequest": [],
    "hooks.Stop": [],
  };
}

function normalizeHookTimeoutSec(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.ceil(value)
    : CODEX_NATIVE_HOOK_RELAY_DEFAULT_TIMEOUT_SEC;
}

function resolveCodexNativeHookRelayCommandTimeoutMs(hookTimeoutSec: number | undefined): number {
  const parentTimeoutMs =
    finiteSecondsToTimerSafeMilliseconds(normalizeHookTimeoutSec(hookTimeoutSec)) ?? 5_000;
  const parentMarginMs = Math.min(
    CODEX_NATIVE_HOOK_RELAY_COMMAND_MAX_PARENT_MARGIN_MS,
    Math.max(CODEX_NATIVE_HOOK_RELAY_COMMAND_MIN_PARENT_MARGIN_MS, Math.floor(parentTimeoutMs / 5)),
  );
  return Math.max(1, parentTimeoutMs - parentMarginMs);
}

function buildCodexNativeToolMatcher(toolNames: readonly string[] | undefined): string | undefined {
  if (toolNames === undefined) {
    return undefined;
  }
  if (toolNames.length === 0) {
    throw new TypeError("Codex native hook matcher requires at least one tool name");
  }
  const nativeNames = new Set<string>();
  const namespacedPatterns = new Set<string>();
  let hasCustomToolName = false;
  for (const toolName of toolNames) {
    const canonicalToolName = toolName.trim();
    if (!canonicalToolName || canonicalToolName === "*") {
      throw new TypeError("Codex native hook matcher requires canonical OpenClaw tool ids");
    }
    const nativeAliases = CODEX_HOOK_MATCHER_NAMES_BY_TOOL_ID[canonicalToolName];
    if (!nativeAliases) {
      hasCustomToolName = true;
    }
    for (const nativeName of nativeAliases ?? [canonicalToolName]) {
      nativeNames.add(nativeName);
    }
    const namespacedPattern = CODEX_NAMESPACED_HOOK_MATCHERS_BY_TOOL_ID[canonicalToolName];
    if (namespacedPattern) {
      namespacedPatterns.add(namespacedPattern);
    }
  }
  const sortedNames = Array.from(nativeNames).toSorted();
  if (
    !hasCustomToolName &&
    namespacedPatterns.size === 0 &&
    sortedNames.every((toolName) => /^[A-Za-z0-9_]+$/.test(toolName))
  ) {
    return sortedNames.join("|");
  }
  const patterns = [...sortedNames.map(escapeRegExp), ...namespacedPatterns];
  return `(?i)^(?:${patterns.join("|")})$`;
}
