import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { resolveActiveEmbeddedRunOwnerForOperation } from "../../agents/embedded-agent-runner/runs.js";
import { getRpcSourceForGateway } from "../../sessions/session-controller.rpc-sources.js";
import {
  activeSessionOperations,
  getSessionControllerEntryForOperation,
} from "../../sessions/session-controller.state.js";
import { projectInFlightRunSnapshot } from "../chat-inflight-snapshot.js";
import { selectInFlightRun } from "../chat-inflight-snapshot.runtime.js";
import { chatRunBelongsToSelectedAgent } from "../chat-run-owner.js";
import type { ChatRunState } from "../server-chat-state.js";
import { resolveSessionHistoryUnavailableMessage } from "../session-history-error.js";
import {
  captureGatewayScopeMatcher,
  captureSessionStoreScopeMatcher,
  type SessionRuntimeScope,
} from "../session-runtime-scope.js";
import type { GatewaySessionRow } from "../session-utils.types.js";
import type { VisibleActiveSessionRunState } from "./shared-types.js";
import type { RespondFn } from "./types.js";

export function selectEmbeddedAgentRecoveryRun(
  params: SessionRuntimeScope & {
    chatRunState: Pick<ChatRunState, "registry">;
    requestedSessionKey: string;
    canonicalSessionKey: string;
    sessionId?: string;
    agentId?: string;
    defaultAgentId?: string;
  },
) {
  const matchesStore = captureSessionStoreScopeMatcher(params);
  const matchesGateway = captureGatewayScopeMatcher(params.resolveGatewayContext);
  const operations = Array.from(activeSessionOperations()).filter((operation) => {
    const controller = getSessionControllerEntryForOperation(operation);
    const target = controller.target;
    return (
      target !== undefined &&
      controller.attachment?.projectSessionActive !== false &&
      matchesStore(target.storeScope, operation.agentId) &&
      matchesGateway(operation) &&
      !operation.result &&
      (params.sessionId === undefined || operation.sessionId === params.sessionId) &&
      (controller.aliases.has(params.requestedSessionKey) ||
        controller.aliases.has(params.canonicalSessionKey)) &&
      chatRunBelongsToSelectedAgent({
        agentId: operation.agentId,
        sessionKey: operation.key,
        selectedAgentId: params.agentId ?? target.agentId ?? params.defaultAgentId,
        defaultAgentId: params.defaultAgentId,
      })
    );
  });
  const operation = operations.length === 1 ? operations[0] : undefined;
  const target = operation && getSessionControllerEntryForOperation(operation).target;
  if (!operation || !target) {
    return undefined;
  }
  const owner = resolveActiveEmbeddedRunOwnerForOperation(operation);
  if (!owner) {
    return undefined;
  }
  // Queued execution has its own runtime ID; history must retain the client
  // identity used by its live events and final reply.
  const registration = params.chatRunState.registry.peek(owner.runId);
  const source =
    registration &&
    getRpcSourceForGateway(registration.clientRunId, params.resolveGatewayContext, target);
  const runId =
    registration &&
    source?.input.claim?.operation === operation &&
    (registration.sessionKey === params.requestedSessionKey ||
      registration.sessionKey === params.canonicalSessionKey) &&
    chatRunBelongsToSelectedAgent({
      agentId: registration.agentId,
      sessionKey: registration.sessionKey,
      selectedAgentId: params.agentId,
      defaultAgentId: params.defaultAgentId,
    })
      ? registration.clientRunId
      : owner.runId;
  return { runId, startedAtMs: owner.startedAtMs, sessionAbortable: true };
}

/** Retry a history read only when ownership of its live text changed. */
export function captureHistoryRunCut(
  scope: Parameters<typeof selectEmbeddedAgentRecoveryRun>[0] & {
    chatRunState: ChatRunState;
    captureEventSeq?: Parameters<typeof projectInFlightRunSnapshot>[0]["captureEventSeq"];
  },
) {
  const select = (params: typeof scope) =>
    selectInFlightRun(params) ?? selectEmbeddedAgentRecoveryRun(params);
  const bufferFor = (selected: ReturnType<typeof select>) =>
    selected && scope.chatRunState.runs.get(selected.runId);
  const before = bufferFor(select(scope));
  const epoch = before?.liveTextEpoch;
  const owner = before?.assistantItems ?? (before?.buffer ? before.liveTextGroup : undefined);
  return (physicalPaths: SessionRuntimeScope["physicalPaths"]) => {
    const after = select({ ...scope, physicalPaths });
    const current = bufferFor(after);
    // First output can join the page. Retry a retirement or the loss of a buffer that already held text.
    if (
      epoch !== current?.liveTextEpoch ||
      (owner && owner !== (current?.assistantItems ?? current?.liveTextGroup))
    ) {
      return "run-changed" as const;
    }
    return (
      after &&
      projectInFlightRunSnapshot({
        chatRunState: scope.chatRunState,
        ...after,
        captureEventSeq: scope.captureEventSeq,
      })
    );
  };
}

export function applyHistoryActiveRun(
  sessionInfo: GatewaySessionRow,
  active: VisibleActiveSessionRunState,
) {
  sessionInfo.hasActiveRun = active.active;
  if (active.runIds !== undefined) {
    sessionInfo.activeRunIds = active.runIds;
  }
  if (active.active) {
    sessionInfo.status = active.status ?? "running";
  }
}

export type ChatHistoryMethod =
  | "chat.history"
  | "chat.startup"
  | "chat.message.get"
  | "chat.predict"
  | "chat.pendingInputs.dismiss";

export function respondChatHistoryUnavailable(
  method: ChatHistoryMethod,
  respond: RespondFn,
  message: string,
): void {
  respond(
    false,
    undefined,
    errorShape(ErrorCodes.UNAVAILABLE, message, {
      details: { method },
      retryable: true,
      retryAfterMs: 250,
    }),
  );
}

export function respondChatHistoryReadError(
  method: ChatHistoryMethod,
  respond: RespondFn,
  error: unknown,
): void {
  const message = resolveSessionHistoryUnavailableMessage(error);
  if (message === undefined) {
    throw error;
  }
  respondChatHistoryUnavailable(method, respond, message);
}
