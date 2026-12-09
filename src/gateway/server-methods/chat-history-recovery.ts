import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { resolveActiveEmbeddedRunOwnerForOperation } from "../../agents/embedded-agent-runner/runs.js";
import {
  getRpcSourceForGateway,
  getRpcSourceForSignal,
  isRpcSourceActive,
  listRpcSourceEntriesForSession,
} from "../../sessions/session-controller.rpc-sources.js";
import { findSessionControllerEntries } from "../../sessions/session-controller.state.js";
import type { SessionTarget } from "../../sessions/session-controller.target.js";
import { resolveAgentTurnRunObserver } from "../agent-turn/principal.js";
import { projectInFlightRunSnapshot } from "../chat-inflight-snapshot.js";
import { selectInFlightRun } from "../chat-inflight-snapshot.runtime.js";
import type { ChatRunState } from "../server-chat-state.js";
import { resolveSessionHistoryUnavailableMessage } from "../session-history-error.js";
import {
  captureGatewayScopeMatcher,
  captureRuntimeSessionTarget,
  type SessionRuntimeScope,
} from "../session-runtime-scope.js";
import type { GatewaySessionRow } from "../session-utils.types.js";
import { resolveAuthenticatedGatewayOperatorProfileId } from "./gateway-personal-caller.js";
import type { VisibleActiveSessionRunState } from "./shared-types.js";
import type { GatewayRequestHandlerOptions, RespondFn } from "./types.js";

export function resumeHistoryToolEvents(
  context: GatewayRequestHandlerOptions["context"],
  client: GatewayRequestHandlerOptions["client"],
  runId: string,
  snapshotRunId: string,
  sessionId: string,
  target: SessionTarget,
) {
  const deviceId = client?.connect.device?.id;
  const profileId = resolveAuthenticatedGatewayOperatorProfileId(client);
  const source = getRpcSourceForGateway(runId, context.resolveGatewayContext, target);
  if (
    !deviceId ||
    !profileId ||
    source?.adapter.kind !== "chat-send" ||
    source.adapter.requester?.deviceId !== deviceId ||
    source.adapter.admittedOperatorAuthority?.profileId !== profileId ||
    !isRpcSourceActive(source) ||
    getRpcSourceForSignal(snapshotRunId, source.input.abortSignal) !== source
  ) {
    return;
  }
  // A controller can span transcript replacement. Only resume a source on the published transcript.
  if (
    !listRpcSourceEntriesForSession({
      sessionKeys: target.aliases,
      requiredSessionId: sessionId,
    }).some(({ entry }) => entry === source)
  ) {
    return;
  }
  const operation = source.input.claim?.operation;
  const producer = operation && resolveActiveEmbeddedRunOwnerForOperation(operation);
  if (producer) {
    const registration = context.chatRunState.registry.peek(producer.runId);
    if (
      getRpcSourceForSignal(
        registration?.clientRunId ?? producer.runId,
        source.input.abortSignal,
      ) !== source
    ) {
      return;
    }
  }
  resolveAgentTurnRunObserver({
    principal: client,
    registerToolEventRecipient: context.registerToolEventRecipient,
  })?.(producer?.runId ?? runId);
}

export function selectEmbeddedAgentRecoveryRun(
  params: SessionRuntimeScope & {
    chatRunState: Pick<ChatRunState, "registry">;
    requestedSessionKey: string;
    canonicalSessionKey: string;
    agentId?: string;
    defaultAgentId?: string;
  },
) {
  const matchesGateway = captureGatewayScopeMatcher(params.resolveGatewayContext);
  const chat = captureRuntimeSessionTarget(params, {
    sessionKey: params.canonicalSessionKey,
    aliases: [params.requestedSessionKey],
    agentId: params.agentId ?? params.defaultAgentId,
  });
  // The chat's controller entry owns its active turn; a rewind or reset does not move it.
  const operations = findSessionControllerEntries(chat.sessionKey, chat).flatMap((entry) =>
    entry.target !== undefined &&
    entry.active &&
    entry.attachment?.projectSessionActive !== false &&
    matchesGateway(entry.active) &&
    !entry.active.result
      ? [entry.active]
      : [],
  );
  const operation = operations.length === 1 ? operations[0] : undefined;
  const owner = operation && resolveActiveEmbeddedRunOwnerForOperation(operation);
  if (!owner) {
    return undefined;
  }
  // Queued execution has its own runtime ID; history must retain the client
  // identity used by its live events and final reply.
  const registration = params.chatRunState.registry.peek(owner.runId);
  const source =
    registration &&
    getRpcSourceForGateway(registration.clientRunId, params.resolveGatewayContext, chat);
  const runId =
    registration && source?.input.claim?.operation === operation
      ? registration.clientRunId
      : owner.runId;
  return { runId, startedAtMs: owner.startedAtMs };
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

/** Only known read availability failures become retryable responses; other errors still escape. */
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
