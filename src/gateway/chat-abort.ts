import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import type { OperationalRunInstanceRef } from "../agents/admitted-run-context.js";
import {
  type ChatAbortDiagnosticReason,
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
  isAgentRunDirectAbortReason,
  resolveAgentRunAbortLifecycleFields,
} from "../agents/run-termination.js";
import { readToolValidationErrorSummary } from "../agents/tool-error-summary.js";
import type { QueueSettings } from "../auto-reply/reply/queue/types.js";
import { tryResolveLegacyCompatibilityAgentId } from "../config/legacy.default-agent-owner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  reserveAgentTerminalEvent,
  getAgentEventLifecycleGeneration,
  isAgentEventLifecycleGenerationCurrent,
} from "../infra/agent-events.js";
import {
  getAgentRunContext,
  releaseAgentRunDelegatedAuthority,
  type AgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { isIncognitoDiagnosticSession } from "../logging/diagnostic-session-state.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  getGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../sessions/chat-ref.js";
import {
  captureSessionTarget,
  type SessionTarget,
} from "../sessions/session-controller.lifecycle.js";
import {
  adoptSessionControllerSource,
  reserveSessionControllerSource,
  retargetSessionControllerSource,
  trackSessionControllerSourceWork,
  type SessionControllerInput,
  type SessionControllerSourceAdapter,
} from "../sessions/session-controller.mailbox.js";
import {
  getRpcSourceProjectSessionActive,
  getRpcSourceStartedAt,
  getRpcSourceForGateway,
  initializeRpcSourceTiming,
  markRpcSourceExecutionStarted,
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  isRpcSourceExecuting,
  isRpcSourceRegistered,
  isRpcSourceWaitingForTurn,
  listRpcSourceEntries,
  registerRpcSource,
  retireRpcSource,
  requestRpcSourceCancellation,
  setRpcSourceProjectSessionActive,
  setRpcSourceTerminalProjection,
  type RpcSourceAdapter,
  type RpcSourceRef,
} from "../sessions/session-controller.rpc-sources.js";
import {
  captureSessionControllerStop,
  isSessionControllerInputWaitingForLocalModel,
  stopSession,
} from "../sessions/session-controller.stop.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../shared/assistant-display-content.js";
import { resolveChatAbortDiagnosticReason } from "./chat-abort-diagnostics.js";
import {
  captureChatAbortRegistrationGuard,
  markChatAbortTerminalOutcome,
  notifyChatAbortControllerRemoved,
  waitForChatAbortTerminalPersistence,
} from "./chat-abort-lifecycle-internal.js";
import { chatAbortMessageKey } from "./chat-abort-message.js";
import { resolveChatRunOwnerAgentId } from "./chat-run-owner.js";
import { UnconfirmedQueuedStopError } from "./conversation-errors.js";
import type { GatewayBroadcastFn } from "./server-broadcast-types.js";
import { projectChatTerminalMessage } from "./server-chat-live-text.js";
import { createChatAbortMarker, type ChatRunState } from "./server-chat-state.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { resolveRequestedSessionAgentId } from "./session-request-agent.js";
import { captureGatewayScopeMatcher } from "./session-runtime-scope.js";
import {
  resolveSessionSubscriptionKey,
  resolveSessionSubscriptionKeys,
} from "./session-subscription-keys.js";

export { resolveAgentRunExpiresAtMs, resolveChatRunExpiresAtMs } from "./chat-run-deadline.js";

const log = createSubsystemLogger("gateway/chat-abort");

type RegisteredChatAbortController = {
  controller: AbortController;
  initializeTiming: (options?: {
    timeoutMs?: number;
    now?: number;
    expiresAtMs?: number;
    fixedDeadline?: boolean;
    onQueueTimeout?: (entry: RpcSourceRef) => void;
  }) => void;
  markExecutionStarted: () => boolean;
  bindAgentRunDelegatedAuthority: (authority: AgentRunDelegatedAuthority) => void;
  cleanup: () => void;
} & (
  | { registered: true; entry: RpcSourceRef; existingEntry?: undefined }
  | { registered: false; entry?: undefined; existingEntry?: RpcSourceRef }
);

export function resolveChatAbortStopReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  if (isAgentRunDirectAbortReason(reason)) {
    return reason instanceof Error &&
      "gatewayStopReason" in reason &&
      typeof reason.gatewayStopReason === "string"
      ? reason.gatewayStopReason
      : "rpc";
  }
  return typeof reason === "string"
    ? reason
    : (resolveAgentRunAbortLifecycleFields(signal).stopReason ?? "rpc");
}

export function createChatAbortSignalReason(
  stopReason: string | undefined,
  cause: ChatAbortDiagnosticReason,
): Error {
  if (stopReason === "restart") {
    return createAgentRunRestartAbortError();
  }
  if (stopReason !== "timeout") {
    return Object.assign(createAgentRunDirectAbortError(cause), {
      gatewayStopReason: stopReason,
    });
  }
  const reason = new Error("chat run timed out");
  reason.name = "TimeoutError";
  return reason;
}

function createUnregisteredChatAbortController(
  existingEntry: RpcSourceRef | undefined,
): RegisteredChatAbortController {
  return {
    controller: new AbortController(),
    registered: false,
    ...(existingEntry ? { existingEntry } : {}),
    initializeTiming: () => {},
    markExecutionStarted: () => false,
    bindAgentRunDelegatedAuthority: () => {
      throw new Error("Unregistered source cannot own a projected run authority");
    },
    cleanup: () => {},
  };
}

export function registerChatAbortController(params: {
  target?: SessionTarget;
  policy?: QueueSettings;
  authority?: SessionControllerSourceAdapter["authority"];
  runId: string;
  sessionId: string;
  sessionKey?: string | null;
  agentId?: string;
  timeoutMs: number;
  ownerConnId?: string;
  ownerDeviceId?: string;
  providerId?: string;
  authProviderId?: string;
  controlUiVisible?: boolean;
  projectSessionActive?: boolean;
  onRemoved?: () => void;
  onQueueTimeout?: (entry: RpcSourceRef) => void;
  kind?: RpcSourceAdapter["kind"];
  turnKind?: RpcSourceAdapter["turnKind"];
  lifecycleGeneration?: string;
  operationalRunInstance?: OperationalRunInstanceRef;
  sourceWork?: Promise<unknown>;
  onCancel?: (stopReason: string) => void;
  sourceInput?: SessionControllerInput;
}): RegisteredChatAbortController {
  if (!params.sessionKey) {
    return createUnregisteredChatAbortController(undefined);
  }
  if (!params.target) {
    throw new Error("RPC source requires its captured physical session target");
  }
  const resolveGatewayContext = params.sourceInput
    ? getGatewayContextResolver(params.sourceInput)
    : getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
  const existingEntry = getRpcSourceForGateway(params.runId, resolveGatewayContext);
  if (existingEntry) {
    const ownEntry =
      getRpcSourceForGateway(params.runId, resolveGatewayContext, params.target) === existingEntry;
    if (ownEntry && params.sourceInput) {
      throw new Error("Reserved source cannot adopt an existing RPC registration");
    }
    return createUnregisteredChatAbortController(ownEntry ? existingEntry : undefined);
  }
  const adapter: RpcSourceAdapter = {
    authority: params.authority,
    requester: { connectionId: params.ownerConnId, deviceId: params.ownerDeviceId },
    lifecycleGeneration: params.lifecycleGeneration ?? getAgentEventLifecycleGeneration(),
    operationalRunInstance: params.operationalRunInstance,
    providerId: normalizeOptionalLowercaseString(params.providerId),
    authProviderId: normalizeOptionalLowercaseString(params.authProviderId),
    controlUiVisible: params.controlUiVisible ?? params.projectSessionActive,
    projectSessionActive: params.projectSessionActive,
    kind: params.kind,
    turnKind: params.turnKind,
  };
  const target =
    params.target.agentId || !params.agentId
      ? params.target
      : captureSessionTarget({ ...params.target, agentId: params.agentId });
  const policy = params.policy ?? { mode: "followup" };
  const input =
    params.sourceInput ??
    reserveSessionControllerSource(params.sessionKey, {
      protocolRunId: params.runId,
      sourceTurnId: params.runId,
      sourceSessionId: params.sessionId,
      policy,
      target,
      adapter,
    });
  const writer = input.mailbox.claim;
  if (!params.sourceInput && writer?.operation && !writer.released && !writer.operation.result) {
    adapter.sessionLifecycleState = "queued-behind-writer";
  }
  if (params.sourceInput) {
    if (target !== params.target) {
      retargetSessionControllerSource(input, target);
    }
    adoptSessionControllerSource(input, {
      protocolRunId: params.runId,
      target,
      policy,
      adapter,
    });
  }
  if (params.sourceWork) {
    trackSessionControllerSourceWork(input, params.sourceWork);
  }
  const entry: RpcSourceRef = { input, adapter };
  adapter.cancellationAcknowledgment = () => waitForChatAbortTerminalPersistence(entry);
  adapter.cancel = () => {
    adapter.abortStopReason ??= resolveChatAbortStopReason(input.abortSignal);
    adapter.abortDiagnosticReason ??= resolveChatAbortDiagnosticReason(input.abortSignal, adapter);
    if (
      !isIncognitoDiagnosticSession({
        sessionId: params.sessionId,
        sessionKey: params.sessionKey ?? undefined,
      })
    ) {
      log.info(
        `chat run cancelled cause=${adapter.abortDiagnosticReason} sessionKey=${params.sessionKey} runId=${params.runId}`,
      );
    }
    params.onCancel?.(adapter.abortStopReason);
  };
  const controller: AbortController = {
    signal: input.abortSignal,
    abort: (reason?: unknown) => {
      requestRpcSourceCancellation(
        entry,
        reason ?? createAgentRunDirectAbortError("external_signal"),
      );
    },
  };
  const cleanup = () => {
    if (!isRpcSourceRegistered(entry)) {
      return;
    }
    if (adapter.agentRunDelegatedAuthority) {
      releaseAgentRunDelegatedAuthority(adapter.agentRunDelegatedAuthority);
    }
    if (
      input.injection ||
      (input.claim && !input.claim.released) ||
      (input.custody.enqueued && input.phase !== "consumed")
    ) {
      return;
    }
    const persistence = adapter.projectSessionTerminalPersistence;
    if (persistence) {
      trackSessionControllerSourceWork(input, persistence);
    }
    retireRpcSource(params.runId, entry);
  };
  registerRpcSource(params.runId, entry, () => {
    try {
      params.onRemoved?.();
    } finally {
      notifyChatAbortControllerRemoved(entry);
    }
  });
  return {
    controller,
    registered: true,
    entry,
    initializeTiming: (options) => {
      const onQueueTimeout = options?.onQueueTimeout ?? params.onQueueTimeout;
      initializeRpcSourceTiming(entry, {
        timeoutMs: options?.timeoutMs ?? params.timeoutMs,
        now: options?.now,
        expiresAtMs: options?.expiresAtMs,
        fixedDeadline: options?.fixedDeadline,
        onQueueTimeout: onQueueTimeout ? () => onQueueTimeout(entry) : undefined,
      });
    },
    markExecutionStarted: () => markRpcSourceExecutionStarted(entry),
    bindAgentRunDelegatedAuthority: (authority) => {
      if (
        !isRpcSourceRegistered(entry) ||
        !adapter.operationalRunInstance ||
        authority.operationalRunInstance !== adapter.operationalRunInstance ||
        (adapter.agentRunDelegatedAuthority && adapter.agentRunDelegatedAuthority !== authority)
      ) {
        throw new Error("Agent authority does not belong to this exact RPC source");
      }
      adapter.agentRunDelegatedAuthority = authority;
    },
    cleanup,
  };
}

export type ChatAbortOps = {
  resolveGatewayContext?: GatewayContextResolver;
  chatRunState: Pick<ChatRunState, "clearRun" | "getOrCreate" | "resolveBuffer" | "runs">;
  removeChatRun: (
    sessionId: string,
    clientRunId: string,
    sessionKey?: string,
  ) => { sessionKey: string; agentId?: string; clientRunId: string } | undefined;
  agentRunSeq: Map<string, number>;
  getRuntimeConfig?: () => OpenClawConfig;
  broadcast: GatewayBroadcastFn;
  nodeSendToSession: (sessionKey: string, event: string, payload: unknown) => void;
  onRunAborted?: (runId: string) => void;
};

function resolveChatAbortDeliverySessionKeys(
  ops: ChatAbortOps,
  sessionKey: string,
  agentId: string | undefined,
): string[] {
  const scopedAgentId = normalizeOptionalLowercaseString(agentId);
  if (!scopedAgentId) {
    return [sessionKey];
  }
  const canonicalKey = resolveSessionSubscriptionKey(sessionKey, scopedAgentId);
  if (canonicalKey === sessionKey) {
    return [canonicalKey];
  }
  return resolveSessionSubscriptionKeys(
    sessionKey,
    scopedAgentId,
    resolveDefaultGlobalAgentId(ops),
  );
}

function resolveDefaultGlobalAgentId(ops: ChatAbortOps): string | undefined {
  const cfg = ops.getRuntimeConfig?.();
  if (!cfg) {
    return undefined;
  }
  const resolved = resolveRequestedSessionAgentId(cfg, "global");
  return resolved.ok ? resolved.agentId : undefined;
}

export function captureChatRunAbortPresentation(ops: ChatAbortOps, runId: string) {
  const buffered = ops.chatRunState.resolveBuffer(runId, { final: true });
  const bufferedText = buffered.text;
  const run = ops.chatRunState.runs.get(runId);
  const liveTextGroup = run?.liveTextGroup?.signal;
  const partialText = bufferedText && bufferedText.trim() ? bufferedText : undefined;
  const canvasBlocks =
    run?.bufferIsCurrent?.() !== false &&
    (partialText || !(run?.rawBuffer ?? run?.buffer ?? "").trim())
      ? (run?.canvasBlocks ?? [])
      : [];
  const message =
    partialText || canvasBlocks.length
      ? projectChatTerminalMessage({
          runId,
          text: partialText ?? "",
          displayText: partialText ? buffered.displayText : undefined,
          timestamp: Date.now(),
          canvasBlocks,
          idempotencyKey: canvasBlocks.length ? undefined : chatAbortMessageKey(runId),
        })
      : undefined;
  return { message, liveTextGroup };
}

export function abortChatRunById(
  ops: ChatAbortOps,
  params: {
    runId: string;
    stopReason?: string;
    diagnosticReason: ChatAbortDiagnosticReason;
    onAbortPrepared?: () => (() => void) | void;
    onAbortCommitted?: () => void;
    expectedEntry?: RpcSourceRef;
    pendingInputEndCause?: "user-stop";
    preserveTerminal?: boolean;
    presentation?: ReturnType<typeof captureChatRunAbortPresentation>;
    cancel?: () => boolean;
    assertCurrent?: () => void;
  },
): { aborted: boolean } {
  const { runId, stopReason } = params;
  params.assertCurrent?.();
  const active = params.expectedEntry ?? getRpcSourceForGateway(runId, ops.resolveGatewayContext);
  if (!active || active.input.protocolRunId !== runId || !isRpcSourceRegistered(active)) {
    return { aborted: false };
  }
  const identity = getRpcSourceIdentity(active);
  const { sessionKey } = identity;
  const executionStarted = isRpcSourceExecuting(active);
  const waitingForTurn =
    isRpcSourceWaitingForTurn(active) &&
    !active.input.putBack &&
    getRpcSourceStartedAt(active) === undefined;
  const terminal = params.preserveTerminal
    ? undefined
    : reserveAgentTerminalEvent({
        runId,
        lifecycleGeneration: getRpcSourceLifecycleGeneration(active),
        sessionKey,
        sessionId: identity.sessionId,
        agentId: identity.agentId,
      });
  const priorRetirement = active.input.retirementRequested;
  const priorOperationResult = active.input.claim?.operation?.result;
  const settleQueuedStop =
    !params.preserveTerminal &&
    active.adapter.controlUiVisible !== false &&
    stopReason === "rpc" &&
    (params.diagnosticReason === "user-stop" || params.diagnosticReason === "rpc")
      ? active.adapter.captureQueuedChatStop?.()
      : undefined;
  const { message, liveTextGroup } =
    params.presentation ?? captureChatRunAbortPresentation(ops, runId);
  const display = settleQueuedStop && message?.[ASSISTANT_DISPLAY_CONTENT_FIELD];
  const publicMessage =
    message && display !== undefined ? { ...message, content: display } : message;
  const queuedStopHidden = () => {
    const visibility = settleQueuedStop && getAgentRunContext(runId);
    return visibility?.isControlUiVisible === false && visibility.projectSessionMessages === false;
  };
  const hiddenAtCapture = queuedStopHidden();
  const runProjection = ops.chatRunState.getOrCreate(runId);
  const previousMarker = runProjection.abortMarker;
  const previousProjectSessionActive = getRpcSourceProjectSessionActive(active);
  const previousTerminalPending = active.adapter.projectSessionTerminalPending;
  const previous = {
    abortStopReason: active.adapter.abortStopReason,
    abortDiagnosticReason: active.adapter.abortDiagnosticReason,
    projectSessionTerminalObservedAt: active.adapter.projectSessionTerminalObservedAt,
  };
  const abortMarker = createChatAbortMarker();
  const target = active.input.target;
  if (params.pendingInputEndCause && target?.agentId) {
    abortMarker.pendingInputCancellation = {
      chat: chatRef({ agentId: target.agentId, storePath: target.storeScope, sessionKey }),
      endCause: params.pendingInputEndCause,
    };
  }
  runProjection.abortMarker = abortMarker;
  if (stopReason) {
    active.adapter.abortStopReason = stopReason;
  }
  active.adapter.abortDiagnosticReason = params.diagnosticReason;
  let revokeAbortPreparation: (() => void) | undefined;
  try {
    const preparation = params.onAbortPrepared?.();
    if (typeof preparation === "function") {
      revokeAbortPreparation = preparation;
    }
  } catch {}
  setRpcSourceProjectSessionActive(active, false);
  if (!params.preserveTerminal) {
    setRpcSourceTerminalProjection(active, true);
    active.adapter.projectSessionTerminalObservedAt = undefined;
  }
  const restorePrevious = () => {
    terminal?.release();
    revokeAbortPreparation?.();
    Object.assign(active.adapter, previous);
    setRpcSourceTerminalProjection(active, previousTerminalPending);
    setRpcSourceProjectSessionActive(active, previousProjectSessionActive);
    runProjection.abortMarker = previousMarker;
  };
  const localModelMayStillBeFinishing = isSessionControllerInputWaitingForLocalModel(active.input);
  const queuedErrorMessage =
    settleQueuedStop && readToolValidationErrorSummary(active.adapter.toolErrorSummary);
  let cancelled: boolean;
  let cancellationFailure: { error: unknown } | undefined;
  try {
    cancelled = params.cancel
      ? params.cancel()
      : requestRpcSourceCancellation(
          active,
          createChatAbortSignalReason(stopReason, params.diagnosticReason),
          params.assertCurrent,
        );
  } catch (error) {
    cancelled =
      (!priorOperationResult && active.input.claim?.operation?.result?.kind === "aborted") ||
      (!priorRetirement &&
        active.input.retirementRequested === true &&
        active.input.abortSignal.aborted);
    if (!cancelled) {
      restorePrevious();
      throw error;
    }
    cancellationFailure = { error };
  }
  if (!cancelled) {
    restorePrevious();
    return { aborted: false };
  }
  if (active.adapter.agentRunDelegatedAuthority) {
    releaseAgentRunDelegatedAuthority(active.adapter.agentRunDelegatedAuthority);
  }
  markChatAbortTerminalOutcome(active);
  params.onAbortCommitted?.();
  const replacement = getRpcSourceForGateway(runId, getGatewayContextResolver(active.input));
  if (replacement && replacement !== active) {
    terminal?.release();
    if (!params.preserveTerminal) {
      setRpcSourceTerminalProjection(active, false);
    }
    if (cancellationFailure) {
      throw cancellationFailure.error;
    }
    return { aborted: true };
  }
  try {
    ops.onRunAborted?.(runId);
  } catch {}
  const queuedSettled = settleQueuedStop?.();
  if (queuedSettled !== false && ops.chatRunState.runs.get(runId) === runProjection) {
    ops.chatRunState.clearRun(runId);
  }
  const removed = ops.removeChatRun(runId, runId, sessionKey);
  if (
    !params.preserveTerminal &&
    queuedSettled !== false &&
    !hiddenAtCapture &&
    !queuedStopHidden() &&
    active.adapter.controlUiVisible !== false
  ) {
    const errorMessage = settleQueuedStop
      ? queuedErrorMessage
      : readToolValidationErrorSummary(active.adapter.toolErrorSummary);
    const explicitAgentId = normalizeOptionalLowercaseString(identity.agentId);
    const defaultGlobalAgentId =
      sessionKey === "global" && !explicitAgentId
        ? normalizeOptionalLowercaseString(resolveDefaultGlobalAgentId(ops))
        : undefined;
    const payloadAgentId =
      sessionKey === "global" ? (explicitAgentId ?? defaultGlobalAgentId) : explicitAgentId;
    const payload = {
      runId,
      sessionKey,
      ...(payloadAgentId ? { agentId: payloadAgentId } : {}),
      seq: (ops.agentRunSeq.get(runId) ?? 0) + 1,
      state: "aborted" as const,
      stopReason,
      ...(localModelMayStillBeFinishing ? { localModelMayStillBeFinishing: true } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      message: publicMessage ? { ...publicMessage, timestamp: Date.now() } : undefined,
    };
    const deliverySessionKeys = resolveChatAbortDeliverySessionKeys(
      ops,
      sessionKey,
      payloadAgentId,
    );
    const publish = (failure?: UnconfirmedQueuedStopError) => {
      const frame = failure
        ? {
            runId,
            sessionKey,
            agentId: payloadAgentId,
            seq: payload.seq,
            state: "error" as const,
            errorMessage: failure.message,
          }
        : payload;
      ops.broadcast("chat", frame, {
        sessionKeys: deliverySessionKeys,
        ...(liveTextGroup ? { liveText: { group: liveTextGroup } } : {}),
      });
      for (const deliverySessionKey of deliverySessionKeys) {
        ops.nodeSendToSession(deliverySessionKey, "chat", frame);
      }
    };
    const cancellation = active.adapter.pendingInputCancellation;
    if (cancellation) {
      const current = captureChatAbortRegistrationGuard([{ runId, entry: active }]);
      const generation = getRpcSourceLifecycleGeneration(active);
      const publishCurrent = (failure?: UnconfirmedQueuedStopError) => {
        if (
          current() &&
          (!generation || isAgentEventLifecycleGenerationCurrent(generation)) &&
          ops.chatRunState.runs.get(runId)?.abortMarker === abortMarker &&
          !queuedStopHidden() &&
          active.adapter.controlUiVisible !== false
        ) {
          publish(failure);
        }
      };
      trackSessionControllerSourceWork(
        active.input,
        cancellation.then(
          () => publishCurrent(),
          (cause: unknown) => publishCurrent(new UnconfirmedQueuedStopError(cause)),
        ),
      );
    } else {
      publish();
    }
  }
  if (!params.preserveTerminal) {
    if (waitingForTurn && active.adapter.sessionLifecycleState === "queued-behind-writer") {
      active.adapter.sessionLifecycleState = "cancelled-while-queued";
    }
    terminal?.publish({
      phase: "end",
      status: "cancelled",
      aborted: true,
      stopReason,
      ...(active.adapter.toolErrorSummary
        ? { toolErrorSummary: active.adapter.toolErrorSummary }
        : {}),
      startedAt: !executionStarted ? undefined : (getRpcSourceStartedAt(active) ?? 0),
      ...(!executionStarted
        ? {
            executionStarted: false,
            providerStarted: false,
            ...(stopReason === "timeout" ? { timeoutPhase: "queue" } : {}),
          }
        : {}),
      endedAt: Date.now(),
    });
  }
  if (
    !params.preserveTerminal &&
    isRpcSourceRegistered(active) &&
    active.adapter.projectSessionTerminalObservedAt === undefined &&
    !active.adapter.projectSessionTerminalPersistence
  ) {
    setRpcSourceTerminalProjection(active, false);
    retireRpcSource(runId, active);
  } else if (params.preserveTerminal) {
    retireRpcSource(runId, active);
  }
  ops.agentRunSeq.delete(runId);
  if (removed?.clientRunId) {
    ops.agentRunSeq.delete(removed.clientRunId);
  }
  if (cancellationFailure) {
    throw cancellationFailure.error;
  }
  return { aborted: true };
}

export function updateChatRunProvider(params: {
  runId: string;
  resolveGatewayContext?: GatewayContextResolver;
  providerId?: string;
  authProviderId?: string;
}): boolean {
  const entry = getRpcSourceForGateway(params.runId, params.resolveGatewayContext);
  if (!entry) {
    return false;
  }
  entry.adapter.providerId = normalizeOptionalLowercaseString(params.providerId);
  entry.adapter.authProviderId = normalizeOptionalLowercaseString(params.authProviderId);
  return true;
}

export function abortChatRunsForProvider(
  ops: ChatAbortOps,
  params: {
    cfg: OpenClawConfig;
    providerId: string;
    agentId?: string;
  },
): { runIds: string[] } {
  const providerId = normalizeOptionalLowercaseString(params.providerId);
  const agentId = normalizeOptionalLowercaseString(params.agentId);
  if (!providerId) {
    return { runIds: [] };
  }
  const compatibilityOwnerAgentId = agentId && tryResolveLegacyCompatibilityAgentId(params.cfg);
  const matchesGateway = captureGatewayScopeMatcher(ops.resolveGatewayContext);
  const matches = listRpcSourceEntries().filter(([, entry]) => {
    if (!matchesGateway(entry.input)) {
      return false;
    }
    const identity = getRpcSourceIdentity(entry);
    if (
      normalizeOptionalLowercaseString(entry.adapter.authProviderId) !== providerId &&
      normalizeOptionalLowercaseString(entry.adapter.providerId) !== providerId
    ) {
      return false;
    }
    return (
      !agentId ||
      resolveChatRunOwnerAgentId({
        agentId: identity.agentId,
        sessionKey: identity.sessionKey,
        defaultAgentId: compatibilityOwnerAgentId,
      }) === agentId
    );
  });
  const runIds: string[] = [];
  const byInput = new Map(
    matches.map(([runId, entry]) => [
      entry.input,
      { runId, entry, presentation: captureChatRunAbortPresentation(ops, runId) },
    ]),
  );
  const capture = captureSessionControllerStop({ inputs: byInput.keys() });
  stopSession({
    capture,
    source: "operator-revocation",
    reason: createChatAbortSignalReason("auth-revoked", "authority-revoked"),
    cancelInput: (input, cancel) => {
      const target = byInput.get(input);
      if (!target) {
        return false;
      }
      return abortChatRunById(ops, {
        runId: target.runId,
        expectedEntry: target.entry,
        presentation: target.presentation,
        cancel,
        stopReason: "auth-revoked",
        diagnosticReason: "authority-revoked",
        onAbortCommitted: () => runIds.push(target.runId),
      }).aborted;
    },
  });
  return { runIds };
}
